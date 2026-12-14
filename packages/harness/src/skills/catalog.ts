import { readdir, realpath } from "node:fs/promises";
import { join } from "node:path";
import type { Tool } from "../tools.js";
import { frontmatter, type LogAllowedTools, validate } from "./manifest.js";
import { skillTools } from "./tools.js";

export { SkillFormatError } from "./manifest.js";

export interface SkillMetadata {
  name: string;
  description: string;
}

export interface SkillCatalog {
  readonly metadata: readonly SkillMetadata[];
  /** A fresh set per run keeps activation local to the current conversation. */
  createTools(): Tool[];
}

export async function discoverSkills(directory = "skills", log?: LogAllowedTools): Promise<SkillCatalog> {
  const roots = new Map<string, string>();
  const metadata: SkillMetadata[] = [];
  const base = await realpath(directory).catch((error) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  if (!base) return { metadata, createTools: () => [] };
  const entries = await readdir(base, { withFileTypes: true });
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.isDirectory()) continue;
    const root = join(base, entry.name);
    let yaml: string;
    try {
      yaml = await frontmatter(root, entry.name);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
    metadata.push(validate(entry.name, yaml, log));
    roots.set(entry.name, root);
  }
  return { metadata, createTools: () => (roots.size ? skillTools(roots) : []) };
}
