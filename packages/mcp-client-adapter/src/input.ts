import { AsyncLocalStorage } from "node:async_hooks";
import type { Client } from "@modelcontextprotocol/client";
import type { ToolContext } from "@oam/harness";

// The SDK auto-fulfils input_required inside callTool. Route each form to
// its originating call even when several calls share one client.
export const activeTool = new AsyncLocalStorage<ToolContext>();

export function installInputHandler(client: Client) {
  client.setRequestHandler("elicitation/create", async ({ params }) => {
    const tool = activeTool.getStore();
    if (!tool?.requestInput || params.mode === "url") return { action: "decline" };
    const content: Record<string, string> = {};
    for (const [field, schema] of Object.entries(params.requestedSchema.properties)) {
      if (schema.type !== "string" || !("enum" in schema) || !schema.enum?.length) return { action: "decline" };
      const answer = await tool.requestInput({ field, message: params.message, choices: schema.enum });
      if (!answer || !schema.enum.includes(answer)) return { action: "cancel" };
      content[field] = answer;
    }
    return { action: "accept", content };
  });
}
