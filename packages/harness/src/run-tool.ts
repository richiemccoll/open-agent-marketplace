import type { FunctionCallItem, InputItem } from "@oam/model";
import type { Tool, ToolContext, ToolRegistry, UserInput } from "./tools.js";

export type FunctionCallOutput = Extract<InputItem, { type: "function_call_output" }>;

export interface RunToolOptions {
  requestInput?: (input: UserInput, signal: AbortSignal) => Promise<string | undefined>;
  /** Used when the tool has no `timeoutMs` of its own. Default 30 s. */
  timeoutMs?: number;
  /** Cancels the call; the tool's `ctx.signal` aborts too. */
  signal?: AbortSignal;
}

export const DEFAULT_TOOL_TIMEOUT_MS = 30_000;

/**
 * Executes one function call and returns its `function_call_output`. Never throws: an unknown tool,
 * bad arguments, a failing tool, a timeout or a cancellation become an `{"error": ...}` output the
 * model can read and react to.
 */
export async function runTool(
  registry: ToolRegistry,
  call: FunctionCallItem,
  options: RunToolOptions = {},
): Promise<FunctionCallOutput> {
  const tool = registry.get(call.name);
  if (tool === undefined) return output(call, { error: `Unknown tool: ${call.name}` });

  const args = parseArguments(call.arguments);
  if ("error" in args) return output(call, { error: `Invalid arguments: ${args.error}` });

  const problems = registry.validateArguments(tool.name, args.value);
  if (problems.length > 0) return output(call, { error: `Invalid arguments: ${problems.join("; ")}` });

  if (options.signal?.aborted) return output(call, { error: "Tool call cancelled" });
  return output(call, await execute(tool, args.value, call.call_id, options));
}

/** Runs the tool, racing it against the timeout and the caller's signal. */
async function execute(
  tool: Tool,
  args: Record<string, unknown>,
  callId: string,
  options: RunToolOptions,
): Promise<unknown> {
  const timeoutMs = tool.timeoutMs ?? options.timeoutMs ?? DEFAULT_TOOL_TIMEOUT_MS;
  // Keep the CLI alive when a hung tool has no active I/O handles.
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const timeout = controller.signal;
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;

  // Settles when `signal` aborts, with the error output for whichever source fired.
  const { promise: stopped, resolve: stop } = Promise.withResolvers<unknown>();
  const onAbort = () =>
    stop(
      timeout.aborted
        ? { error: `Tool ${tool.name} timed out after ${timeoutMs} ms` }
        : { error: "Tool call cancelled" },
    );
  signal.addEventListener("abort", onAbort, { once: true });

  try {
    const context: ToolContext = { callId, signal };
    const request = options.requestInput;
    if (request) context.requestInput = (input) => request(input, signal);
    const run = Promise.resolve().then(() => tool.execute(args, context));
    return await Promise.race([run, stopped]);
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", onAbort);
  }
}

function parseArguments(json: string): { value: Record<string, unknown> } | { error: string } {
  let value: unknown;
  try {
    value = JSON.parse(json);
  } catch (error) {
    return { error: (error as Error).message };
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return { error: "expected a JSON object" };
  }
  return { value: value as Record<string, unknown> };
}

/** [SPEC] The result keyed by the call's `call_id`. Strings pass through; anything else is JSON-encoded. */
function output(call: FunctionCallItem, result: unknown): FunctionCallOutput {
  return {
    type: "function_call_output",
    call_id: call.call_id,
    output: typeof result === "string" ? result : JSON.stringify(result),
  };
}
