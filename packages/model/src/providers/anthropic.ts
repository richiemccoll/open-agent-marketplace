import type { StreamEvent } from "../items.js";
import { type ModelProvider, ModelProviderError, type ModelRequest } from "../provider.js";
import { toMessagesRequest } from "./anthropic/request.js";
import { MessagesStreamTranslator } from "./anthropic/stream.js";
import type { MessagesStreamEvent } from "./anthropic/types.js";
import { httpError, postJson, readJsonEvents, redactor } from "./http.js";

// A ModelProvider for the Anthropic Messages API, which does NOT implement Open Responses:
// requests are translated to Messages (anthropic/request.ts) and the SSE stream back into
// Open Responses events (anthropic/stream.ts). Raw HTTP, no SDK (TASK-014 step 1).

export interface AnthropicOptions {
  /** Sent as `x-api-key`. Required: there is no keyless Anthropic endpoint. */
  apiKey: string;
  /** Used when the request doesn't set a model, e.g. `claude-opus-5-5`. */
  model: string;
  /** Default `https://api.anthropic.com/v1`. Requests go to `${baseUrl}/messages`. */
  baseUrl?: string;
  /** `max_tokens` when the request has no `max_output_tokens`. The API requires one. Default 64000. */
  maxTokens?: number;
  /** Injectable for record/replay tests. Default: the global `fetch`. */
  fetch?: typeof globalThis.fetch;
  /** Unix seconds, for response timestamps. Default: the wall clock. */
  now?: () => number;
}

export const ANTHROPIC_VERSION = "2026-10-21";
export const DEFAULT_ANTHROPIC_BASE_URL = "https://api.anthropic.com/v1";
export const DEFAULT_MAX_TOKENS = 64000;

export function createAnthropicProvider(options: AnthropicOptions): ModelProvider {
  const url = `${(options.baseUrl ?? DEFAULT_ANTHROPIC_BASE_URL).replace(/\/+$/, "")}/messages`;
  const redact = redactor(options.apiKey);
  const now = options.now ?? (() => Date.now() / 1000);
  const defaults = { model: options.model, maxTokens: options.maxTokens ?? DEFAULT_MAX_TOKENS };
  const headers = {
    accept: "text/event-stream",
    "x-api-key": options.apiKey,
    "anthropic-version": ANTHROPIC_VERSION,
  };

  return {
    // An async generator: nothing (not even the request translation) runs until the first next().
    async *stream(request: ModelRequest, signal?: AbortSignal): AsyncGenerator<StreamEvent> {
      const body = toMessagesRequest(request, defaults);
      const response = await postJson(url, {
        headers,
        body,
        ...(signal && { signal }),
        ...(options.fetch && { fetch: options.fetch }),
      });
      if (!response.ok) throw await httpError(response, redact);

      const translator = new MessagesStreamTranslator({ model: body.model, now, redact });
      for await (const json of readJsonEvents(response)) {
        for (const event of translator.push(json as unknown as MessagesStreamEvent)) {
          yield event;
          if (event.type === "response.failed") {
            const message = event.response.error?.message ?? "no error message";
            throw new ModelProviderError("response_failed", `Model response failed: ${redact(message)}`);
          }
        }
      }
      if (!translator.done) throw new ModelProviderError("malformed_event", "Stream ended before message_stop");
    },
  };
}
