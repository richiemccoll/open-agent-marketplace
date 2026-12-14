import type { FunctionCallItem, InputItem, Item, ModelProvider, ModelRequest, StreamEvent } from "@oam/model";
import { resume } from "./compaction.js";
import { lastMessageText, toInputItem } from "./history.js";
import { type FunctionCallOutput, type RunToolOptions, runTool } from "./run-tool.js";
import type { Session } from "./session.js";
import type { ToolRegistry } from "./tools.js";

export interface RunAgentOptions {
  provider: ModelProvider;
  tools: ToolRegistry;
  /** A string becomes one user message. */
  input: string | InputItem[];
  /** Maximum number of model calls. Default 10. */
  maxSteps?: number;
  model?: string;
  session?: Session;
  /** Cancels the run: checked before every model call and after each step's tools, and passed to tools. */
  signal?: AbortSignal;
  /** Timeout for each tool call, unless the tool sets its own. Default 30 s. */
  toolTimeoutMs?: number;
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
 * A `ModelProviderError` propagates out of the iteration unchanged; an abort rejects with `signal.reason`.
 * The provider's stream isn't cancelled mid-flight yet: `ModelProvider` has no signal until TASK-016.
 */
export async function* runAgent(options: RunAgentOptions): AsyncGenerator<HarnessEvent> {
  const { provider, tools, model, signal } = options;
  const maxSteps = options.maxSteps ?? DEFAULT_MAX_STEPS;
  signal?.throwIfAborted();
  const input = initialHistory(options.input);
  const { session } = options;
  const conversation = session ? await resume(session, provider, input, model) : { items: input };
  const history = conversation.items;
  let cursor = provider.supportsPreviousResponseId ? conversation.cursor : undefined;
  async function checkpoint() {
    if (session) await session.store.save(session.id, { items: [...history], ...(cursor && { cursor }) });
  }
  const toolOptions = runToolOptions(options);

  for (let step = 1; step <= maxSteps; step++) {
    signal?.throwIfAborted();

    // 1–2. Call the model, re-emitting its events, and keep the finished output.
    const request: ModelRequest = {
      input: history.slice(cursor?.offset),
      tools: tools.toOpenResponsesTools(),
      stream: true,
    };
    if (provider.supportsPreviousResponseId) {
      request.store = true;
      if (cursor) request.previous_response_id = cursor.id;
    }
    if (model !== undefined) request.model = model;

    let output: Item[] = [];
    let responseId: string | undefined;
    for await (const event of provider.stream(request)) {
      yield { type: "model_event", step, event };
      if (event.type === "response.completed") {
        output = event.response.output;
        responseId = event.response.id;
      }
    }

    signal?.throwIfAborted();
    if (session && !responseId) throw new Error("Incomplete response, session unchanged");
    // 3. Append the model's output to the history.
    history.push(...output.map(toInputItem));
    cursor = provider.supportsPreviousResponseId && responseId ? { id: responseId, offset: history.length } : undefined;

    // 4. No tool calls: the model has answered.
    const calls = output.filter((item): item is FunctionCallItem => item.type === "function_call");
    if (calls.length === 0) {
      await checkpoint();
      yield {
        type: "result",
        result: { status: "completed", text: lastMessageText(output), items: history, steps: step },
      };
      return;
    }

    // 5. Run every call concurrently; report and append outputs in call order.
    for (const call of calls) yield { type: "tool_start", step, call };
    const outputs = await Promise.all(calls.map((call) => runTool(tools, call, toolOptions)));
    for (const [index, call] of calls.entries()) {
      const toolOutput = outputs[index] as FunctionCallOutput;
      yield { type: "tool_end", step, call, output: toolOutput };
      history.push(toolOutput);
    }
    signal?.throwIfAborted();
    await checkpoint();
  }

  // 6. Out of steps. The last step's tools already ran, so every call in the history has an output.
  yield { type: "result", result: { status: "max_steps", items: history, steps: maxSteps } };
}

function runToolOptions({ signal, toolTimeoutMs }: RunAgentOptions): RunToolOptions {
  const toolOptions: RunToolOptions = {};
  if (signal !== undefined) toolOptions.signal = signal;
  if (toolTimeoutMs !== undefined) toolOptions.timeoutMs = toolTimeoutMs;
  return toolOptions;
}

function initialHistory(input: string | InputItem[]): InputItem[] {
  if (typeof input === "string") return [{ type: "message", role: "user", content: input }];
  return [...input];
}
