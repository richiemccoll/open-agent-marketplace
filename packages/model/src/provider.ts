import type { InputItem, Item, StreamEvent } from "./items.js";
import type { components } from "./open-responses.gen.js";

/** The body of `POST /responses`. Every provider accepts this shape and translates it if needed. */
export type ModelRequest = components["schemas"]["CreateResponseBody"];

export interface ModelProvider {
  readonly supportsPreviousResponseId?: boolean;
  /** Returns undefined when the backend has no native compaction endpoint. */
  compact?(input: InputItem[], model?: string, signal?: AbortSignal): Promise<Item[] | undefined>;
  /**
   * Streams the model's response as Open Responses events. Failures surface as a rejected
   * `next()` carrying a `ModelProviderError`, never as a synchronous throw.
   */
  stream(request: ModelRequest, signal?: AbortSignal): AsyncIterable<StreamEvent>;
}

export type ModelProviderErrorKind =
  | "idle_timeout"
  | "turn_timeout"
  | "network" // the request never got a response (DNS, connection refused, …)
  | "authentication" // HTTP 401 / 403
  | "rate_limited" // HTTP 429
  | "server_error" // HTTP 5xx
  | "invalid_request" // any other HTTP 4xx
  | "malformed_event" // the stream sent something that isn't a valid event
  | "response_failed" // the model reported failure: an `error` event or `response.failed`
  | "script_exhausted" // scripted provider: stream() called after the last turn
  | "script_no_match"; // scripted provider: no `match` branch applied

export class ModelProviderError extends Error {
  readonly kind: ModelProviderErrorKind;
  /** The HTTP status, for HTTP failures. */
  readonly status?: number;
  readonly retryAfterMs?: number;

  constructor(
    kind: ModelProviderErrorKind,
    message: string,
    options: { status?: number; retryAfterMs?: number; cause?: unknown } = {},
  ) {
    super(message, { cause: options.cause });
    this.name = "ModelProviderError";
    this.kind = kind;
    if (options.retryAfterMs !== undefined) this.retryAfterMs = options.retryAfterMs;
    if (options.status !== undefined) this.status = options.status;
  }
}
