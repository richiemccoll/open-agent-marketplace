import { parseArgs } from "node:util";
import { chat, type Output } from "./chat.js";

const USAGE = "Usage: oam chat --script <file> [--input <text>] [--max-steps <n>]\n";

export interface Io {
  stdout: Output;
  stderr: Output;
}

/** The `oam` command. Returns the exit code instead of calling process.exit, so it's testable. */
export async function main(argv: string[], io: Io): Promise<number> {
  const options = parseChatArgs(argv);
  if (options === undefined) {
    io.stderr.write(USAGE);
    return 2;
  }

  try {
    await chat({ ...options, out: io.stdout });
    return 0;
  } catch (error) {
    io.stderr.write(`error: ${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
}

/** The chat options, or undefined for any usage error. */
function parseChatArgs(argv: string[]): { scriptPath: string; input: string; maxSteps?: number } | undefined {
  const [command, ...rest] = argv;
  if (command !== "chat") return undefined;

  let values: { script?: string; input?: string; "max-steps"?: string };
  try {
    ({ values } = parseArgs({
      args: rest,
      options: {
        script: { type: "string" },
        input: { type: "string", default: "Hello" },
        "max-steps": { type: "string" },
      },
      strict: true,
      allowPositionals: false,
    }));
  } catch {
    return undefined; // unknown flag or a missing value
  }

  if (values.script === undefined) return undefined;
  const parsed = { scriptPath: values.script, input: values.input ?? "Hello" };
  if (values["max-steps"] === undefined) return parsed;

  const maxSteps = Number(values["max-steps"]);
  if (!Number.isInteger(maxSteps) || maxSteps < 1) return undefined;
  return { ...parsed, maxSteps };
}
