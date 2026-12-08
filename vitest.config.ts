import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    // Resolve workspace packages to their TypeScript source (see the "source"
    // export condition in each package.json) so tests never need a build first.
    conditions: ["source"],
  },
  test: {
    include: ["{apps,packages}/*/src/**/*.test.ts", "{apps,packages}/*/test/**/*.test.ts"],
  },
});
