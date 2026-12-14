import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { StreamEvent } from "../items.js";
import { ModelProviderError, type ModelRequest } from "../provider.js";
import { createOpenResponsesProvider, type OpenResponsesHttpOptions } from "./open-responses-http.js";
import { createScriptedProvider } from "./scripted.js";

// TASK-013 step 13.2: see internal/docs/backlog/E02-agent-harness/TASK-013.md → Breakdown.

// ── Helpers ─────────────────────────────────────────────────────────────────

const request = { input: [{ type: "message", role: "user", content: "Hi" }] } as ModelRequest;

/** Schema-valid events for one text turn, taken from the scripted provider. */
async function textTurnEvents(text = "Espresso costs €3.00."): Promise<StreamEvent[]> {
  const events: StreamEvent[] = [];
  for await (const event of createScriptedProvider({ turns: [{ text }] }).stream(request)) events.push(event);
  return events;
}

/** Frames events as an Open Responses SSE body: `event:` is the type, `data:` the JSON. */
function toSse(events: unknown[], { done = false } = {}): string {
  const frames = events.map(
    (event) => `event: ${(event as { type: string }).type}\ndata: ${JSON.stringify(event)}\n\n`,
  );
  return frames.join("") + (done ? "data: [DONE]\n\n" : "");
}

/** A streaming body that arrives in fixed-size byte chunks, splitting lines and multi-byte characters. */
function chunkedBody(text: string, size: number): ReadableStream<Uint8Array> {
  const bytes = new TextEncoder().encode(text);
  let offset = 0;
  return new ReadableStream({
    pull(controller) {
      if (offset >= bytes.length) return controller.close();
      controller.enqueue(bytes.slice(offset, offset + size));
      offset += size;
    },
  });
}

function sseResponse(body: string | ReadableStream<Uint8Array>, init: ResponseInit = {}): Response {
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" }, ...init });
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

type Call = { url: string; init: RequestInit };

function fakeFetch(respond: () => Response | Promise<Response>): typeof fetch & { calls: Call[] } {
  const calls: Call[] = [];
  const fn = async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(input), init: init ?? {} });
    return respond();
  };
  return Object.assign(fn as typeof fetch, { calls });
}

function provider(fetch: typeof globalThis.fetch, overrides: Partial<OpenResponsesHttpOptions> = {}) {
  return createOpenResponsesProvider({
    baseUrl: "https://llm.example/v1",
    model: "test-model",
    apiKey: "sk-secret-123",
    fetch,
    ...overrides,
  });
}

async function collect(stream: AsyncIterable<StreamEvent>): Promise<StreamEvent[]> {
  const events: StreamEvent[] = [];
  for await (const event of stream) events.push(event);
  return events;
}

async function failure(stream: AsyncIterable<StreamEvent>): Promise<{ events: StreamEvent[]; error: unknown }> {
  const events: StreamEvent[] = [];
  try {
    for await (const event of stream) events.push(event);
  } catch (error) {
    return { events, error };
  }
  throw new Error(`Expected the stream to fail; it completed with ${events.length} events`);
}

// ── The request ─────────────────────────────────────────────────────────────

describe("open responses HTTP provider: request", () => {
  it("POSTs JSON to {baseUrl}/responses asking for an event stream", async () => {
    const fetch = fakeFetch(async () => sseResponse(toSse(await textTurnEvents())));
    await collect(provider(fetch).stream(request));

    const [call] = fetch.calls;
    expect(call?.url).toBe("https://llm.example/v1/responses");
    expect(call?.init.method).toBe("POST");
    expect(new Headers(call?.init.headers).get("content-type")).toBe("application/json");
    expect(new Headers(call?.init.headers).get("accept")).toBe("text/event-stream");
  });

  it("ignores a trailing slash on baseUrl", async () => {
    const fetch = fakeFetch(async () => sseResponse(toSse(await textTurnEvents())));
    await collect(provider(fetch, { baseUrl: "https://llm.example/v1/" }).stream(request));

    expect(fetch.calls[0]?.url).toBe("https://llm.example/v1/responses");
  });

  it("sends the request with stream: true and the default model", async () => {
    const fetch = fakeFetch(async () => sseResponse(toSse(await textTurnEvents())));
    await collect(provider(fetch).stream({ ...request, stream: false }));

    expect(JSON.parse(fetch.calls[0]?.init.body as string)).toEqual({ ...request, model: "test-model", stream: true });
  });

  it("keeps a model set on the request", async () => {
    const fetch = fakeFetch(async () => sseResponse(toSse(await textTurnEvents())));
    await collect(provider(fetch).stream({ ...request, model: "other-model" }));

    expect(JSON.parse(fetch.calls[0]?.init.body as string)).toMatchObject({ model: "other-model" });
  });

  it("sends the API key as a bearer token", async () => {
    const fetch = fakeFetch(async () => sseResponse(toSse(await textTurnEvents())));
    await collect(provider(fetch).stream(request));

    expect(new Headers(fetch.calls[0]?.init.headers).get("authorization")).toBe("Bearer sk-secret-123");
  });

  it("sends no authorization header without an API key", async () => {
    const fetch = fakeFetch(async () => sseResponse(toSse(await textTurnEvents())));
    const { apiKey: _omit, ...keyless } = { baseUrl: "http://localhost:11434/v1", model: "llama", apiKey: "" };
    await collect(createOpenResponsesProvider({ ...keyless, fetch }).stream(request));

    expect(new Headers(fetch.calls[0]?.init.headers).has("authorization")).toBe(false);
  });

  it("doesn't call fetch until the stream is iterated", () => {
    const fetch = fakeFetch(() => sseResponse(""));
    provider(fetch).stream(request);
    expect(fetch.calls).toHaveLength(0);
  });
});

// ── The event stream ────────────────────────────────────────────────────────

describe("open responses HTTP provider: events", () => {
  it("yields every event from the SSE body, in order", async () => {
    const expected = await textTurnEvents();
    const events = await collect(provider(fakeFetch(() => sseResponse(toSse(expected)))).stream(request));

    expect(events).toEqual(expected);
  });

  it("reassembles events split across chunks, including inside multi-byte characters", async () => {
    const expected = await textTurnEvents("Ünïcödé €€€ — split me everywhere.");
    const body = toSse(expected);

    for (const size of [1, 3, 7, 64]) {
      const events = await collect(provider(fakeFetch(() => sseResponse(chunkedBody(body, size)))).stream(request));
      expect(events, `chunk size ${size}`).toEqual(expected);
    }
  });

  it("skips a [DONE] sentinel", async () => {
    const expected = await textTurnEvents();
    const events = await collect(
      provider(fakeFetch(() => sseResponse(toSse(expected, { done: true })))).stream(request),
    );

    expect(events).toEqual(expected);
  });

  it("ends normally on response.incomplete", async () => {
    const [created] = await textTurnEvents();
    const incomplete = {
      type: "response.incomplete",
      sequence_number: 1,
      response: { ...(created as { response: object }).response, status: "incomplete" },
    };
    const events = await collect(provider(fakeFetch(() => sseResponse(toSse([created, incomplete])))).stream(request));

    expect(events.map((event) => event.type)).toEqual(["response.created", "response.incomplete"]);
  });
});

// ── Errors ──────────────────────────────────────────────────────────────────

describe("open responses HTTP provider: HTTP errors", () => {
  it.each([
    [401, "authentication"],
    [403, "authentication"],
    [429, "rate_limited"],
    [500, "server_error"],
    [503, "server_error"],
    [400, "invalid_request"],
    [404, "invalid_request"],
    [422, "invalid_request"],
  ])("HTTP %i → %s, with the status", async (status, kind) => {
    const { events, error } = await failure(provider(fakeFetch(() => jsonResponse(status, {}))).stream(request));

    expect(events).toEqual([]);
    expect(error).toBeInstanceOf(ModelProviderError);
    expect(error).toMatchObject({ kind, status });
  });

  it("includes the server's error message when the body has one", async () => {
    const body = { error: { message: "model 'nope' not found", type: "invalid_request_error" } };
    const { error } = await failure(provider(fakeFetch(() => jsonResponse(404, body))).stream(request));

    expect((error as Error).message).toContain("model 'nope' not found");
  });

  it("copes with an error body that isn't JSON", async () => {
    const fetch = fakeFetch(() => new Response("<html>Bad Gateway</html>", { status: 502 }));
    const { error } = await failure(provider(fetch).stream(request));

    expect(error).toMatchObject({ kind: "server_error", status: 502 });
  });

  it("never puts the API key in an error message", async () => {
    const body = { error: { message: "Incorrect API key provided: sk-secret-123" } };
    const { error } = await failure(provider(fakeFetch(() => jsonResponse(401, body))).stream(request));

    expect((error as Error).message).not.toContain("sk-secret-123");
  });

  it("reports a fetch that rejects as a network error, keeping the cause", async () => {
    const cause = new TypeError("fetch failed");
    const fetch = fakeFetch(() => Promise.reject(cause));
    const { error } = await failure(provider(fetch).stream(request));

    expect(error).toMatchObject({ kind: "network" });
    expect((error as Error).cause).toBe(cause);
  });
});

describe("open responses HTTP provider: malformed streams", () => {
  it("rejects a 2xx response that isn't an event stream", async () => {
    const fetch = fakeFetch(() => jsonResponse(200, { id: "resp_1", object: "response" }));
    expect((await failure(provider(fetch).stream(request))).error).toMatchObject({ kind: "malformed_event" });
  });

  it("rejects data that isn't JSON, after the events before it", async () => {
    const [created] = await textTurnEvents();
    const body = `${toSse([created])}data: {not json\n\n`;
    const { events, error } = await failure(provider(fakeFetch(() => sseResponse(body))).stream(request));

    expect(events.map((event) => event.type)).toEqual(["response.created"]);
    expect(error).toMatchObject({ kind: "malformed_event" });
  });

  it("rejects an event without a string type", async () => {
    const body = `data: ${JSON.stringify({ sequence_number: 0 })}\n\n`;
    expect((await failure(provider(fakeFetch(() => sseResponse(body))).stream(request))).error).toMatchObject({
      kind: "malformed_event",
    });
  });

  it("rejects a stream that ends before a terminal event", async () => {
    const events = await textTurnEvents();
    const body = toSse(events.slice(0, -1)); // drop response.completed
    expect((await failure(provider(fakeFetch(() => sseResponse(body))).stream(request))).error).toMatchObject({
      kind: "malformed_event",
    });
  });
});

describe("open responses HTTP provider: failed responses", () => {
  it("turns an error event into response_failed with its message", async () => {
    const body = toSse([
      { type: "error", sequence_number: 0, error: { type: "server_error", message: "upstream exploded" } },
    ]);
    const { error } = await failure(provider(fakeFetch(() => sseResponse(body))).stream(request));

    expect(error).toMatchObject({ kind: "response_failed" });
    expect((error as Error).message).toContain("upstream exploded");
  });

  it("yields response.failed, then throws response_failed with the response's error", async () => {
    const [created] = await textTurnEvents();
    const failed = {
      type: "response.failed",
      sequence_number: 1,
      response: {
        ...(created as { response: object }).response,
        status: "failed",
        error: { code: "context_length_exceeded", message: "Too many tokens" },
      },
    };
    const { events, error } = await failure(
      provider(fakeFetch(() => sseResponse(toSse([created, failed])))).stream(request),
    );

    expect(events.map((event) => event.type)).toEqual(["response.created", "response.failed"]);
    expect(error).toMatchObject({ kind: "response_failed" });
    expect((error as Error).message).toContain("Too many tokens");
  });
});

describe("open responses HTTP provider: no unhandled rejections", () => {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => unhandled.push(reason);
  beforeEach(() => {
    unhandled.length = 0;
    process.on("unhandledRejection", onUnhandled);
  });
  afterEach(() => {
    process.off("unhandledRejection", onUnhandled);
  });

  it("for HTTP, network and stream failures", async () => {
    await failure(provider(fakeFetch(() => jsonResponse(500, {}))).stream(request));
    await failure(provider(fakeFetch(() => Promise.reject(new TypeError("fetch failed")))).stream(request));
    await failure(provider(fakeFetch(() => sseResponse("data: {oops\n\n"))).stream(request));

    await new Promise((resolve) => setImmediate(resolve));
    expect(unhandled).toEqual([]);
  });

  it("doesn't throw synchronously from stream()", () => {
    expect(() => provider(fakeFetch(() => jsonResponse(500, {}))).stream(request)).not.toThrow();
  });
});

describe("native compaction", () => {
  it.each([404, 405, 501])("allows local summarization on HTTP %i", async (status) => {
    const fetch = fakeFetch(() => jsonResponse(status, {}));
    expect(await provider(fetch).compact?.([])).toBeUndefined();
    expect(fetch.calls[0]?.url).toBe("https://llm.example/v1/responses/compact");
    expect(fetch.calls[0]?.init.headers).toMatchObject({
      authorization: "Bearer sk-secret-123",
      accept: "application/json",
    });
  });

  it("propagates service failures instead of spending a second request", async () => {
    const fetch = fakeFetch(() => jsonResponse(429, { error: { message: "wait" } }));
    await expect(provider(fetch).compact?.([])).rejects.toMatchObject({ kind: "rate_limited", status: 429 });
  });

  it("rejects a response that would silently discard history", async () => {
    const fetch = fakeFetch(() => jsonResponse(200, { object: "response.compaction", output: [] }));
    await expect(provider(fetch).compact?.([])).rejects.toMatchObject({ kind: "malformed_event" });
  });
});
