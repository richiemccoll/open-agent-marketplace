import { fileURLToPath } from "node:url";
import { validateAgainst } from "@oam/test-kit";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FunctionCallItem, InputItem, Item, MessageItem, StreamEvent, StreamEventOfType } from "../items.js";
import { type ModelProvider, ModelProviderError, type ModelRequest } from "../provider.js";
import { createScriptedProvider, loadScript, parseScript, type Script, ScriptParseError } from "./scripted.js";

// ── API contract these tests expect (TASK-011) ──────────────────────────────
//
// src/provider.ts
//   type ModelRequest = components["schemas"]["CreateResponseBody"]
//   interface ModelProvider { stream(request: ModelRequest): AsyncIterable<StreamEvent> }
//   class ModelProviderError extends Error {
//     kind: "rate_limited" | "server_error" | "malformed_event" | "script_exhausted" | "script_no_match";
//     status?: number;   // 429 / 500 for injected HTTP failures
//   }
//
// src/providers/scripted.ts
//   createScriptedProvider(script: Script): ModelProvider
//     Each stream() call consumes the next turn. A failure turn is consumed too, so a retry gets the next turn.
//   parseScript(yaml: string): Script        throws ScriptParseError on an invalid script
//   loadScript(path: string): Promise<Script>
//   class ScriptParseError extends Error
//
// Script shape (YAML and object form are identical):
//   model?: string
//   turns:
//     - text: "..."                                         one assistant message
//     - function_calls: [{ name, arguments: {...} }]        one or more function_call items
//     - fail: 429 | 500 | malformed                         injected failure
//     - match:                                              first branch whose `when` matches wins;
//         - when: { last_tool_output_contains: "..." }      a branch without `when` is the default
//           text: "..."                                     (a branch holds text, function_calls or fail)

const spec = fileURLToPath(
  new URL("../../../test-kit/schemas/open-responses/2026-04-24/openapi.json", import.meta.url),
);
// The oneOf of all 24 streaming events, exactly as POST /responses declares its SSE payload.
const streamEventSchema = `${spec}#/paths/~1responses/post/responses/200/content/text~1event-stream/schema`;
const twoToolsYaml = fileURLToPath(new URL("../../test/fixtures/scripts/two-tools.yaml", import.meta.url));

// ── Helpers ─────────────────────────────────────────────────────────────────

function request(input: InputItem[] = [{ type: "message", role: "user", content: "Hi" } as InputItem]): ModelRequest {
  return { model: "scripted-model-1", input, stream: true } as ModelRequest;
}

function toolOutput(callId: string, output: string): InputItem {
  return { type: "function_call_output", call_id: callId, output } as InputItem;
}

async function collect(stream: AsyncIterable<StreamEvent>): Promise<StreamEvent[]> {
  const events: StreamEvent[] = [];
  for await (const event of stream) events.push(event);
  return events;
}

/** Drains a stream that is expected to fail, returning the events emitted before the failure. */
async function collectUntilError(
  stream: AsyncIterable<StreamEvent>,
): Promise<{ events: StreamEvent[]; error: unknown }> {
  const events: StreamEvent[] = [];
  try {
    for await (const event of stream) events.push(event);
  } catch (error) {
    return { events, error };
  }
  throw new Error(`Expected the stream to fail, but it completed with ${events.length} events`);
}

function ofType<T extends StreamEvent["type"]>(events: StreamEvent[], type: T): StreamEventOfType<T>[] {
  return events.filter((event): event is StreamEventOfType<T> => event.type === type);
}

function only<T>(values: T[]): T {
  expect(values).toHaveLength(1);
  return values[0] as T;
}

/** The spec types `item` on output_item events as nullable; a scripted provider always sets it. */
function itemOf(event: StreamEventOfType<"response.output_item.added" | "response.output_item.done">): Item {
  expect(event.item).not.toBeNull();
  return event.item as Item;
}

async function expectAllSchemaValid(events: StreamEvent[]): Promise<void> {
  for (const [index, event] of events.entries()) {
    const result = await validateAgainst(streamEventSchema, event);
    expect(result, `event ${index} (${event.type})`).toEqual({ valid: true, issues: [] });
  }
}

const textScript: Script = { turns: [{ text: "Espresso costs €3.00." }] };

const toolScript: Script = {
  turns: [
    {
      function_calls: [
        { name: "get_price", arguments: { sku: "espresso" } },
        { name: "check_stock", arguments: { sku: "espresso", store: "nicosia" } },
      ],
    },
  ],
};

// ── Text turns ──────────────────────────────────────────────────────────────

describe("scripted provider: text turn", () => {
  it("implements ModelProvider", () => {
    const provider: ModelProvider = createScriptedProvider(textScript);
    expect(typeof provider.stream).toBe("function");
  });

  it("emits schema-valid events", async () => {
    const events = await collect(createScriptedProvider(textScript).stream(request()));
    expect(events.length).toBeGreaterThan(0);
    await expectAllSchemaValid(events);
  });

  it("numbers events with sequence_number 0, 1, 2, …", async () => {
    const events = await collect(createScriptedProvider(textScript).stream(request()));
    expect(events.map((event) => event.sequence_number)).toEqual(events.map((_, index) => index));
  });

  it("orders events created → item added → deltas → text done → item done → completed", async () => {
    const events = await collect(createScriptedProvider(textScript).stream(request()));
    const types = events.map((event) => event.type);

    expect(types[0]).toBe("response.created");
    expect(types.at(-1)).toBe("response.completed");

    const added = types.indexOf("response.output_item.added");
    const firstDelta = types.indexOf("response.output_text.delta");
    const lastDelta = types.lastIndexOf("response.output_text.delta");
    const textDone = types.indexOf("response.output_text.done");
    const itemDone = types.indexOf("response.output_item.done");

    expect(added).toBeGreaterThan(0);
    expect(firstDelta).toBeGreaterThan(added);
    expect(textDone).toBeGreaterThan(lastDelta);
    expect(itemDone).toBeGreaterThan(textDone);
    expect(types.length - 1).toBeGreaterThan(itemDone);
  });

  it("streams the scripted text as deltas that join to the full text", async () => {
    const events = await collect(createScriptedProvider(textScript).stream(request()));
    const added = only(ofType(events, "response.output_item.added"));
    const deltas = ofType(events, "response.output_text.delta");
    const done = only(ofType(events, "response.output_text.done"));

    expect(deltas.map((delta) => delta.delta).join("")).toBe("Espresso costs €3.00.");
    expect(done.text).toBe("Espresso costs €3.00.");
    for (const event of [...deltas, done]) {
      expect(event.item_id).toBe(itemOf(added).id);
      expect(event.output_index).toBe(0);
      expect(event.content_index).toBe(0);
    }
  });

  it("finishes with a completed assistant message, also in response.completed's output", async () => {
    const events = await collect(createScriptedProvider(textScript).stream(request()));
    const item = only(ofType(events, "response.output_item.done")).item as MessageItem;
    const completed = only(ofType(events, "response.completed"));

    expect(item).toMatchObject({
      type: "message",
      role: "assistant",
      status: "completed",
      content: [{ type: "output_text", text: "Espresso costs €3.00." }],
    });
    expect(completed.response.status).toBe("completed");
    expect(completed.response.output).toEqual([item]);
    expect(completed.response.id).toBe(only(ofType(events, "response.created")).response.id);
  });

  it("uses the script's model name when given", async () => {
    const events = await collect(createScriptedProvider({ model: "my-model", ...textScript }).stream(request()));
    expect(only(ofType(events, "response.completed")).response.model).toBe("my-model");
  });
});

// ── Function-call turns ─────────────────────────────────────────────────────

describe("scripted provider: function-call turn", () => {
  it("emits schema-valid events", async () => {
    const events = await collect(createScriptedProvider(toolScript).stream(request()));
    await expectAllSchemaValid(events);
  });

  it("emits one completed function_call item per scripted call, in order", async () => {
    const events = await collect(createScriptedProvider(toolScript).stream(request()));
    const items = ofType(events, "response.output_item.done").map((event) => event.item as FunctionCallItem);

    expect(items.map((item) => [item.type, item.name, item.status])).toEqual([
      ["function_call", "get_price", "completed"],
      ["function_call", "check_stock", "completed"],
    ]);
    expect(ofType(events, "response.output_item.done").map((event) => event.output_index)).toEqual([0, 1]);
    expect(only(ofType(events, "response.completed")).response.output).toEqual(items);
  });

  it("serialises arguments as a JSON string, streamed as deltas", async () => {
    const events = await collect(createScriptedProvider(toolScript).stream(request()));
    const items = ofType(events, "response.output_item.done").map((event) => event.item as FunctionCallItem);
    const [price, stock] = ofType(events, "response.function_call_arguments.done");

    expect(JSON.parse(items[0]?.arguments ?? "")).toEqual({ sku: "espresso" });
    expect(JSON.parse(items[1]?.arguments ?? "")).toEqual({ sku: "espresso", store: "nicosia" });
    expect(price?.arguments).toBe(items[0]?.arguments);
    expect(stock?.arguments).toBe(items[1]?.arguments);

    for (const item of items) {
      const deltas = ofType(events, "response.function_call_arguments.delta").filter((d) => d.item_id === item.id);
      expect(deltas.length).toBeGreaterThan(0);
      expect(deltas.map((delta) => delta.delta).join("")).toBe(item.arguments);
    }
  });

  it("orders each call added → argument deltas → arguments done → item done", async () => {
    const events = await collect(createScriptedProvider(toolScript).stream(request()));
    for (const item of ofType(events, "response.output_item.added").map(itemOf)) {
      const itemIdOf = (event: StreamEvent) =>
        "item" in event ? event.item?.id : (event as { item_id?: string }).item_id;
      const indexOf = (type: StreamEvent["type"]) =>
        events.findIndex((event) => event.type === type && itemIdOf(event) === item.id);
      const added = indexOf("response.output_item.added");
      const firstDelta = indexOf("response.function_call_arguments.delta");
      const argsDone = indexOf("response.function_call_arguments.done");
      const done = indexOf("response.output_item.done");

      expect(firstDelta).toBeGreaterThan(added);
      expect(argsDone).toBeGreaterThan(firstDelta);
      expect(done).toBeGreaterThan(argsDone);
    }
  });

  it("gives every call a unique call_id, across turns too", async () => {
    const provider = createScriptedProvider({ turns: [toolScript.turns[0], toolScript.turns[0]] } as Script);
    const first = await collect(provider.stream(request()));
    const second = await collect(provider.stream(request()));
    const callIds = [...first, ...second]
      .filter((event) => event.type === "response.output_item.done")
      .map((event) => (event.item as FunctionCallItem).call_id);

    expect(callIds).toHaveLength(4);
    expect(new Set(callIds).size).toBe(4);
  });
});

// ── Determinism ─────────────────────────────────────────────────────────────

describe("scripted provider: determinism", () => {
  beforeEach(() => vi.useFakeTimers({ toFake: ["Date"] }));
  afterEach(() => vi.useRealTimers());

  async function run(script: Script): Promise<string> {
    const provider = createScriptedProvider(script);
    const turns: StreamEvent[][] = [];
    for (let turn = 0; turn < script.turns.length; turn++) turns.push(await collect(provider.stream(request())));
    return JSON.stringify(turns);
  }

  it("produces byte-identical streams for the same script, even when the clock moves", async () => {
    const script: Script = { turns: [...toolScript.turns, ...textScript.turns] };

    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
    const first = await run(script);
    vi.setSystemTime(new Date("2030-06-15T12:34:56Z"));
    const second = await run(script);

    expect(second).toBe(first);
  });

  it("produces the same stream for a parsed YAML script as for the equivalent object", async () => {
    const yaml = 'turns:\n  - text: "Espresso costs €3.00."\n';
    expect(await run(parseScript(yaml))).toBe(await run(textScript));
  });
});

// ── Injected failures ───────────────────────────────────────────────────────

describe("scripted provider: injected failures", () => {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => unhandled.push(reason);
  beforeEach(() => {
    unhandled.length = 0;
    process.on("unhandledRejection", onUnhandled);
  });
  afterEach(() => {
    process.off("unhandledRejection", onUnhandled);
  });

  it("does not throw synchronously from stream()", () => {
    const provider = createScriptedProvider({ turns: [{ fail: 500 }] });
    expect(() => provider.stream(request())).not.toThrow();
  });

  it.each([
    [429, "rate_limited"],
    [500, "server_error"],
  ] as const)("fail: %i surfaces as a ModelProviderError of kind %s before any event", async (status, kind) => {
    const { events, error } = await collectUntilError(
      createScriptedProvider({ turns: [{ fail: status }] }).stream(request()),
    );

    expect(events).toEqual([]);
    expect(error).toBeInstanceOf(ModelProviderError);
    expect(error).toMatchObject({ kind, status });
  });

  it("fail: malformed surfaces as a ModelProviderError after only schema-valid events", async () => {
    const { events, error } = await collectUntilError(
      createScriptedProvider({ turns: [{ fail: "malformed" }] }).stream(request()),
    );

    expect(error).toBeInstanceOf(ModelProviderError);
    expect(error).toMatchObject({ kind: "malformed_event" });
    await expectAllSchemaValid(events);
  });

  it("consumes the failed turn, so a retry gets the next turn", async () => {
    const provider = createScriptedProvider({ turns: [{ fail: 429 }, ...textScript.turns] });
    await collectUntilError(provider.stream(request()));

    const retry = await collect(provider.stream(request()));
    expect(only(ofType(retry, "response.output_text.done")).text).toBe("Espresso costs €3.00.");
  });

  it("fails with kind script_exhausted when called after the last turn", async () => {
    const provider = createScriptedProvider(textScript);
    await collect(provider.stream(request()));

    const { error } = await collectUntilError(provider.stream(request()));
    expect(error).toBeInstanceOf(ModelProviderError);
    expect(error).toMatchObject({ kind: "script_exhausted" });
  });

  it("raises no unhandled rejections", async () => {
    const provider = createScriptedProvider({ turns: [{ fail: 429 }, { fail: 500 }, { fail: "malformed" }] });
    for (let turn = 0; turn < 3; turn++) await collectUntilError(provider.stream(request()));
    await collectUntilError(provider.stream(request())); // exhausted

    await new Promise((resolve) => setImmediate(resolve));
    expect(unhandled).toEqual([]);
  });
});

// ── Matchers ────────────────────────────────────────────────────────────────

describe("scripted provider: matchers", () => {
  const branching: Script = {
    turns: [
      {
        match: [
          { when: { last_tool_output_contains: "out of stock" }, text: "Sorry, it's out of stock." },
          { text: "It's in stock." },
        ],
      },
    ],
  };

  async function answer(script: Script, input: InputItem[]): Promise<string> {
    const events = await collect(createScriptedProvider(script).stream(request(input)));
    return only(ofType(events, "response.output_text.done")).text;
  }

  it("takes the branch whose condition matches the last tool output", async () => {
    expect(await answer(branching, [toolOutput("call_1", '{"status":"out of stock"}')])).toBe(
      "Sorry, it's out of stock.",
    );
  });

  it("falls back to the branch without `when`", async () => {
    expect(await answer(branching, [toolOutput("call_1", '{"status":"available"}')])).toBe("It's in stock.");
  });

  it("looks only at the last tool output, not earlier ones", async () => {
    const input = [toolOutput("call_1", "out of stock"), toolOutput("call_2", "available")];
    expect(await answer(branching, input)).toBe("It's in stock.");
  });

  it("uses the default when the input has no tool output at all", async () => {
    expect(await answer(branching, request().input as InputItem[])).toBe("It's in stock.");
  });

  it("lets a branch emit function calls or a failure", async () => {
    const script: Script = {
      turns: [
        {
          match: [
            { when: { last_tool_output_contains: "busy" }, fail: 429 },
            { function_calls: [{ name: "check_stock", arguments: { sku: "espresso" } }] },
          ],
        },
      ],
    };

    const busy = await collectUntilError(createScriptedProvider(script).stream(request([toolOutput("c", "busy")])));
    expect(busy.error).toMatchObject({ kind: "rate_limited", status: 429 });

    const events = await collect(createScriptedProvider(script).stream(request([toolOutput("c", "ok")])));
    expect(only(ofType(events, "response.output_item.done")).item).toMatchObject({ name: "check_stock" });
  });

  it("fails with kind script_no_match when no branch matches and there is no default", async () => {
    const script: Script = { turns: [{ match: [{ when: { last_tool_output_contains: "x" }, text: "x" }] }] };
    const { error } = await collectUntilError(createScriptedProvider(script).stream(request([toolOutput("c", "y")])));
    expect(error).toBeInstanceOf(ModelProviderError);
    expect(error).toMatchObject({ kind: "script_no_match" });
  });
});

// ── YAML scripts ────────────────────────────────────────────────────────────

describe("parseScript / loadScript", () => {
  it("loads the two-tools fixture", async () => {
    expect(await loadScript(twoToolsYaml)).toEqual({
      model: "scripted-model-1",
      turns: [
        { function_calls: [{ name: "get_price", arguments: { sku: "espresso" } }] },
        { function_calls: [{ name: "check_stock", arguments: { sku: "espresso", store: "nicosia" } }] },
        {
          match: [
            {
              when: { last_tool_output_contains: "out of stock" },
              text: "Sorry, espresso is out of stock in Nicosia.",
            },
            { text: "Espresso costs €3.00 and is in stock in Nicosia." },
          ],
        },
      ],
    });
  });

  it("parses every failure kind", () => {
    const script = parseScript("turns:\n  - fail: 429\n  - fail: 500\n  - fail: malformed\n");
    expect(script.turns).toEqual([{ fail: 429 }, { fail: 500 }, { fail: "malformed" }]);
  });

  it.each([
    ["no turns", "model: x\n"],
    ["empty turns", "turns: []\n"],
    ["text and function_calls in one turn", 'turns:\n  - text: "hi"\n    function_calls: []\n'],
    ["unknown failure", "turns:\n  - fail: 418\n"],
    ["function call without a name", "turns:\n  - function_calls:\n      - arguments: {}\n"],
    ["not YAML", "turns: [\n"],
  ])("rejects %s with a ScriptParseError", (_name, yaml) => {
    expect(() => parseScript(yaml)).toThrow(ScriptParseError);
  });
});

// ── Demonstration: two tool calls, then an answer ───────────────────────────

describe("demonstration: two-tools.yaml", () => {
  it("calls get_price, then check_stock, then answers from the last tool output", async () => {
    const provider = createScriptedProvider(await loadScript(twoToolsYaml));
    const input: InputItem[] = [{ type: "message", role: "user", content: "How much is an espresso?" } as InputItem];
    const fakeTools: Record<string, string> = {
      get_price: '{"price_minor":300}',
      check_stock: '{"status":"out of stock"}',
    };
    const stream: StreamEvent[] = [];

    for (let turn = 0; turn < 3; turn++) {
      const events = await collect(provider.stream(request(input)));
      stream.push(...events);
      for (const item of ofType(events, "response.output_item.done").map(itemOf)) {
        if (item.type !== "function_call") continue;
        input.push(item as InputItem, toolOutput(item.call_id, fakeTools[item.name] ?? ""));
      }
    }

    const calls = ofType(stream, "response.output_item.done")
      .map(itemOf)
      .filter((item): item is FunctionCallItem => item.type === "function_call");
    expect(calls.map((call) => call.name)).toEqual(["get_price", "check_stock"]);
    expect(ofType(stream, "response.output_text.done").map((event) => event.text)).toEqual([
      "Sorry, espresso is out of stock in Nicosia.",
    ]);
    await expectAllSchemaValid(stream);
  });
});
