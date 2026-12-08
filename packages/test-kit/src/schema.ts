import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import Ajv2020Module, { type ErrorObject, type ValidateFunction } from "ajv/dist/2020.js";
import addFormatsModule from "ajv-formats";

// Both packages are CommonJS: under `module: nodenext` the default import is `module.exports`,
// and the class/plugin lives on its `.default` property.
const Ajv2020 = Ajv2020Module.default;
const addFormats = addFormatsModule.default;

type Schema = Record<string, unknown>;

export interface SchemaIssue {
  /** JSON Pointer (RFC 6901) to the failing value; "" is the document root. */
  pointer: string;
  message: string;
  keyword: string;
}

export type ValidationResult = { valid: true; issues: [] } | { valid: false; issues: SchemaIssue[] };

const ajv = new Ajv2020({ allErrors: true, strict: false, loadSchema });
addFormats(ajv);
const compiled = new Map<string, Promise<ValidateFunction>>();

/**
 * Validates `payload` against a JSON Schema (draft 2020-12) given as a file path, `file:` URL
 * or `http(s):` URL. For local files, every other `*.json` schema in the same directory is
 * registered first, so `$ref`s between vendored schemas resolve offline.
 */
export async function validateAgainst(schemaUrlOrPath: string | URL, payload: unknown): Promise<ValidationResult> {
  const validate = await getValidator(schemaUrlOrPath);
  if (validate(payload)) return { valid: true, issues: [] };
  return { valid: false, issues: (validate.errors ?? []).map(toIssue) };
}

/** Like `validateAgainst`, but throws an Error listing each failing JSON Pointer. */
export async function assertValid(schemaUrlOrPath: string | URL, payload: unknown): Promise<void> {
  const result = await validateAgainst(schemaUrlOrPath, payload);
  if (!result.valid) {
    throw new Error(`Payload does not match ${String(schemaUrlOrPath)}:\n${formatIssues(result.issues)}`);
  }
}

/** One issue per line: `  /items/0/price: must be integer`. The root is shown as `(root)`. */
export function formatIssues(issues: readonly SchemaIssue[]): string {
  return issues.map((issue) => `  ${issue.pointer === "" ? "(root)" : issue.pointer}: ${issue.message}`).join("\n");
}

function getValidator(schemaUrlOrPath: string | URL): Promise<ValidateFunction> {
  const url = toUrl(schemaUrlOrPath);
  let validator = compiled.get(url.href);
  if (!validator) {
    validator = compile(url);
    compiled.set(url.href, validator);
    validator.catch(() => compiled.delete(url.href));
  }
  return validator;
}

async function compile(url: URL): Promise<ValidateFunction> {
  if (url.protocol === "file:") registerSiblings(fileURLToPath(url));
  const schema = await loadSchema(url.href);
  const id = typeof schema.$id === "string" ? schema.$id : url.href;
  const existing = ajv.getSchema(id);
  if (existing) return existing;
  return ajv.compileAsync({ ...schema, $id: id });
}

function registerSiblings(schemaPath: string): void {
  const dir = dirname(schemaPath);
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (!name.endsWith(".json") || path === schemaPath) continue;
    const schema = readJson(path);
    const id = typeof schema.$id === "string" ? schema.$id : pathToFileURL(path).href;
    if (!ajv.getSchema(id)) ajv.addSchema({ ...schema, $id: id }, id);
  }
}

async function loadSchema(uri: string): Promise<Schema> {
  const url = new URL(uri);
  if (url.protocol === "file:") return readJson(fileURLToPath(url));
  const response = await fetch(url);
  if (!response.ok) throw new Error(`Failed to fetch schema ${uri}: HTTP ${response.status}`);
  return (await response.json()) as Schema;
}

function readJson(path: string): Schema {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as Schema;
  } catch (error) {
    throw new Error(`Cannot read JSON schema ${path}`, { cause: error });
  }
}

function toUrl(schemaUrlOrPath: string | URL): URL {
  if (schemaUrlOrPath instanceof URL) return schemaUrlOrPath;
  if (/^(https?|file):/.test(schemaUrlOrPath)) return new URL(schemaUrlOrPath);
  return pathToFileURL(resolve(schemaUrlOrPath));
}

function toIssue(error: ErrorObject): SchemaIssue {
  const params = error.params as { missingProperty?: string; additionalProperty?: string };
  // Point at the offending property itself, not its parent object.
  const child = params.missingProperty ?? params.additionalProperty;
  const pointer = child === undefined ? error.instancePath : `${error.instancePath}/${escapePointer(child)}`;
  return { pointer, message: error.message ?? error.keyword, keyword: error.keyword };
}

function escapePointer(segment: string): string {
  return segment.replaceAll("~", "~0").replaceAll("/", "~1");
}
