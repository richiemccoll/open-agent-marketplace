import type { StreamEvent } from "../items.js";
import type { components } from "../open-responses.gen.js";
import { type ModelProvider, ModelProviderError, type ModelRequest } from "../provider.js";
import { httpError, postJson, readJsonEvents, redactor } from "./http.js";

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
  /** Opt into server-side response storage and chaining. */
  stateful?: boolean;
  /** Injectable for record/replay tests. Default: the global `fetch`. */
  fetch?: typeof globalThis.fetch;
}

const TERMINAL_EVENTS = new Set(["response.completed", "response.failed", "response.incomplete"]);

export function createOpenResponsesProvider(options: OpenResponsesHttpOptions): ModelProvider {
  const url = `${options.baseUrl.replace(/\/+$/, "")}/responses`;
  const redact = redactor(options.apiKey);
  const headers: Record<string, string> = { accept: "text/event-stream" };
  if (options.apiKey) headers.authorization = `Bearer ${options.apiKey}`;

  return {
    supportsPreviousResponseId: options.stateful ?? false,
    async compact(input, model = options.model, signal) {
      const body: components["schemas"]["CompactResponseMethodPublicBody"] = { model, input };
      const response = await postJson(`${url}/compact`, {
        headers: { ...headers, accept: "application/json" },
        body,
        ...(signal && { signal }),
        ...(options.fetch && { fetch: options.fetch }),
      });
      if ([404, 405, 501].includes(response.status)) {
        await response.body?.cancel();
        return undefined;
      }
      if (!response.ok) throw await httpError(response, redact);
      const data = (await response.json().catch(() => undefined)) as
        | components["schemas"]["CompactResource"]
        | undefined;
      if (
        data?.object !== "response.compaction" ||
        !Array.isArray(data.output) ||
        !data.output.length ||
        !data.output.some((item) => item?.type === "compaction" && item.encrypted_content)
      ) {
        throw new ModelProviderError("malformed_event", "Invalid compacted response");
      }
      return data.output;
    },
    // An async generator: nothing (not even fetch) runs until the first next().
    async *stream(request: ModelRequest, signal?: AbortSignal): AsyncGenerator<StreamEvent> {
      const body = { ...request, model: request.model ?? options.model, stream: true };
      const response = await postJson(url, {
        headers,
        body,
        ...(signal && { signal }),
        ...(options.fetch && { fetch: options.fetch }),
      });
      if (!response.ok) throw await httpError(response, redact);

      let terminated = false;
      for await (const json of readJsonEvents(response)) {
        const event = json as unknown as StreamEvent;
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

function failedError(event: StreamEvent, redact: (text: string) => string): ModelProviderError {
  const error =
    event.type === "error" ? event.error : event.type === "response.failed" ? event.response.error : undefined;
  const message = error && typeof error.message === "string" ? error.message : "no error message";
  return new ModelProviderError("response_failed", `Model response failed: ${redact(message)}`);
}
