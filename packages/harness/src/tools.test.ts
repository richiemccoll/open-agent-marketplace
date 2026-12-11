import { fileURLToPath } from "node:url";
import { validateAgainst } from "@oam/test-kit";
import { describe, expect, it } from "vitest";
import { createToolRegistry, type Tool, ToolDefinitionError } from "./tools.js";

// TASK-012 step 12.1: see internal/docs/backlog/E02-agent-harness/TASK-012.md → Breakdown.

const spec = fileURLToPath(new URL("../../test-kit/schemas/open-responses/2026-04-24/openapi.json", import.meta.url));
const functionToolSchema = `${spec}#/components/schemas/FunctionToolParam`;

function tool(name: string, overrides: Partial<Tool> = {}): Tool {
  return {
    name,
    description: `The ${name} tool.`,
    parameters: { type: "object", properties: { sku: { type: "string" } }, required: ["sku"] },
    execute: () => "ok",
    ...overrides,
  };
}

describe("createToolRegistry", () => {
  it("looks tools up by name", () => {
    const price = tool("get_price");
    const registry = createToolRegistry([price, tool("check_stock")]);

    expect(registry.get("get_price")).toBe(price);
    expect(registry.get("missing")).toBeUndefined();
  });

  it("rejects duplicate names", () => {
    expect(() => createToolRegistry([tool("get_price"), tool("get_price")])).toThrow(ToolDefinitionError);
  });

  it.each([
    ["empty", ""],
    ["a space", "get price"],
    ["a dot", "shop.get_price"],
    ["65 characters", "a".repeat(65)],
  ])("rejects a name with %s (spec pattern ^[a-zA-Z0-9_-]{1,64}$)", (_case, name) => {
    expect(() => createToolRegistry([tool(name)])).toThrow(ToolDefinitionError);
  });

  it("accepts letters, digits, _ and - up to 64 characters", () => {
    expect(() => createToolRegistry([tool("Get-Price_2"), tool("a".repeat(64))])).not.toThrow();
  });

  it("allows an empty registry", () => {
    expect(createToolRegistry([]).toOpenResponsesTools()).toEqual([]);
  });

  it("rejects a tool whose parameters schema can't be compiled (12.5)", () => {
    expect(() => createToolRegistry([tool("get_price", { parameters: { type: "not-a-type" } })])).toThrow(
      ToolDefinitionError,
    );
  });
});

describe("validateArguments (12.5)", () => {
  const registry = createToolRegistry([tool("get_price")]);

  it("returns no messages for valid arguments", () => {
    expect(registry.validateArguments("get_price", { sku: "espresso" })).toEqual([]);
  });

  it("returns Ajv's messages for invalid arguments", () => {
    expect(registry.validateArguments("get_price", { sku: 42 })).toEqual(["/sku must be string"]);
  });

  it("throws for a tool that isn't registered", () => {
    expect(() => registry.validateArguments("missing", {})).toThrow("Unknown tool: missing");
  });
});

describe("toOpenResponsesTools", () => {
  it("maps each tool to an Open Responses function tool, in registration order", () => {
    const registry = createToolRegistry([tool("get_price"), tool("check_stock")]);

    expect(registry.toOpenResponsesTools()).toEqual([
      {
        type: "function",
        name: "get_price",
        description: "The get_price tool.",
        parameters: { type: "object", properties: { sku: { type: "string" } }, required: ["sku"] },
        strict: false,
      },
      {
        type: "function",
        name: "check_stock",
        description: "The check_stock tool.",
        parameters: { type: "object", properties: { sku: { type: "string" } }, required: ["sku"] },
        strict: false,
      },
    ]);
  });

  it("produces schema-valid FunctionToolParam objects", async () => {
    for (const mapped of createToolRegistry([tool("get_price")]).toOpenResponsesTools()) {
      expect(await validateAgainst(functionToolSchema, mapped)).toEqual({ valid: true, issues: [] });
    }
  });

  it("does not leak execute into the request", () => {
    const [mapped] = createToolRegistry([tool("get_price")]).toOpenResponsesTools();
    expect(mapped).not.toHaveProperty("execute");
  });
});
