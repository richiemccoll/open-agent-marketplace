import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

// Only workspace packages should resolve to source. External SDK dependencies
// such as eventsource publish a "source" condition that Node cannot run.
export default defineConfig({
  resolve: {
    alias: [
      { find: /^@oam\/([^/]+)$/, replacement: fileURLToPath(new URL("./packages/$1/src/index.ts", import.meta.url)) },
    ],
  },
  test: {
    include: ["{apps,packages}/*/src/**/*.test.ts", "{apps,packages}/*/test/**/*.test.ts"],
  },
});
