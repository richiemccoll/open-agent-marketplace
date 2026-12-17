import { Client, type Tool as McpTool, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import type { Tool } from "@oam/harness";
import { McpConfigError, type ServerConfig } from "./config.js";
import { activeTool, installInputHandler } from "./input.js";

export { loadConfig, McpConfigError, parseConfig, type ServerConfig } from "./config.js";

function adaptTool(server: string, client: Client, tool: McpTool): Tool {
  return {
    name: `${server}__${tool.name}`,
    description: tool.description ?? tool.name,
    parameters: tool.inputSchema,
    async execute(args, context) {
      const { signal } = context;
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
  const clients = new Map<string, Client>();
  const options = signal ? { signal } : {};
  async function close() {
    await Promise.all([...clients.values()].map((client) => client.close()));
  }
  try {
    for (const server of servers) {
      if (clients.has(server.name)) throw new McpConfigError(`Duplicate MCP server: ${server.name}`);
      const client = new Client(
        { name: "oam", version: "0.0.0" },
        { capabilities: { elicitation: { form: {} } }, versionNegotiation: { mode: { pin: "2026-07-28" } } },
      );
      installInputHandler(client);
      clients.set(server.name, client);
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
    async listTools(): Promise<Tool[]> {
      const tools: Tool[] = [];
      for (const [name, client] of clients) {
        const result = await client.listTools(undefined, options);
        for (const tool of result.tools) tools.push(adaptTool(name, client, tool));
      }
      return tools;
    },
    [Symbol.asyncDispose]: close,
  };
}
