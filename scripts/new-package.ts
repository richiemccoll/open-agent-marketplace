// Scaffolds a workspace library: pnpm new:package <name>
// Creates packages/<name> as @oam/<name>, wired into the root tsconfig.json references.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const name = process.argv[2];
if (!name || !/^[a-z][a-z0-9-]*$/.test(name)) {
  console.error("Usage: pnpm new:package <name>   (lowercase kebab-case, e.g. model)");
  process.exit(1);
}

const root = join(import.meta.dirname, "..");
const dir = join(root, "packages", name);
if (existsSync(dir)) {
  console.error(`packages/${name} already exists`);
  process.exit(1);
}

const json = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;
mkdirSync(join(dir, "src"), { recursive: true });

writeFileSync(
  join(dir, "package.json"),
  json({
    name: `@oam/${name}`,
    version: "0.0.0",
    private: true,
    type: "module",
    exports: {
      ".": { source: "./src/index.ts", types: "./dist/index.d.ts", default: "./dist/index.js" },
    },
    scripts: { test: `vitest run --root ../.. packages/${name}/` },
  }),
);
writeFileSync(
  join(dir, "tsconfig.json"),
  json({
    extends: "../../tsconfig.base.json",
    compilerOptions: { rootDir: "src", outDir: "dist" },
    include: ["src"],
    references: [],
  }),
);
writeFileSync(join(dir, "src", "index.ts"), `export const packageName = "@oam/${name}";\n`);
writeFileSync(
  join(dir, "src", "index.test.ts"),
  `import { expect, it } from "vitest";
import { packageName } from "./index.js";

it("is wired into the workspace", () => {
  expect(packageName).toBe("@oam/${name}");
});
`,
);

const tsconfigPath = join(root, "tsconfig.json");
const tsconfig = JSON.parse(readFileSync(tsconfigPath, "utf8")) as { references: { path: string }[] };
tsconfig.references.push({ path: `packages/${name}` });
tsconfig.references.sort((a, b) => a.path.localeCompare(b.path));
writeFileSync(tsconfigPath, json(tsconfig));

// Match the repo formatting (Biome collapses short JSON arrays/objects).
execFileSync("pnpm", ["exec", "biome", "check", "--write", dir, tsconfigPath], { cwd: root, stdio: "ignore" });

console.log(`Created packages/${name} (@oam/${name}) and added it to tsconfig.json references.
Next:
  pnpm install                           # link the new workspace package
  pnpm --filter @oam/${name} add <dep>   # runtime deps (-D for dev deps)
  pnpm check`);
