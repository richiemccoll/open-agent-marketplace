import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createProvider, loadScript, type ModelProvider } from "@oam/model";
import { describe, expect, it } from "vitest";
import { chat, type Output } from "./chat.js";

// TASK-012 step 12.8: see internal/docs/backlog/E02-agent-harness/TASK-012.md → Breakdown.

const demoScript = fileURLToPath(new URL("../scripts/two-tools.yaml", import.meta.url));
const fixedNow = () => new Date("2026-12-11T10:00:00.000Z");

function memoryOutput(): Output & { text: () => string; writes: string[] } {
  const writes: string[] = [];
  return { writes, write: (text) => void writes.push(text), text: () => writes.join("") };
}

async function scripted(path: string): Promise<ModelProvider> {
  return createProvider({ provider: "scripted", script: await loadScript(path) });
}

async function scriptFile(yaml: string): Promise<string> {
  const path = join(await mkdtemp(join(tmpdir(), "oam-chat-")), "script.yaml");
  await writeFile(path, yaml);
  return path;
}

describe("chat", () => {
  it("prints both tool calls with their outputs, then the streamed answer", async () => {
    const out = memoryOutput();
    await chat({
      provider: await scripted(demoScript),
      input: "What time is it, and what's 3 × 4?",
      out,
      now: fixedNow,
    });

    expect(out.text()).toBe(
      [
        "",
        '→ get_time({"timezone":"Europe/Nicosia"})',
        '← get_time: {"timezone":"Europe/Nicosia","utc":"2026-12-11T10:00:00.000Z","local":"2026-12-11 12:00:00"}',
        "",
        '→ calculator({"operation":"multiply","a":3,"b":4})',
        '← calculator: {"result":12}',
        "I checked the clock in Nicosia, and 3 × 4 = 12.",
        "",
      ].join("\n"),
    );
  });

  it("streams the answer as several writes, not one", async () => {
    const out = memoryOutput();
    await chat({
      provider: await scripted(await scriptFile('turns:\n  - text: "A reply long enough to arrive in chunks."\n')),
      input: "Hi",
      out,
    });

    expect(out.writes.length).toBeGreaterThan(2);
    expect(out.text()).toBe("A reply long enough to arrive in chunks.\n");
  });

  it("returns the agent result", async () => {
    const result = await chat({
      provider: await scripted(demoScript),
      input: "Hi",
      out: memoryOutput(),
      now: fixedNow,
    });
    expect(result).toMatchObject({ status: "completed", steps: 3 });
  });

  it("reports when the step budget runs out", async () => {
    const out = memoryOutput();
    const result = await chat({ provider: await scripted(demoScript), input: "Hi", out, maxSteps: 1, now: fixedNow });

    expect(result.status).toBe("max_steps");
    expect(out.text()).toMatch(/\n\[stopped: max_steps after 1 steps\]\n$/);
  });

  it("shows a tool's validation error like any other output", async () => {
    const out = memoryOutput();
    const script = await scriptFile(
      [
        "turns:",
        "  - function_calls:",
        "      - name: calculator",
        "        arguments: { operation: modulo, a: 1, b: 2 }",
        '  - text: "Sorry."',
        "",
      ].join("\n"),
    );
    await chat({ provider: await scripted(script), input: "Hi", out });

    expect(out.text()).toContain(
      `← calculator: {"error":"Invalid arguments: /operation must be equal to one of the allowed values"}\n`,
    );
  });
});

it("prompts again for invalid choices and passes only the selected value to the tool", async () => {
  const provider = await scripted(
    await scriptFile(`
turns:
  - function_calls:
      - name: reserve
        arguments: {}
  - match:
      - when: { last_tool_output_contains: '"size":"8"' }
        text: Reserved
`),
  );
  const out = memoryOutput();
  const answers = ["invalid", "8"];
  const result = await chat({
    provider,
    input: "Reserve trainers",
    out,
    readLine: async () => answers.shift(),
    extraTools: [
      {
        name: "reserve",
        description: "Choose a size",
        parameters: { type: "object" },
        async execute(_args, ctx) {
          const size = await ctx.requestInput?.({ field: "size", message: "Pick a size", choices: ["7", "8"] });
          return { size };
        },
      },
    ],
  });
  expect(result).toMatchObject({ status: "completed", text: "Reserved" });
  expect(out.text()).toContain("Pick a size");
  expect(out.text()).toContain("Please enter one of the listed choices");
  expect(JSON.stringify(result.items)).not.toContain("invalid");
});
