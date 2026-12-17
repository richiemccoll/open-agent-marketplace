import { createHash } from "node:crypto";
import { parseArgs } from "node:util";
import { type Budget, discoverSkills, fileSessionStore, validSessionId } from "@oam/harness";
import { connectMcp, loadConfig, loadPolicy, McpConfigError } from "@oam/mcp-client-adapter";
import { createProvider, loadScript, type ProviderConfig, ProviderConfigError } from "@oam/model";
import { type ChatOptions, chat, type Output } from "./chat.js";

const USAGE = `Usage: oam chat --script <file> [--input <text>] [--max-steps <n>]
       oam chat --provider openresponses --base-url <url> --model <name> [--input <text>] [--max-steps <n>]
       oam chat --provider anthropic [--model <name>] [--base-url <url>] [--input <text>] [--max-steps <n>]

  --policy <file>      MCP tool approval rules (default: ask for every call)
  --mcp <file>         load tools from a trusted MCP server config
  --max-retries <n>    retry 429/5xx before streaming starts (default 2)
  --idle-ms <n>        maximum wait for a model event
  --turn-ms <n>        maximum time for one model turn including retries
  --tool-ms <n>        default timeout per tool
  --max-tokens <n>     cumulative token budget
  --max-tool-calls <n> cumulative tool call budget
  --max-wall-ms <n>    elapsed time budget
  --max-spend-minor <n> simulated spend budget in minor units
  --session <id>       resume or create a local conversation
  --compact-at <n>     estimated token budget for a session (default 32000)
  --stateful           enable server-side storage and response IDs (openresponses only)
  --provider   scripted (default) | openresponses | anthropic
  --base-url   falls back to OAM_BASE_URL (openresponses only; anthropic defaults to api.anthropic.com)
  --model      falls back to OAM_MODEL (anthropic: then claude-opus-5-5)
  API key:     OAM_API_KEY (environment only, never a flag)
`;

const DEFAULT_ANTHROPIC_MODEL = "claude-opus-5-5";

export interface Io {
  readLine?: (signal: AbortSignal) => Promise<string | undefined>;
  stdout: Output;
  stderr: Output;
}

export type Env = Record<string, string | undefined>;

interface ChatArgs {
  provider: string;
  script?: string;
  mcp?: string;
  policy?: string;
  baseUrl?: string;
  model?: string;
  input: string;
  maxSteps?: number;
  session?: string;
  compactAt?: number;
  stateful?: boolean;
  limits: NonNullable<ChatOptions["limits"]>;
}

/**
 * The `oam` command. Returns the exit code instead of calling process.exit, so it's testable.
 * 0 = finished, 1 = runtime error, 2 = usage or configuration error.
 */
export async function main(argv: string[], io: Io, env: Env = process.env, signal?: AbortSignal): Promise<number> {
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
    const skills = await discoverSkills("skills", (name, allowed) =>
      io.stderr.write(`[skill ${name} allowed-tools (informational): ${JSON.stringify(allowed)}]\n`),
    );
    const policy = args.mcp !== undefined ? await loadPolicy(args.policy, env.OAM_TOOL_PIN_DIR) : undefined;
    await using mcp = args.mcp === undefined ? undefined : await connectMcp(await loadConfig(args.mcp), signal);
    await chat({
      ...(mcp && { extraTools: await mcp.listTools(policy) }),
      skills,
      provider,
      input: args.input,
      limits: {
        ...args.limits,
        ...(signal && { signal }),
        onRetry: ({ retry, error, delayMs }) =>
          io.stderr.write(`[retry ${retry}: ${error.status ?? error.kind} in ${delayMs} ms]\n`),
      },
      out: io.stdout,
      ...(io.readLine && { readLine: io.readLine }),
      ...(args.session && {
        session: {
          id: args.session,
          store: fileSessionStore(sessionScope(config)),
          ...(args.compactAt && { compactAt: args.compactAt }),
        },
      }),
      ...(args.maxSteps !== undefined && { maxSteps: args.maxSteps }),
    });
    return 0;
  } catch (error) {
    if (signal?.aborted) return 130;
    if (error instanceof ProviderConfigError || error instanceof McpConfigError) {
      io.stderr.write(`error: ${error.message}\n${USAGE}`);
      return 2;
    }
    return runtimeError(io, error);
  }
}

// Bind transcripts to their backend without writing URLs or credentials to disk.
function sessionScope(config: ProviderConfig): string {
  if (config.provider === "scripted") return "scripted";
  const identity = [config.provider, config.baseUrl?.replace(/\/+$/, ""), config.model];
  return createHash("sha256").update(JSON.stringify(identity)).digest("hex");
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
        stateful: args.stateful ?? false,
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

  const parsed = parseFlags(rest);
  if (!parsed) return undefined;
  const { values } = parsed;

  const budget: Budget = {};
  const limits: ChatArgs["limits"] = { budget };
  const settings = [
    ["max-retries", "maxRetries"],
    ["idle-ms", "idleTimeoutMs"],
    ["turn-ms", "turnTimeoutMs"],
    ["tool-ms", "toolTimeoutMs"],
    ["max-tokens", "maxTokens"],
    ["max-tool-calls", "maxToolCalls"],
    ["max-wall-ms", "maxWallMs"],
    ["max-spend-minor", "maxSpendMinor"],
  ] as const;
  for (const [flag, key] of settings) {
    const raw = values[flag];
    if (raw === undefined) continue;
    const value = Number(raw);
    if (!/^\d+$/.test(raw) || !Number.isSafeInteger(value) || value > 2_147_483_647) return undefined;
    if (key === "maxRetries" || key === "idleTimeoutMs" || key === "turnTimeoutMs" || key === "toolTimeoutMs") {
      limits[key] = value;
    } else budget[key] = value;
  }
  const args: ChatArgs = { limits, provider: values.provider ?? "scripted", input: values.input ?? "Hello" };
  if (values.stateful) {
    if (args.provider !== "openresponses") return undefined;
    args.stateful = true;
  }
  if (values.session !== undefined) {
    if (!validSessionId(values.session)) return undefined;
    args.session = values.session;
  }
  if (values["compact-at"] !== undefined) {
    const budget = Number(values["compact-at"]);
    if (!args.session || !Number.isSafeInteger(budget) || budget < 1) return undefined;
    args.compactAt = budget;
  }
  if (values.policy !== undefined) {
    if (!values.mcp) return undefined;
    args.policy = values.policy;
  }
  if (values.mcp !== undefined) args.mcp = values.mcp;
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

function parseFlags(rest: string[]) {
  try {
    return parseArgs({
      args: rest,
      options: {
        provider: { type: "string", default: "scripted" },
        policy: { type: "string" },
        mcp: { type: "string" },
        script: { type: "string" },
        session: { type: "string" },
        "compact-at": { type: "string" },
        stateful: { type: "boolean" },
        "base-url": { type: "string" },
        model: { type: "string" },
        input: { type: "string", default: "Hello" },
        "max-steps": { type: "string" },
        "max-retries": { type: "string" },
        "idle-ms": { type: "string" },
        "turn-ms": { type: "string" },
        "tool-ms": { type: "string" },
        "max-tokens": { type: "string" },
        "max-tool-calls": { type: "string" },
        "max-wall-ms": { type: "string" },
        "max-spend-minor": { type: "string" },
      },
      strict: true,
      allowPositionals: false,
    });
  } catch {
    return undefined; // unknown flag (including --api-key) or a missing value
  }
}
