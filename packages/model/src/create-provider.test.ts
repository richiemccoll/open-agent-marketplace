import { afterEach, describe, expect, it, vi } from "vitest";
import { createProvider, type ProviderConfig, ProviderConfigError } from "./create-provider.js";
import type { StreamEvent } from "./items.js";
import type { ModelRequest } from "./provider.js";

// TASK-013 step 13.3: see internal/docs/backlog/E02-agent-harness/TASK-013.md → Breakdown.

const request = { input: "Hi" } as ModelRequest;

async function collect(stream: AsyncIterable<StreamEvent>): Promise<StreamEvent[]> {
  const events: StreamEvent[] = [];
  for await (const event of stream) events.push(event);
  return events;
}

afterEach(() => vi.unstubAllGlobals());

describe("createProvider", () => {
  it("builds a scripted provider from a script", async () => {
    const provider = createProvider({ provider: "scripted", script: { turns: [{ text: "Hello!" }] } });
    const events = await collect(provider.stream(request));

    expect(events.find((event) => event.type === "response.output_text.done")).toMatchObject({ text: "Hello!" });
  });

  it("builds an Open Responses HTTP provider that calls {baseUrl}/responses", async () => {
    const fetch = vi.fn(async () => new Response("", { status: 401 }));
    vi.stubGlobal("fetch", fetch);
    const provider = createProvider({
      provider: "openresponses",
      baseUrl: "http://localhost:11434/v1",
      model: "llama3.2",
    });

    await expect(collect(provider.stream(request))).rejects.toMatchObject({ kind: "authentication" });
    expect(fetch).toHaveBeenCalledWith("http://localhost:11434/v1/responses", expect.anything());
  });

  it("builds an Anthropic provider that calls {baseUrl}/messages (TASK-014)", async () => {
    const fetch = vi.fn(async () => new Response("", { status: 401 }));
    vi.stubGlobal("fetch", fetch);
    const provider = createProvider({ provider: "anthropic", apiKey: "sk-ant", model: "claude-opus-5-5" });

    await expect(collect(provider.stream(request))).rejects.toMatchObject({ kind: "authentication" });
    expect(fetch).toHaveBeenCalledWith("https://api.anthropic.com/v1/messages", expect.anything());
  });
});

describe("createProvider: invalid config fails loudly", () => {
  const cases: [string, unknown, RegExp][] = [
    ["an unknown provider", { provider: "gpt-magic" }, /Unknown provider "gpt-magic"/],
    ["no provider at all", {}, /provider/],
    ["scripted without a script", { provider: "scripted" }, /script/],
    ["openresponses without baseUrl", { provider: "openresponses", model: "m" }, /baseUrl/],
    ["openresponses without model", { provider: "openresponses", baseUrl: "http://x/v1" }, /model/],
    ["openresponses with an empty model", { provider: "openresponses", baseUrl: "http://x/v1", model: "" }, /model/],
    ["a baseUrl that isn't a URL", { provider: "openresponses", baseUrl: "localhost:11434", model: "m" }, /baseUrl/],
    ["a non-http baseUrl", { provider: "openresponses", baseUrl: "ftp://x/v1", model: "m" }, /baseUrl/],
    ["anthropic without apiKey", { provider: "anthropic", model: "claude-opus-5-5" }, /apiKey/],
    ["anthropic with an empty apiKey", { provider: "anthropic", apiKey: "", model: "claude-opus-5-5" }, /apiKey/],
    ["anthropic without model", { provider: "anthropic", apiKey: "sk-ant" }, /model/],
    ["anthropic with a bad baseUrl", { provider: "anthropic", apiKey: "sk-ant", model: "m", baseUrl: "x" }, /baseUrl/],
  ];

  it.each(cases)("%s", (_case, config, message) => {
    expect(() => createProvider(config as ProviderConfig)).toThrow(ProviderConfigError);
    expect(() => createProvider(config as ProviderConfig)).toThrow(message);
  });

  it("never falls back to the scripted provider, even when a script is present", () => {
    const config = { provider: "openresponses", baseUrl: "http://x/v1", script: { turns: [{ text: "canned" }] } };
    expect(() => createProvider(config as unknown as ProviderConfig)).toThrow(ProviderConfigError);
  });

  it("doesn't require an API key (local servers don't need one)", () => {
    expect(() =>
      createProvider({ provider: "openresponses", baseUrl: "http://localhost:8000/v1", model: "m" }),
    ).not.toThrow();
  });

  it("never puts the API key in an error message", () => {
    const config = { provider: "openresponses", baseUrl: "nope", model: "m", apiKey: "sk-secret-123" };
    expect(() => createProvider(config as ProviderConfig)).toThrow(
      expect.objectContaining({ message: expect.not.stringContaining("sk-secret-123") }),
    );
  });
});
