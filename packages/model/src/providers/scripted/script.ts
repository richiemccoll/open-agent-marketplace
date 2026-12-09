import { readFile } from "node:fs/promises";
import { parse } from "yaml";

// The script format, as written in YAML. Object form and YAML form are identical.

export type ScriptFailure = { fail: 429 | 500 | "malformed" };
export type ScriptText = { text: string };
export type ScriptFunctionCall = { name: string; arguments: Record<string, unknown> };
export type ScriptFunctionCalls = { function_calls: ScriptFunctionCall[] };

/** What a turn (or a `match` branch) does: answer, call functions, or fail. */
export type ScriptBody = ScriptText | ScriptFunctionCalls | ScriptFailure;
export type ScriptCondition = { last_tool_output_contains: string };
export type ScriptBranch = ScriptBody & { when?: ScriptCondition };
export type ScriptMatch = { match: ScriptBranch[] };

export type ScriptTurn = ScriptBody | ScriptMatch;

export interface Script {
  model?: string;
  turns: ScriptTurn[];
}

export class ScriptParseError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "ScriptParseError";
  }
}

// ── Parsing ──────────────────────────────────────────────────────────────────

const BODY_KEYS = ["text", "function_calls", "fail"] as const;
const FAILURES: readonly unknown[] = [429, 500, "malformed"];

/** Parses and validates a YAML script. Throws `ScriptParseError` naming the offending path. */
export function parseScript(yaml: string): Script {
  let data: unknown;
  try {
    data = parse(yaml);
  } catch (error) {
    throw new ScriptParseError(`Invalid YAML: ${(error as Error).message}`, { cause: error });
  }
  return validateScript(data);
}

export async function loadScript(path: string): Promise<Script> {
  return parseScript(await readFile(path, "utf8"));
}

function validateScript(data: unknown): Script {
  if (!isRecord(data)) throw new ScriptParseError("A script must be a mapping with a `turns` list");
  const { model, turns } = data;
  if (model !== undefined && typeof model !== "string") throw new ScriptParseError("model must be a string");
  if (!Array.isArray(turns) || turns.length === 0) throw new ScriptParseError("turns must be a non-empty list");

  const script: Script = { turns: turns.map((turn, index) => validateTurn(turn, `turns[${index}]`)) };
  if (model !== undefined) script.model = model;
  return script;
}

function validateTurn(turn: unknown, path: string): ScriptTurn {
  if (!isRecord(turn)) throw new ScriptParseError(`${path}: must be a mapping`);
  if (!("match" in turn)) return validateBody(turn, path);

  const keys = Object.keys(turn);
  if (keys.length !== 1) throw new ScriptParseError(`${path}: match cannot be combined with ${keys.join(", ")}`);
  if (!Array.isArray(turn.match) || turn.match.length === 0) {
    throw new ScriptParseError(`${path}.match: must be a non-empty list`);
  }
  return { match: turn.match.map((branch, index) => validateBranch(branch, `${path}.match[${index}]`)) };
}

function validateBranch(branch: unknown, path: string): ScriptBranch {
  if (!isRecord(branch)) throw new ScriptParseError(`${path}: must be a mapping`);
  const { when, ...rest } = branch;
  const body = validateBody(rest, path);
  if (when === undefined) return body;
  if (!isRecord(when) || typeof when.last_tool_output_contains !== "string" || Object.keys(when).length !== 1) {
    throw new ScriptParseError(`${path}.when: must be { last_tool_output_contains: <string> }`);
  }
  return { ...body, when: { last_tool_output_contains: when.last_tool_output_contains } };
}

function validateBody(body: Record<string, unknown>, path: string): ScriptBody {
  const keys = Object.keys(body);
  const unknown = keys.filter((key) => !(BODY_KEYS as readonly string[]).includes(key));
  if (unknown.length > 0) throw new ScriptParseError(`${path}: unknown key(s) ${unknown.join(", ")}`);
  if (keys.length !== 1) {
    throw new ScriptParseError(`${path}: needs exactly one of text, function_calls, fail (got ${keys.length})`);
  }

  if ("text" in body) {
    if (typeof body.text !== "string") throw new ScriptParseError(`${path}.text: must be a string`);
    return { text: body.text };
  }
  if ("fail" in body) {
    if (!FAILURES.includes(body.fail)) throw new ScriptParseError(`${path}.fail: must be 429, 500 or "malformed"`);
    return { fail: body.fail as ScriptFailure["fail"] };
  }
  const calls = body.function_calls;
  if (!Array.isArray(calls) || calls.length === 0) {
    throw new ScriptParseError(`${path}.function_calls: must be a non-empty list`);
  }
  return { function_calls: calls.map((call, index) => validateCall(call, `${path}.function_calls[${index}]`)) };
}

function validateCall(call: unknown, path: string): ScriptFunctionCall {
  if (!isRecord(call)) throw new ScriptParseError(`${path}: must be a mapping`);
  if (typeof call.name !== "string" || call.name === "") throw new ScriptParseError(`${path}.name: required`);
  const args = call.arguments ?? {};
  if (!isRecord(args)) throw new ScriptParseError(`${path}.arguments: must be a mapping`);
  return { name: call.name, arguments: args };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
