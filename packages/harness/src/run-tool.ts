import type { FunctionCallItem, InputItem } from "@oam/model";
import type { ToolRegistry } from "./tools.js";

export type FunctionCallOutput = Extract<InputItem, { type: "function_call_output" }>;

/**
 * Executes one function call and returns its `function_call_output`. Never throws: an unknown tool,
 * bad arguments or a failing tool become an `{"error": ...}` output the model can read and react to.
 */
export async function runTool(registry: ToolRegistry, call: FunctionCallItem): Promise<FunctionCallOutput> {
  const tool = registry.get(call.name);
  if (tool === undefined) return output(call, { error: `Unknown tool: ${call.name}` });

  const args = parseArguments(call.arguments);
  if ("error" in args) return output(call, { error: `Invalid arguments: ${args.error}` });

  try {
    return output(call, await tool.execute(args.value, { callId: call.call_id }));
  } catch (error) {
    return output(call, { error: error instanceof Error ? error.message : String(error) });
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
