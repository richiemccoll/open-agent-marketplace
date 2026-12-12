import { fileURLToPath } from "node:url";
import { readExchanges, recordHttp, replayHttp, validateAgainst } from "@oam/test-kit";
import { type Dispatcher, fetch as undiciFetch } from "undici";
import { describe, expect, it } from "vitest";
import type { FunctionCallItem, StreamEvent } from "../items.js";
import type { ModelRequest } from "../provider.js";
import { createOpenResponsesProvider } from "./open-responses-http.js";

// TASK-013 step 13.5: see internal/docs/backlog/E02-agent-harness/TASK-013.md → Breakdown.
//
// Replay (always runs, no network): the recorded exchange is served by undici's MockAgent with
// net connect disabled, and every event is validated against the pinned spec.
//
// Record (only with OAM_RECORD=1, which skips replay): talks to a real server and overwrites the fixture.
//   OAM_RECORD=1 OAM_BASE_URL=http://localhost:11434/v1 OAM_MODEL=llama3.2 [OAM_API_KEY=…] \
//     pnpm vitest run packages/model/src/providers/open-responses-http.replay.test.ts
// Credentials are redacted from the fixture. Review the diff before committing it.

const fixture = fileURLToPath(new URL("../../test/fixtures/http/open-responses-tool-call.jsonl", import.meta.url));
const spec = fileURLToPath(
  new URL("../../../test-kit/schemas/open-responses/2026-04-24/openapi.json", import.meta.url),
);
const streamEventSchema = `${spec}#/paths/~1responses/post/responses/200/content/text~1event-stream/schema`;

/** The tool-using turn we record and replay. Changing it means re-recording the fixture. */
const REQUEST = {
  input: [{ type: "message", role: "user", content: "What time is it in Nicosia? Use the get_time tool." }],
  tools: [
    {
      type: "function",
      name: "get_time",
      description: "Get the current date and time in a given time zone.",
      parameters: {
        type: "object",
        properties: { timezone: { type: "string", description: "IANA time zone, e.g. Europe/Nicosia" } },
        required: ["timezone"],
        additionalProperties: false,
      },
      strict: false,
    },
  ],
  tool_choice: "required",
  // `unknown` first: the generated type for `parameters` is Record<string, never> (see harness tools.ts).
} as unknown as ModelRequest;

function fetchVia(dispatcher: Dispatcher): typeof globalThis.fetch {
  return ((url: string, init: RequestInit) =>
    undiciFetch(url, { ...(init as object), dispatcher })) as unknown as typeof globalThis.fetch;
}

async function collect(stream: AsyncIterable<StreamEvent>): Promise<StreamEvent[]> {
  const events: StreamEvent[] = [];
  for await (const event of stream) events.push(event);
  return events;
}

/** baseUrl and model as they were recorded, so the replayed request matches byte for byte. */
function recordedTarget(): { baseUrl: string; model: string } {
  const [exchange] = readExchanges(fixture);
  if (exchange === undefined) throw new Error(`No exchange in ${fixture}`);
  const body = JSON.parse(exchange.request.body?.data ?? "{}") as { model: string };
  return { baseUrl: exchange.request.origin + exchange.request.path.replace(/\/responses$/, ""), model: body.model };
}

describe.skipIf(process.env.OAM_RECORD === "1")(
  "open responses HTTP provider: recorded tool-call turn (replay)",
  () => {
    async function replay(): Promise<StreamEvent[]> {
      const http = replayHttp(fixture);
      try {
        const provider = createOpenResponsesProvider({ ...recordedTarget(), fetch: fetchVia(http.dispatcher) });
        const events = await collect(provider.stream(REQUEST));
        http.assertAllReplayed();
        return events;
      } finally {
        await http.close();
      }
    }

    it("replays with no network access and every event is schema-valid", async () => {
      const events = await replay();

      expect(events.length).toBeGreaterThan(0);
      for (const [index, event] of events.entries()) {
        const result = await validateAgainst(streamEventSchema, event);
        expect(result, `event ${index} (${event.type})`).toEqual({ valid: true, issues: [] });
      }
    });

    it("ends with response.completed containing a get_time call with JSON arguments", async () => {
      const events = await replay();
      const completed = events.at(-1);

      expect(completed?.type).toBe("response.completed");
      const calls = (completed?.type === "response.completed" ? completed.response.output : []).filter(
        (item): item is FunctionCallItem => item.type === "function_call",
      );
      expect(calls.map((call) => call.name)).toContain("get_time");
      for (const call of calls) expect(() => JSON.parse(call.arguments)).not.toThrow();
    });

    it("contains no credentials", () => {
      for (const { request } of readExchanges(fixture)) {
        const auth = request.headers.authorization;
        if (auth !== undefined) expect(auth).toBe("[REDACTED]");
      }
    });
  },
);

describe.skipIf(process.env.OAM_RECORD !== "1")("open responses HTTP provider: record (OAM_RECORD=1)", () => {
  it("records one tool-call turn from OAM_BASE_URL", async () => {
    const { OAM_BASE_URL: baseUrl, OAM_MODEL: model, OAM_API_KEY: apiKey } = process.env;
    if (!baseUrl || !model) throw new Error("Set OAM_BASE_URL and OAM_MODEL to record");

    const dispatcher = recordHttp(fixture);
    const provider = createOpenResponsesProvider({
      baseUrl,
      model,
      ...(apiKey ? { apiKey } : {}),
      fetch: fetchVia(dispatcher),
    });
    const events = await collect(provider.stream(REQUEST));

    expect(events.at(-1)?.type).toBe("response.completed");
  }, 120_000);
});
