import type { FunctionCallItem } from "@oam/model";
import { describe, expect, it } from "vitest";
import { createCalculatorTool, createGetTimeTool } from "./builtin-tools.js";
import { runTool } from "./run-tool.js";
import { createToolRegistry } from "./tools.js";

// TASK-012 step 12.7: see internal/docs/backlog/E02-agent-harness/TASK-012.md → Breakdown.
// Tools are exercised through runTool, so their schemas are validated exactly as in the agent loop.

const fixedNow = () => new Date("2026-12-11T10:00:00.000Z");
const registry = createToolRegistry([createGetTimeTool({ now: fixedNow }), createCalculatorTool()]);

function call(name: string, args: unknown): FunctionCallItem {
  return {
    type: "function_call",
    id: "fc_1",
    call_id: "call_1",
    name,
    arguments: JSON.stringify(args),
    status: "completed",
  };
}

async function run(name: string, args: unknown): Promise<unknown> {
  return JSON.parse((await runTool(registry, call(name, args))).output as string);
}

describe("get_time", () => {
  it("defaults to UTC", async () => {
    expect(await run("get_time", {})).toEqual({
      timezone: "UTC",
      utc: "2026-12-11T10:00:00.000Z",
      local: "2026-12-11 10:00:00",
    });
  });

  it("formats the local time in the requested zone", async () => {
    expect(await run("get_time", { timezone: "Europe/Nicosia" })).toEqual({
      timezone: "Europe/Nicosia",
      utc: "2026-12-11T10:00:00.000Z",
      local: "2026-12-11 12:00:00",
    });
  });

  it("crosses the date line correctly", async () => {
    expect(await run("get_time", { timezone: "Pacific/Kiritimati" })).toMatchObject({ local: "2026-12-12 00:00:00" });
  });

  it("uses the real clock by default", async () => {
    const realRegistry = createToolRegistry([createGetTimeTool()]);
    const output = await runTool(realRegistry, call("get_time", {}));
    const { utc } = JSON.parse(output.output as string) as { utc: string };

    expect(Math.abs(Date.parse(utc) - Date.now())).toBeLessThan(5_000);
  });

  it("returns an error output for an unknown zone", async () => {
    expect(await run("get_time", { timezone: "Mars/Olympus_Mons" })).toEqual({ error: expect.any(String) });
  });

  it("rejects unexpected arguments before running", async () => {
    expect(await run("get_time", { tz: "UTC" })).toEqual({
      error: "Invalid arguments: (root) must NOT have additional properties",
    });
  });
});

describe("calculator", () => {
  it.each([
    ["add", 3, 4, 7],
    ["subtract", 3, 4, -1],
    ["multiply", 3, 4, 12],
    ["divide", 3, 4, 0.75],
  ])("%s(%d, %d) = %d", async (operation, a, b, result) => {
    expect(await run("calculator", { operation, a, b })).toEqual({ result });
  });

  it("returns an error output on division by zero", async () => {
    expect(await run("calculator", { operation: "divide", a: 1, b: 0 })).toEqual({ error: "Division by zero" });
  });

  it("rejects an unknown operation before running", async () => {
    const { error } = (await run("calculator", { operation: "modulo", a: 1, b: 2 })) as { error: string };
    expect(error).toBe("Invalid arguments: /operation must be equal to one of the allowed values");
  });

  it("rejects non-numeric operands before running", async () => {
    const { error } = (await run("calculator", { operation: "add", a: "1", b: 2 })) as { error: string };
    expect(error).toBe("Invalid arguments: /a must be number");
  });

  it("requires every argument", async () => {
    const { error } = (await run("calculator", { operation: "add", a: 1 })) as { error: string };
    expect(error).toBe("Invalid arguments: (root) must have required property 'b'");
  });
});

describe("tool definitions", () => {
  it("describe themselves to the model", () => {
    const [getTime, calculator] = registry.toOpenResponsesTools();

    expect(getTime).toMatchObject({ name: "get_time", description: expect.stringMatching(/\S/) });
    expect(calculator).toMatchObject({ name: "calculator", description: expect.stringMatching(/\S/) });
    expect(calculator?.parameters).toMatchObject({ additionalProperties: false, required: ["operation", "a", "b"] });
  });
});
