import {
  createOpenResponsesProvider,
  createScriptedProvider,
  type ModelProvider,
  ModelProviderError,
  type ScriptTurn,
} from "@oam/model";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type RunAgentOptions, runAgent } from "./agent.js";
import { createToolRegistry, type Tool } from "./tools.js";

const scripted = (...turns: ScriptTurn[]) => createScriptedProvider({ turns });
const answer = { text: "Done" };
const calls = (count = 1) => ({
  function_calls: Array.from({ length: count }, () => ({ name: "lookup", arguments: {} })),
});
const tool = (execute: Tool["execute"], spendMinor = 0) =>
  createToolRegistry([{ name: "lookup", parameters: {}, description: "Find", execute, spendMinor }]);
const never = new Promise<never>(() => {});
async function run(provider: ModelProvider, options: Partial<RunAgentOptions> = {}) {
  for await (const event of runAgent({ provider, tools: createToolRegistry([]), input: "Go", ...options })) {
    if (event.type === "result") return event.result;
  }
  throw new Error("Missing result");
}
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("stream resilience", () => {
  it("retries 429 and 500 with exponential jitter without consuming extra steps", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0.5);
    const onRetry = vi.fn();
    const result = await run(scripted({ fail: 429 }, { fail: 500 }, answer), { retryBaseMs: 10, onRetry });
    expect(result).toMatchObject({ status: "completed", text: "Done", steps: 1 });
    expect(onRetry.mock.calls.map(([r]) => r.delayMs)).toEqual([5, 10]);
  });
  it("returns the last provider error when retries run out", async () => {
    await expect(
      run(scripted({ fail: 429 }, { fail: 500 }, answer), { maxRetries: 1, retryBaseMs: 0 }),
    ).rejects.toMatchObject({ status: 500 });
  });
  it("never replays a response after the first event, even on a retryable error", async () => {
    const stream = vi.fn(async function* () {
      for await (const event of scripted(answer).stream({})) {
        yield event;
        throw new ModelProviderError("server_error", "disconnected", { status: 503 });
      }
    });
    await expect(run({ stream })).rejects.toThrow("disconnected");
    expect(stream).toHaveBeenCalledOnce();
  });
  it("aborts Retry-After sleep and does not issue another HTTP request", async () => {
    const controller = new AbortController();
    const fetch = vi.fn(async () => new Response(null, { status: 429, headers: { "retry-after": "30" } }));
    const onRetry = vi.fn(() => controller.abort(new Error("stop")));
    const provider = createOpenResponsesProvider({ baseUrl: "https://offline.invalid", model: "m", fetch });
    await expect(run(provider, { signal: controller.signal, onRetry })).rejects.toThrow("stop");
    expect(fetch).toHaveBeenCalledOnce();
    expect(onRetry).toHaveBeenCalledWith(expect.objectContaining({ delayMs: 30000 }));
  });
  it("interrupts a stalled iterator even if it ignores cancellation", async () => {
    const provider: ModelProvider = {
      async *stream() {
        yield* scripted(answer).stream({});
        await never;
      },
    };
    await expect(run(provider, { idleTimeoutMs: 20 })).rejects.toMatchObject({ kind: "idle_timeout" });
  });
  it("applies a single turn deadline across retries", async () => {
    const provider = createOpenResponsesProvider({
      baseUrl: "https://offline.invalid",
      model: "m",
      fetch: async () => new Response(null, { status: 503, headers: { "retry-after": "10" } }),
    });
    await expect(run(provider, { turnTimeoutMs: 25 })).rejects.toMatchObject({ kind: "turn_timeout" });
  });
  it("propagates cancellation through fetch without serializing the signal", async () => {
    const controller = new AbortController();
    let seen: AbortSignal | null | undefined;
    const provider = createOpenResponsesProvider({
      baseUrl: "https://offline.invalid",
      model: "m",
      fetch: async (_url, init) => {
        seen = init?.signal;
        expect(String(init?.body)).not.toContain("signal");
        controller.abort(new Error("stop"));
        return never;
      },
    });
    await expect(run(provider, { signal: controller.signal })).rejects.toThrow("stop");
    expect(seen?.aborted).toBe(true);
  });
});

describe("run budgets", () => {
  it.each(["maxToolCalls", "maxSpendMinor"] as const)(
    "reserves the entire parallel batch before execution for %s",
    async (limit) => {
      const execute = vi.fn();
      const result = await run(scripted(calls(2), answer), { tools: tool(execute, 1), budget: { [limit]: 1 } });
      expect(result).toMatchObject({ status: "budget_exceeded", limit, steps: 1 });
      expect(result.items).toHaveLength(1);
      expect(execute).not.toHaveBeenCalled();
    },
  );
  it("counts simulated spend across rounds and permits the exact limit", async () => {
    const execute = vi.fn(() => "ok");
    const result = await run(scripted(calls(), calls(), answer), {
      tools: tool(execute, 10),
      budget: { maxSpendMinor: 10 },
    });
    expect(execute).toHaveBeenCalledOnce();
    expect(result).toMatchObject({ status: "budget_exceeded", limit: "maxSpendMinor", steps: 2 });
  });
  it("blocks an oversized prompt before making a request", async () => {
    const stream = vi.fn(scripted(answer).stream);
    expect(await run({ stream }, { budget: { maxTokens: 1 } })).toMatchObject({
      status: "budget_exceeded",
      limit: "maxTokens",
    });
    expect(stream).not.toHaveBeenCalled();
  });
  it("uses reported usage before starting tools", async () => {
    const execute = vi.fn();
    const provider: ModelProvider = {
      async *stream() {
        for await (const event of scripted(calls()).stream({})) {
          if (event.type === "response.completed")
            event.response.usage = {
              input_tokens: 1000,
              output_tokens: 1,
              total_tokens: 1001,
              input_tokens_details: { cached_tokens: 0 },
              output_tokens_details: { reasoning_tokens: 0 },
            };
          yield event;
        }
      },
    };
    expect(await run(provider, { tools: tool(execute), budget: { maxTokens: 1000 } })).toMatchObject({
      status: "budget_exceeded",
      limit: "maxTokens",
    });
    expect(execute).not.toHaveBeenCalled();
  });
  it("aborts a hung tool at the wall deadline and keeps the last checkpoint", async () => {
    const save = vi.fn();
    let signal: AbortSignal | undefined;
    const result = await run(scripted(calls()), {
      tools: tool((_, ctx) => {
        signal = ctx.signal;
        return never;
      }),
      session: { id: "session", store: { load: async () => undefined, save } },
      budget: { maxWallMs: 40 },
    });
    expect(result).toMatchObject({ status: "budget_exceeded", limit: "maxWallMs" });
    expect(signal?.aborted).toBe(true);
    expect(save).not.toHaveBeenCalled();
  });
});

describe("token limits on streamed output", () => {
  it("reports an incomplete response caused by the harness output cap", async () => {
    const provider: ModelProvider = {
      async *stream(request) {
        expect(request.max_output_tokens).toBeGreaterThan(0);
        for await (const event of scripted(answer).stream(request)) {
          if (event.type === "response.completed") {
            yield {
              ...event,
              type: "response.incomplete",
              response: {
                ...event.response,
                status: "incomplete",
                incomplete_details: { reason: "max_output_tokens" },
              },
            };
          } else yield event;
        }
      },
    };
    expect(await run(provider, { budget: { maxTokens: 100 } })).toMatchObject({
      status: "budget_exceeded",
      limit: "maxTokens",
    });
  });
  it("cuts off a provider that ignores the output cap before its terminal event", async () => {
    let completed = false;
    const provider: ModelProvider = {
      async *stream(request) {
        for await (const event of scripted({ text: "x".repeat(1024) }).stream(request)) {
          if (event.type === "response.completed") completed = true;
          yield event;
        }
      },
    };
    expect(await run(provider, { budget: { maxTokens: 100 } })).toMatchObject({
      status: "budget_exceeded",
      limit: "maxTokens",
    });
    expect(completed).toBe(false);
  });
});
