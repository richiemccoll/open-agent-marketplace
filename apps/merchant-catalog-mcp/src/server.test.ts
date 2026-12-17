import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { createToolRegistry, runAgent } from "@oam/harness";
import { connectMcp, createPolicy } from "@oam/mcp-client-adapter";
import { createScriptedProvider, loadScript } from "@oam/model";
import { decodeBody, readExchanges, recordHttp } from "@oam/test-kit";
import Ajv2020 from "ajv/dist/2020.js";
import { getGlobalDispatcher, setGlobalDispatcher } from "undici";
import { afterAll, beforeAll, expect, it } from "vitest";
import { buildApp } from "./server.js";

const testPolicy = createPolicy({ servers: { catalog: { default: "allow" } } });
const version = "2026-07-28";
const app = buildApp();
const client = new Client({ name: "catalog-test", version: "1" }, { versionNegotiation: { mode: { pin: version } } });
let url: URL;
beforeAll(async () => {
  url = new URL("/mcp", await app.listen({ host: "127.0.0.1", port: 0 }));
  await client.connect(new StreamableHTTPClientTransport(url));
});
afterAll(async () => {
  await client.close();
  await app.close();
});

const pace = { sku: "RUN-01", name: "Pace running shoes", priceMinor: 5999, currency: "GBP" };

it("validates both structured results against the advertised output schemas", async () => {
  const { tools } = await client.listTools();
  const ajv = new Ajv2020.default({ strict: false });
  for (const [name, args] of [
    ["search_products", { query: "  RUNNING  shoes ", maxPrice: 5999 }],
    ["get_product", { sku: pace.sku }],
  ] as const) {
    const definition = tools.find((t) => t.name === name);
    const schema = definition?.outputSchema;
    if (!schema) throw new Error(`Missing ${name} output schema`);
    const result = await client.callTool({ name, arguments: args });
    const expected = name === "get_product" ? pace : { products: [pace], total: 1 };
    expect(result.structuredContent).toEqual(expected);
    expect(
      ajv.validate(
        { ...schema, $schema: schema.$schema ?? "https://json-schema.org/draft/2020-12/schema" },
        result.structuredContent,
      ),
    ).toBe(true);
    expect(result.content).toEqual([{ type: "text", text: JSON.stringify(expected) }]);
  }
});

it("limits results, orders ties by SKU and counts all matches", async () => {
  const search = (args: Record<string, unknown>) => client.callTool({ name: "search_products", arguments: args });
  const result = await search({ query: "running shoes" });
  expect(result.structuredContent).toEqual({
    total: 6,
    products: ["RUN-01", "RUN-02", "RUN-03", "RUN-04", "RUN-06"].map((sku) => expect.objectContaining({ sku })),
  });
  expect((await search({ query: "shoes", maxPrice: 0 })).structuredContent).toEqual({ total: 0, products: [] });
});

it.each([
  { query: "  " },
  { query: "x".repeat(101) },
  { query: "shoes", maxPrice: -1 },
  { query: "shoes", maxPrice: 1.5 },
  { query: "shoes", maxPrice: "80" },
  { query: "shoes", extra: true },
])("rejects invalid arguments %#", async (args) => {
  expect(await client.callTool({ name: "search_products", arguments: args })).toMatchObject({ isError: true });
});

it("reports unknown SKUs as recoverable errors", async () => {
  expect(await client.callTool({ name: "get_product", arguments: { sku: "UNKNOWN" } })).toMatchObject({
    isError: true,
    content: [{ type: "text", text: expect.stringContaining("search_products") }],
  });
});

it("lists and reads the same product as a JSON resource", async () => {
  const uri = "catalog://product/RUN-01";
  expect((await client.listResources()).resources.map((r) => r.uri)).toContain(uri);
  expect((await client.readResource({ uri })).contents).toEqual([
    { uri, mimeType: "application/json", text: JSON.stringify(pace) },
  ]);
});

it.each(["GET", "DELETE"])("rejects legacy %s session requests", async (method) => {
  const response = await fetch(url, { method });
  expect(response.status).toBe(405);
  expect(response.headers.get("allow")).toBe("POST");
});

it.each([undefined, "2025-11-25"])("rejects a missing or inconsistent version header (%s)", async (header) => {
  const response = await fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-method": "tools/list",
      ...(header && { "mcp-protocol-version": header }),
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/list",
      params: {
        _meta: { "io.modelcontextprotocol/protocolVersion": version, "io.modelcontextprotocol/clientCapabilities": {} },
      },
    }),
  });
  expect(response.status).toBe(400);
  expect(await response.json()).toMatchObject({ error: { code: expect.any(Number) } });
});

it("records the harness discovering and using the catalog for a strict £80 budget", async () => {
  const dir = await mkdtemp(join(tmpdir(), "oam-catalog-"));
  const file = join(dir, "catalog.jsonl");
  const original = getGlobalDispatcher();
  const recorder = recordHttp(file);
  try {
    setGlobalDispatcher(recorder);
    await using mcp = await connectMcp([{ name: "catalog", url }]);
    const tools = createToolRegistry(await mcp.listTools(testPolicy));
    const script = await loadScript(fileURLToPath(new URL("../running-shoes.yaml", import.meta.url)));
    const provider = createScriptedProvider(script);
    const run = runAgent({ provider, tools, input: "Find me running shoes under £80" });
    let answer = "";
    for await (const event of run) {
      if (event.type === "result" && event.result.status === "completed") answer = event.result.text;
    }
    expect(answer).toContain("Pace costs £59.99");
    const exchanges = readExchanges(file);
    expect(exchanges.map((e) => e.request.headers["mcp-method"])).toEqual([
      "server/discover",
      "tools/list",
      "tools/call",
    ]);
    for (const { request, response } of exchanges) {
      expect(request.headers["mcp-protocol-version"]).toBe(version);
      expect(response.headers["mcp-protocol-version"]).toBe(version);
    }
    const last = exchanges.at(-1);
    if (!last?.request.body) throw new Error("Missing tool request");
    expect(JSON.parse(decodeBody(last.request.body).toString()).params).toMatchObject({
      name: "search_products",
      arguments: { query: "running shoes", maxPrice: 7999 },
    });
    const { products } = JSON.parse(decodeBody(last.response.body).toString()).result.structuredContent;
    expect(products.map((p: typeof pace) => p.priceMinor)).toEqual([5999, 7499, 7499]);
  } finally {
    setGlobalDispatcher(original);
    await recorder.close();
    await rm(dir, { recursive: true, force: true });
  }
});
