import type { InputItem } from "../../items.js";
import { ModelProviderError, type ModelRequest } from "../../provider.js";
import type { ContentBlock, Effort, MessageParam, MessagesRequest, ToolParam } from "./types.js";

// Open Responses request → Anthropic Messages request. Pure. Every case that can't be expressed
// throws `invalid_request` before any HTTP; every lossy case is listed in the protocol notes
// (internal/docs/protocols/open-responses.md → Anthropic Messages adapter).

export interface RequestDefaults {
  model: string;
  maxTokens: number;
}

export function toMessagesRequest(request: ModelRequest, defaults: RequestDefaults): MessagesRequest {
  if (request.previous_response_id) unsupported("previous_response_id (the Messages API is stateless)");

  const system: string[] = request.instructions ? [request.instructions] : [];
  const messages = new MessageBuilder();
  const input: InputItem[] =
    typeof request.input === "string"
      ? [{ type: "message", role: "user", content: request.input }]
      : (request.input ?? []);

  for (const item of input) addItem(item, messages, system);

  const result: MessagesRequest = {
    model: request.model ?? defaults.model,
    max_tokens: request.max_output_tokens ?? defaults.maxTokens,
    messages: messages.build(),
    stream: true,
  };
  if (system.length > 0) result.system = system.join("\n\n");

  const tools = (request.tools ?? []).map(toToolParam);
  if (tools.length > 0) result.tools = tools;
  if (request.tool_choice != null) result.tool_choice = toToolChoice(request.tool_choice);

  const effort = toEffort(request.reasoning?.effort);
  if (effort !== undefined) result.output_config = { effort };
  // temperature and top_p are dropped on purpose: API version 2026-10-21 rejects them.
  return result;
}

// ── Items ───────────────────────────────────────────────────────────────────

function addItem(item: InputItem, messages: MessageBuilder, system: string[]): void {
  switch (item.type) {
    case "message":
      switch (item.role) {
        case "system":
        case "developer":
          system.push(textOf(item.content, "input_text"));
          return;
        case "user":
          messages.add("user", userBlocks(item.content));
          return;
        case "assistant":
          messages.add("assistant", [{ type: "text", text: textOf(item.content, "output_text") }]);
          return;
      }
      return;
    case "function_call":
      messages.add("assistant", [
        { type: "tool_use", id: item.call_id, name: item.name, input: parseArguments(item.arguments, item.call_id) },
      ]);
      return;
    case "function_call_output": {
      const content = typeof item.output === "string" ? item.output : textOf(item.output, "input_text");
      const block: ContentBlock = { type: "tool_result", tool_use_id: item.call_id, content };
      if (isHarnessError(content)) block.is_error = true;
      messages.add("user", [block]);
      return;
    }
    case "reasoning": {
      // Only Anthropic's own thinking blocks can go back; reasoning from another provider is dropped.
      const block = thinkingBlockOf(item.encrypted_content);
      if (block !== undefined) messages.add("assistant", [block]);
      return;
    }
    default:
      unsupported(`input item of type ${JSON.stringify(item.type ?? "item_reference")}`);
  }
}

/** Collects blocks into alternating user/assistant messages, merging consecutive same-role blocks. */
class MessageBuilder {
  readonly #messages: MessageParam[] = [];

  add(role: MessageParam["role"], blocks: ContentBlock[]): void {
    const last = this.#messages.at(-1);
    if (last?.role === role) last.content.push(...blocks);
    else this.#messages.push({ role, content: [...blocks] });
  }

  build(): MessageParam[] {
    return this.#messages;
  }
}

function userBlocks(content: string | { type: string; text?: string }[]): ContentBlock[] {
  if (typeof content === "string") return [{ type: "text", text: content }];
  return content.map((part) => {
    if (part.type !== "input_text" || typeof part.text !== "string") unsupported(`user content part ${part.type}`);
    return { type: "text", text: part.text };
  });
}

/** Joins the text parts of `content`; any other part type is unsupported. */
function textOf(content: string | { type: string; text?: string }[], partType: string): string {
  if (typeof content === "string") return content;
  return content
    .map((part) => {
      if (part.type !== partType || typeof part.text !== "string") unsupported(`content part ${part.type}`);
      return part.text;
    })
    .join("");
}

function parseArguments(json: string, callId: string): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(json);
    if (typeof value === "object" && value !== null && !Array.isArray(value)) return value as Record<string, unknown>;
  } catch {
    // fall through
  }
  unsupported(`function_call ${callId}: arguments must be a JSON object`);
}

/** The harness reports tool failures as exactly `{"error": "<message>"}`. */
function isHarnessError(output: string): boolean {
  try {
    const value: unknown = JSON.parse(output);
    return (
      typeof value === "object" &&
      value !== null &&
      Object.keys(value).length === 1 &&
      typeof (value as { error?: unknown }).error === "string"
    );
  } catch {
    return false;
  }
}

function thinkingBlockOf(encrypted: string | null | undefined): ContentBlock | undefined {
  if (!encrypted) return undefined;
  try {
    const block = JSON.parse(encrypted) as Record<string, unknown>;
    if (block.type === "thinking" && typeof block.thinking === "string" && typeof block.signature === "string") {
      return { type: "thinking", thinking: block.thinking, signature: block.signature };
    }
    if (block.type === "redacted_thinking" && typeof block.data === "string") {
      return { type: "redacted_thinking", data: block.data };
    }
  } catch {
    // not ours
  }
  return undefined;
}

// ── Tools and options ───────────────────────────────────────────────────────

function toToolParam(tool: NonNullable<ModelRequest["tools"]>[number]): ToolParam {
  if (tool.type !== "function") unsupported(`tool of type ${tool.type}`);
  const param: ToolParam = {
    name: tool.name,
    input_schema: (tool.parameters as Record<string, unknown> | null | undefined) ?? { type: "object" },
  };
  if (tool.description) param.description = tool.description;
  if (tool.strict) param.strict = true;
  return param;
}

/** `required` and specific-function choices become `auto`: forced tool choice is a 400 on claude-opus-5-5. */
function toToolChoice(choice: NonNullable<ModelRequest["tool_choice"]>): { type: "auto" | "none" } {
  return { type: choice === "none" ? "none" : "auto" };
}

/** `none` becomes `low`: thinking can't be turned off on claude-opus-5-5. */
function toEffort(effort: string | null | undefined): Effort | undefined {
  switch (effort) {
    case "none":
    case "low":
      return "low";
    case "medium":
    case "high":
    case "xhigh":
      return effort;
    default:
      return undefined;
  }
}

function unsupported(what: string): never {
  throw new ModelProviderError("invalid_request", `The Anthropic adapter can't send ${what}`);
}
