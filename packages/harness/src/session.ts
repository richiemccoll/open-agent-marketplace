import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { InputItem } from "@oam/model";

export interface Conversation {
  items: InputItem[];
  /** The server has seen every item before this offset, including its own response. */
  cursor?: { id: string; offset: number };
}

export interface SessionStore {
  load(id: string): Promise<Conversation | undefined>;
  save(id: string, conversation: Conversation): Promise<void>;
}

export interface Session {
  id: string;
  store: SessionStore;
  compactAt?: number;
}

export function validSessionId(id: string): boolean {
  return /^[a-zA-Z0-9_-]{1,128}$/.test(id);
}

/** One private, atomically replaced JSONL snapshot per session. */
export function fileSessionStore(scope: string, directory = ".oam/sessions"): SessionStore {
  function path(id: string) {
    if (!validSessionId(id)) throw new Error("Invalid session ID");
    return join(directory, `${id}.jsonl`);
  }

  return {
    async load(id) {
      let text: string;
      try {
        text = await readFile(path(id), "utf8");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
        throw error;
      }
      const [header, ...items] = text
        .trimEnd()
        .split("\n")
        .map((line) => JSON.parse(line));
      if (header?.version !== 1 || items.some((item) => typeof item?.type !== "string")) {
        throw new Error("Invalid session file");
      }
      if (header.scope !== scope) throw new Error("Session belongs to a different provider, endpoint or model");
      const { cursor } = header;
      if (
        cursor !== undefined &&
        (!cursor?.id ||
          typeof cursor.id !== "string" ||
          !Number.isSafeInteger(cursor.offset) ||
          cursor.offset < 0 ||
          cursor.offset > items.length)
      ) {
        throw new Error("Invalid session cursor");
      }
      return cursor ? { items, cursor } : { items };
    },
    async save(id, { items, cursor }) {
      const file = path(id);
      const temporary = `${file}.${randomUUID()}.tmp`;
      const lines = [{ version: 1, scope, cursor }, ...items].map((item) => JSON.stringify(item));
      await mkdir(directory, { recursive: true, mode: 0o700 });
      try {
        await writeFile(temporary, `${lines.join("\n")}\n`, { mode: 0o600, flag: "wx" });
        await rename(temporary, file);
      } finally {
        await rm(temporary, { force: true });
      }
    },
  };
}
