import { readFile } from "node:fs/promises";

export type ServerConfig = { name: string } & ({ command: string; args: string[] } | { url: URL });

export class McpConfigError extends Error {}

function parseServer(value: unknown): ServerConfig {
  if (
    !value ||
    typeof value !== "object" ||
    !("name" in value) ||
    typeof value.name !== "string" ||
    !/^[a-zA-Z0-9_-]+$/.test(value.name)
  ) {
    throw new McpConfigError("Each MCP server needs a name containing only letters, digits, underscores or hyphens");
  }
  const { name } = value;
  if ("command" in value && !("url" in value) && typeof value.command === "string" && value.command.trim()) {
    const args = "args" in value ? value.args : [];
    if (Array.isArray(args) && args.every((arg) => typeof arg === "string"))
      return { name, command: value.command, args };
  }
  if ("url" in value && !("command" in value) && !("args" in value) && typeof value.url === "string") {
    const url = URL.parse(value.url);
    if (url && ["http:", "https:"].includes(url.protocol)) return { name, url };
  }
  throw new McpConfigError(`MCP server ${name} needs a command with optional string args or an HTTP(S) URL`);
}

export function parseConfig(value: unknown): ServerConfig[] {
  if (!value || typeof value !== "object" || !("servers" in value) || !Array.isArray(value.servers)) {
    throw new McpConfigError("Expected an MCP config with a servers array");
  }
  const servers = value.servers.map(parseServer);
  const names = new Set<string>();
  for (const { name } of servers) {
    if (names.has(name)) throw new McpConfigError(`Duplicate MCP server: ${name}`);
    names.add(name);
  }
  return servers;
}

export async function loadConfig(path: string) {
  const text = await readFile(path, "utf8");
  try {
    return parseConfig(JSON.parse(text));
  } catch (error) {
    if (error instanceof SyntaxError) throw new McpConfigError(`Invalid MCP JSON in ${path}`);
    throw error;
  }
}
