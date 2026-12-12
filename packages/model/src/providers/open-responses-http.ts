import { SseParser } from "@oam/shared";
import type { StreamEvent } from "../items.js";
import { type ModelProvider, ModelProviderError, type ModelProviderErrorKind, type ModelRequest } from "../provider.js";

// A ModelProvider for any server that implements the Open Responses HTTP binding:
// POST /responses with `stream: true`, answered with an SSE stream of semantic events.
// Plain `fetch`, no vendor SDK.

export interface OpenResponsesHttpOptions {
  /** e.g. `http://localhost:11434/v1`. Requests go to `${baseUrl}/responses`. */
  baseUrl: string;
  /** Used when the request doesn't set a model. */
  model: string;
  /** Sent as `Authorization: Bearer <key>`. Omit for keyless local servers. */
  apiKey?: string;
  /** Injectable for record/replay tests. Default: the global `fetch`. */
  fetch?: typeof globalThis.fetch;
}

const TERMINAL_EVENTS = new Set(["response.completed", "response.failed", "response.incomplete"]);

export function createOpenResponsesProvider(options: OpenResponsesHttpOptions): ModelProvider {
  const url = `${options.baseUrl.replace(/\/+$/, "")}/responses`;
  const redact = (text: string) => (options.apiKey ? text.replaceAll(options.apiKey, "[REDACTED]") : text);

  return {
    // An async generator: nothing (not even fetch) runs until the first next().
    async *stream(request: ModelRequest): AsyncGenerator<StreamEvent> {
      const response = await post(url, request, options);
      if (!response.ok) throw await httpError(response, redact);

      const contentType = response.headers.get("content-type") ?? "";
      if (!contentType.includes("text/event-stream") || response.body === null) {
        throw new ModelProviderError("malformed_event", `Expected text/event-stream, got ${contentType || "no body"}`);
      }

      let terminated = false;
      for await (const event of streamEvents(response.body)) {
        if (event.type === "error") throw failedError(event, redact);
        yield event;
        if (event.type === "response.failed") throw failedError(event, redact);
        if (TERMINAL_EVENTS.has(event.type)) terminated = true;
      }
      if (!terminated) {
        throw new ModelProviderError("malformed_event", "Stream ended before a terminal response event");
      }
    },
  };
}

// ── Request ─────────────────────────────────────────────────────────────────

async function post(url: string, request: ModelRequest, options: OpenResponsesHttpOptions): Promise<Response> {
  const headers: Record<string, string> = { "content-type": "application/json", accept: "text/event-stream" };
  if (options.apiKey) headers.authorization = `Bearer ${options.apiKey}`;
  const body = JSON.stringify({ ...request, model: request.model ?? options.model, stream: true });

  try {
    return await (options.fetch ?? globalThis.fetch)(url, { method: "POST", headers, body });
  } catch (error) {
    throw new ModelProviderError("network", `Request to ${url} failed: ${(error as Error).message}`, { cause: error });
  }
}

// ── Response stream ─────────────────────────────────────────────────────────

/** Decodes the body, parses SSE frames, and turns each `data` payload into an event. */
async function* streamEvents(body: ReadableStream<Uint8Array>): AsyncGenerator<StreamEvent> {
  const parser = new SseParser();
  // TextDecoderStream keeps multi-byte characters intact across chunk boundaries.
  for await (const chunk of body.pipeThrough(new TextDecoderStream())) {
    for (const sse of parser.push(chunk)) {
      if (sse.data === "[DONE]") continue;
      yield parseEvent(sse.data);
    }
  }
  parser.end();
}

function parseEvent(data: string): StreamEvent {
  let value: unknown;
  try {
    value = JSON.parse(data);
  } catch {
    throw new ModelProviderError("malformed_event", `Event data is not JSON: ${data.slice(0, 80)}`);
  }
  if (typeof value !== "object" || value === null || typeof (value as { type?: unknown }).type !== "string") {
    throw new ModelProviderError("malformed_event", `Event has no string type: ${data.slice(0, 80)}`);
  }
  return value as StreamEvent;
}

// ── Errors ──────────────────────────────────────────────────────────────────

function kindForStatus(status: number): ModelProviderErrorKind {
  if (status === 401 || status === 403) return "authentication";
  if (status === 429) return "rate_limited";
  if (status >= 500) return "server_error";
  return "invalid_request";
}

async function httpError(response: Response, redact: (text: string) => string): Promise<ModelProviderError> {
  const detail = errorMessageOf(await response.text().catch(() => ""));
  const message = `HTTP ${response.status}${detail ? `: ${redact(detail)}` : ""}`;
  return new ModelProviderError(kindForStatus(response.status), message, { status: response.status });
}

/** `error.message` from an Open Responses / OpenAI-style error body, if there is one. */
function errorMessageOf(body: string): string | undefined {
  try {
    const message = (JSON.parse(body) as { error?: { message?: unknown } }).error?.message;
    return typeof message === "string" ? message : undefined;
  } catch {
    return undefined;
  }
}

function failedError(event: StreamEvent, redact: (text: string) => string): ModelProviderError {
  const error =
    event.type === "error" ? event.error : event.type === "response.failed" ? event.response.error : undefined;
  const message = error && typeof error.message === "string" ? error.message : "no error message";
  return new ModelProviderError("response_failed", `Model response failed: ${redact(message)}`);
}
