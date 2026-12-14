import { localhostHostValidation, localhostOriginValidation, toNodeHandler } from "@modelcontextprotocol/node";
import { createMcpHandler } from "@modelcontextprotocol/server";
import Fastify from "fastify";
import { createCatalog } from "./catalog.js";

export function buildApp() {
  const app = Fastify({ bodyLimit: 64 * 1024 });
  const mcp = createMcpHandler(createCatalog, { legacy: "reject" });
  const handle = toNodeHandler(mcp, { onerror: (error) => app.log.error(error) });
  const validHost = localhostHostValidation();
  const validOrigin = localhostOriginValidation();
  app.addHook("onClose", async () => mcp.close());
  app.route({
    method: ["GET", "DELETE"],
    url: "/mcp",
    handler: async (_request, reply) => reply.header("Allow", "POST").code(405).send(),
  });
  app.post("/mcp", async (request, reply) => {
    // Fastify parsed the body. The SDK owns the response and checks MCP headers against it.
    reply.hijack();
    if (!validHost(request.raw, reply.raw) || !validOrigin(request.raw, reply.raw)) return;
    reply.raw.setHeader("MCP-Protocol-Version", "2026-07-28");
    // IncomingMessage types allow explicit undefined, but both fields exist on a routed POST.
    const incoming = request.raw as typeof request.raw & { method: string; url: string };
    await handle(incoming, reply.raw, request.body);
  });
  return app;
}

if (import.meta.main) {
  const app = buildApp();
  const address = await app.listen({ host: "127.0.0.1", port: Number(process.env.PORT ?? 3100) });
  console.log(`Merchant catalog listening at ${address}/mcp`);
}
