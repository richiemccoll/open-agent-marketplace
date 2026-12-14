import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { handleLine } from "./server.js";

const meta = {
  "io.modelcontextprotocol/protocolVersion": "2026-07-28",
  "io.modelcontextprotocol/clientCapabilities": {},
};
function request(method: string, params: Record<string, unknown> = {}) {
  return handleLine(JSON.stringify({ jsonrpc: "2.0", id: 0, method, params: { _meta: meta, ...params } }));
}
function call(args: unknown) {
  return request("tools/call", { name: "convert_currency", arguments: args });
}

describe("MCP stateless requests", () => {
  it("advertises cacheable discovery and listing with identity", () => {
    const common = {
      id: 0,
      jsonrpc: "2.0",
      result: {
        resultType: "complete",
        ttlMs: 60000,
        cacheScope: "public",
        _meta: { "io.modelcontextprotocol/serverInfo": { name: "oam-mcp-raw-demo", version: "0.0.0" } },
      },
    };
    expect(request("server/discover")).toMatchObject({
      ...common,
      result: { ...common.result, supportedVersions: ["2026-07-28"], capabilities: { tools: {} } },
    });
    expect(request("tools/list")).toMatchObject({
      ...common,
      result: {
        ...common.result,
        tools: [{ name: "convert_currency", inputSchema: { type: "object" }, outputSchema: { type: "object" } }],
      },
    });
  });
  it("requires metadata independently on each request", () => {
    request("server/discover");
    for (const _meta of [null, {}, { "io.modelcontextprotocol/protocolVersion": "2026-07-28" }]) {
      expect(request("tools/list", { _meta })).toMatchObject({ error: { code: -32602 } });
    }
  });
  it("reports all supported versions on a mismatch", () => {
    expect(
      request("server/discover", { _meta: { ...meta, "io.modelcontextprotocol/protocolVersion": "2025-11-25" } }),
    ).toMatchObject({ id: 0, error: { code: -32022, data: { requested: "2025-11-25", supported: ["2026-07-28"] } } });
  });
  it("distinguishes malformed frames, unknown methods and invalid params", () => {
    expect(handleLine("{")).toMatchObject({ error: { code: -32700 } });
    expect(handleLine('{"jsonrpc":"2.0","id":null,"method":"tools/list"}')).toMatchObject({ error: { code: -32600 } });
    expect(request("unknown")).toMatchObject({ error: { code: -32601 } });
    expect(request("tools/call", { name: "missing" })).toMatchObject({ error: { code: -32602 } });
    expect(call([])).toMatchObject({ error: { code: -32602 } });
  });
  it("returns no response to notifications", () => {
    expect(handleLine('{"jsonrpc":"2.0","method":"notifications/cancelled","params":{"requestId":1}}')).toBeUndefined();
  });
});

describe("convert_currency", () => {
  it.each([
    [5000, "GBP", "EUR", 6000],
    [1250, "EUR", "USD", 1375],
    [110, "USD", "EUR", 100],
    [5, "EUR", "USD", 6],
    [0, "USD", "USD", 0],
  ] as const)("converts %i %s to %s in integer minor units", (amountMinor, from, to, expected) => {
    const structuredContent = { amountMinor: expected, currency: to };
    expect(call({ amountMinor, from, to })).toMatchObject({
      id: 0,
      result: {
        resultType: "complete",
        isError: false,
        structuredContent,
        content: [{ type: "text", text: JSON.stringify(structuredContent) }],
      },
    });
  });
  it.each([
    {},
    { amountMinor: -1 },
    { amountMinor: 1.2 },
    { amountMinor: "2" },
    { amountMinor: 1, from: "XXX" },
    { amountMinor: 1, extra: true },
    { amountMinor: Number.MAX_SAFE_INTEGER },
  ])("returns a tool error for invalid values %#", (args) => {
    expect(call({ from: "EUR", to: "USD", ...args })).toMatchObject({
      result: { resultType: "complete", isError: true },
    });
  });
});

it("replays the recorded stdio conversation byte for byte", () => {
  const read = (name: string) => readFileSync(new URL(`../fixtures/${name}.jsonl`, import.meta.url), "utf8");
  const stdout = execFileSync(process.execPath, [fileURLToPath(new URL("./server.ts", import.meta.url))], {
    input: read("requests"),
    encoding: "utf8",
    timeout: 5000,
  });
  expect(stdout).toBe(read("responses"));
});
