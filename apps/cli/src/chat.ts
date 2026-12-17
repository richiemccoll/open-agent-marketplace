import { stripVTControlCharacters } from "node:util";
import {
  type AgentResult,
  createCalculatorTool,
  createGetTimeTool,
  createToolRegistry,
  type RunAgentOptions,
  runAgent,
  type Session,
  type SkillCatalog,
  type Tool,
  type ToolRegistry,
} from "@oam/harness";
import type { ModelProvider } from "@oam/model";

export interface Output {
  write(text: string): void;
}

export interface ChatOptions {
  provider: ModelProvider;
  input: string;
  out: Output;
  readLine?: (signal: AbortSignal) => Promise<string | undefined>;
  maxSteps?: number;
  tools?: ToolRegistry;
  extraTools?: Tool[];
  limits?: Pick<
    RunAgentOptions,
    "signal" | "budget" | "maxRetries" | "onRetry" | "idleTimeoutMs" | "turnTimeoutMs" | "toolTimeoutMs"
  >;
  session?: Session;
  skills?: SkillCatalog;
  /** The clock for `get_time`; injectable so tests are deterministic. */
  now?: () => Date;
}

/** Runs one conversation, streaming text and tool calls to `out`. */
export async function chat(options: ChatOptions): Promise<AgentResult> {
  const { out, provider } = options;
  const baseTools =
    options.tools ??
    createToolRegistry([createGetTimeTool(options.now ? { now: options.now } : {}), createCalculatorTool()]);

  const tools = options.extraTools ? baseTools.withTools(options.extraTools) : baseTools;
  const run = runAgent({
    ...options.limits,
    ...(options.skills && { skills: options.skills }),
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
      case "user_input_requested": {
        if (event.kind === "approval") {
          out.write(`\n[Approval required] ${JSON.stringify(event.message)}\n`);
          if (options.readLine) {
            out.write("Type yes to approve this call once (default no) > ");
            const reply = await options.readLine(event.signal);
            event.respond(reply === "yes" ? "yes" : "no");
          }
          break;
        }
        if (!options.readLine) break;
        out.write(`\n[${event.call.name}] ${JSON.stringify(event.message)}\n`);
        while (!event.signal.aborted) {
          out.write(`${JSON.stringify(event.field)} ${JSON.stringify(event.choices)} (blank cancels) > `);
          const answer = await options.readLine(event.signal);
          if (!answer || event.choices.includes(answer)) {
            event.respond(answer || undefined);
            break;
          }
          out.write("Please enter one of the listed choices.\n");
        }
        break;
      }
      case "tool_end": {
        const value = String(event.output.output);
        const shown = tools.get(event.call.name)?.untrustedOutput
          ? stripVTControlCharacters(value.slice(0, 8192)).replaceAll("\r", "\\r").replaceAll("\n", "\\n") +
            (value.length > 8192 ? " [truncated]" : "")
          : value;
        out.write(`← ${event.call.name}: ${shown}\n`);
        break;
      }
      case "result":
        if (event.result.status === "budget_exceeded") {
          out.write(`\n[stopped: budget_exceeded (${event.result.limit})]\n`);
        } else if (event.result.status === "max_steps") {
          out.write(`\n[stopped: max_steps after ${event.result.steps} steps]\n`);
        } else out.write("\n");
        return event.result;
    }
  }
  throw new Error("The agent stopped without a result");
}
