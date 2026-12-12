import { parseArgs } from "node:util";
import { createProvider, loadScript, type ProviderConfig, ProviderConfigError } from "@oam/model";
import { chat, type Output } from "./chat.js";

const USAGE = `Usage: oam chat --script <file> [--input <text>] [--max-steps <n>]
       oam chat --provider openresponses --base-url <url> --model <name> [--input <text>] [--max-steps <n>]
       oam chat --provider anthropic [--model <name>] [--base-url <url>] [--input <text>] [--max-steps <n>]

  --provider   scripted (default) | openresponses | anthropic
  --base-url   falls back to OAM_BASE_URL (openresponses only; anthropic defaults to api.anthropic.com)
  --model      falls back to OAM_MODEL (anthropic: then claude-opus-5-5)
  API key:     OAM_API_KEY (environment only, never a flag)
`;

const DEFAULT_ANTHROPIC_MODEL = "claude-opus-5-5";

export interface Io {
  stdout: Output;
  stderr: Output;
}

export type Env = Record<string, string | undefined>;

interface ChatArgs {
  provider: string;
  script?: string;
  baseUrl?: string;
  model?: string;
  input: string;
  maxSteps?: number;
}

/**
 * The `oam` command. Returns the exit code instead of calling process.exit, so it's testable.
 * 0 = finished, 1 = runtime error, 2 = usage or configuration error.
 */
export async function main(argv: string[], io: Io, env: Env = process.env): Promise<number> {
  const args = parseChatArgs(argv);
  if (args === undefined) {
    io.stderr.write(USAGE);
    return 2;
  }

  let config: ProviderConfig;
  try {
    config = await providerConfig(args, env);
  } catch (error) {
    if (!(error instanceof ProviderConfigError)) return runtimeError(io, error);
    io.stderr.write(`error: ${error.message}\n${USAGE}`);
    return 2;
  }

  try {
    const provider = createProvider(config);
    await chat({
      provider,
      input: args.input,
      out: io.stdout,
      ...(args.maxSteps !== undefined && { maxSteps: args.maxSteps }),
    });
    return 0;
  } catch (error) {
    if (error instanceof ProviderConfigError) {
      io.stderr.write(`error: ${error.message}\n${USAGE}`);
      return 2;
    }
    return runtimeError(io, error);
  }
}

function runtimeError(io: Io, error: unknown): number {
  io.stderr.write(`error: ${error instanceof Error ? error.message : String(error)}\n`);
  return 1;
}

/** Flags first, then the environment. The API key only ever comes from the environment. */
async function providerConfig(args: ChatArgs, env: Env): Promise<ProviderConfig> {
  switch (args.provider) {
    case "scripted":
      if (args.script === undefined) throw new ProviderConfigError("--provider scripted needs --script <file>");
      return { provider: "scripted", script: await loadScript(args.script) };
    case "openresponses":
      // createProvider checks that baseUrl and model are present and valid.
      return {
        provider: "openresponses",
        baseUrl: args.baseUrl ?? env.OAM_BASE_URL ?? "",
        model: args.model ?? env.OAM_MODEL ?? "",
        ...(env.OAM_API_KEY ? { apiKey: env.OAM_API_KEY } : {}),
      };
    case "anthropic":
      // OAM_BASE_URL is not read here: it usually points at an Open Responses server.
      return {
        provider: "anthropic",
        apiKey: env.OAM_API_KEY ?? "",
        model: args.model ?? env.OAM_MODEL ?? DEFAULT_ANTHROPIC_MODEL,
        ...(args.baseUrl !== undefined && { baseUrl: args.baseUrl }),
      };
    default:
      throw new ProviderConfigError(`Unknown provider ${JSON.stringify(args.provider)}`);
  }
}

/** The parsed flags, or undefined for a usage error. */
function parseChatArgs(argv: string[]): ChatArgs | undefined {
  const [command, ...rest] = argv;
  if (command !== "chat") return undefined;

  let values: Record<string, string | undefined>;
  try {
    ({ values } = parseArgs({
      args: rest,
      options: {
        provider: { type: "string", default: "scripted" },
        script: { type: "string" },
        "base-url": { type: "string" },
        model: { type: "string" },
        input: { type: "string", default: "Hello" },
        "max-steps": { type: "string" },
      },
      strict: true,
      allowPositionals: false,
    }));
  } catch {
    return undefined; // unknown flag (including --api-key) or a missing value
  }

  const args: ChatArgs = { provider: values.provider ?? "scripted", input: values.input ?? "Hello" };
  if (values.script !== undefined) args.script = values.script;
  if (values["base-url"] !== undefined) args.baseUrl = values["base-url"];
  if (values.model !== undefined) args.model = values.model;

  if (values["max-steps"] !== undefined) {
    const maxSteps = Number(values["max-steps"]);
    if (!Number.isInteger(maxSteps) || maxSteps < 1) return undefined;
    args.maxSteps = maxSteps;
  }
  return args;
}
