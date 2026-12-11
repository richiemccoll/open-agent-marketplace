import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { main } from "./main.js";

// TASK-012 step 12.8: see internal/docs/backlog/E02-agent-harness/TASK-012.md → Breakdown.

const demoScript = fileURLToPath(new URL("../scripts/two-tools.yaml", import.meta.url));

async function run(argv: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  let stdout = "";
  let stderr = "";
  const code = await main(argv, {
    stdout: {
      write: (text) => {
        stdout += text;
      },
    },
    stderr: {
      write: (text) => {
        stderr += text;
      },
    },
  });
  return { code, stdout, stderr };
}

async function scriptFile(yaml: string): Promise<string> {
  const path = join(await mkdtemp(join(tmpdir(), "oam-main-")), "script.yaml");
  await writeFile(path, yaml);
  return path;
}

describe("oam chat", () => {
  it("runs the script and exits 0", async () => {
    const { code, stdout, stderr } = await run(["chat", "--script", demoScript]);

    expect(code).toBe(0);
    expect(stdout).toContain("→ get_time(");
    expect(stdout).toContain("→ calculator(");
    expect(stdout).toContain("I checked the clock in Nicosia, and 3 × 4 = 12.");
    expect(stderr).toBe("");
  });

  it("accepts --input and --max-steps", async () => {
    const { code, stdout } = await run(["chat", "--script", demoScript, "--input", "Hi", "--max-steps", "1"]);

    expect(code).toBe(0);
    expect(stdout).toContain("[stopped: max_steps after 1 steps]");
  });
});

describe("oam: usage errors exit 2", () => {
  it.each([
    ["no command", []],
    ["an unknown command", ["dance"]],
    ["chat without --script", ["chat"]],
    ["a non-numeric --max-steps", ["chat", "--script", "x.yaml", "--max-steps", "many"]],
    ["an unknown flag", ["chat", "--script", "x.yaml", "--verbose"]],
  ])("%s", async (_case, argv) => {
    const { code, stdout, stderr } = await run(argv);

    expect(code).toBe(2);
    expect(stdout).toBe("");
    expect(stderr).toContain("Usage: oam chat --script <file>");
  });
});

describe("oam: runtime errors exit 1", () => {
  it("a missing script file", async () => {
    const { code, stderr } = await run(["chat", "--script", "/nonexistent/script.yaml"]);

    expect(code).toBe(1);
    expect(stderr).toMatch(/^error: /);
  });

  it("an invalid script", async () => {
    const { code, stderr } = await run(["chat", "--script", await scriptFile("turns: []\n")]);

    expect(code).toBe(1);
    expect(stderr).toMatch(/^error: .*turns/);
  });

  it("a model provider failure", async () => {
    const { code, stderr } = await run(["chat", "--script", await scriptFile("turns:\n  - fail: 500\n")]);

    expect(code).toBe(1);
    expect(stderr).toMatch(/^error: .*500/);
  });
});
