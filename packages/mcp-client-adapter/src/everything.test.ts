import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";
import { createToolRegistry, runTool, type ToolRegistry } from "@oam/harness";
import { afterAll, beforeAll, expect, it } from "vitest";
import { connectMcp, createPolicy } from "./index.js";

let connection: Awaited<ReturnType<typeof connectMcp>>;
let registry: ToolRegistry;

beforeAll(async () => {
  const entry = fileURLToPath(
    new URL("../node_modules/@modelcontextprotocol/server-everything/dist/index.js", import.meta.url),
  );
  connection = await connectMcp([{ name: "ref", command: process.execPath, args: [entry] }]);
  const policy = createPolicy({ servers: { ref: { default: "allow", tools: { "get-env": "deny" } } } });
  registry = createToolRegistry(await connection.listTools(policy));
});

afterAll(async () => connection?.[Symbol.asyncDispose]());

async function call(name: string, args: object = {}) {
  const result = await runTool(
    registry,
    {
      type: "function_call",
      id: "fc_1",
      call_id: "c1",
      name: `ref__${name}`,
      arguments: JSON.stringify(args),
      status: "completed",
    },
    { requestInput: async () => undefined },
  );
  return String(result.output);
}

const textCases = [
  ["echo", { message: "hello" }, "Echo: hello"],
  ["get-sum", { a: 2, b: 5 }, "The sum of 2 and 5 is 7."],
  ["get-annotated-message", { messageType: "success" }, "Operation completed successfully"],
  ["trigger-list-changed", { list: "tools" }, "notifications/tools/list_changed"],
  ["trigger-log-messages", {}, "8 levels"],
  ["trigger-long-running-operation", { duration: 0.01, steps: 1 }, "Long running operation completed"],
  ["trigger-resource-update", { uri: "demo://resource/dynamic/text/1" }, "notifications/resources/updated"],
  ["trigger-event", {}, "custom-event"],
] as const;

const unsupported = [
  ["get-roots-list", {}, "roots/list"],
  ["trigger-url-elicitation", { url: "https://example.invalid/" }, "elicitation/create"],
  ["trigger-sampling-request", { prompt: "hello" }, "sampling/createMessage"],
  ["simulate-research-query", { topic: "shoes" }, "extensions"],
  ["trigger-sampling-request-async", { prompt: "hello" }, "extensions"],
  ["trigger-elicitation-request-async", {}, "extensions"],
] as const;

it("accounts for every discovered reference tool", () => {
  const expected = [
    ...textCases.map(([name]) => name),
    ...unsupported.map(([name]) => name),
    "get-structured-content",
    "get-header-params",
    "get-resource-links",
    "get-resource-reference",
    "get-tiny-image",
    "gzip-file-as-resource",
    "trigger-elicitation-request",
    "trigger-multi-step-elicitation",
    "get-env",
  ];
  expect(
    registry
      .toOpenResponsesTools()
      .map((t) => t.name)
      .sort(),
  ).toEqual(expected.map((name) => `ref__${name}`).sort());
});

it.each(textCases)("returns text from %s", async (name, args, expected) => {
  expect(await call(name, args)).toContain(expected);
});

it("validates structured results and preserves null for absent HTTP headers on stdio", async () => {
  expect(JSON.parse(await call("get-structured-content", { location: "Chicago" }))).toEqual({
    temperature: expect.any(Number),
    conditions: expect.any(String),
    humidity: expect.any(Number),
  });
  expect(JSON.parse(await call("get-header-params", { region: "eu" }))).toEqual({
    region: "eu",
    regionHeader: null,
    repeated: ["eu"],
  });
});

it("preserves resource links, embedded resources and image blocks", async () => {
  const links = JSON.parse(await call("get-resource-links", { count: 1 }));
  expect(links[1]).toMatchObject({ type: "resource_link", uri: expect.stringMatching(/^demo:/) });
  const reference = JSON.parse(await call("get-resource-reference"));
  expect(reference[1]).toMatchObject({ type: "resource", resource: { uri: expect.stringMatching(/^demo:/) } });
  const image = JSON.parse(await call("get-tiny-image"));
  expect(image[1]).toMatchObject({ type: "image", mimeType: "image/png", data: expect.stringMatching(/^iVBOR/) });
});

it("round-trips an offline gzip resource", async () => {
  const [block] = JSON.parse(
    await call("gzip-file-as-resource", { data: "data:text/plain,hello", outputType: "resource" }),
  );
  expect(block.resource.mimeType).toBe("application/gzip");
  expect(gunzipSync(Buffer.from(block.resource.blob, "base64")).toString()).toBe("hello");
});

it("declines forms requiring unsupported fields and keeps environment access disabled", async () => {
  expect(await call("trigger-elicitation-request")).toContain("declined");
  expect(JSON.parse(await call("trigger-multi-step-elicitation")).error).toContain("decline");
  expect(JSON.parse(await call("get-env"))).toEqual({ error: "Policy denied ref__get-env" });
});

it.each(unsupported)("reports missing capabilities for %s", async (name, args, capability) => {
  const { error } = JSON.parse(await call(name, args));
  expect(error).toContain(capability);
  expect(error).toMatch(/capabilit/i);
});
