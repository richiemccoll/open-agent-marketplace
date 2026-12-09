// The scripted provider: a deterministic fake model for offline tests.
//   scripted/script.ts    the script format, parseScript and loadScript
//   scripted/events.ts    the Open Responses events for one turn
//   scripted/provider.ts  createScriptedProvider: turn selection, matchers, injected failures
export { createScriptedProvider } from "./scripted/provider.js";
export * from "./scripted/script.js";
