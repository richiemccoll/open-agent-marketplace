import {
  type AgentResult,
  createCalculatorTool,
  createGetTimeTool,
  createToolRegistry,
  runAgent,
  type Session,
} from "@oam/harness";
import type { ModelProvider } from "@oam/model";

export interface Output {
  write(text: string): void;
}

export interface ChatOptions {
  provider: ModelProvider;
  input: string;
  out: Output;
  maxSteps?: number;
  session?: Session;
  /** The clock for `get_time`; injectable so tests are deterministic. */
  now?: () => Date;
}

/** Runs one conversation, streaming text and tool calls to `out`. */
export async function chat(options: ChatOptions): Promise<AgentResult> {
  const { out, provider } = options;
  const tools = createToolRegistry([
    createGetTimeTool(options.now ? { now: options.now } : {}),
    createCalculatorTool(),
  ]);

  const run = runAgent({
    provider,
    tools,
    input: options.input,
    ...(options.session && { session: options.session }),
    ...(options.maxSteps !== undefined && { maxSteps: options.maxSteps }),
  });

  for await (const event of run) {
    switch (event.type) {
      case "model_event":
        if (event.event.type === "response.output_text.delta") out.write(event.event.delta);
        break;
      case "tool_start":
        out.write(`\n→ ${event.call.name}(${event.call.arguments})\n`);
        break;
      case "tool_end":
        out.write(`← ${event.call.name}: ${event.output.output as string}\n`);
        break;
      case "result":
        out.write(
          event.result.status === "max_steps" ? `\n[stopped: max_steps after ${event.result.steps} steps]\n` : "\n",
        );
        return event.result;
    }
  }
  throw new Error("The agent stopped without a result");
}
