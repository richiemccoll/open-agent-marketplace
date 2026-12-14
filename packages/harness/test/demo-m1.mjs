// The same local tools and skill run on all three paths. Only model traffic is replayed.
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { createCalculatorTool, createToolRegistry, discoverSkills, runAgent } from "@oam/harness";
import { createAnthropicProvider, createOpenResponsesProvider, createScriptedProvider } from "@oam/model";
import { replayHttp } from "@oam/test-kit";
import { fetch as undiciFetch } from "undici";

const input = "Which is cheaper per 100 g, €3 for 500 g or €5 for 1 kg?";
const answer = "The 1 kg pack costs €0.50 per 100 g. The 500 g pack costs €0.60 per 100 g.";
const calls = [
  { name: "activate_skill", arguments: { name: "unit-pricing" } },
  { name: "read_skill_file", arguments: { name: "unit-pricing", relativePath: "references/units.md" } },
  { name: "calculator", arguments: { operation: "divide", a: 300, b: 5 } },
  { name: "calculator", arguments: { operation: "divide", a: 500, b: 10 } },
];
const turns = [
  { function_calls: [calls[0]] },
  { function_calls: [calls[1]] },
  { function_calls: calls.slice(2) },
  { text: answer },
];
const skills = await discoverSkills();
const tools = createToolRegistry([createCalculatorTool()]);
const expected = ["references/units.md", "1 kg = 1000 g", '{"result":60}', '{"result":50}'];

async function demonstrate(label, provider) {
  console.log(`\n${label}`);
  let count = 0;
  for await (const event of runAgent({ provider, tools, skills, input, maxSteps: 4, maxRetries: 0 })) {
    if (event.type === "tool_end") {
      const { call, output } = event;
      assert.equal(call.name, calls[count].name);
      assert.deepEqual(JSON.parse(call.arguments), calls[count].arguments);
      assert.ok(output.output.includes(expected[count]), `Unexpected ${call.name} result`);
      const detail = call.name === "calculator" ? `${call.arguments} → ${output.output}` : call.arguments;
      console.log(`  ${call.name} ${detail}`);
      count++;
    }
    if (event.type === "result") {
      assert.equal(count, 4);
      assert.equal(event.result.status, "completed");
      assert.equal(event.result.text, answer);
      console.log(`  ${event.result.text}`);
      return;
    }
  }
  throw new Error("Missing agent result");
}

const generate = process.argv[2] === "--refresh-standins";
console.log(`M1 • Offline agent demo\n${input}`);
await demonstrate("Scripted", createScriptedProvider({ turns }));
for (const name of ["openresponses", "anthropic"]) {
  const file = fileURLToPath(new URL(`./fixtures/m1/${name}.jsonl`, import.meta.url));
  const replay = generate ? undefined : replayHttp(file);
  const exchanges = [];
  const fetch = replay
    ? (url, init) => undiciFetch(url, { ...init, dispatcher: replay.dispatcher })
    : standIn(name, exchanges);
  const options = { baseUrl: "https://fixture.invalid/v1", model: "offline", fetch };
  const provider =
    name === "anthropic"
      ? createAnthropicProvider({ ...options, apiKey: "offline" })
      : createOpenResponsesProvider(options);
  try {
    await demonstrate(`${name} • ${generate ? "generating" : "replaying"} simulated HTTP`, provider);
    replay?.assertAllReplayed();
    if (generate) await writeFile(file, `${exchanges.join("\n")}\n`);
  } finally {
    await replay?.close();
  }
}
console.log("\nAll three runs matched. No network or API keys used.");

// Regenerate without network access. Save only request bodies and SSE, never credentials.
function standIn(name, exchanges) {
  const script = createScriptedProvider({ turns, model: "offline" });
  return async (url, init) => {
    const step = exchanges.length;
    const events = [];
    if (name === "openresponses") {
      for await (const event of script.stream(JSON.parse(init.body))) events.push(event);
    } else {
      events.push({
        type: "message_start",
        message: { id: `msg_${step}`, type: "message", role: "assistant", model: "offline", content: [] },
      });
      const turn = turns[step];
      const blocks = turn.function_calls ?? [{ text: turn.text }];
      for (const [index, block] of blocks.entries()) {
        const content_block = block.name
          ? { type: "tool_use", id: `tool_${step}_${index}`, name: block.name, input: {} }
          : { type: "text", text: "" };
        const delta = block.name
          ? { type: "input_json_delta", partial_json: JSON.stringify(block.arguments) }
          : { type: "text_delta", text: block.text };
        events.push(
          { type: "content_block_start", index, content_block },
          { type: "content_block_delta", index, delta },
          { type: "content_block_stop", index },
        );
      }
      events.push(
        { type: "message_delta", delta: { stop_reason: turn.text ? "end_turn" : "tool_use" } },
        { type: "message_stop" },
      );
    }
    const data = events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("");
    const { origin, pathname } = new URL(url);
    const headers = { "content-type": "text/event-stream" };
    exchanges.push(
      JSON.stringify({
        request: {
          method: init.method,
          origin,
          path: pathname,
          headers: {},
          body: { encoding: "utf8", data: init.body },
        },
        response: { status: 200, headers, body: { encoding: "utf8", data } },
      }),
    );
    return new Response(data, { headers });
  };
}
