import { randomBytes } from "node:crypto";
import { createToolRegistry, runAgent } from "@oam/harness";
import { connectMcp, createPolicy } from "@oam/mcp-client-adapter";
import { createScriptedProvider } from "@oam/model";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { buildApp } from "./server.js";

const testPolicy = createPolicy({ servers: { catalog: { default: "allow" } } });
const key = randomBytes(32);
let app: ReturnType<typeof buildApp>;
let url: URL;
beforeEach(async () => {
  app = buildApp(key);
  url = new URL("/mcp", await app.listen({ host: "127.0.0.1", port: 0 }));
});
afterEach(async () => {
  vi.restoreAllMocks();
  await app.close();
});

async function reserve(params: Record<string, unknown> = {}, sku = "RUN-01") {
  const response = await fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-method": "tools/call",
      "mcp-name": "reserve_item",
      "mcp-protocol-version": "2026-07-28",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: params.requestState ? 2 : 1,
      method: "tools/call",
      params: {
        _meta: {
          "io.modelcontextprotocol/protocolVersion": "2026-07-28",
          "io.modelcontextprotocol/clientCapabilities": { elicitation: { form: {} } },
        },
        name: "reserve_item",
        arguments: { sku },
        ...params,
      },
    }),
  });
  return response.json();
}

const answers = { inputResponses: { variant: { action: "accept", content: { size: "8" } } } };

async function begin() {
  const initial = await reserve();
  expect(initial).toMatchObject({
    result: {
      resultType: "input_required",
      requestState: expect.any(String),
      inputRequests: { variant: { method: "elicitation/create" } },
    },
  });
  return (initial as { result: { requestState: string } }).result.requestState;
}

it("resumes on a fresh catalog with only the signing key in common", async () => {
  const requestState = await begin();
  await app.close();
  app = buildApp(key);
  url = new URL("/mcp", await app.listen({ host: "127.0.0.1", port: 0 }));
  expect(await reserve({ requestState, ...answers })).toMatchObject({
    result: {
      resultType: "complete",
      structuredContent: { sku: "RUN-01", size: "8", colour: "blue", status: "reserved" },
    },
  });
});

it("rejects a changed signature", async () => {
  const token = await begin();
  const i = token.lastIndexOf(".") + 1;
  const requestState = token.slice(0, i) + (token[i] === "A" ? "B" : "A") + token.slice(i + 1);
  expect(await reserve({ requestState, ...answers })).toMatchObject({ error: { code: -32602 } });
});

it("rejects an expired token", async () => {
  const requestState = await begin();
  vi.spyOn(Date, "now").mockReturnValue(Date.now() + 301_000);
  expect(await reserve({ requestState, ...answers })).toMatchObject({ error: { code: -32602 } });
});

it("rejects missing state, a substituted SKU and invalid choices", async () => {
  const requestState = await begin();
  const failed = { result: { isError: true } };
  expect(
    await reserve({
      requestState,
      inputResponses: { variant: { action: "accept", content: { size: "8", colour: "black" } } },
    }),
  ).toMatchObject(failed);
  expect(await reserve(answers)).toMatchObject(failed);
  expect(await reserve({ requestState, ...answers }, "RUN-02")).toMatchObject(failed);
  expect(
    await reserve({ requestState, inputResponses: { variant: { action: "accept", content: { size: "99" } } } }),
  ).toMatchObject(failed);
});

async function runReservations(skus: string[], respond: boolean) {
  await using mcp = await connectMcp([{ name: "catalog", url }]);
  const tools = createToolRegistry(await mcp.listTools(testPolicy));
  const provider = createScriptedProvider({
    turns: [
      { function_calls: skus.map((sku) => ({ name: "catalog__reserve_item", arguments: { sku } })) },
      { text: "Done" },
    ],
  });
  const outputs = [];
  const fields = [];
  for await (const event of runAgent({ tools, provider, input: "Reserve trainers" })) {
    if (event.type === "user_input_requested") {
      fields.push(event.field);
      const sku = JSON.parse(event.call.arguments).sku;
      if (respond) event.respond(event.field === "colour" ? "black" : sku === "RUN-01" ? "7" : "9");
    }
    if (event.type === "tool_end") outputs.push(JSON.parse(event.output.output as string));
  }
  return { fields, outputs };
}

it("routes concurrent prompts to their own call and emits one final output per call", async () => {
  const { fields, outputs } = await runReservations(["RUN-01", "RUN-02"], true);
  expect(outputs).toEqual([
    { sku: "RUN-01", size: "7", colour: "blue", status: "reserved" },
    { sku: "RUN-02", size: "9", colour: "black", status: "reserved" },
  ]);
  expect(fields.sort()).toEqual(["colour", "size", "size"]);
});

it("cancels a skipped prompt without reserving", async () => {
  const { outputs } = await runReservations(["RUN-01"], false);
  expect(outputs).toEqual([{ error: expect.stringMatching(/cancelled/) }]);
});
