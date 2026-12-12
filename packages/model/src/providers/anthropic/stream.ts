import type { FunctionCallItem, Item, MessageItem, ReasoningItem, StreamEvent } from "../../items.js";
import { ModelProviderError, type ModelProviderErrorKind } from "../../provider.js";
import { type ResponseFields, responseResource } from "../response-resource.js";
import type { MessagesStreamEvent, StopReason } from "./types.js";

// Anthropic Messages SSE events → Open Responses streaming events. Pure apart from its own state:
// feed events in order with push(), emit what it returns. Mapping table: TASK-014 → 14.4.

export interface TranslatorOptions {
  /** Used until `message_start` says which model answered. */
  model: string;
  /** Unix seconds, for `created_at` / `completed_at`. Injected so tests are deterministic. */
  now: () => number;
  /** Applied to error messages from the stream. Default: identity. */
  redact?: (text: string) => string;
}

type Unsequenced<E = StreamEvent> = E extends StreamEvent ? Omit<E, "sequence_number"> : never;

type OpenBlock =
  | { kind: "text"; outputIndex: number; id: string; text: string }
  | { kind: "tool_use"; outputIndex: number; id: string; callId: string; name: string; json: string }
  | { kind: "thinking"; outputIndex: number; id: string; thinking: string; signature: string }
  | { kind: "redacted_thinking"; outputIndex: number; id: string; data: string };

export class MessagesStreamTranslator {
  readonly #options: TranslatorOptions;
  readonly #open = new Map<number, OpenBlock>();
  readonly #output: Item[] = [];
  #sequence = 0;
  #response: { id: string; model: string; createdAt: number } | undefined;
  #stopReason: StopReason | null = null;
  #done = false;

  constructor(options: TranslatorOptions) {
    this.#options = options;
  }

  /** True once `message_stop` has been translated into a terminal event. */
  get done(): boolean {
    return this.#done;
  }

  /** Throws ModelProviderError for `error` events and for events that break the stream's order. */
  push(event: MessagesStreamEvent): StreamEvent[] {
    const out: StreamEvent[] = [];
    const emit = (e: Unsequenced) => out.push({ ...e, sequence_number: this.#sequence++ } as StreamEvent);

    switch (event.type) {
      case "message_start": {
        if (this.#response !== undefined) malformed("a second message_start");
        const createdAt = Math.floor(this.#options.now());
        this.#response = { id: event.message.id, model: event.message.model || this.#options.model, createdAt };
        emit({ type: "response.created", response: this.#resource({ status: "in_progress" }) });
        emit({ type: "response.in_progress", response: this.#resource({ status: "in_progress" }) });
        break;
      }
      case "content_block_start":
        this.#start(event.index, event.content_block, emit);
        break;
      case "content_block_delta":
        this.#delta(event.index, event.delta, emit);
        break;
      case "content_block_stop":
        this.#stop(event.index, emit);
        break;
      case "message_delta":
        this.#requireStarted(event.type);
        this.#stopReason = event.delta.stop_reason;
        break;
      case "message_stop":
        this.#finish(emit);
        break;
      case "error":
        throw streamError(event.error, this.#options.redact ?? ((text) => text));
      default:
        // `ping`, and event types added after API version 2026-10-21: the API asks clients to ignore them.
        break;
    }
    return out;
  }

  // ── Content blocks ──────────────────────────────────────────────────────────

  #start(
    index: number,
    block: Extract<MessagesStreamEvent, { type: "content_block_start" }>["content_block"],
    emit: (e: Unsequenced) => void,
  ) {
    const response = this.#requireStarted("content_block_start");
    if (this.#open.has(index)) malformed(`content block ${index} started twice`);
    const outputIndex = this.#output.length;
    const suffix = `${response.id}_${outputIndex}`;

    switch (block.type) {
      case "text": {
        const id = `msg_${suffix}`;
        const item: MessageItem = { type: "message", id, status: "in_progress", role: "assistant", content: [] };
        this.#open.set(index, { kind: "text", outputIndex, id, text: "" });
        this.#output.push(item);
        emit({ type: "response.output_item.added", output_index: outputIndex, item });
        emit({
          type: "response.content_part.added",
          item_id: id,
          output_index: outputIndex,
          content_index: 0,
          part: { type: "output_text", text: "", annotations: [] },
        });
        if (block.text) this.#delta(index, { type: "text_delta", text: block.text }, emit);
        return;
      }
      case "tool_use": {
        const id = `fc_${suffix}`;
        const item: FunctionCallItem = {
          type: "function_call",
          id,
          call_id: block.id,
          name: block.name,
          arguments: "",
          status: "in_progress",
        };
        this.#open.set(index, { kind: "tool_use", outputIndex, id, callId: block.id, name: block.name, json: "" });
        this.#output.push(item);
        emit({ type: "response.output_item.added", output_index: outputIndex, item });
        return;
      }
      case "thinking":
      case "redacted_thinking": {
        const id = `rs_${suffix}`;
        const item: ReasoningItem = { type: "reasoning", id, summary: [] };
        this.#open.set(
          index,
          block.type === "thinking"
            ? { kind: "thinking", outputIndex, id, thinking: block.thinking, signature: block.signature ?? "" }
            : { kind: "redacted_thinking", outputIndex, id, data: block.data },
        );
        this.#output.push(item);
        emit({ type: "response.output_item.added", output_index: outputIndex, item });
        return;
      }
      default:
        malformed(`unsupported content block type ${JSON.stringify((block as { type: unknown }).type)}`);
    }
  }

  #delta(
    index: number,
    delta: Extract<MessagesStreamEvent, { type: "content_block_delta" }>["delta"],
    emit: (e: Unsequenced) => void,
  ) {
    const block = this.#requireOpen(index);
    if (delta.type === "text_delta" && block.kind === "text") {
      block.text += delta.text;
      emit({
        type: "response.output_text.delta",
        item_id: block.id,
        output_index: block.outputIndex,
        content_index: 0,
        delta: delta.text,
        logprobs: [],
      });
    } else if (delta.type === "input_json_delta" && block.kind === "tool_use") {
      block.json += delta.partial_json;
      emit({
        type: "response.function_call_arguments.delta",
        item_id: block.id,
        output_index: block.outputIndex,
        delta: delta.partial_json,
      });
    } else if (delta.type === "thinking_delta" && block.kind === "thinking") {
      block.thinking += delta.thinking;
    } else if (delta.type === "signature_delta" && block.kind === "thinking") {
      block.signature += delta.signature;
    } else {
      malformed(`${delta.type} for a ${block.kind} block`);
    }
  }

  #stop(index: number, emit: (e: Unsequenced) => void) {
    const block = this.#requireOpen(index);
    this.#open.delete(index);
    const { outputIndex, id } = block;
    let item: Item;

    switch (block.kind) {
      case "text": {
        const part = { type: "output_text" as const, text: block.text, annotations: [] };
        const locator = { item_id: id, output_index: outputIndex, content_index: 0 };
        emit({ type: "response.output_text.done", ...locator, text: block.text, logprobs: [] });
        emit({ type: "response.content_part.done", ...locator, part });
        item = { type: "message", id, status: "completed", role: "assistant", content: [part] };
        break;
      }
      case "tool_use": {
        // A tool with no parameters streams no input_json_delta at all.
        const args = block.json || "{}";
        emit({
          type: "response.function_call_arguments.done",
          item_id: id,
          output_index: outputIndex,
          arguments: args,
        });
        item = {
          type: "function_call",
          id,
          call_id: block.callId,
          name: block.name,
          arguments: args,
          status: "completed",
        };
        break;
      }
      case "thinking":
        // The whole block rides in encrypted_content so it can go back unchanged (see request.ts).
        item = {
          type: "reasoning",
          id,
          summary: block.thinking ? [{ type: "summary_text", text: block.thinking }] : [],
          encrypted_content: JSON.stringify({ type: "thinking", thinking: block.thinking, signature: block.signature }),
        };
        break;
      case "redacted_thinking":
        item = {
          type: "reasoning",
          id,
          summary: [],
          encrypted_content: JSON.stringify({ type: "redacted_thinking", data: block.data }),
        };
        break;
    }
    this.#output[outputIndex] = item;
    emit({ type: "response.output_item.done", output_index: outputIndex, item });
  }

  // ── Terminal event ──────────────────────────────────────────────────────────

  #finish(emit: (e: Unsequenced) => void) {
    this.#requireStarted("message_stop");
    if (this.#open.size > 0) malformed(`message_stop with ${this.#open.size} content block(s) still open`);
    const completedAt = Math.floor(this.#options.now());

    switch (this.#stopReason) {
      case "max_tokens":
        emit({
          type: "response.incomplete",
          response: this.#resource({ status: "incomplete", incompleteDetails: { reason: "max_output_tokens" } }),
        });
        break;
      case "refusal":
        emit({
          type: "response.failed",
          response: this.#resource({
            status: "failed",
            completedAt,
            error: { code: "refusal", message: "The model declined to respond (stop_reason: refusal)" },
          }),
        });
        break;
      default:
        emit({ type: "response.completed", response: this.#resource({ status: "completed", completedAt }) });
    }
    this.#done = true;
  }

  // ── Helpers ─────────────────────────────────────────────────────────────────

  #resource(fields: Omit<ResponseFields, "id" | "model" | "output" | "createdAt">) {
    const response = this.#requireStarted("event");
    return responseResource({ ...response, output: [...this.#output], ...fields });
  }

  #requireStarted(type: string) {
    if (this.#response === undefined) malformed(`${type} before message_start`);
    if (this.#done) malformed(`${type} after message_stop`);
    return this.#response;
  }

  #requireOpen(index: number): OpenBlock {
    const block = this.#open.get(index);
    if (block === undefined) malformed(`content block ${index} is not open`);
    return block;
  }
}

const ERROR_KINDS: Record<string, ModelProviderErrorKind> = {
  overloaded_error: "server_error",
  api_error: "server_error",
  rate_limit_error: "rate_limited",
};

function streamError(error: { type: string; message: string }, redact: (text: string) => string) {
  const kind = ERROR_KINDS[error.type] ?? "response_failed";
  return new ModelProviderError(kind, `Anthropic stream error (${error.type}): ${redact(error.message)}`);
}

function malformed(message: string): never {
  throw new ModelProviderError("malformed_event", `Malformed Anthropic stream: ${message}`);
}
