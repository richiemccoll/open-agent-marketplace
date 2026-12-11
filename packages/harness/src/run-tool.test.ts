import type { FunctionCallItem } from "@oam/model";
import { describe, expect, it, vi } from "vitest";
import { runTool } from "./run-tool.js";
import { createToolRegistry, type Tool } from "./tools.js";

// TASK-012 step 12.3: see internal/docs/backlog/E02-agent-harness/TASK-012.md → Breakdown.

function call(name: string, args: string, callId = "call_1_0"): FunctionCallItem {
  return { type: "function_call", id: `fc_${callId}`, call_id: callId, name, arguments: args, status: "completed" };
}

function tool(name: string, execute: Tool["execute"]): Tool {
  return { name, description: name, parameters: { type: "object" }, execute };
}

describe("runTool: success", () => {
  it("passes the parsed arguments and the call_id to execute", async () => {
    const execute = vi.fn(() => "ok");
    const registry = createToolRegistry([tool("get_price", execute)]);

    await runTool(registry, call("get_price", '{"sku":"espresso"}', "call_7"));

    expect(execute).toHaveBeenCalledWith({ sku: "espresso" }, { callId: "call_7" });
  });

  it("returns a function_call_output keyed by the call's call_id", async () => {
    const registry = createToolRegistry([tool("get_price", () => "300")]);

    expect(await runTool(registry, call("get_price", "{}", "call_7"))).toEqual({
      type: "function_call_output",
      call_id: "call_7",
      output: "300",
    });
  });

  it("passes a string result through unchanged", async () => {
    const registry = createToolRegistry([tool("echo", () => "already a string")]);
    expect((await runTool(registry, call("echo", "{}"))).output).toBe("already a string");
  });

  it("JSON-encodes any other result", async () => {
    const registry = createToolRegistry([tool("get_price", () => ({ price_minor: 300, currency: "EUR" }))]);
    expect((await runTool(registry, call("get_price", "{}"))).output).toBe('{"price_minor":300,"currency":"EUR"}');
  });

  it("awaits an async execute", async () => {
    const registry = createToolRegistry([tool("slow", async () => ({ done: true }))]);
    expect((await runTool(registry, call("slow", "{}"))).output).toBe('{"done":true}');
  });
});

describe("runTool: failures become outputs, never exceptions", () => {
  async function errorOf(registry: ReturnType<typeof createToolRegistry>, item: FunctionCallItem) {
    const result = await runTool(registry, item);
    expect(result.call_id).toBe(item.call_id);
    return JSON.parse(result.output as string) as { error: string };
  }

  it("reports an unknown tool", async () => {
    expect(await errorOf(createToolRegistry([]), call("launch_rockets", "{}"))).toEqual({
      error: "Unknown tool: launch_rockets",
    });
  });

  it("reports arguments that aren't JSON", async () => {
    const execute = vi.fn();
    const { error } = await errorOf(createToolRegistry([tool("get_price", execute)]), call("get_price", "{sku:"));

    expect(error).toMatch(/^Invalid arguments: /);
    expect(execute).not.toHaveBeenCalled();
  });

  it.each([
    ["an array", "[1,2]"],
    ["a string", '"espresso"'],
    ["null", "null"],
  ])("reports arguments that are %s, not an object", async (_case, args) => {
    const { error } = await errorOf(createToolRegistry([tool("get_price", vi.fn())]), call("get_price", args));
    expect(error).toMatch(/^Invalid arguments: /);
  });

  it("reports a synchronous throw from execute", async () => {
    const registry = createToolRegistry([
      tool("get_price", () => {
        throw new Error("price service down");
      }),
    ]);
    expect(await errorOf(registry, call("get_price", "{}"))).toEqual({ error: "price service down" });
  });

  it("reports a rejected promise from execute", async () => {
    const registry = createToolRegistry([tool("get_price", () => Promise.reject(new Error("timeout")))]);
    expect(await errorOf(registry, call("get_price", "{}"))).toEqual({ error: "timeout" });
  });
});
