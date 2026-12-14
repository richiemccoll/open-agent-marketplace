import type { Tool } from "../tools.js";
import { readText } from "./files.js";
import { loadBody } from "./manifest.js";

export function skillTools(roots: ReadonlyMap<string, string>): Tool[] {
  const active = new Set<string>();
  const name = { type: "string", enum: [...roots.keys()] };
  function locate(value: unknown) {
    if (typeof value !== "string") throw new Error("Unknown skill");
    const root = roots.get(value);
    if (!root) throw new Error("Unknown skill");
    return { name: value, root };
  }
  return [
    {
      name: "activate_skill",
      description: "Load the instructions for a relevant skill before using it.",
      parameters: { type: "object", properties: { name }, required: ["name"], additionalProperties: false },
      async execute(args, { signal }) {
        const { name, root } = locate(args.name);
        const body = await loadBody(name, root, signal);
        active.add(name);
        return body;
      },
    },
    {
      name: "read_skill_file",
      description: "Read a text reference or asset inside an activated skill, using a relative path.",
      parameters: {
        type: "object",
        properties: { name, relativePath: { type: "string", minLength: 1 } },
        required: ["name", "relativePath"],
        additionalProperties: false,
      },
      async execute(args, { signal }) {
        const { name, root } = locate(args.name);
        if (!active.has(name)) throw new Error("Activate the skill before reading files");
        if (typeof args.relativePath !== "string") throw new Error("Invalid skill file path");
        return readText(root, args.relativePath, signal);
      },
    },
  ];
}
