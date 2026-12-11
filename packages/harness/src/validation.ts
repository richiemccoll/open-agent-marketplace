import Ajv2020Module, { type ErrorObject } from "ajv/dist/2020.js";
import addFormatsModule from "ajv-formats";

// Both packages are CommonJS: under `module: nodenext` the class/plugin lives on `.default`.
const Ajv2020 = Ajv2020Module.default;
const addFormats = addFormatsModule.default;

/** Returns one message per problem; an empty list means the arguments are valid. */
export type ArgumentValidator = (args: Record<string, unknown>) => string[];

// No useDefaults, no coerceTypes: validation must never change the arguments the tool receives.
const ajv = new Ajv2020({ allErrors: true, strict: false });
addFormats(ajv);

/** Compiles a tool's `parameters` schema once. Throws if Ajv can't compile it. */
export function compileArgumentValidator(schema: Record<string, unknown>): ArgumentValidator {
  const validate = ajv.compile(schema);
  return (args) => (validate(args) ? [] : (validate.errors ?? []).map(toMessage));
}

function toMessage(error: ErrorObject): string {
  return `${error.instancePath === "" ? "(root)" : error.instancePath} ${error.message ?? "is invalid"}`;
}
