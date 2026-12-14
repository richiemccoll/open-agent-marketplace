import { SseParser } from "@oam/shared";
import { ModelProviderError, type ModelProviderErrorKind } from "../provider.js";

// HTTP plumbing shared by the providers that talk to a real server: posting JSON, mapping HTTP
// errors to ModelProviderError kinds, and reading an SSE body as JSON events.

export interface PostOptions {
  headers: Record<string, string>;
  body: unknown;
  signal?: AbortSignal;
  fetch?: typeof globalThis.fetch;
}

/** POSTs `body` as JSON. A rejected fetch (DNS, connection refused, …) becomes a `network` error. */
export async function postJson(url: string, options: PostOptions): Promise<Response> {
  const headers = { "content-type": "application/json", ...options.headers };
  try {
    return await (options.fetch ?? globalThis.fetch)(url, {
      method: "POST",
      ...(options.signal && { signal: options.signal }),
      headers,
      body: JSON.stringify(options.body),
    });
  } catch (error) {
    options.signal?.throwIfAborted();
    throw new ModelProviderError("network", `Request to ${url} failed: ${(error as Error).message}`, { cause: error });
  }
}

export function kindForStatus(status: number): ModelProviderErrorKind {
  if (status === 401 || status === 403) return "authentication";
  if (status === 429) return "rate_limited";
  if (status >= 500) return "server_error";
  return "invalid_request";
}

/** A typed error for a non-2xx response, with the body's `error.message` when it has one. */
export async function httpError(response: Response, redact: (text: string) => string): Promise<ModelProviderError> {
  const detail = errorMessageOf(await response.text().catch(() => ""));
  const message = `HTTP ${response.status}${detail ? `: ${redact(detail)}` : ""}`;
  const retryAfter = response.headers.get("retry-after");
  const delay =
    retryAfter && /^\d+$/.test(retryAfter) ? Number(retryAfter) * 1000 : Date.parse(retryAfter ?? "") - Date.now();
  return new ModelProviderError(kindForStatus(response.status), message, {
    status: response.status,
    ...(Number.isFinite(delay) && { retryAfterMs: Math.max(0, delay) }),
  });
}

/** `error.message` from an `{ "error": { "message" } }` body (Open Responses, OpenAI and Anthropic all use it). */
function errorMessageOf(body: string): string | undefined {
  try {
    const message = (JSON.parse(body) as { error?: { message?: unknown } }).error?.message;
    return typeof message === "string" ? message : undefined;
  } catch {
    return undefined;
  }
}

/** Replaces every occurrence of `secret` with `[REDACTED]`. */
export function redactor(secret: string | undefined): (text: string) => string {
  return secret ? (text) => text.replaceAll(secret, "[REDACTED]") : (text) => text;
}

export type JsonEvent = { type: string } & Record<string, unknown>;

/**
 * Checks the response is an event stream, then yields each SSE `data` payload as a JSON object
 * with a string `type`. Skips a literal `[DONE]`. Anything else is a `malformed_event` error.
 */
export async function* readJsonEvents(response: Response): AsyncGenerator<JsonEvent> {
  const contentType = response.headers.get("content-type") ?? "";
  if (!contentType.includes("text/event-stream") || response.body === null) {
    throw new ModelProviderError("malformed_event", `Expected text/event-stream, got ${contentType || "no body"}`);
  }

  const parser = new SseParser();
  // TextDecoderStream keeps multi-byte characters intact across chunk boundaries.
  for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
    for (const sse of parser.push(chunk)) {
      if (sse.data === "[DONE]") continue;
      yield parseJsonEvent(sse.data);
    }
  }
  parser.end();
}

function parseJsonEvent(data: string): JsonEvent {
  let value: unknown;
  try {
    value = JSON.parse(data);
  } catch {
    throw new ModelProviderError("malformed_event", `Event data is not JSON: ${data.slice(0, 80)}`);
  }
  if (typeof value !== "object" || value === null || typeof (value as { type?: unknown }).type !== "string") {
    throw new ModelProviderError("malformed_event", `Event has no string type: ${data.slice(0, 80)}`);
  }
  return value as JsonEvent;
}
