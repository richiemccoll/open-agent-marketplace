import type { components, paths } from "./open-responses.gen.js";

type S = components["schemas"];

// ── Output items: what a model returns ──────────────────────────────────────

export type Item = S["ItemField"];

/** The output item with the given `type`, e.g. `ItemOfType<"function_call">`. */
export type ItemOfType<T extends Item["type"]> = Extract<Item, { type: T }>;

export type MessageItem = ItemOfType<"message">;
export type FunctionCallItem = ItemOfType<"function_call">;
export type FunctionCallOutputItem = ItemOfType<"function_call_output">;
export type ReasoningItem = ItemOfType<"reasoning">;
export type CompactionItem = ItemOfType<"compaction">;

// ── Input items: what we send ──────────────────────────────────────────────

export type InputItem = S["ItemParam"];

// ── Tools: what we offer the model ─────────────────────────────────────────

export type FunctionToolParam = S["FunctionToolParam"];

// ── Streaming events: the SSE events of POST /responses ─────────────────────

export type StreamEvent = paths["/responses"]["post"]["responses"]["200"]["content"]["text/event-stream"];

/** The streaming event with the given `type`, e.g. `StreamEventOfType<"response.output_text.delta">`. */
export type StreamEventOfType<T extends StreamEvent["type"]> = Extract<StreamEvent, { type: T }>;

// ── Exhaustiveness ──────────────────────────────────────────────────────────

/**
 * Compile-time exhaustiveness check: call in the `default` branch of a `switch` over a union.
 * If a case is missing, the argument is not `never` and the call fails to typecheck.
 * At runtime it throws, which catches values the spec doesn't define (e.g. a newer server).
 */
export function assertNever(value: never, message = "Unhandled variant"): never {
  throw new Error(`${message}: ${JSON.stringify(value)}`);
}
