import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { join, win32 } from "node:path";

// A skill can contain scripts. Open regular files for reading only and reject links at every level.
export async function openSkillFile(root: string, relativePath: string) {
  const parts = relativePath.split("/");
  if (
    win32.isAbsolute(relativePath) ||
    /[\\:\0]/.test(relativePath) ||
    parts.some((part) => part === ".." || part === "." || !part)
  ) {
    throw new Error("Invalid skill file path");
  }
  let path = root;
  for (const part of parts) {
    path = join(path, part);
    if ((await lstat(path)).isSymbolicLink()) throw new Error("Linked skill paths are forbidden");
  }
  if ((await realpath(path)) !== path) throw new Error("Invalid skill file path");
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  if (!(await file.stat()).isFile()) {
    await file.close();
    throw new Error("Skill path must refer to a regular file");
  }
  return file;
}

export async function readText(root: string, relativePath: string, signal: AbortSignal) {
  try {
    const file = await openSkillFile(root, relativePath);
    try {
      return await file.readFile({ encoding: "utf8", signal });
    } finally {
      await file.close();
    }
  } catch {
    signal.throwIfAborted();
    // Filesystem errors can contain absolute host paths. Only expose the relative path.
    throw new Error(`Cannot read skill path: ${relativePath}`);
  }
}
