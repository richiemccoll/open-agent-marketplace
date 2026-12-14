import { parse } from "yaml";
import type { SkillMetadata } from "./catalog.js";
import { openSkillFile, readText } from "./files.js";

export class SkillFormatError extends Error {
  constructor(folder: string, detail: string) {
    super(`${folder}/SKILL.md: ${detail} (https://agentskills.io/specification#frontmatter)`);
    this.name = "SkillFormatError";
  }
}

export type LogAllowedTools = (name: string, allowed: string[]) => void;

// Read only through the closing delimiter at discovery. A quoted "---" is ordinary YAML.
export async function frontmatter(root: string, folder: string) {
  const file = await openSkillFile(root, "SKILL.md");
  try {
    const lines: string[] = [];
    for await (const line of file.readLines({ encoding: "utf8", autoClose: false })) {
      if (/^---[ \t]*$/.test(line)) {
        if (lines.length) return lines.slice(1).join("\n");
      } else if (!lines.length) break;
      lines.push(line);
    }
    throw new SkillFormatError(folder, "Expected YAML frontmatter between --- lines");
  } finally {
    await file.close();
  }
}

export function validate(folder: string, yaml: string, log?: LogAllowedTools): SkillMetadata {
  let fields: unknown;
  try {
    fields = parse(yaml);
  } catch {
    throw new SkillFormatError(folder, "Invalid YAML frontmatter");
  }
  if (!fields || typeof fields !== "object" || Array.isArray(fields))
    throw new SkillFormatError(folder, "Expected a YAML mapping");
  const { name, description, "allowed-tools": allowed } = fields as Record<string, unknown>;
  if (typeof name !== "string" || name.length > 64 || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name) || name !== folder) {
    throw new SkillFormatError(
      folder,
      "name must match its directory and contain 1–64 lowercase letters or digits separated by single hyphens",
    );
  }
  if (typeof description !== "string" || !description.trim() || Array.from(description).length > 1024) {
    throw new SkillFormatError(folder, "description must contain 1–1024 characters");
  }
  if (typeof allowed === "string") log?.(name, allowed.split(/\s+/).filter(Boolean));
  return { name, description };
}

export async function loadBody(name: string, root: string, signal: AbortSignal) {
  const source = await readText(root, "SKILL.md", signal);
  const match = /^---[ \t]*\r?\n([\s\S]*?)^---[ \t]*\r?$/m.exec(source);
  if (match?.index !== 0) throw new SkillFormatError(name, "Missing YAML frontmatter");
  validate(name, match[1] ?? "");
  return source.slice(match[0].length).trim();
}
