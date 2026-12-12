import { once } from "node:events";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import {
  createAnthropicProvider,
  createOpenResponsesProvider,
  createScriptedProvider,
  type ModelProvider,
  type ModelRequest,
  type Script,
  type StreamEvent,
} from "@oam/model";
import { readExchanges, recordHttp, replayHttp, validateAgainst } from "@oam/test-kit";
import { type Dispatcher, fetch as undiciFetch } from "undici";
import { describe, expect, it } from "vitest";
import { type AgentResult, type HarnessEvent, runAgent } from "./agent.js";
import { createGetTimeTool } from "./builtin-tools.js";
import { createToolRegistry } from "./tools.js";

// TASK-014 step 14.8: see internal/docs/backlog/E02-agent-harness/TASK-014.md → Breakdown.
//
// One conversation, three providers, the same harness assertions. Scripted runs from a script;
// Open Responses and Anthropic replay recorded HTTP with no network access.
//
// Re-record (skips replay):
//   OAM_RECORD=1 OAM_STANDIN=1 pnpm vitest run packages/harness/src/contract.test.ts
//     → both fixtures from the in-process stand-in servers below
//   OAM_RECORD=1 OAM_CONTRACT_PROVIDER=openresponses OAM_BASE_URL=… OAM_MODEL=… [OAM_API_KEY=…] pnpm vitest run …
//   OAM_RECORD=1 OAM_CONTRACT_PROVIDER=anthropic OAM_API_KEY=… [OAM_MODEL=claude-opus-5-5] pnpm vitest run …
//     → one fixture from a real backend (TASK-018). Review the diff before committing it.

const INPUT = "What time is it in Nicosia? Use the get_time tool.";
const ANSWER = "It's 14:05 in Nicosia.";
const TIMEZONE_ARGS = { timezone: "Europe/Nicosia" };
// A fixed clock, so tool outputs (and so the second request body) are identical on every run.
const NOW = new Date("2026-12-12T12:05:00Z");
const NOW_SECONDS = NOW.getTime() / 1000;

const fixtureDir = new URL("../test/fixtures/contract/", import.meta.url);
const fixtures = {
  openresponses: fileURLToPath(new URL("openresponses.jsonl", fixtureDir)),
  anthropic: fileURLToPath(new URL("anthropic.jsonl", fixtureDir)),
};
type HttpProvider = keyof typeof fixtures;

const spec = fileURLToPath(new URL("../../test-kit/schemas/open-responses/2026-04-24/openapi.json", import.meta.url));
const streamEventSchema = `${spec}#/paths/~1responses/post/responses/200/content/text~1event-stream/schema`;
const itemParamSchema = `${spec}#/components/schemas/ItemParam`;

const SCRIPT: Script = {
  turns: [{ function_calls: [{ name: "get_time", arguments: TIMEZONE_ARGS }] }, { text: ANSWER }],
};

// ── The conversation ────────────────────────────────────────────────────────

async function converse(provider: ModelProvider): Promise<{ events: HarnessEvent[]; result: AgentResult }> {
  const tools = createToolRegistry([createGetTimeTool({ now: () => NOW })]);
  const events: HarnessEvent[] = [];
  for await (const event of runAgent({ provider, tools, input: INPUT, maxSteps: 4 })) events.push(event);
  const last = events.at(-1);
  if (last?.type !== "result") throw new Error("runAgent ended without a result");
  return { events, result: last.result };
}

function fetchVia(dispatcher: Dispatcher): typeof globalThis.fetch {
  return ((url: string, init: RequestInit) =>
    undiciFetch(url, { ...(init as object), dispatcher })) as unknown as typeof globalThis.fetch;
}

/** baseUrl and model as recorded, so replayed request bodies match byte for byte. */
function recordedTarget(name: HttpProvider): { baseUrl: string; model: string } {
  const [exchange] = readExchanges(fixtures[name]);
  if (exchange === undefined) throw new Error(`No exchange in ${fixtures[name]}`);
  const { model } = JSON.parse(exchange.request.body?.data ?? "{}") as { model: string };
  return { baseUrl: exchange.request.origin + exchange.request.path.replace(/\/(responses|messages)$/, ""), model };
}

function httpProvider(
  name: HttpProvider,
  target: { baseUrl: string; model: string; apiKey?: string },
  fetch: typeof globalThis.fetch,
) {
  return name === "anthropic"
    ? createAnthropicProvider({ ...target, apiKey: target.apiKey ?? "sk-ant-replay", fetch, now: () => NOW_SECONDS })
    : createOpenResponsesProvider({ ...target, fetch });
}

async function replay(name: HttpProvider) {
  const http = replayHttp(fixtures[name]);
  try {
    const outcome = await converse(httpProvider(name, recordedTarget(name), fetchVia(http.dispatcher)));
    http.assertAllReplayed();
    return outcome;
  } finally {
    await http.close();
  }
}

const runs: [string, () => Promise<{ events: HarnessEvent[]; result: AgentResult }>][] = [
  ["scripted", () => converse(createScriptedProvider(SCRIPT))],
  ["openresponses (replayed)", () => replay("openresponses")],
  ["anthropic (replayed)", () => replay("anthropic")],
];

// ── The contract ────────────────────────────────────────────────────────────

describe.skipIf(process.env.OAM_RECORD === "1")("harness contract: the same conversation on every provider", () => {
  describe.each(runs)("%s", (_name, run) => {
    it("completes after 2 steps with an answer", async () => {
      const { result } = await run();
      expect(result).toMatchObject({ status: "completed", steps: 2 });
      expect(result.status === "completed" && result.text).toMatch(/\S/);
    });

    it("calls get_time once, with the Nicosia time zone", async () => {
      const { events } = await run();
      const calls = events.flatMap((e) => (e.type === "tool_start" ? [e.call] : []));
      expect(calls).toHaveLength(1);
      expect(calls[0]?.name).toBe("get_time");
      expect(JSON.parse(calls[0]?.arguments ?? "")).toEqual(TIMEZONE_ARGS);
      const outputs = events.flatMap((e) => (e.type === "tool_end" ? [e.output] : []));
      expect(JSON.parse(String(outputs[0]?.output ?? ""))).toMatchObject({ local: "2026-12-12 14:05:00" });
    });

    it("emits only schema-valid model events", async () => {
      const { events } = await run();
      for (const [index, e] of events.entries()) {
        if (e.type !== "model_event") continue;
        const result = await validateAgainst(streamEventSchema, e.event);
        expect(result, `event ${index} (${e.event.type})`).toEqual({ valid: true, issues: [] });
      }
    });

    it("keeps a history of valid ItemParams", async () => {
      const { result } = await run();
      for (const [index, item] of result.items.entries()) {
        const valid = await validateAgainst(itemParamSchema, item);
        expect(valid, `item ${index} (${item.type})`).toEqual({ valid: true, issues: [] });
      }
    });
  });

  it("sends Anthropic's thinking block back unchanged on the second request", () => {
    const [first, second] = readExchanges(fixtures.anthropic);
    const thinking = [...(first?.response.body.data ?? "").matchAll(/"signature":"([^"]+)"/g)].map((m) => m[1]);
    expect(thinking.length).toBeGreaterThan(0);
    const secondBody = JSON.parse(second?.request.body?.data ?? "{}") as { messages: { content: unknown[] }[] };
    const blocks = secondBody.messages.flatMap((m) => m.content) as { type: string; signature?: string }[];
    expect(blocks.filter((b) => b.type === "thinking").map((b) => b.signature)).toEqual(thinking);
  });

  it.each(Object.entries(fixtures))("%s fixture contains no credentials", (_name, file) => {
    for (const { request } of readExchanges(file)) {
      for (const header of ["authorization", "x-api-key"]) {
        if (request.headers[header] !== undefined) expect(request.headers[header]).toBe("[REDACTED]");
      }
    }
  });
});

// ── Recording ───────────────────────────────────────────────────────────────

describe.skipIf(process.env.OAM_RECORD !== "1")("harness contract: record (OAM_RECORD=1)", () => {
  async function record(name: HttpProvider, target: { baseUrl: string; model: string; apiKey?: string }) {
    const { result } = await converse(httpProvider(name, target, fetchVia(recordHttp(fixtures[name]))));
    expect(result.status).toBe("completed");
  }

  it.runIf(process.env.OAM_STANDIN === "1")("records both fixtures from in-process stand-ins", async () => {
    for (const [name, handler] of [
      ["openresponses", openResponsesStandIn()],
      ["anthropic", anthropicStandIn()],
    ] as const) {
      const server = await listen(handler);
      try {
        const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
        const model = name === "anthropic" ? "claude-opus-5-5" : "stand-in";
        await record(name, { baseUrl, model });
      } finally {
        server.close();
      }
    }
  });

  it.runIf(process.env.OAM_STANDIN !== "1")(
    "records one fixture from a real backend",
    async () => {
      const { OAM_CONTRACT_PROVIDER: name, OAM_BASE_URL: baseUrl, OAM_MODEL: model, OAM_API_KEY: apiKey } = process.env;
      if (name === "openresponses") {
        if (!baseUrl || !model) throw new Error("Set OAM_BASE_URL and OAM_MODEL to record");
        await record(name, { baseUrl, model, ...(apiKey ? { apiKey } : {}) });
      } else if (name === "anthropic") {
        if (!apiKey) throw new Error("Set OAM_API_KEY to record");
        await record(name, {
          baseUrl: baseUrl ?? "https://api.anthropic.com/v1",
          model: model ?? "claude-opus-5-5",
          apiKey,
        });
      } else {
        throw new Error("Set OAM_CONTRACT_PROVIDER to openresponses or anthropic (or OAM_STANDIN=1)");
      }
    },
    120_000,
  );
});

// ── Stand-in servers (recording only) ───────────────────────────────────────

type Handler = (body: Record<string, unknown>) => unknown[] | Promise<unknown[]>;

async function listen(handler: Handler): Promise<Server> {
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const events = await handler(JSON.parse(raw) as Record<string, unknown>);
    res.writeHead(200, { "content-type": "text/event-stream" });
    for (const event of events)
      res.write(`event: ${(event as { type: string }).type}\ndata: ${JSON.stringify(event)}\n\n`);
    res.end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return server;
}

/** Serves the scripted provider's events: one script turn per request. */
function openResponsesStandIn(): Handler {
  const scripted = createScriptedProvider(SCRIPT);
  return async (body) => {
    const events: StreamEvent[] = [];
    for await (const event of scripted.stream(body as ModelRequest)) events.push(event);
    return events;
  };
}

/** Answers like claude-opus-5-5: thinking, then a tool_use; after the tool_result, thinking, then text. */
function anthropicStandIn(): Handler {
  return (body) => {
    const messages = body.messages as { content: { type: string }[] }[];
    const answered = messages.some((m) => m.content.some((block) => block.type === "tool_result"));
    const id = answered ? "msg_standin_2" : "msg_standin_1";
    const thinking = [
      { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } },
      {
        type: "content_block_delta",
        index: 0,
        delta: { type: "thinking_delta", thinking: answered ? "" : "The user wants the time in Nicosia." },
      },
      { type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: `sig-${id}==` } },
      { type: "content_block_stop", index: 0 },
    ];
    const answer = answered
      ? [
          { type: "content_block_start", index: 1, content_block: { type: "text", text: "" } },
          { type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "It's 14:05 " } },
          { type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "in Nicosia." } },
          { type: "content_block_stop", index: 1 },
        ]
      : [
          {
            type: "content_block_start",
            index: 1,
            content_block: { type: "tool_use", id: "toolu_standin_1", name: "get_time", input: {} },
          },
          { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: '{"timezone":' } },
          {
            type: "content_block_delta",
            index: 1,
            delta: { type: "input_json_delta", partial_json: '"Europe/Nicosia"}' },
          },
          { type: "content_block_stop", index: 1 },
        ];
    return [
      { type: "message_start", message: { id, type: "message", role: "assistant", model: body.model, content: [] } },
      ...thinking,
      { type: "ping" },
      ...answer,
      {
        type: "message_delta",
        delta: { stop_reason: answered ? "end_turn" : "tool_use" },
        usage: { output_tokens: 42 },
      },
      { type: "message_stop" },
    ];
  };
}
