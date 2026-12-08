// Demonstration for TASK-003: validate a deliberately invalid fixture and print the pointers.
// Run with: pnpm --filter test-kit demo:invalid
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { assertValid } from "../src/index.js";

// Compiled to dist/test/, so resolve the JSON files from the package's source test/ folder.
const testDir = new URL("../../test/", import.meta.url);
const fixture = JSON.parse(readFileSync(new URL("fixtures/invalid-order.json", testDir), "utf8"));
const schema = fileURLToPath(new URL("schemas/demo-order/v1/order.json", testDir));

try {
  await assertValid(schema, fixture);
  console.log("unexpected: fixture is valid");
  process.exitCode = 1;
} catch (error) {
  console.log((error as Error).message);
}
