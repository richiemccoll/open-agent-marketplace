import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { createServer, request } from "node:http";
import { createInterface } from "node:readline";
import { connectMcp, createPolicy } from "@oam/mcp-client-adapter";
import { beforeAll, expect, it, vi } from "vitest";
import { buildGateway } from "./server.js";

const testPolicy = createPolicy({ servers: { shop: { default: "allow" } } });
const key = randomBytes(32).toString("hex");
const headers = {
  "content-type": "application/json",
  accept: "application/json, text/event-stream",
  "mcp-protocol-version": "2026-07-28",
  "mcp-method": "tools/call",
};

beforeAll(() => {
  // Exercise the standalone catalog even when Vitest runs before a workspace build.
  execFileSync("pnpm", ["exec", "tsc", "--build", "apps/merchant-catalog-mcp"]);
});

async function startReplica() {
  const child = spawn(process.execPath, ["apps/merchant-catalog-mcp/dist/server.js"], {
    env: { ...process.env, PORT: "0", OAM_CATALOG_DB: ":memory:", OAM_CATALOG_STATE_KEY: key },
    stdio: ["ignore", "pipe", "inherit"],
  });
  async function stop() {
    if (child.exitCode !== null || child.signalCode !== null) return;
    const exited = once(child, "exit");
    child.kill();
    await exited;
  }
  try {
    for await (const line of createInterface({ input: child.stdout })) {
      const match = line.match(/listening at http:\/\/127\.0\.0\.1:(\d+)\/mcp/);
      if (match) return { port: Number(match[1]), stop, [Symbol.asyncDispose]: stop };
    }
    throw new Error("Catalog exited before listening");
  } catch (error) {
    await stop();
    throw error;
  }
}

it("blocks a tool from headers before the client sends any body bytes", async () => {
  const gateway = buildGateway([3101]);
  const address = await gateway.listen({ host: "127.0.0.1", port: 0 });
  try {
    const status = await new Promise((resolve, reject) => {
      const req = request(
        `${address}/mcp`,
        { method: "POST", headers: { ...headers, "mcp-name": "get_product", "content-length": 512 }, agent: false },
        (res) => {
          resolve(res.statusCode);
          res.resume();
          req.destroy();
        },
      );
      req.on("error", reject);
      req.setTimeout(2000, () => req.destroy(new Error("Gateway waited for a body")));
      req.flushHeaders();
    });
    expect(status).toBe(403);
  } finally {
    await gateway.close();
  }
});

it("alternates calls, caches discovery and resumes a reservation after losing a replica", async () => {
  await using first = await startReplica();
  await using second = await startReplica();
  const gateway = buildGateway([first.port, second.port]);
  const routes: Array<[string, number]> = [];
  gateway.addHook("onResponse", async (req, reply) => {
    routes.push([String(req.headers["mcp-method"]), Number(reply.getHeader("x-catalog-port"))]);
  });
  const url = new URL("/mcp", await gateway.listen({ host: "127.0.0.1", port: 0 }));
  try {
    await using mcp = await connectMcp([{ name: "shop", url }]);
    const tools = await mcp.listTools(testPolicy);
    await mcp.listTools(testPolicy);
    expect(routes).toEqual([
      ["server/discover", first.port],
      ["tools/list", second.port],
    ]);
    const search = tools.find((t) => t.name === "shop__search_products");
    const reserve = tools.find((t) => t.name === "shop__reserve_item");
    if (!search || !reserve) throw new Error("Catalog tools unavailable");
    const context = { signal: AbortSignal.timeout(4000), callId: "search" };
    for (let i = 0; i < 2; i++) {
      expect(await search.execute({ query: "running shoes", maxPrice: 7999 }, context)).toMatchObject({ total: 3 });
    }
    expect(routes.slice(2)).toEqual([
      ["tools/call", first.port],
      ["tools/call", second.port],
    ]);
    const result = await reserve.execute(
      { sku: "RUN-01" },
      {
        ...context,
        callId: "reserve",
        requestInput: async () => {
          await first.stop();
          return "8";
        },
      },
    );
    expect(result).toMatchObject({ status: "reserved", colour: "blue", size: "8" });
    // The next round-robin slot now points at the stopped process.
    expect(await search.execute({ query: "walking" }, context)).toMatchObject({ total: 1 });
    expect(routes.slice(4)).toEqual([
      ["tools/call", first.port],
      ["tools/call", second.port],
      ["tools/call", second.port],
    ]);
    await second.stop();
    const unavailable = await fetch(url, {
      method: "POST",
      headers: { ...headers, "mcp-name": "search_products" },
      body: "{}",
    });
    expect(unavailable.status).toBe(503);
  } finally {
    await gateway.close();
  }
});

it("refreshes the catalog list only after its advertised TTL", async () => {
  await using replica = await startReplica();
  const gateway = buildGateway([replica.port]);
  let lists = 0;
  gateway.addHook("onRequest", async (req) => {
    if (req.headers["mcp-method"] === "tools/list") lists++;
  });
  const url = new URL("/mcp", await gateway.listen({ host: "127.0.0.1", port: 0 }));
  const now = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(now);
  try {
    await using mcp = await connectMcp([{ name: "shop", url }]);
    await mcp.listTools(testPolicy);
    clock.mockReturnValue(now + 59_999);
    await mcp.listTools(testPolicy);
    expect(lists).toBe(1);
    clock.mockReturnValue(now + 60_001);
    await mcp.listTools(testPolicy);
    expect(lists).toBe(2);
  } finally {
    clock.mockRestore();
    await gateway.close();
  }
});

it("does not replay a tool call when a replica disconnects after receiving it", async () => {
  let received = 0;
  await using replica = createServer(async (req, res) => {
    for await (const _ of req) {
      /* consume the request */
    }
    received++;
    res.destroy();
  });
  replica.listen(0, "127.0.0.1");
  await once(replica, "listening");
  const address = replica.address();
  if (!address || typeof address === "string") throw new Error("Missing replica address");
  const gateway = buildGateway([address.port, address.port]);
  try {
    const response = await gateway.inject({
      method: "POST",
      url: "/mcp",
      headers: { ...headers, "mcp-name": "reserve_item" },
      payload: "{}",
    });
    expect(response.statusCode).toBe(502);
    expect(received).toBe(1);
  } finally {
    await gateway.close();
  }
});
