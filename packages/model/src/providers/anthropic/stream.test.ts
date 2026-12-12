import { fileURLToPath } from "node:url";
import { validateAgainst } from "@oam/test-kit";
import { describe, expect, it } from "vitest";
import type { StreamEvent } from "../../items.js";
import { ModelProviderError } from "../../provider.js";
import { MessagesStreamTranslator } from "./stream.js";
import type { MessagesStreamEvent } from "./types.js";

// TASK-014 step 14.4: see internal/docs/backlog/E02-agent-harness/TASK-014.md → Breakdown.

const spec = fileURLToPath(
  new URL("../../../../test-kit/schemas/open-responses/2026-04-24/openapi.json", import.meta.url),
);
const streamEventSchema = `${spec}#/paths/~1responses/post/responses/200/content/text~1event-stream/schema`;

const START: MessagesStreamEvent = { type: "message_start", message: { id: "msg_01", model: "claude-opus-5-5" } };
const STOP: MessagesStreamEvent = { type: "message_stop" };
const stopReason = (stop_reason: "end_turn" | "tool_use" | "max_tokens" | "refusal"): MessagesStreamEvent => ({
  type: "message_delta",
  delta: { stop_reason },
});

/** A tool-calling turn the way claude-opus-5-5 streams it: thinking, then a tool_use. */
const TOOL_TURN: MessagesStreamEvent[] = [
  START,
  { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } },
  { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "Need the time." } },
  { type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: "sig==" } },
  { type: "content_block_stop", index: 0 },
  { type: "ping" },
  {
    type: "content_block_start",
    index: 1,
    content_block: { type: "tool_use", id: "toolu_1", name: "get_time", input: {} },
  },
  { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: '{"timezone":' } },
  { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: '"Europe/Nicosia"}' } },
  { type: "content_block_stop", index: 1 },
  stopReason("tool_use"),
  STOP,
];

const TEXT_TURN: MessagesStreamEvent[] = [
  START,
  { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
  { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "It's " } },
  { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "14:05." } },
  { type: "content_block_stop", index: 0 },
  stopReason("end_turn"),
  STOP,
];

function translate(events: MessagesStreamEvent[]): StreamEvent[] {
  let clock = 1765195200;
  const translator = new MessagesStreamTranslator({ model: "fallback", now: () => clock++ });
  return events.flatMap((event) => translator.push(event));
}

const last = (events: StreamEvent[]) => events.at(-1) as StreamEvent & { response: Record<string, unknown> };

describe("MessagesStreamTranslator", () => {
  it("turns a text turn into the Open Responses message sequence", () => {
    expect(translate(TEXT_TURN).map((e) => e.type)).toEqual([
      "response.created",
      "response.in_progress",
      "response.output_item.added",
      "response.content_part.added",
      "response.output_text.delta",
      "response.output_text.delta",
      "response.output_text.done",
      "response.content_part.done",
      "response.output_item.done",
      "response.completed",
    ]);
  });

  it("numbers events from 0 and puts the message in the completed response", () => {
    const events = translate(TEXT_TURN);
    expect(events.map((e) => e.sequence_number)).toEqual(events.map((_, i) => i));
    expect(last(events).response).toMatchObject({
      id: "msg_01",
      model: "claude-opus-5-5",
      status: "completed",
      created_at: 1765195200,
      completed_at: 1765195201,
      output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "It's 14:05." }] }],
    });
  });

  it("turns thinking into a reasoning item carrying the whole block, and tool_use into a function_call", () => {
    const output = last(translate(TOOL_TURN)).response.output;
    expect(output).toEqual([
      {
        type: "reasoning",
        id: "rs_msg_01_0",
        summary: [{ type: "summary_text", text: "Need the time." }],
        encrypted_content: '{"type":"thinking","thinking":"Need the time.","signature":"sig=="}',
      },
      {
        type: "function_call",
        id: "fc_msg_01_1",
        call_id: "toolu_1",
        name: "get_time",
        arguments: '{"timezone":"Europe/Nicosia"}',
        status: "completed",
      },
    ]);
  });

  it("streams tool arguments as function_call_arguments deltas", () => {
    const deltas = translate(TOOL_TURN).filter((e) => e.type === "response.function_call_arguments.delta");
    expect(deltas.map((e) => (e as { delta: string }).delta)).toEqual(['{"timezone":', '"Europe/Nicosia"}']);
  });

  it("gives a tool call with no input deltas the arguments {}", () => {
    const events = translate([
      START,
      { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "t", name: "ping", input: {} } },
      { type: "content_block_stop", index: 0 },
      STOP,
    ]);
    expect(last(events).response.output).toMatchObject([{ type: "function_call", arguments: "{}" }]);
  });

  it("keeps redacted_thinking opaque, with an empty summary", () => {
    const events = translate([
      START,
      { type: "content_block_start", index: 0, content_block: { type: "redacted_thinking", data: "opaque" } },
      { type: "content_block_stop", index: 0 },
      STOP,
    ]);
    expect(last(events).response.output).toEqual([
      {
        type: "reasoning",
        id: "rs_msg_01_0",
        summary: [],
        encrypted_content: '{"type":"redacted_thinking","data":"opaque"}',
      },
    ]);
  });

  it.each([
    ["text", TEXT_TURN],
    ["tool call", TOOL_TURN],
  ])("emits only schema-valid events for a %s turn", async (_name, turn) => {
    for (const event of translate(turn)) {
      expect({ type: event.type, ...(await validateAgainst(streamEventSchema, event)) }).toEqual({
        type: event.type,
        valid: true,
        issues: [],
      });
    }
  });

  it("ends with response.incomplete (max_output_tokens) when stop_reason is max_tokens", async () => {
    const events = translate([...TEXT_TURN.slice(0, -2), stopReason("max_tokens"), STOP]);
    const end = last(events);
    expect(end.type).toBe("response.incomplete");
    expect(end.response).toMatchObject({ status: "incomplete", incomplete_details: { reason: "max_output_tokens" } });
    expect(await validateAgainst(streamEventSchema, end)).toEqual({ valid: true, issues: [] });
  });

  it("ends with response.failed when stop_reason is refusal", async () => {
    const end = last(translate([START, stopReason("refusal"), STOP]));
    expect(end.type).toBe("response.failed");
    expect(end.response).toMatchObject({ status: "failed", error: { code: "refusal" } });
    expect(await validateAgainst(streamEventSchema, end)).toEqual({ valid: true, issues: [] });
  });

  it("reports done only after message_stop", () => {
    const translator = new MessagesStreamTranslator({ model: "m", now: () => 0 });
    translator.push(START);
    expect(translator.done).toBe(false);
    translator.push(STOP);
    expect(translator.done).toBe(true);
  });

  it("ignores event types it doesn't know", () => {
    const translator = new MessagesStreamTranslator({ model: "m", now: () => 0 });
    translator.push(START);
    expect(translator.push({ type: "future_event" } as unknown as MessagesStreamEvent)).toEqual([]);
  });

  it.each([
    ["overloaded_error", "server_error"],
    ["api_error", "server_error"],
    ["rate_limit_error", "rate_limited"],
    ["invalid_request_error", "response_failed"],
  ])("throws %s error events as %s, redacted", (type, kind) => {
    const translator = new MessagesStreamTranslator({
      model: "m",
      now: () => 0,
      redact: (t) => t.replace("sk-x", "***"),
    });
    translator.push(START);
    const push = () => translator.push({ type: "error", error: { type, message: "bad key sk-x" } });
    expect(push).toThrow(expect.objectContaining({ kind, message: `Anthropic stream error (${type}): bad key ***` }));
  });

  it.each([
    ["an event before message_start", [{ type: "content_block_stop", index: 0 }]],
    [
      "a delta for a block that isn't open",
      [START, { type: "content_block_delta", index: 3, delta: { type: "text_delta", text: "x" } }],
    ],
    [
      "a delta that doesn't fit the block",
      [
        START,
        TEXT_TURN[1],
        { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: "{" } },
      ],
    ],
    ["message_stop with a block still open", [START, TEXT_TURN[1], STOP]],
    ["a second message_start", [START, STOP, START]],
    ["an event after message_stop", [START, STOP, { type: "message_delta", delta: { stop_reason: "end_turn" } }]],
    [
      "an unsupported block type",
      [START, { type: "content_block_start", index: 0, content_block: { type: "server_tool_use" } }],
    ],
  ])("throws malformed_event for %s", (_what, events) => {
    const call = () => translate(events as MessagesStreamEvent[]);
    expect(call).toThrow(ModelProviderError);
    expect(call).toThrow(expect.objectContaining({ kind: "malformed_event" }));
  });
});
