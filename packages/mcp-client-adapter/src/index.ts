import { Client, type Tool as McpTool, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import type { Tool } from "@oam/harness";
import { McpConfigError, type ServerConfig } from "./config.js";
import { activeTool, installInputHandler } from "./input.js";
import { createPolicy, type McpPolicy } from "./policy.js";

export { loadConfig, McpConfigError, parseConfig, type ServerConfig } from "./config.js";
export { createPolicy, loadPolicy, type McpPolicy } from "./policy.js";

function adaptTool(server: ServerConfig, client: Client, tool: McpTool, policy: McpPolicy): Tool {
  return {
    untrustedOutput: true,
    name: `${server.name}__${tool.name}`,
    description: tool.description ?? tool.name,
    parameters: tool.inputSchema,
    async execute(args, context) {
      const { signal } = context;
      await policy(server, tool, args, context);
      signal.throwIfAborted();
      const result = await activeTool.run(context, () =>
        client.callTool({ name: tool.name, arguments: args }, { signal, toolDefinition: tool }),
      );
      if (result.resultType === "input_required") throw new Error("MCP tool requires additional input");
      const text = result.content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n");
      if (result.isError) throw new Error(text || JSON.stringify(result.structuredContent ?? result.content));
      return (
        result.structuredContent ?? (result.content.every((block) => block.type === "text") ? text : result.content)
      );
    },
  };
}

/** One client and one SDK response cache per server for the lifetime of a chat. */
export async function connectMcp(servers: ServerConfig[], signal?: AbortSignal) {
  const defaultPolicy = createPolicy();
  const clients = new Map<string, { client: Client; server: ServerConfig }>();
  const options = signal ? { signal } : {};
  async function close() {
    await Promise.all([...clients.values()].map(({ client }) => client.close()));
  }
  try {
    for (const server of servers) {
      if (clients.has(server.name)) throw new McpConfigError(`Duplicate MCP server: ${server.name}`);
      const client = new Client(
        { name: "oam", version: "0.0.0" },
        { capabilities: { elicitation: { form: {} } }, versionNegotiation: { mode: { pin: "2026-07-28" } } },
      );
      installInputHandler(client);
      clients.set(server.name, { client, server });
      const transport =
        "url" in server
          ? new StreamableHTTPClientTransport(server.url)
          : new StdioClientTransport({ command: server.command, args: server.args });
      await client.connect(transport, options);
    }
  } catch (error) {
    await close();
    throw error;
  }
  return {
    async listTools(policy = defaultPolicy): Promise<Tool[]> {
      const tools: Tool[] = [];
      for (const { server, client } of clients.values()) {
        const result = await client.listTools(undefined, options);
        for (const tool of result.tools) tools.push(adaptTool(server, client, tool, policy));
      }
      return tools;
    },
    [Symbol.asyncDispose]: close,
  };
}
