import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createOpenResponsesProvider, createScriptedProvider, type ModelProvider, type ModelRequest } from "@oam/model";
import { decodeBody, readExchanges } from "@oam/test-kit";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runAgent } from "./agent.js";
import { createGetTimeTool } from "./builtin-tools.js";
import { estimateTokens } from "./compaction.js";
import { fileSessionStore } from "./session.js";
import { createToolRegistry } from "./tools.js";

let directory: string;
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "oam-session-"));
});
afterEach(async () => {
  await rm(directory, { recursive: true, force: true });
});

const tools = createToolRegistry([createGetTimeTool({ now: () => new Date("2026-12-12T12:05:00Z") })]);
const id = "coffee";
const store = () => fileSessionStore("test", directory);
const user = (content: string) => ({ type: "message" as const, role: "user" as const, content });

async function turn(provider: ModelProvider, input: string, compactAt = 32000, maxSteps = 10) {
  const session = { id, store: store(), compactAt };
  for await (const event of runAgent({ provider, tools, input, session, maxSteps })) {
    if (event.type === "result") return event.result;
  }
  throw new Error("Missing result");
}

describe("file sessions", () => {
  it("round trips one JSON line per item and refuses to send history to another backend", async () => {
    expect(await store().load(id)).toBeUndefined();
    const items = [user("line 1\nline 2"), user("€")];
    await store().save(id, { items });
    const text = await readFile(join(directory, "coffee.jsonl"), "utf8");
    expect(
      text
        .trim()
        .split("\n")
        .slice(1)
        .map((line) => JSON.parse(line)),
    ).toEqual(items);
    expect(await store().load(id)).toEqual({ items });
    await expect(fileSessionStore("other", directory).load(id)).rejects.toThrow("different provider");
  });

  it("rejects path traversal and corrupted history", async () => {
    await expect(store().save("../secret", { items: [] })).rejects.toThrow("Invalid session ID");
    await writeFile(join(directory, "coffee.jsonl"), '{"version":1,"scope":"test"}\n{');
    await expect(store().load(id)).rejects.toThrow();
  });
});

// Reuse the two recorded HTTP bodies from TASK-014. Inspect each new POST before replaying its response.
const fixture = fileURLToPath(new URL("../test/fixtures/contract/openresponses.jsonl", import.meta.url));
const responses = readExchanges(fixture).map((exchange) => decodeBody(exchange.response.body).toString("utf8"));

function replay(stateful: boolean, indexes: number[], requests: ModelRequest[]) {
  return createOpenResponsesProvider({
    baseUrl: "https://offline.invalid/v1",
    model: "fixture",
    stateful,
    async fetch(_url, init) {
      requests.push(JSON.parse(String(init?.body)));
      const index = indexes.shift();
      if (index === undefined) throw new Error("Unexpected request");
      return new Response(responses[index], { headers: { "content-type": "text/event-stream" } });
    },
  });
}

describe.each([true, false])("HTTP replay with stateful=%s", (stateful) => {
  it("resumes a tool checkpoint and then a completed conversation across fresh providers", async () => {
    const requests: ModelRequest[] = [];
    const first = await turn(replay(stateful, [0], requests), "Get the time", 32000, 1);
    expect(first.status).toBe("max_steps");
    const checkpoint = await store().load(id);
    const second = await turn(replay(stateful, [1], requests), "Continue");
    const completed = await store().load(id);
    await turn(replay(stateful, [1], requests), "Again");
    expect(requests[0]?.previous_response_id).toBeUndefined();
    expect(second.items.slice(0, 3)).toEqual(first.items);
    if (stateful) {
      expect(checkpoint?.cursor?.id).toBeTruthy();
      expect(requests[0]?.store).toBe(true);
      expect(requests[1]?.previous_response_id).toBe(checkpoint?.cursor?.id);
      expect(requests[1]?.input).toEqual([first.items.at(-1), user("Continue")]);
      expect(requests[2]?.previous_response_id).toBe(completed?.cursor?.id);
      expect(requests[2]?.input).toEqual([user("Again")]);
    } else {
      expect(requests.every((req) => req.previous_response_id === undefined)).toBe(true);
      expect(requests[1]?.input).toEqual([...first.items, user("Continue")]);
      expect(requests[2]?.input).toEqual([...second.items, user("Again")]);
    }
  });

  it("sends the tool result exactly once within a single run", async () => {
    const requests: ModelRequest[] = [];
    const result = await turn(replay(stateful, [0, 1], requests), "Time?");
    expect(result.status).toBe("completed");
    expect(requests[1]?.input).toEqual(result.items.slice(stateful ? 2 : 0, 3));
  });
});

describe("compaction", () => {
  it("retains an early fact through a tool-free summary and hides summary deltas", async () => {
    const prior = [user("My code is iris.")];
    await store().save(id, { items: prior });
    const requests: ModelRequest[] = [];
    const provider: ModelProvider = {
      stream(request) {
        requests.push(request);
        const fact = JSON.stringify(request.input).includes("iris");
        const text = !fact ? "unknown" : requests.length === 1 ? "Code: iris" : "iris";
        return createScriptedProvider({ turns: [{ text }] }).stream(request);
      },
    };
    const budget = estimateTokens(prior[0] ?? user("")) + estimateTokens(user("Code?"));
    const result = await turn(provider, "Code?", budget - 1);
    expect(result).toMatchObject({ status: "completed", text: "iris", steps: 1 });
    expect(requests).toHaveLength(2);
    expect(requests[0]?.tools).toBeUndefined();
    expect(requests[1]?.input).toEqual([
      expect.objectContaining({ content: "Conversation summary: Code: iris" }),
      user("Code?"),
    ]);
    expect((await store().load(id))?.items).toEqual(result.items);
  });

  it("keeps the original items at the exact budget", async () => {
    const item = user("abc");
    await store().save(id, { items: [item] });
    const result = await turn(createScriptedProvider({ turns: [{ text: "ok" }] }), "abc", estimateTokens(item) * 2);
    expect(result.items.slice(0, 2)).toEqual([item, item]);
  });

  it("uses native compaction, keeps retained user messages and resets the response chain", async () => {
    const items = [user("remember iris")];
    await store().save(id, { items, cursor: { id: "old", offset: 1 } });
    const provider = createOpenResponsesProvider({
      baseUrl: "https://offline.invalid/v1",
      model: "m",
      stateful: true,
      async fetch(url, init) {
        const body = JSON.parse(String(init?.body));
        if (String(url).endsWith("/responses/compact")) {
          expect(body).toEqual({ model: "m", input: items });
          return Response.json({
            object: "response.compaction",
            output: [
              {
                type: "message",
                role: "user",
                id: "u",
                status: "completed",
                content: [{ type: "input_text", text: "remember iris" }],
              },
              { type: "compaction", id: "cmp", encrypted_content: "opaque", created_by: "server" },
            ],
          });
        }
        expect(body.previous_response_id).toBeUndefined();
        expect(body.input).toEqual([
          { type: "message", role: "user", id: "u", content: [{ type: "input_text", text: "remember iris" }] },
          { type: "compaction", id: "cmp", encrypted_content: "opaque" },
          user("Time?"),
        ]);
        return new Response(responses[1], { headers: { "content-type": "text/event-stream" } });
      },
    });
    expect((await turn(provider, "Time?", 1)).status).toBe("completed");
  });

  it("leaves the last snapshot intact on a failed answer following a summary", async () => {
    const items = [user("old")];
    await store().save(id, { items });
    const provider = createScriptedProvider({
      turns: [{ text: "summary" }, { fail: 500 }, { fail: 500 }, { fail: 500 }],
    });
    await expect(turn(provider, "new", 1)).rejects.toMatchObject({ kind: "server_error" });
    expect(await store().load(id)).toEqual({ items });
  });
});
