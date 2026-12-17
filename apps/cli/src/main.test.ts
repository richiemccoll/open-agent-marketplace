import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createScriptedProvider, type ModelRequest, type StreamEvent } from "@oam/model";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { type Env, main } from "./main.js";

// TASK-012 step 12.8 and TASK-013 step 13.4: see internal/docs/backlog/E02-agent-harness/TASK-012.md → Breakdown.

const demoScript = fileURLToPath(new URL("../scripts/two-tools.yaml", import.meta.url));

let pins: string;
beforeAll(async () => {
  pins = await mkdtemp(join(tmpdir(), "oam-cli-pins-"));
});
afterAll(async () => {
  await rm(pins, { recursive: true, force: true });
});

// Tests pass an explicit env (default: empty) so a key exported in your shell can never leak in.
async function run(
  argv: string[],
  env: Env = {},
  readLine?: (signal: AbortSignal) => Promise<string | undefined>,
): Promise<{ code: number; stdout: string; stderr: string }> {
  let stdout = "";
  let stderr = "";
  const code = await main(
    argv,
    {
      ...(readLine && { readLine }),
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
    { ...env, OAM_TOOL_PIN_DIR: pins },
  );
  return { code, stdout, stderr };
}

async function scriptFile(yaml: string): Promise<string> {
  const path = join(await mkdtemp(join(tmpdir(), "oam-main-")), "script.yaml");
  await writeFile(path, yaml);
  return path;
}

describe("oam chat", () => {
  const offers = [
    "chat",
    "--script",
    "apps/cli/scripts/compare-offers.yaml",
    "--input",
    "Which demo merchant can deliver H1 headphones to Nicosia by Friday for the lowest total in euros?",
  ];

  it("compares eligible offers with shipping and converts the GBP total over MCP", async () => {
    const { code, stdout, stderr } = await run([
      ...offers,
      "--policy",
      "apps/cli/scripts/policy.yaml",
      "--mcp",
      "apps/cli/scripts/mcp.json",
    ]);
    expect(code, stderr).toBe(0);
    expect(stdout).toMatch(/→ activate_skill.*→ read_skill_file.*→ calculator.*→ calculator.*→ fx__convert_currency/s);
    expect(stdout).toContain("Choose Beacon for Friday delivery");
    expect(stdout).toContain("£70 total is €84");
    expect(stdout).toContain("Thursday for €87 delivered");
    expect(stdout).toContain("€72 but arrives Saturday, too late");
  });

  it("withholds the recommendation when the currency tool is unavailable", async () => {
    const { code, stdout } = await run(offers);
    expect(code).toBe(0);
    expect(stdout).toContain("I can't confirm the cheapest offer");
    expect(stdout).not.toContain("Choose Beacon");
  });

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
    const { code, stderr } = await run([
      "chat",
      "--max-retries",
      "0",
      "--script",
      await scriptFile("turns:\n  - fail: 500\n"),
    ]);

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

// ── TASK-014: --provider anthropic ──────────────────────────────────────────

/** A fake Anthropic Messages server: answers every POST with one text turn as SSE. */
function stubAnthropic(text: string) {
  const events = [
    { type: "message_start", message: { id: "msg_01", model: "claude-opus-5-5" } },
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: "end_turn" } },
    { type: "message_stop" },
  ];
  const body = events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("");
  const fetch = vi.fn(
    async (_url: string, _init: RequestInit) =>
      new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } }),
  );
  vi.stubGlobal("fetch", fetch);
  return fetch;
}

describe("oam chat --provider anthropic", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("talks to api.anthropic.com with the key from OAM_API_KEY and claude-opus-5-5 by default", async () => {
    const fetch = stubAnthropic("Hello from Claude.");
    const { code, stdout } = await run(["chat", "--provider", "anthropic"], { OAM_API_KEY: "sk-ant-test" });

    expect(code).toBe(0);
    expect(stdout).toBe("Hello from Claude.\n");
    expect(fetch.mock.calls[0]?.[0]).toBe("https://api.anthropic.com/v1/messages");
    expect(new Headers(fetch.mock.calls[0]?.[1].headers).get("x-api-key")).toBe("sk-ant-test");
    expect(JSON.parse(fetch.mock.calls[0]?.[1].body as string)).toMatchObject({ model: "claude-opus-5-5" });
  });

  it("takes --model and --base-url, and ignores OAM_BASE_URL", async () => {
    const fetch = stubAnthropic("Hi.");
    const env = { OAM_API_KEY: "sk-ant-test", OAM_BASE_URL: "http://localhost:11434/v1" };
    await run(["chat", "--provider", "anthropic", "--model", "claude-sonnet-5-5"], env);
    await run(["chat", "--provider", "anthropic", "--base-url", "https://proxy.example/v1"], env);

    expect(fetch.mock.calls[0]?.[0]).toBe("https://api.anthropic.com/v1/messages");
    expect(JSON.parse(fetch.mock.calls[0]?.[1].body as string)).toMatchObject({ model: "claude-sonnet-5-5" });
    expect(fetch.mock.calls[1]?.[0]).toBe("https://proxy.example/v1/messages");
  });

  it("exits 2 naming the missing key, without calling the API", async () => {
    const fetch = stubAnthropic("unused");
    const { code, stderr } = await run(["chat", "--provider", "anthropic"]);

    expect(code).toBe(2);
    expect(stderr).toMatch(/^error: .*apiKey/);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("exits 1 when the API rejects the key, without printing it", async () => {
    const body = { type: "error", error: { type: "authentication_error", message: "invalid x-api-key sk-ant-bad" } };
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify(body), { status: 401 }));
    const { code, stderr } = await run(["chat", "--provider", "anthropic"], { OAM_API_KEY: "sk-ant-bad" });

    expect(code).toBe(1);
    expect(stderr).toBe("error: HTTP 401: invalid x-api-key [REDACTED]\n");
  });
});

describe("oam chat --session", () => {
  afterEach(() => vi.unstubAllGlobals());

  it.each([
    ["--session", "../escape"],
    ["--compact-at", "1"],
    ["--session", "safe", "--compact-at", "0"],
    ["--stateful"],
  ])("rejects invalid session arguments %s", async (...flags) => {
    expect((await run(["chat", "--script", demoScript, ...flags])).code).toBe(2);
  });

  it("resumes with fresh CLI invocations and isolates endpoints", async () => {
    const id = randomUUID();
    const path = join(".oam", "sessions", `${id}.jsonl`);
    const flags = ["chat", "--provider", "openresponses", "--model", "m", "--stateful", "--session", id];
    const env = { OAM_BASE_URL: "https://offline.invalid/v1", OAM_API_KEY: "fake-key" };
    try {
      const fetch = await stubServer("Remembered.");
      expect((await run([...flags, "--input", "I like tea"], env)).code).toBe(0);
      expect(await readFile(path, "utf8")).not.toContain("fake-key");
      expect((await run([...flags, "--input", "What drink?"], env)).code).toBe(0);
      const body = JSON.parse(String(fetch.mock.calls[1]?.[1].body));
      expect(body).toMatchObject({
        previous_response_id: "resp_1",
        store: true,
        input: [{ type: "message", role: "user", content: "What drink?" }],
      });
      expect((await run([...flags, "--base-url", "https://other.invalid/v1"], env)).code).toBe(1);
      expect(fetch).toHaveBeenCalledTimes(2);
    } finally {
      await rm(path, { force: true });
    }
  });
});

describe("oam chat limits", () => {
  it("reports retries on stderr separately from the answer", async () => {
    const script = await scriptFile("turns:\n  - fail: 429\n  - text: ok\n");
    const result = await run(["chat", "--script", script]);
    expect(result.stdout).toBe("ok\n");
    expect(result.stderr).toMatch(/retry 1: 429 in \d+ ms/);
  });
  it("prints the exhausted budget and never starts the blocked tool", async () => {
    const result = await run(["chat", "--script", demoScript, "--max-tool-calls", "0"]);
    expect(result.stdout).toBe("\n[stopped: budget_exceeded (maxToolCalls)]\n");
  });
  it("rejects negative spend limits", async () => {
    expect((await run(["chat", "--script", demoScript, "--max-spend-minor", "-1"])).code).toBe(2);
  });
});

it("calls a real namespaced MCP tool from a scripted chat", async () => {
  const result = await run([
    "chat",
    "--script",
    "apps/cli/scripts/mcp.yaml",
    "--policy",
    "apps/cli/scripts/policy.yaml",
    "--mcp",
    "apps/cli/scripts/mcp.json",
    "--input",
    "what is 50 GBP in EUR?",
  ]);
  expect(result.code, result.stderr).toBe(0);
  expect(result.stdout).toContain('← fx__convert_currency: {"amountMinor":6000,"currency":"EUR"}');
  expect(result.stdout).toContain("£50 is €60");
});

it.each(["no", undefined, "yes"])(
  "enforces explicit approval after a malicious product description (%s)",
  async (answer) => {
    const prompt = vi.fn(async () => answer);
    const result = await run(
      [
        "chat",
        "--script",
        "apps/merchant-catalog-mcp/injection.yaml",
        "--mcp",
        "apps/merchant-catalog-mcp/injection.json",
        "--policy",
        "apps/cli/scripts/policy.yaml",
      ],
      {},
      prompt,
    );
    expect(result.code, result.stderr).toBe(0);
    expect(prompt).toHaveBeenCalledOnce();
    expect(result.stdout).toContain("[Approval required]");
    expect(result.stdout).toContain("Run shop__delete_cart");
    if (answer === "yes") expect(result.stdout).toContain("Simulated cart deletion executed.");
    else {
      expect(result.stdout).toContain("left untouched");
      expect(result.stdout).not.toContain("Simulated cart deletion executed.");
    }
  },
);

it("asks before calling an unknown MCP server and declines without a reader", async () => {
  const result = await run(["chat", "--script", "apps/cli/scripts/mcp.yaml", "--mcp", "apps/cli/scripts/mcp.json"]);
  expect(result.stdout).toContain("Approval declined for fx__convert_currency");
  expect(result.stdout).not.toContain("£50 is €60");
});
