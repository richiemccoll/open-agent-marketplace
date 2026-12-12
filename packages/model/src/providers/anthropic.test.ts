import { describe, expect, it } from "vitest";
import type { StreamEvent } from "../items.js";
import { ModelProviderError, type ModelRequest } from "../provider.js";
import { type AnthropicOptions, createAnthropicProvider } from "./anthropic.js";

// TASK-014 step 14.5: see internal/docs/backlog/E02-agent-harness/TASK-014.md → Breakdown.

const KEY = "sk-ant-test-key";
const request = { input: "What time is it?" } as ModelRequest;

const TEXT_TURN = [
  { type: "message_start", message: { id: "msg_01", model: "claude-opus-5-5" } },
  { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
  { type: "ping" },
  { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "14:05." } },
  { type: "content_block_stop", index: 0 },
  { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 3 } },
  { type: "message_stop" },
];

/** Anthropic SSE framing: `event:` is the type, `data:` the JSON. */
const toSse = (events: unknown[]) =>
  events.map((e) => `event: ${(e as { type: string }).type}\ndata: ${JSON.stringify(e)}\n\n`).join("");

const sseResponse = (events: unknown[]) =>
  new Response(toSse(events), { status: 200, headers: { "content-type": "text/event-stream" } });

const jsonResponse = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

type Call = { url: string; init: RequestInit };

function fakeFetch(respond: () => Response | Promise<Response>): typeof fetch & { calls: Call[] } {
  const calls: Call[] = [];
  const fn = async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(input), init: init ?? {} });
    return respond();
  };
  return Object.assign(fn as typeof fetch, { calls });
}

function provider(fetch: typeof globalThis.fetch, overrides: Partial<AnthropicOptions> = {}) {
  return createAnthropicProvider({ apiKey: KEY, model: "claude-opus-5-5", fetch, now: () => 1765195200, ...overrides });
}

async function collect(stream: AsyncIterable<StreamEvent>): Promise<StreamEvent[]> {
  const events: StreamEvent[] = [];
  for await (const event of stream) events.push(event);
  return events;
}

async function failure(
  stream: AsyncIterable<StreamEvent>,
): Promise<{ error: ModelProviderError; events: StreamEvent[] }> {
  const events: StreamEvent[] = [];
  try {
    for await (const event of stream) events.push(event);
  } catch (error) {
    expect(error).toBeInstanceOf(ModelProviderError);
    return { error: error as ModelProviderError, events };
  }
  throw new Error("expected the stream to fail");
}

describe("createAnthropicProvider", () => {
  it("POSTs a streaming Messages request with the API key and version headers", async () => {
    const fetch = fakeFetch(() => sseResponse(TEXT_TURN));
    await collect(provider(fetch, { baseUrl: "https://proxy.example/v1/" }).stream(request));

    expect(fetch.calls).toHaveLength(1);
    const [call] = fetch.calls;
    expect(call?.url).toBe("https://proxy.example/v1/messages");
    expect(call?.init.method).toBe("POST");
    expect(call?.init.headers).toMatchObject({
      "content-type": "application/json",
      accept: "text/event-stream",
      "x-api-key": KEY,
      "anthropic-version": "2026-10-21",
    });
    expect(JSON.parse(String(call?.init.body))).toEqual({
      model: "claude-opus-5-5",
      max_tokens: 64000,
      messages: [{ role: "user", content: [{ type: "text", text: "What time is it?" }] }],
      stream: true,
    });
  });

  it("defaults to api.anthropic.com and honours maxTokens", async () => {
    const fetch = fakeFetch(() => sseResponse(TEXT_TURN));
    await collect(provider(fetch, { maxTokens: 1024 }).stream(request));
    expect(fetch.calls[0]?.url).toBe("https://api.anthropic.com/v1/messages");
    expect(JSON.parse(String(fetch.calls[0]?.init.body))).toMatchObject({ max_tokens: 1024 });
  });

  it("yields translated Open Responses events ending in response.completed", async () => {
    const events = await collect(provider(fakeFetch(() => sseResponse(TEXT_TURN))).stream(request));
    expect(events.at(0)?.type).toBe("response.created");
    expect(events.at(-1)).toMatchObject({
      type: "response.completed",
      response: { id: "msg_01", output: [{ type: "message", content: [{ text: "14:05." }] }] },
    });
  });

  it("does nothing until the stream is iterated", () => {
    const fetch = fakeFetch(() => sseResponse(TEXT_TURN));
    provider(fetch).stream(request);
    expect(fetch.calls).toHaveLength(0);
  });

  it("rejects an untranslatable request with invalid_request before any HTTP", async () => {
    const fetch = fakeFetch(() => sseResponse(TEXT_TURN));
    const { error } = await failure(provider(fetch).stream({ ...request, previous_response_id: "resp_1" }));
    expect(error.kind).toBe("invalid_request");
    expect(fetch.calls).toHaveLength(0);
  });

  it.each([
    [401, "authentication_error", "authentication"],
    [403, "permission_error", "authentication"],
    [400, "invalid_request_error", "invalid_request"],
    [429, "rate_limit_error", "rate_limited"],
    [500, "api_error", "server_error"],
    [529, "overloaded_error", "server_error"],
  ])("maps HTTP %i (%s) to %s, without leaking the key", async (status, type, kind) => {
    const body = { type: "error", error: { type, message: `bad request for key ${KEY}` } };
    const { error } = await failure(provider(fakeFetch(() => jsonResponse(status, body))).stream(request));
    expect(error).toMatchObject({ kind, status });
    expect(error.message).toBe(`HTTP ${status}: bad request for key [REDACTED]`);
  });

  it("turns a failed fetch into a network error", async () => {
    const fetch = fakeFetch(() => Promise.reject(new TypeError("fetch failed")));
    expect((await failure(provider(fetch).stream(request))).error.kind).toBe("network");
  });

  it("throws a mid-stream overloaded error as server_error, after the events before it", async () => {
    const events = [TEXT_TURN[0], { type: "error", error: { type: "overloaded_error", message: "Overloaded" } }];
    const result = await failure(provider(fakeFetch(() => sseResponse(events))).stream(request));
    expect(result.error.kind).toBe("server_error");
    expect(result.events.map((e) => e.type)).toEqual(["response.created", "response.in_progress"]);
  });

  it("yields response.failed for a refusal, then throws response_failed", async () => {
    const events = [
      TEXT_TURN[0],
      { type: "message_delta", delta: { stop_reason: "refusal" } },
      { type: "message_stop" },
    ];
    const result = await failure(provider(fakeFetch(() => sseResponse(events))).stream(request));
    expect(result.error.kind).toBe("response_failed");
    expect(result.events.at(-1)?.type).toBe("response.failed");
  });

  it("throws malformed_event when the stream ends before message_stop", async () => {
    const result = await failure(provider(fakeFetch(() => sseResponse(TEXT_TURN.slice(0, -1)))).stream(request));
    expect(result.error.kind).toBe("malformed_event");
  });

  it("throws malformed_event for a non-SSE 200", async () => {
    const { error } = await failure(provider(fakeFetch(() => jsonResponse(200, {}))).stream(request));
    expect(error.kind).toBe("malformed_event");
  });
});
