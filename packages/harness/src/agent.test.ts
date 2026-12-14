import { fileURLToPath } from "node:url";
import {
  createScriptedProvider,
  type InputItem,
  loadScript,
  type ModelProvider,
  ModelProviderError,
  type ModelRequest,
  type Script,
} from "@oam/model";
import { describe, expect, it, vi } from "vitest";
import { type AgentResult, type HarnessEvent, runAgent } from "./agent.js";
import { createToolRegistry, type Tool } from "./tools.js";

// TASK-012 steps 12.4–12.6: see internal/docs/backlog/E02-agent-harness/TASK-012.md → Breakdown.

const twoToolsYaml = fileURLToPath(new URL("../../model/test/fixtures/scripts/two-tools.yaml", import.meta.url));

// ── Helpers ─────────────────────────────────────────────────────────────────

function tool(name: string, execute: Tool["execute"]): Tool {
  return { name, description: `The ${name} tool.`, parameters: { type: "object" }, execute };
}

const shopTools = createToolRegistry([
  tool("get_price", () => ({ price_minor: 300 })),
  tool("check_stock", () => ({ status: "out of stock" })),
]);

/** Wraps a provider and keeps a snapshot of every request it receives. */
function recording(provider: ModelProvider): ModelProvider & { requests: ModelRequest[] } {
  const requests: ModelRequest[] = [];
  return {
    requests,
    stream(request) {
      requests.push(structuredClone(request));
      return provider.stream(request);
    },
  };
}

async function collect(events: AsyncIterable<HarnessEvent>): Promise<HarnessEvent[]> {
  const all: HarnessEvent[] = [];
  for await (const event of events) all.push(event);
  return all;
}

function resultOf(events: HarnessEvent[]): AgentResult {
  const last = events.at(-1);
  if (last?.type !== "result") throw new Error(`Last event is ${last?.type}, not result`);
  return last.result;
}

const callTurn = (...names: string[]): Script["turns"][number] => ({
  function_calls: names.map((name) => ({ name, arguments: { sku: "espresso" } })),
});

// ── Today's goal ────────────────────────────────────────────────────────────

describe("runAgent: two-tools.yaml end to end", () => {
  it("calls get_price, then check_stock, then answers", async () => {
    const provider = createScriptedProvider(await loadScript(twoToolsYaml));
    const events = await collect(runAgent({ provider, tools: shopTools, input: "How much is an espresso?" }));

    expect(events.filter((e) => e.type === "tool_start").map((e) => e.call.name)).toEqual(["get_price", "check_stock"]);
    expect(resultOf(events)).toMatchObject({
      status: "completed",
      text: "Sorry, espresso is out of stock in Nicosia.",
      steps: 3,
    });
  });
});

// ── The loop ────────────────────────────────────────────────────────────────

describe("runAgent: loop", () => {
  it("finishes after one step when the model answers straight away", async () => {
    const provider = createScriptedProvider({ turns: [{ text: "Hello!" }] });
    const result = resultOf(await collect(runAgent({ provider, tools: shopTools, input: "Hi" })));

    expect(result).toMatchObject({ status: "completed", text: "Hello!", steps: 1 });
  });

  it("emits the result as the last event, exactly once", async () => {
    const provider = createScriptedProvider({ turns: [{ text: "Hello!" }] });
    const events = await collect(runAgent({ provider, tools: shopTools, input: "Hi" }));

    expect(events.filter((e) => e.type === "result")).toHaveLength(1);
    expect(events.at(-1)?.type).toBe("result");
  });

  it("re-emits every model stream event, tagged with its step", async () => {
    const provider = createScriptedProvider({ turns: [callTurn("get_price"), { text: "€3.00" }] });
    const events = await collect(runAgent({ provider, tools: shopTools, input: "Price?" }));
    const modelEvents = events.filter((e) => e.type === "model_event");

    expect(modelEvents.filter((e) => e.event.type === "response.created").map((e) => e.step)).toEqual([1, 2]);
    expect(modelEvents.filter((e) => e.event.type === "response.completed").map((e) => e.step)).toEqual([1, 2]);
  });

  it("orders each step's events: model events, then tool_start, then tool_end", async () => {
    const provider = createScriptedProvider({ turns: [callTurn("get_price"), { text: "€3.00" }] });
    const events = await collect(runAgent({ provider, tools: shopTools, input: "Price?" }));
    const step1 = events.filter((e) => "step" in e && e.step === 1).map((e) => e.type);

    expect(step1.lastIndexOf("model_event")).toBeLessThan(step1.indexOf("tool_start"));
    expect(step1.indexOf("tool_start")).toBeLessThan(step1.indexOf("tool_end"));
  });

  it("reports each tool's output in tool_end", async () => {
    const provider = createScriptedProvider({ turns: [callTurn("get_price"), { text: "€3.00" }] });
    const events = await collect(runAgent({ provider, tools: shopTools, input: "Price?" }));
    const end = events.find((e) => e.type === "tool_end");

    expect(end).toMatchObject({ step: 1, call: { name: "get_price" }, output: { output: '{"price_minor":300}' } });
    expect(end?.type === "tool_end" && end.output.call_id).toBe(end?.type === "tool_end" && end.call.call_id);
  });

  it("keeps going when a tool fails: the model gets the error as output", async () => {
    const tools = createToolRegistry([
      tool("get_price", () => {
        throw new Error("price service down");
      }),
    ]);
    const provider = recording(createScriptedProvider({ turns: [callTurn("get_price"), { text: "Sorry." }] }));
    const result = resultOf(await collect(runAgent({ provider, tools, input: "Price?" })));

    expect(result).toMatchObject({ status: "completed", text: "Sorry." });
    expect(provider.requests[1]?.input).toContainEqual(
      expect.objectContaining({ type: "function_call_output", output: '{"error":"price service down"}' }),
    );
  });
});

// ── Requests sent to the model ──────────────────────────────────────────────

describe("runAgent: requests", () => {
  it("turns a string input into one user message", async () => {
    const provider = recording(createScriptedProvider({ turns: [{ text: "Hello!" }] }));
    await collect(runAgent({ provider, tools: shopTools, input: "Hi" }));

    expect(provider.requests[0]?.input).toEqual([{ type: "message", role: "user", content: "Hi" }]);
  });

  it("sends the tools, stream: true and the model name on every step", async () => {
    const provider = recording(createScriptedProvider({ turns: [callTurn("get_price"), { text: "€3.00" }] }));
    await collect(runAgent({ provider, tools: shopTools, input: "Price?", model: "test-model" }));

    expect(provider.requests).toHaveLength(2);
    for (const request of provider.requests) {
      expect(request).toMatchObject({ model: "test-model", stream: true, tools: shopTools.toOpenResponsesTools() });
    }
  });

  it("sends the full history: input, then the call, then its output with the same call_id", async () => {
    const provider = recording(createScriptedProvider({ turns: [callTurn("get_price"), { text: "€3.00" }] }));
    await collect(runAgent({ provider, tools: shopTools, input: "Price?" }));
    const history = provider.requests[1]?.input as InputItem[];

    expect(history.map((item) => item.type)).toEqual(["message", "function_call", "function_call_output"]);
    const [, call, output] = history as [InputItem, { call_id: string }, { call_id: string }];
    expect(output.call_id).toBe(call.call_id);
  });

  it("returns the full history in the result, including the final answer", async () => {
    const provider = createScriptedProvider({ turns: [callTurn("get_price"), { text: "€3.00" }] });
    const result = resultOf(await collect(runAgent({ provider, tools: shopTools, input: "Price?" })));

    expect(result.items.map((item) => item.type)).toEqual([
      "message",
      "function_call",
      "function_call_output",
      "message",
    ]);
  });

  it("doesn't mutate the caller's input array", async () => {
    const input: InputItem[] = [{ type: "message", role: "user", content: "Price?" } as InputItem];
    const provider = createScriptedProvider({ turns: [callTurn("get_price"), { text: "€3.00" }] });
    await collect(runAgent({ provider, tools: shopTools, input }));

    expect(input).toHaveLength(1);
  });
});

// ── Parallel tool calls ─────────────────────────────────────────────────────

describe("runAgent: parallel tool calls", () => {
  it("runs all calls from one step concurrently", async () => {
    // Each tool waits until both have started. Run one after the other, the first would wait forever.
    let started = 0;
    let releaseAll: () => void = () => {};
    const bothStarted = new Promise<void>((resolve) => {
      releaseAll = resolve;
    });
    const waitForBoth = async () => {
      if (++started === 2) releaseAll();
      await bothStarted;
      return "ok";
    };
    const tools = createToolRegistry([tool("get_price", waitForBoth), tool("check_stock", waitForBoth)]);
    const provider = createScriptedProvider({ turns: [callTurn("get_price", "check_stock"), { text: "Done." }] });

    const result = resultOf(await collect(runAgent({ provider, tools, input: "Go" })));
    expect(result.status).toBe("completed");
  }, 1_000);

  it("emits tool_end and appends outputs in call order, even when a later call finishes first", async () => {
    const tools = createToolRegistry([
      tool("get_price", () => new Promise((resolve) => setTimeout(() => resolve("slow"), 20))),
      tool("check_stock", () => "fast"),
    ]);
    const provider = createScriptedProvider({ turns: [callTurn("get_price", "check_stock"), { text: "Done." }] });
    const events = await collect(runAgent({ provider, tools, input: "Go" }));

    expect(events.filter((e) => e.type === "tool_end").map((e) => e.call.name)).toEqual(["get_price", "check_stock"]);
    const outputs = resultOf(events).items.filter((item) => item.type === "function_call_output");
    expect(outputs.map((item) => item.output)).toEqual(["slow", "fast"]);
  });
});

// ── Stopping ────────────────────────────────────────────────────────────────

describe("runAgent: maxSteps", () => {
  const loopingScript: Script = { turns: [callTurn("get_price"), callTurn("get_price"), callTurn("get_price")] };

  it("stops with a max_steps result after maxSteps model calls", async () => {
    const provider = recording(createScriptedProvider(loopingScript));
    const result = resultOf(await collect(runAgent({ provider, tools: shopTools, input: "Go", maxSteps: 2 })));

    expect(result).toMatchObject({ status: "max_steps", steps: 2 });
    expect(provider.requests).toHaveLength(2);
  });

  it("still runs the last step's tools, so every call in the history has an output", async () => {
    const provider = createScriptedProvider(loopingScript);
    const result = resultOf(await collect(runAgent({ provider, tools: shopTools, input: "Go", maxSteps: 2 })));
    const types = result.items.map((item) => item.type);

    expect(types.at(-1)).toBe("function_call_output");
    expect(types.filter((t) => t === "function_call")).toHaveLength(
      types.filter((t) => t === "function_call_output").length,
    );
  });

  it("defaults to 10 steps", async () => {
    const provider = recording(
      createScriptedProvider({ turns: Array.from({ length: 12 }, () => callTurn("get_price")) }),
    );
    const result = resultOf(await collect(runAgent({ provider, tools: shopTools, input: "Go" })));

    expect(result).toMatchObject({ status: "max_steps", steps: 10 });
    expect(provider.requests).toHaveLength(10);
  });
});

// ── Provider errors ─────────────────────────────────────────────────────────

describe("runAgent: provider errors", () => {
  it("propagates a ModelProviderError out of the iteration", async () => {
    const provider = createScriptedProvider({ turns: [callTurn("get_price"), { fail: 500 }] });
    const run = collect(runAgent({ provider, tools: shopTools, input: "Go", maxRetries: 0 }));

    await expect(run).rejects.toBeInstanceOf(ModelProviderError);
    await expect(run).rejects.toMatchObject({ kind: "server_error", status: 500 });
  });
});

// ── 12.5 Invalid arguments (acceptance criterion 2) ─────────────────────────

describe("runAgent: invalid tool arguments", () => {
  it("sends the validation error back to the model and keeps going", async () => {
    const execute = vi.fn();
    const tools = createToolRegistry([
      {
        name: "get_price",
        description: "Look up a price.",
        parameters: { type: "object", properties: { sku: { type: "string" } }, required: ["sku"] },
        execute,
      },
    ]);
    const provider = recording(
      createScriptedProvider({
        turns: [
          { function_calls: [{ name: "get_price", arguments: { item: "espresso" } }] },
          {
            match: [
              { when: { last_tool_output_contains: "required property 'sku'" }, text: "I need a SKU." },
              { text: "Unexpected." },
            ],
          },
        ],
      }),
    );

    const result = resultOf(await collect(runAgent({ provider, tools, input: "Price?" })));

    expect(execute).not.toHaveBeenCalled();
    expect(result).toMatchObject({ status: "completed", text: "I need a SKU.", steps: 2 });
    expect(provider.requests[1]?.input).toContainEqual(
      expect.objectContaining({
        type: "function_call_output",
        output: JSON.stringify({ error: "Invalid arguments: (root) must have required property 'sku'" }),
      }),
    );
  });
});

// ── 12.6 Timeouts and cancellation ──────────────────────────────────────────

describe("runAgent: tool timeouts", () => {
  it("passes toolTimeoutMs to every tool call", async () => {
    const tools = createToolRegistry([tool("get_price", () => new Promise(() => {}))]);
    const provider = recording(createScriptedProvider({ turns: [callTurn("get_price"), { text: "Too slow." }] }));

    const result = resultOf(await collect(runAgent({ provider, tools, input: "Price?", toolTimeoutMs: 20 })));

    expect(result).toMatchObject({ status: "completed", text: "Too slow." });
    expect(provider.requests[1]?.input).toContainEqual(
      expect.objectContaining({ output: JSON.stringify({ error: "Tool get_price timed out after 20 ms" }) }),
    );
  });
});

describe("runAgent: cancellation", () => {
  it("rejects with the signal's reason before calling the model when already aborted", async () => {
    const reason = new Error("cancelled by user");
    const provider = recording(createScriptedProvider({ turns: [{ text: "Hello!" }] }));

    await expect(
      collect(runAgent({ provider, tools: shopTools, input: "Hi", signal: AbortSignal.abort(reason) })),
    ).rejects.toBe(reason);
    expect(provider.requests).toHaveLength(0);
  });

  it("stops after the current step's tools when aborted mid-run, and tells the tools", async () => {
    const reason = new Error("cancelled by user");
    const controller = new AbortController();
    let toolSignal: AbortSignal | undefined;
    const tools = createToolRegistry([
      tool("get_price", (_args, ctx) => {
        toolSignal = ctx.signal;
        setTimeout(() => controller.abort(reason), 10);
        return new Promise(() => {});
      }),
    ]);
    const provider = recording(createScriptedProvider({ turns: [callTurn("get_price"), { text: "Never sent." }] }));

    await expect(collect(runAgent({ provider, tools, input: "Price?", signal: controller.signal }))).rejects.toBe(
      reason,
    );
    expect(toolSignal?.aborted).toBe(true);
    expect(provider.requests).toHaveLength(1);
  });
});
