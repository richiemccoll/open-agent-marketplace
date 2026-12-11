import type { FunctionCallItem } from "@oam/model";
import { describe, expect, it, vi } from "vitest";
import { type RunToolOptions, runTool } from "./run-tool.js";
import { createToolRegistry, type Tool } from "./tools.js";

// TASK-012 steps 12.3, 12.5 and 12.6: see internal/docs/backlog/E02-agent-harness/TASK-012.md → Breakdown.

function call(name: string, args: string, callId = "call_1_0"): FunctionCallItem {
  return { type: "function_call", id: `fc_${callId}`, call_id: callId, name, arguments: args, status: "completed" };
}

function tool(name: string, execute: Tool["execute"], overrides: Partial<Tool> = {}): Tool {
  return { name, description: name, parameters: { type: "object" }, execute, ...overrides };
}

async function errorOf(
  registry: ReturnType<typeof createToolRegistry>,
  item: FunctionCallItem,
  options?: RunToolOptions,
) {
  const result = await runTool(registry, item, options);
  expect(result.call_id).toBe(item.call_id);
  return JSON.parse(result.output as string) as { error: string };
}

describe("runTool: success", () => {
  it("passes the parsed arguments, the call_id and an AbortSignal to execute", async () => {
    const execute = vi.fn(() => "ok");
    const registry = createToolRegistry([tool("get_price", execute)]);

    await runTool(registry, call("get_price", '{"sku":"espresso"}', "call_7"));

    expect(execute).toHaveBeenCalledWith({ sku: "espresso" }, { callId: "call_7", signal: expect.any(AbortSignal) });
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

// ── 12.5 Argument validation ────────────────────────────────────────────────

describe("runTool: argument validation", () => {
  const schema = {
    type: "object",
    properties: { operation: { enum: ["add", "divide"] }, a: { type: "number" }, b: { type: "number" } },
    required: ["operation", "a", "b"],
    additionalProperties: false,
  };

  it("runs execute when the arguments match the schema", async () => {
    const execute = vi.fn(() => "ok");
    const registry = createToolRegistry([tool("calculator", execute, { parameters: schema })]);

    await runTool(registry, call("calculator", '{"operation":"add","a":1,"b":2}'));
    expect(execute).toHaveBeenCalledOnce();
  });

  it("returns Ajv's messages and never calls execute when they don't", async () => {
    const execute = vi.fn();
    const registry = createToolRegistry([tool("calculator", execute, { parameters: schema })]);

    expect(await errorOf(registry, call("calculator", '{"operation":"modulo","a":"1"}'))).toEqual({
      error:
        "Invalid arguments: (root) must have required property 'b'; " +
        "/operation must be equal to one of the allowed values; /a must be number",
    });
    expect(execute).not.toHaveBeenCalled();
  });

  it("checks JSON syntax before the schema", async () => {
    const registry = createToolRegistry([tool("calculator", vi.fn(), { parameters: schema })]);
    const { error } = await errorOf(registry, call("calculator", "{oops"));

    expect(error).toMatch(/^Invalid arguments: /);
    expect(error).not.toContain("required property");
  });
});

// ── 12.6 Timeouts and cancellation ──────────────────────────────────────────

/** A tool that never finishes on its own, but records whether it was told to stop. */
function hangingTool(name: string, overrides: Partial<Tool> = {}) {
  const seen: { signal?: AbortSignal } = {};
  const hanging = tool(
    name,
    (_args, ctx) => {
      seen.signal = ctx.signal;
      return new Promise(() => {});
    },
    overrides,
  );
  return { tool: hanging, seen };
}

describe("runTool: timeouts", () => {
  it("returns a timeout error without waiting for the tool to finish", async () => {
    const { tool: slow } = hangingTool("slow_tool");
    const started = performance.now();

    expect(await errorOf(createToolRegistry([slow]), call("slow_tool", "{}"), { timeoutMs: 30 })).toEqual({
      error: "Tool slow_tool timed out after 30 ms",
    });
    expect(performance.now() - started).toBeLessThan(500);
  });

  it("aborts the tool's signal when it times out", async () => {
    const { tool: slow, seen } = hangingTool("slow_tool");
    await runTool(createToolRegistry([slow]), call("slow_tool", "{}"), { timeoutMs: 30 });

    expect(seen.signal?.aborted).toBe(true);
  });

  it("prefers the tool's own timeoutMs over the option", async () => {
    const { tool: slow } = hangingTool("slow_tool", { timeoutMs: 20 });
    expect(await errorOf(createToolRegistry([slow]), call("slow_tool", "{}"), { timeoutMs: 10_000 })).toEqual({
      error: "Tool slow_tool timed out after 20 ms",
    });
  });

  it("doesn't time out a tool that finishes in time", async () => {
    const fast = tool("fast_tool", () => new Promise((resolve) => setTimeout(() => resolve("done"), 10)));
    const result = await runTool(createToolRegistry([fast]), call("fast_tool", "{}"), { timeoutMs: 1_000 });

    expect(result.output).toBe("done");
  });
});

describe("runTool: cancellation", () => {
  it("returns a cancelled error when the caller's signal aborts mid-call", async () => {
    const { tool: slow, seen } = hangingTool("slow_tool");
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 20);

    expect(
      await errorOf(createToolRegistry([slow]), call("slow_tool", "{}"), {
        signal: controller.signal,
        timeoutMs: 5_000,
      }),
    ).toEqual({ error: "Tool call cancelled" });
    expect(seen.signal?.aborted).toBe(true);
  });

  it("doesn't run the tool at all when the signal is already aborted", async () => {
    const execute = vi.fn();
    const registry = createToolRegistry([tool("get_price", execute)]);

    expect(await errorOf(registry, call("get_price", "{}"), { signal: AbortSignal.abort() })).toEqual({
      error: "Tool call cancelled",
    });
    expect(execute).not.toHaveBeenCalled();
  });
});
