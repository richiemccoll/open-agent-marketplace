import { once } from "node:events";
import { createServer } from "node:http";
import { text } from "node:stream/consumers";
import { fileURLToPath } from "node:url";
import { createToolRegistry, runTool, type ToolRegistry } from "@oam/harness";
import { expect, it } from "vitest";
import { connectMcp, createPolicy, parseConfig } from "./index.js";

const testPolicy = createPolicy({
  servers: {
    a: { default: "allow" },
    b: { default: "allow" },
    broken: { default: "allow" },
    ok: { default: "allow" },
    ref: { default: "allow" },
    remote: { default: "allow" },
  },
});
const raw = fileURLToPath(new URL("../../../apps/mcp-raw-demo/src/server.ts", import.meta.url));
const server = { command: process.execPath, args: [raw] };
const quote = { amountMinor: 5000, from: "GBP", to: "EUR" };

async function call(registry: ToolRegistry, name: string, args: object) {
  const result = await runTool(registry, {
    type: "function_call",
    id: "fc_1",
    call_id: "c1",
    name,
    arguments: JSON.stringify(args),
    status: "completed",
  });
  expect(result.call_id).toBe("c1");
  return result.output;
}

it("preserves constraints, structured results and text-only errors on two servers", async () => {
  await using mcp = await connectMcp([
    { name: "a", ...server },
    { name: "b", ...server },
  ]);
  const registry = createToolRegistry(await mcp.listTools(testPolicy));
  expect(registry.get("a__convert_currency")?.parameters).toEqual({
    type: "object",
    additionalProperties: false,
    required: ["amountMinor", "from", "to"],
    properties: {
      amountMinor: { type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER },
      from: { type: "string", enum: ["EUR", "USD", "GBP"] },
      to: { type: "string", enum: ["EUR", "USD", "GBP"] },
    },
  });
  expect(await call(registry, "a__convert_currency", quote)).toBe('{"amountMinor":6000,"currency":"EUR"}');
  expect(await call(registry, "b__convert_currency", { ...quote, amountMinor: 0 })).toBe(
    '{"amountMinor":0,"currency":"EUR"}',
  );
  expect(await call(registry, "a__convert_currency", { ...quote, amountMinor: Number.MAX_SAFE_INTEGER })).toBe(
    '{"error":"Converted amount exceeds the safe integer range."}',
  );
});

it("calls the official Everything server over stdio", async () => {
  const entry = fileURLToPath(
    new URL("../node_modules/@modelcontextprotocol/server-everything/dist/index.js", import.meta.url),
  );
  await using mcp = await connectMcp([{ name: "ref", command: process.execPath, args: [entry] }]);
  const registry = createToolRegistry(await mcp.listTools(testPolicy));
  expect(await call(registry, "ref__echo", { message: "hello" })).toBe("Echo: hello");
});

it("rejects ambiguous transports and duplicate names before launch", () => {
  const fx = { ...server, name: "fx" };
  expect(() => parseConfig({ servers: [fx, fx] })).toThrow(/Duplicate/);
  expect(() => parseConfig({ servers: [{ ...fx, url: "http://localhost" }] })).toThrow(/command/);
  expect(() => parseConfig({ servers: [{ name: "fx", url: "file:///tmp" }] })).toThrow(/HTTP/);
});

it("reports a stdio process crash as a tool output and keeps the other server usable", async () => {
  const script = `
    import {createInterface} from "node:readline";
    import {handleLine} from "${new URL("../../../apps/mcp-raw-demo/src/server.ts", import.meta.url)}";
    for await (const line of createInterface({input:process.stdin})) {
      if (JSON.parse(line).method==="tools/call") process.exit(1);
      console.log(JSON.stringify(handleLine(line)));
    }
  `;
  await using mcp = await connectMcp([
    { name: "broken", command: process.execPath, args: ["--input-type=module", "-e", script] },
    { name: "ok", ...server },
  ]);
  const registry = createToolRegistry(await mcp.listTools(testPolicy));
  expect(await call(registry, "broken__convert_currency", quote)).toMatch(/"error":.*closed/i);
  expect(await call(registry, "ok__convert_currency", quote)).toContain('"amountMinor":6000');
});

it.each([0, 60000])("uses Streamable HTTP and respects a list TTL of %i ms", async (ttlMs) => {
  const methods: string[] = [];
  const http = createServer(async (req, res) => {
    const { id, method, params } = JSON.parse(await text(req));
    methods.push(method);
    const cache = { ttlMs, cacheScope: "public" };
    const tool = {
      name: "read",
      inputSchema: { type: "object" },
      outputSchema: { type: "object", properties: { count: { type: "integer" } }, required: ["count"] },
    };
    const payload =
      method === "server/discover"
        ? { ...cache, supportedVersions: ["2026-07-28"], capabilities: { tools: {} } }
        : method === "tools/list"
          ? { ...cache, tools: [tool] }
          : { content: [{ type: "text", text: "count" }], structuredContent: { count: params.arguments.count } };
    const result = {
      resultType: "complete",
      _meta: { "io.modelcontextprotocol/serverInfo": { name: "http", version: "1" } },
      ...payload,
    };
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ jsonrpc: "2.0", id, result }));
  });
  http.listen(0, "127.0.0.1");
  await once(http, "listening");
  try {
    const address = http.address();
    if (!address || typeof address === "string") throw new Error("Missing HTTP address");
    await using mcp = await connectMcp(
      parseConfig({ servers: [{ name: "remote", url: `http://127.0.0.1:${address.port}/mcp` }] }),
    );
    await mcp.listTools(testPolicy);
    const registry = createToolRegistry(await mcp.listTools(testPolicy));
    expect(methods).toEqual(["server/discover", "tools/list", ...(ttlMs === 0 ? ["tools/list"] : [])]);
    expect(await call(registry, "remote__read", { count: 3 })).toBe('{"count":3}');
    expect(await call(registry, "remote__read", { count: "bad" })).toMatch(/"error":.*(schema|integer)/i);
  } finally {
    await http[Symbol.asyncDispose]();
  }
});
it("rejects names that exceed the provider limit after namespacing", async () => {
  await using mcp = await connectMcp([{ name: "a".repeat(60), ...server }]);
  const tools = await mcp.listTools(testPolicy);
  expect(() => createToolRegistry(tools)).toThrow(/Invalid tool name/);
});
