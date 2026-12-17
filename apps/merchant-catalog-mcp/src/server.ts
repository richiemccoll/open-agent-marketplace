import { randomBytes } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { localhostHostValidation, localhostOriginValidation, toNodeHandler } from "@modelcontextprotocol/node";
import { createMcpHandler } from "@modelcontextprotocol/server";
import Fastify from "fastify";
import { createCatalog } from "./catalog.js";
import { openProducts } from "./products.js";
import { reservationCodec } from "./reservation.js";

export function buildApp(key: string | Uint8Array = randomBytes(32), databasePath = ":memory:") {
  const codec = reservationCodec(key);
  const app = Fastify({ bodyLimit: 64 * 1024 });
  const products = openProducts(databasePath);
  const mcp = createMcpHandler(() => createCatalog(products, codec), { legacy: "reject" });
  const handle = toNodeHandler(mcp, { onerror: (error) => app.log.error(error) });
  const validHost = localhostHostValidation();
  const validOrigin = localhostOriginValidation();
  app.addHook("onClose", async () => {
    try {
      await mcp.close();
    } finally {
      products.close();
    }
  });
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
  const databasePath = process.env.OAM_CATALOG_DB ?? fileURLToPath(new URL("../.oam/catalog.sqlite", import.meta.url));
  mkdirSync(dirname(databasePath), { recursive: true });
  const app = buildApp(process.env.OAM_CATALOG_STATE_KEY, databasePath);
  const address = await app.listen({ host: "127.0.0.1", port: Number(process.env.PORT ?? 3100) });
  console.log(`Merchant catalog listening at ${address}/mcp`);
}
