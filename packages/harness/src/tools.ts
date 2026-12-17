import type { FunctionToolParam } from "@oam/model";
import { type ArgumentValidator, compileArgumentValidator } from "./validation.js";

export interface UserInput {
  kind?: "approval";
  message: string;
  field: string;
  choices: readonly string[];
}

export interface ToolContext {
  requestInput?: (input: UserInput) => Promise<string | undefined>;
  /** The `call_id` of the function call being executed. */
  callId: string;
  /** Aborts when the call times out or the run is cancelled. Long-running tools should honour it. */
  signal: AbortSignal;
}

export interface Tool {
  /** Delimit and bound external results before they enter the conversation. */
  untrustedOutput?: boolean;
  /** [SPEC] Must match ^[a-zA-Z0-9_-]{1,64}$. */
  name: string;
  description: string;
  /** JSON Schema for the arguments object. */
  parameters: Record<string, unknown>;
  execute(args: Record<string, unknown>, ctx: ToolContext): unknown | Promise<unknown>;
  /** Overrides the run's tool timeout for this tool. */
  timeoutMs?: number;
  /** Simulated charge per invocation, in integer minor units. */
  spendMinor?: number;
}

export interface ToolRegistry {
  get(name: string): Tool | undefined;
  withTools(extra: Tool[]): ToolRegistry;
  /** Ajv's messages for `args` against the tool's `parameters`; empty when valid. Throws for an unknown tool. */
  validateArguments(name: string, args: Record<string, unknown>): string[];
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
  const validators = new Map<string, ArgumentValidator>();
  for (const tool of tools) {
    if (!TOOL_NAME.test(tool.name)) {
      throw new ToolDefinitionError(`Invalid tool name ${JSON.stringify(tool.name)}: must match ${TOOL_NAME}`);
    }
    if (byName.has(tool.name)) throw new ToolDefinitionError(`Duplicate tool name: ${tool.name}`);
    if (tool.spendMinor !== undefined && (!Number.isSafeInteger(tool.spendMinor) || tool.spendMinor < 0)) {
      throw new ToolDefinitionError(`Invalid spendMinor for tool ${tool.name}`);
    }
    byName.set(tool.name, tool);
    validators.set(tool.name, compileValidator(tool));
  }

  return {
    get: (name) => byName.get(name),
    withTools: (extra) => createToolRegistry([...byName.values(), ...extra]),
    validateArguments: (name, args) => {
      const validate = validators.get(name);
      if (validate === undefined) throw new Error(`Unknown tool: ${name}`);
      return validate(args);
    },
    toOpenResponsesTools: () => [...byName.values()].map(toFunctionTool),
  };
}

function compileValidator(tool: Tool): ArgumentValidator {
  try {
    return compileArgumentValidator(tool.parameters);
  } catch (error) {
    throw new ToolDefinitionError(`Invalid parameters schema for tool ${tool.name}: ${(error as Error).message}`);
  }
}

function toFunctionTool(tool: Tool): FunctionToolParam {
  return {
    type: "function",
    name: tool.name,
    description: tool.description,
    // The spec types `parameters` as EmptyModelParam (an object schema with no listed properties),
    // which openapi-typescript renders as Record<string, never>. Any JSON Schema object is valid here.
    parameters: tool.parameters as NonNullable<FunctionToolParam["parameters"]>,
    // We validate arguments ourselves with Ajv, so we don't ask the model for strict schema adherence.
    strict: false,
  };
}
