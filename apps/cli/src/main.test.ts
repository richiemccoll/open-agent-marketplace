import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createScriptedProvider, type ModelRequest, type StreamEvent } from "@oam/model";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type Env, main } from "./main.js";

// TASK-012 step 12.8 and TASK-013 step 13.4: see internal/docs/backlog/E02-agent-harness/TASK-012.md → Breakdown.

const demoScript = fileURLToPath(new URL("../scripts/two-tools.yaml", import.meta.url));

// Tests pass an explicit env (default: empty) so a key exported in your shell can never leak in.
async function run(argv: string[], env: Env = {}): Promise<{ code: number; stdout: string; stderr: string }> {
  let stdout = "";
  let stderr = "";
  const code = await main(
    argv,
    {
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
    },
    env,
  );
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

// ── TASK-013: --provider openresponses ──────────────────────────────────────

/** A fake Open Responses server: answers every POST with one text turn as SSE. */
async function stubServer(text: string) {
  const events: StreamEvent[] = [];
  for await (const event of createScriptedProvider({ turns: [{ text }] }).stream({} as ModelRequest))
    events.push(event);
  const body = events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("");
  const fetch = vi.fn(
    async (_url: string, _init: RequestInit) =>
      new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } }),
  );
  vi.stubGlobal("fetch", fetch);
  return fetch;
}

describe("oam chat --provider openresponses", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("talks to {base-url}/responses with the given model", async () => {
    const fetch = await stubServer("Hello over HTTP.");
    const { code, stdout } = await run([
      "chat",
      "--provider",
      "openresponses",
      "--base-url",
      "http://localhost:11434/v1",
      "--model",
      "llama3.2",
    ]);

    expect(code).toBe(0);
    expect(stdout).toBe("Hello over HTTP.\n");
    expect(fetch.mock.calls[0]?.[0]).toBe("http://localhost:11434/v1/responses");
    expect(JSON.parse(fetch.mock.calls[0]?.[1].body as string)).toMatchObject({ model: "llama3.2" });
  });

  it("falls back to OAM_BASE_URL and OAM_MODEL, and reads the key from OAM_API_KEY", async () => {
    const fetch = await stubServer("Hi.");
    const env = { OAM_BASE_URL: "https://llm.example/v1", OAM_MODEL: "hosted-model", OAM_API_KEY: "sk-test" };
    const { code } = await run(["chat", "--provider", "openresponses"], env);

    expect(code).toBe(0);
    expect(fetch.mock.calls[0]?.[0]).toBe("https://llm.example/v1/responses");
    expect(JSON.parse(fetch.mock.calls[0]?.[1].body as string)).toMatchObject({ model: "hosted-model" });
    expect(new Headers(fetch.mock.calls[0]?.[1].headers).get("authorization")).toBe("Bearer sk-test");
  });

  it("prefers flags over the environment", async () => {
    const fetch = await stubServer("Hi.");
    const env = { OAM_BASE_URL: "https://env.example/v1", OAM_MODEL: "env-model" };
    await run(
      ["chat", "--provider", "openresponses", "--base-url", "http://flag.example/v1", "--model", "flag-model"],
      env,
    );

    expect(fetch.mock.calls[0]?.[0]).toBe("http://flag.example/v1/responses");
    expect(JSON.parse(fetch.mock.calls[0]?.[1].body as string)).toMatchObject({ model: "flag-model" });
  });

  it("never accepts the API key as a flag", async () => {
    const { code, stderr } = await run(["chat", "--provider", "openresponses", "--api-key", "sk-test"]);
    expect(code).toBe(2);
    expect(stderr).toContain("Usage:");
  });

  it("exits 2 naming the missing setting when there's no model", async () => {
    const fetch = await stubServer("unused");
    const { code, stderr } = await run(["chat", "--provider", "openresponses", "--base-url", "http://x/v1"]);

    expect(code).toBe(2);
    expect(stderr).toMatch(/^error: .*model/);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("exits 2 for an unknown provider", async () => {
    const { code, stderr } = await run(["chat", "--provider", "gpt-magic"]);
    expect(code).toBe(2);
    expect(stderr).toMatch(/^error: Unknown provider "gpt-magic"/);
  });

  it("exits 1 when the server rejects the key", async () => {
    vi.stubGlobal("fetch", async () => new Response('{"error":{"message":"bad key"}}', { status: 401 }));
    const { code, stderr } = await run([
      "chat",
      "--provider",
      "openresponses",
      "--base-url",
      "http://x/v1",
      "--model",
      "m",
    ]);

    expect(code).toBe(1);
    expect(stderr).toBe("error: HTTP 401: bad key\n");
  });

  it("uses the scripted provider when --provider is omitted, even if OAM_* is set", async () => {
    const fetch = await stubServer("unused");
    const env = { OAM_BASE_URL: "https://llm.example/v1", OAM_MODEL: "m", OAM_API_KEY: "sk-test" };
    const { code } = await run(["chat", "--script", demoScript], env);

    expect(code).toBe(0);
    expect(fetch).not.toHaveBeenCalled();
  });
});
