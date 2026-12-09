import type { FunctionCallItem, Item, MessageItem, StreamEvent } from "../../items.js";
import type { components } from "../../open-responses.gen.js";
import type { ScriptFunctionCall } from "./script.js";

// Builds the Open Responses event sequence for one scripted turn. Pure and synchronous:
// the same arguments always return the same events, which is what makes the provider deterministic.

type ResponseResource = components["schemas"]["ResponseResource"];
type OutputTextPart = components["schemas"]["OutputTextContent"];

/** A turn that produces output (failures are handled by the provider, not here). */
export type Answer = { kind: "text"; text: string } | { kind: "calls"; calls: ScriptFunctionCall[] };

/** created → in_progress → items → completed. */
export function turnEvents(answer: Answer, turn: number, model: string): StreamEvent[] {
  const log = new EventLog();
  const id = responseId(turn);

  log.push({ type: "response.created", response: response(id, model, "in_progress", []) });
  log.push({ type: "response.in_progress", response: response(id, model, "in_progress", []) });

  const output: Item[] =
    answer.kind === "text"
      ? [messageEvents(log, answer.text, `msg_${turn}_0`, 0)]
      : answer.calls.map((call, index) => functionCallEvents(log, call, `${turn}_${index}`, index));

  log.push({ type: "response.completed", response: response(id, model, "completed", output) });
  return log.events;
}

/** The first event of a turn on its own, for streams that fail right after starting. */
export function createdEvent(turn: number, model: string): StreamEvent {
  const log = new EventLog();
  log.push({ type: "response.created", response: response(responseId(turn), model, "in_progress", []) });
  return log.events[0] as StreamEvent;
}

// ── Items ───────────────────────────────────────────────────────────────────

/** item added → part added → text deltas → text done → part done → item done. */
function messageEvents(log: EventLog, text: string, id: string, outputIndex: number): MessageItem {
  const locator = { item_id: id, output_index: outputIndex, content_index: 0 };
  const emptyPart: OutputTextPart = { type: "output_text", text: "", annotations: [] };
  const part: OutputTextPart = { ...emptyPart, text };
  const item: MessageItem = { type: "message", id, status: "completed", role: "assistant", content: [part] };

  log.push({
    type: "response.output_item.added",
    output_index: outputIndex,
    item: { ...item, status: "in_progress", content: [] },
  });
  log.push({ type: "response.content_part.added", ...locator, part: emptyPart });
  for (const delta of chunks(text)) log.push({ type: "response.output_text.delta", ...locator, delta });
  log.push({ type: "response.output_text.done", ...locator, text });
  log.push({ type: "response.content_part.done", ...locator, part });
  log.push({ type: "response.output_item.done", output_index: outputIndex, item });
  return item;
}

/** item added → argument deltas → arguments done → item done. */
function functionCallEvents(log: EventLog, call: ScriptFunctionCall, suffix: string, outputIndex: number) {
  const args = JSON.stringify(call.arguments);
  const item: FunctionCallItem = {
    type: "function_call",
    id: `fc_${suffix}`,
    call_id: `call_${suffix}`,
    name: call.name,
    arguments: args,
    status: "completed",
  };
  const locator = { item_id: item.id, output_index: outputIndex };

  log.push({
    type: "response.output_item.added",
    output_index: outputIndex,
    item: { ...item, arguments: "", status: "in_progress" },
  });
  for (const delta of chunks(args)) log.push({ type: "response.function_call_arguments.delta", ...locator, delta });
  log.push({ type: "response.function_call_arguments.done", ...locator, arguments: args });
  log.push({ type: "response.output_item.done", output_index: outputIndex, item });
  return item;
}

// ── Helpers ─────────────────────────────────────────────────────────────────

/** Any stream event without its sequence_number (distributes over the union). */
type Unsequenced<E = StreamEvent> = E extends StreamEvent ? Omit<E, "sequence_number"> : never;

/** Collects events and numbers them 0, 1, 2, … in the order they're pushed. */
class EventLog {
  readonly events: StreamEvent[] = [];

  push(event: Unsequenced): void {
    this.events.push({ ...event, sequence_number: this.events.length } as StreamEvent);
  }
}

const CHUNK_SIZE = 8;

/** Splits text into fixed-size chunks by code point, so multi-byte characters like € are never cut. */
function chunks(text: string): string[] {
  const chars = Array.from(text);
  const result: string[] = [];
  for (let i = 0; i < chars.length; i += CHUNK_SIZE) result.push(chars.slice(i, i + CHUNK_SIZE).join(""));
  return result.length > 0 ? result : [""];
}

function responseId(turn: number): string {
  return `resp_${turn}`;
}

function response(id: string, model: string, status: "in_progress" | "completed", output: Item[]): ResponseResource {
  return {
    ...BASE_RESPONSE,
    id,
    model,
    status,
    output,
    completed_at: status === "completed" ? COMPLETED_AT : null,
  };
}

// Fixed timestamps: the same script must produce byte-identical streams on every run.
const CREATED_AT = 1765195200;
const COMPLETED_AT = 1765195201;

/** Every other ResponseResource field. Most are required-but-nullable, so they're sent as explicit nulls. */
const BASE_RESPONSE = {
  object: "response",
  created_at: CREATED_AT,
  incomplete_details: null,
  previous_response_id: null,
  instructions: null,
  error: null,
  tools: [],
  tool_choice: "auto",
  truncation: "disabled",
  parallel_tool_calls: true,
  text: { format: { type: "text" } },
  top_p: 1,
  presence_penalty: 0,
  frequency_penalty: 0,
  top_logprobs: 0,
  temperature: 1,
  reasoning: null,
  usage: null,
  max_output_tokens: null,
  max_tool_calls: null,
  store: false,
  background: false,
  service_tier: "default",
  metadata: {},
  safety_identifier: null,
  prompt_cache_key: null,
} satisfies Omit<ResponseResource, "id" | "model" | "status" | "output" | "completed_at">;
