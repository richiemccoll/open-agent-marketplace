// Run after pnpm typecheck. The hanging tool is confined to this offline demonstration.

import { fileURLToPath } from "node:url";
import { createToolRegistry, fileSessionStore } from "@oam/harness";
import { createScriptedProvider, loadScript } from "@oam/model";
import { chat } from "../dist/chat.js";
import { withInterrupt } from "../dist/interrupt.js";

const script = await loadScript(fileURLToPath(new URL("./resilience.yaml", import.meta.url)));
const tools = createToolRegistry([
  {
    name: "slow_lookup",
    description: "Simulated hung lookup",
    parameters: { type: "object" },
    execute() {
      return new Promise(() => {});
    },
  },
]);

process.exitCode = await withInterrupt(async (signal) => {
  const id = process.argv[2];
  await chat({
    provider: createScriptedProvider(script),
    tools,
    input: "Look up the order",
    out: process.stdout,
    ...(id && { session: { id, store: fileSessionStore("scripted") } }),
    limits: {
      signal,
      toolTimeoutMs: id ? 30_000 : 100,
      onRetry: ({ retry, error, delayMs }) => console.error(`[retry ${retry}: ${error.status} in ${delayMs} ms]`),
    },
  });
  return 0;
});
