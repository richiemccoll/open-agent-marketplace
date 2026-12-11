import type { FunctionToolParam } from "@oam/model";

export interface ToolContext {
  /** The `call_id` of the function call being executed. */
  callId: string;
}

export interface Tool {
  /** [SPEC] Must match ^[a-zA-Z0-9_-]{1,64}$. */
  name: string;
  description: string;
  /** JSON Schema for the arguments object. */
  parameters: Record<string, unknown>;
  execute(args: Record<string, unknown>, ctx: ToolContext): unknown | Promise<unknown>;
}

export interface ToolRegistry {
  get(name: string): Tool | undefined;
  /** The tools as Open Responses `function` tools, for `request.tools`. */
  toOpenResponsesTools(): FunctionToolParam[];
}

export class ToolDefinitionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ToolDefinitionError";
  }
}

const TOOL_NAME = /^[a-zA-Z0-9_-]{1,64}$/;

/** Builds a registry. Throws `ToolDefinitionError` on a bad or duplicate name, so mistakes fail at startup. */
export function createToolRegistry(tools: Tool[]): ToolRegistry {
  const byName = new Map<string, Tool>();
  for (const tool of tools) {
    if (!TOOL_NAME.test(tool.name)) {
      throw new ToolDefinitionError(`Invalid tool name ${JSON.stringify(tool.name)}: must match ${TOOL_NAME}`);
    }
    if (byName.has(tool.name)) throw new ToolDefinitionError(`Duplicate tool name: ${tool.name}`);
    byName.set(tool.name, tool);
  }

  return {
    get: (name) => byName.get(name),
    toOpenResponsesTools: () => [...byName.values()].map(toFunctionTool),
  };
}

function toFunctionTool(tool: Tool): FunctionToolParam {
  return {
    type: "function",
    name: tool.name,
    description: tool.description,
    // The spec types `parameters` as EmptyModelParam (an object schema with no listed properties),
    // which openapi-typescript renders as Record<string, never>. Any JSON Schema object is valid here.
    parameters: tool.parameters as NonNullable<FunctionToolParam["parameters"]>,
    // We validate arguments ourselves (session 2), so we don't ask the model for strict schema adherence.
    strict: false,
  };
}
