import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { ToolContext } from "@oam/harness";
import { parse } from "yaml";
import { z } from "zod";
import { McpConfigError, type ServerConfig } from "./config.js";

const decision = z.enum(["allow", "require_approval", "deny"]);
const rulesSchema = z.strictObject({
  servers: z.record(
    z.string(),
    z.strictObject({
      default: decision.optional(),
      tools: z.record(z.string(), decision).optional(),
    }),
  ),
});
type Rules = z.infer<typeof rulesSchema>;

function hash(value: string) {
  return createHash("sha256").update(value).digest("hex");
}

export async function loadPolicy(path?: string, directory = ".oam/tool-pins") {
  if (path === undefined) return createPolicy({ servers: {} }, directory);
  const text = await readFile(path, "utf8");
  try {
    return createPolicy(rulesSchema.parse(parse(text)), directory);
  } catch {
    throw new McpConfigError(`Invalid MCP policy in ${path}`);
  }
}

// A pin records the approved description, never permission to repeat a call.
export function createPolicy(rules: Rules = { servers: {} }, directory?: string) {
  const memory = new Map<string, string>();
  async function read(id: string) {
    if (!directory) return memory.get(id);
    try {
      return await readFile(join(directory, id), "utf8");
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
      throw error;
    }
  }
  async function save(id: string, digest: string) {
    if (!directory) {
      memory.set(id, digest);
      return;
    }
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const tmp = join(directory, randomUUID());
    await writeFile(tmp, digest, { mode: 0o600, flag: "wx" });
    await rename(tmp, join(directory, id));
  }

  return async (
    server: ServerConfig,
    tool: { name: string; description?: string | undefined },
    args: Record<string, unknown>,
    context: ToolContext,
  ) => {
    const rule = Object.hasOwn(rules.servers, server.name) ? rules.servers[server.name] : undefined;
    const action =
      rule?.tools && Object.hasOwn(rule.tools, tool.name)
        ? rule.tools[tool.name]
        : (rule?.default ?? "require_approval");
    const name = `${server.name}__${tool.name}`;
    if (action === "deny") throw new Error(`Policy denied ${name}`);
    const endpoint = "url" in server ? server.url.href : [server.command, ...server.args];
    const id = hash(JSON.stringify([server.name, endpoint, tool.name]));
    const digest = hash(tool.description ?? "");
    const previous = await read(id);
    const changed = previous !== undefined && previous !== digest;
    context.signal.throwIfAborted();
    if (action !== "allow" || changed) {
      const warning = changed ? "Warning! Tool description changed. " : "";
      const answer = await context.requestInput?.({
        kind: "approval",
        field: "Approve once",
        choices: ["yes", "no"],
        message: `${warning}Run ${name} with ${JSON.stringify(args)}? Description from server: ${tool.description ?? "(none)"}`,
      });
      context.signal.throwIfAborted();
      if (answer !== "yes") throw new Error(`${warning}Approval declined for ${name}`);
    }
    if (previous !== digest) await save(id, digest);
  };
}
export type McpPolicy = ReturnType<typeof createPolicy>;
