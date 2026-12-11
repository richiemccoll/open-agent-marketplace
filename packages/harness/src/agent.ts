import type { FunctionCallItem, InputItem, Item, ModelProvider, ModelRequest, StreamEvent } from "@oam/model";
import { toInputItem } from "./history.js";
import { type FunctionCallOutput, runTool } from "./run-tool.js";
import type { ToolRegistry } from "./tools.js";

export interface RunAgentOptions {
  provider: ModelProvider;
  tools: ToolRegistry;
  /** A string becomes one user message. */
  input: string | InputItem[];
  /** Maximum number of model calls. Default 10. */
  maxSteps?: number;
  model?: string;
}

export type AgentResult =
  | { status: "completed"; text: string; items: InputItem[]; steps: number }
  | { status: "max_steps"; items: InputItem[]; steps: number };

export type HarnessEvent =
  | { type: "model_event"; step: number; event: StreamEvent }
  | { type: "tool_start"; step: number; call: FunctionCallItem }
  | { type: "tool_end"; step: number; call: FunctionCallItem; output: FunctionCallOutput }
  // Always the last event. A generator's return value would be lost by `for await`.
  | { type: "result"; result: AgentResult };

const DEFAULT_MAX_STEPS = 10;

/**
 * The agent loop: model turn → tool calls → tool outputs → model turn, until the model answers
 * without calling a tool or `maxSteps` model calls have been made. One step = one model call.
 * A `ModelProviderError` propagates out of the iteration unchanged.
 */
export async function* runAgent(options: RunAgentOptions): AsyncGenerator<HarnessEvent> {
  const { provider, tools, model } = options;
  const maxSteps = options.maxSteps ?? DEFAULT_MAX_STEPS;
  const history = initialHistory(options.input);

  for (let step = 1; step <= maxSteps; step++) {
    // 1–2. Call the model, re-emitting its events, and keep the finished output.
    const request: ModelRequest = { input: [...history], tools: tools.toOpenResponsesTools(), stream: true };
    if (model !== undefined) request.model = model;

    let output: Item[] = [];
    for await (const event of provider.stream(request)) {
      yield { type: "model_event", step, event };
      if (event.type === "response.completed") output = event.response.output;
    }

    // 3. Append the model's output to the history.
    history.push(...output.map(toInputItem));

    // 4. No tool calls: the model has answered.
    const calls = output.filter((item): item is FunctionCallItem => item.type === "function_call");
    if (calls.length === 0) {
      yield {
        type: "result",
        result: { status: "completed", text: lastMessageText(output), items: history, steps: step },
      };
      return;
    }

    // 5. Run every call concurrently; report and append outputs in call order.
    for (const call of calls) yield { type: "tool_start", step, call };
    const outputs = await Promise.all(calls.map((call) => runTool(tools, call)));
    for (const [index, call] of calls.entries()) {
      const toolOutput = outputs[index] as FunctionCallOutput;
      yield { type: "tool_end", step, call, output: toolOutput };
      history.push(toolOutput);
    }
  }

  // 6. Out of steps. The last step's tools already ran, so every call in the history has an output.
  yield { type: "result", result: { status: "max_steps", items: history, steps: maxSteps } };
}

function initialHistory(input: string | InputItem[]): InputItem[] {
  if (typeof input === "string") return [{ type: "message", role: "user", content: input }];
  return [...input];
}

/** The text of the last assistant message in the output, or "" if there is none. */
function lastMessageText(output: Item[]): string {
  const message = output.findLast((item) => item.type === "message");
  if (message?.type !== "message") return "";
  return message.content.map((part) => (part.type === "output_text" ? part.text : "")).join("");
}
