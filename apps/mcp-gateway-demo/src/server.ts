import { type IncomingMessage, request } from "node:http";
import Fastify, { type FastifyRequest } from "fastify";

const host = "127.0.0.1";
const blockedTool = "get_product";

function forward(port: number, incoming: FastifyRequest<{ Body: Buffer }>) {
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(incoming.headers)) {
    if (typeof value === "string" && (name.startsWith("mcp-") || ["origin", "content-type", "accept"].includes(name))) {
      headers[name] = value;
    }
  }
  return new Promise<IncomingMessage>((resolve, reject) => {
    const upstream = request({ host, port, path: "/mcp", method: "POST", headers, agent: false }, resolve);
    upstream.on("error", reject);
    upstream.setTimeout(10000, () => upstream.destroy(new Error("Catalog timeout")));
    incoming.raw.socket.once("close", abort);
    function abort() {
      upstream.destroy();
    }
    upstream.once("close", () => incoming.raw.socket.off("close", abort));
    upstream.end(incoming.body);
  });
}

export function buildGateway(ports: readonly number[], logger = false) {
  if (!ports.length || ports.some((port) => !Number.isInteger(port) || port < 1 || port > 65535))
    throw new Error("Invalid catalog ports");
  const app = Fastify({ logger, bodyLimit: 64 * 1024 });
  let next = 0;
  // Buffer accepted messages as bytes. The replica verifies the header/body match.
  app.removeAllContentTypeParsers();
  app.addContentTypeParser("application/json", { parseAs: "buffer" }, (_req, body, done) => done(null, body));
  app.route({
    method: ["GET", "DELETE"],
    url: "/mcp",
    handler: async (_req, reply) => reply.header("Allow", "POST").code(405).send(),
  });
  app.post<{ Body: Buffer }>(
    "/mcp",
    {
      async onRequest(req, reply) {
        const method = req.headers["mcp-method"];
        const name = req.headers["mcp-name"];
        if (!["localhost", host, "[::1]"].includes(req.hostname)) return reply.code(403).send();
        if (req.headers["mcp-protocol-version"] !== "2026-07-28" || typeof method !== "string")
          return reply.code(400).send();
        req.log.info({ method, name }, "MCP request");
        if (method !== "tools/call") return;
        if (name === blockedTool) return reply.code(403).send({ error: "Tool blocked by gateway" });
        // This catalog uses plain ASCII tool names only.
        if (typeof name !== "string" || !/^[A-Za-z0-9_-]+$/.test(name)) return reply.code(400).send();
      },
    },
    async (req, reply) => {
      const start = next;
      next = (next + 1) % ports.length;
      const candidates = [...ports.slice(start), ...ports.slice(0, start)];
      for (const port of candidates) {
        try {
          const response = await forward(port, req);
          req.log.info({ port, method: req.headers["mcp-method"] }, "Catalog response");
          for (const name of ["content-type", "mcp-protocol-version", "cache-control"]) {
            const value = response.headers[name];
            if (value !== undefined) reply.header(name, value);
          }
          return reply
            .header("x-catalog-port", port)
            .code(response.statusCode ?? 502)
            .send(response);
        } catch (error) {
          req.log.warn({ port, err: error }, "Catalog request failed");
          // A reset or timeout could mean a tool already ran. Only retry before connection.
          if (!(error instanceof Error && "code" in error && error.code === "ECONNREFUSED")) {
            return reply.code(502).send({ error: "Catalog request failed" });
          }
        }
      }
      return reply.code(503).send({ error: "No catalog available" });
    },
  );
  return app;
}

if (import.meta.main) {
  const ports = (process.env.CATALOG_PORTS ?? "3101,3102").split(",").map(Number);
  await buildGateway(ports, true).listen({ host, port: Number(process.env.PORT ?? 3200) });
}
