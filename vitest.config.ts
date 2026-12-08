import { defineConfig } from "vitest/config";

// Resolve workspace packages to their TypeScript source (the "source" export condition in each
// package.json), so tests never need a build first and never run stale dist/ output.
// Node tests run in Vite's `ssr` environment, which reads ssr.resolve.conditions, not resolve.conditions.
const conditions = ["source", "import", "default"];

export default defineConfig({
  ssr: { resolve: { conditions } },
  test: {
    include: ["{apps,packages}/*/src/**/*.test.ts", "{apps,packages}/*/test/**/*.test.ts"],
  },
});
