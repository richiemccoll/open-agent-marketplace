import { describe, expect, it } from "vitest";
import { ModelProviderError, type ModelRequest } from "../../provider.js";
import { toMessagesRequest } from "./request.js";

// TASK-014 step 14.3: see internal/docs/backlog/E02-agent-harness/TASK-014.md → Breakdown.

const defaults = { model: "claude-opus-5-5", maxTokens: 64000 };
const translate = (request: Partial<ModelRequest>) => toMessagesRequest(request as ModelRequest, defaults);

const thinking = { type: "thinking", thinking: "Need the time.", signature: "sig==" };

describe("toMessagesRequest", () => {
  it("turns a string input into one user message, with defaults for model and max_tokens", () => {
    expect(translate({ input: "Hi" })).toEqual({
      model: "claude-opus-5-5",
      max_tokens: 64000,
      messages: [{ role: "user", content: [{ type: "text", text: "Hi" }] }],
      stream: true,
    });
  });

  it("uses the request's model and max_output_tokens when set", () => {
    expect(translate({ input: "Hi", model: "claude-sonnet-5-5", max_output_tokens: 100 })).toMatchObject({
      model: "claude-sonnet-5-5",
      max_tokens: 100,
    });
  });

  it("joins instructions and system/developer messages into top-level system, in order", () => {
    const result = translate({
      instructions: "Be brief.",
      input: [
        { type: "message", role: "system", content: "Use metric units." },
        { type: "message", role: "developer", content: [{ type: "input_text", text: "Never guess." }] },
        { type: "message", role: "user", content: "Hi" },
      ],
    } as Partial<ModelRequest>);
    expect(result.system).toBe("Be brief.\n\nUse metric units.\n\nNever guess.");
    expect(result.messages).toEqual([{ role: "user", content: [{ type: "text", text: "Hi" }] }]);
  });

  it("maps a tool round-trip, merging the assistant's thinking, text and tool_use into one message", () => {
    const result = translate({
      input: [
        { type: "message", role: "user", content: "Time in Nicosia?" },
        { type: "reasoning", summary: [], encrypted_content: JSON.stringify(thinking) },
        { type: "message", role: "assistant", content: [{ type: "output_text", text: "Checking." }] },
        { type: "function_call", call_id: "toolu_1", name: "get_time", arguments: '{"timezone":"Europe/Nicosia"}' },
        { type: "function_call_output", call_id: "toolu_1", output: '{"time":"14:05"}' },
      ],
    } as Partial<ModelRequest>);
    expect(result.messages).toEqual([
      { role: "user", content: [{ type: "text", text: "Time in Nicosia?" }] },
      {
        role: "assistant",
        content: [
          thinking,
          { type: "text", text: "Checking." },
          { type: "tool_use", id: "toolu_1", name: "get_time", input: { timezone: "Europe/Nicosia" } },
        ],
      },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_1", content: '{"time":"14:05"}' }] },
    ]);
  });

  it("puts parallel tool_results in a single user message", () => {
    const result = translate({
      input: [
        { type: "function_call", call_id: "a", name: "f", arguments: "{}" },
        { type: "function_call", call_id: "b", name: "f", arguments: "{}" },
        { type: "function_call_output", call_id: "a", output: "1" },
        { type: "function_call_output", call_id: "b", output: "2" },
      ],
    } as Partial<ModelRequest>);
    expect(result.messages.map((m) => [m.role, m.content.length])).toEqual([
      ["assistant", 2],
      ["user", 2],
    ]);
  });

  it("marks the harness's error shape as is_error, and nothing else", () => {
    const result = translate({
      input: [
        { type: "function_call_output", call_id: "a", output: '{"error":"timed out"}' },
        { type: "function_call_output", call_id: "b", output: '{"error":"x","detail":1}' },
        { type: "function_call_output", call_id: "c", output: "not json" },
      ],
    } as Partial<ModelRequest>);
    expect(result.messages[0]?.content).toEqual([
      { type: "tool_result", tool_use_id: "a", content: '{"error":"timed out"}', is_error: true },
      { type: "tool_result", tool_use_id: "b", content: '{"error":"x","detail":1}' },
      { type: "tool_result", tool_use_id: "c", content: "not json" },
    ]);
  });

  it("sends redacted_thinking back verbatim and drops reasoning that isn't Anthropic's", () => {
    const result = translate({
      input: [
        { type: "reasoning", summary: [], encrypted_content: '{"type":"redacted_thinking","data":"opaque"}' },
        { type: "reasoning", summary: [], encrypted_content: "gAAAA-other-vendor" },
        { type: "reasoning", summary: [] },
      ],
    } as Partial<ModelRequest>);
    expect(result.messages).toEqual([{ role: "assistant", content: [{ type: "redacted_thinking", data: "opaque" }] }]);
  });

  it("maps function tools, defaulting input_schema", () => {
    const result = translate({
      input: "Hi",
      tools: [
        {
          type: "function",
          name: "get_time",
          description: "Current time",
          parameters: { type: "object", properties: {} },
          strict: true,
        },
        { type: "function", name: "ping" },
      ],
    } as Partial<ModelRequest>);
    expect(result.tools).toEqual([
      { name: "get_time", description: "Current time", input_schema: { type: "object", properties: {} }, strict: true },
      { name: "ping", input_schema: { type: "object" } },
    ]);
  });

  it.each([
    ["auto", "auto"],
    ["none", "none"],
    ["required", "auto"],
    [{ type: "function", name: "get_time" }, "auto"],
  ])("maps tool_choice %j to %s", (choice, type) => {
    expect(translate({ input: "Hi", tool_choice: choice } as Partial<ModelRequest>).tool_choice).toEqual({ type });
  });

  it.each([
    ["none", "low"],
    ["low", "low"],
    ["medium", "medium"],
    ["high", "high"],
    ["xhigh", "xhigh"],
  ])("maps reasoning.effort %s to output_config.effort %s", (effort, expected) => {
    const request = { input: "Hi", reasoning: { effort } } as Partial<ModelRequest>;
    expect(translate(request).output_config).toEqual({ effort: expected });
  });

  it("drops temperature and top_p", () => {
    const result = translate({ input: "Hi", temperature: 0.2, top_p: 0.9 });
    expect(result).not.toHaveProperty("temperature");
    expect(result).not.toHaveProperty("top_p");
  });

  it.each([
    ["previous_response_id", { input: "Hi", previous_response_id: "resp_1" }],
    [
      "an image part",
      { input: [{ type: "message", role: "user", content: [{ type: "input_image", image_url: "x" }] }] },
    ],
    ["an item reference", { input: [{ type: "item_reference", id: "msg_1" }] }],
    ["non-object arguments", { input: [{ type: "function_call", call_id: "a", name: "f", arguments: "[1]" }] }],
    ["a non-function tool", { input: "Hi", tools: [{ type: "web_search" }] }],
  ])("throws invalid_request for %s", (_what, request) => {
    const call = () => translate(request as Partial<ModelRequest>);
    expect(call).toThrow(ModelProviderError);
    expect(call).toThrow(expect.objectContaining({ kind: "invalid_request" }));
  });
});
