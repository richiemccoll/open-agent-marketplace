import Fastify, { type FastifyInstance } from "fastify";

export const SSE_BODY = [
  ": keep-alive comment",
  "event: delta",
  "id: 1",
  'data: {"text":"hel',
  'data: lo"}',
  "",
  "data: plain",
  "",
  "",
].join("\n");

/** A tiny local server used only by test-kit's own tests. */
export async function startEchoServer(): Promise<{ app: FastifyInstance; origin: string }> {
  const app = Fastify();
  app.addContentTypeParser("text/plain", { parseAs: "string" }, (_req, body, done) => done(null, body));
  app.all("/echo", async (req) => ({ method: req.method, query: req.query, body: req.body ?? null }));
  app.get("/binary", async (_req, reply) => reply.type("application/octet-stream").send(Buffer.from([0, 255, 128, 1])));
  app.get("/events", async (_req, reply) => reply.type("text/event-stream").send(SSE_BODY));
  const origin = await app.listen({ host: "127.0.0.1", port: 0 });
  return { app, origin };
}
