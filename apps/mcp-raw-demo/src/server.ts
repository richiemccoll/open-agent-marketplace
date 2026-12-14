import { createInterface } from "node:readline";

const version = "2026-07-28";
const identity = { name: "oam-mcp-raw-demo", version: "0.0.0" };
const cache = { ttlMs: 60_000, cacheScope: "public" };
const currency = { type: "string", enum: ["EUR", "USD", "GBP"] };
const amount = { type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER };
const tool = {
  name: "convert_currency",
  description:
    "Convert integer minor units at fixed demo rates of 1 EUR = 1.10 USD and 1 GBP = 1.20 EUR. Round half up.",
  inputSchema: {
    type: "object",
    properties: { amountMinor: amount, from: currency, to: currency },
    required: ["amountMinor", "from", "to"],
    additionalProperties: false,
  },
  outputSchema: {
    type: "object",
    properties: { amountMinor: amount, currency },
    required: ["amountMinor", "currency"],
    additionalProperties: false,
  },
};

type Fields = Record<string, unknown>;
type Id = string | number;

function object(value: unknown): value is Fields {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function failure(id: Id | undefined, code: number, message: string, data?: Fields) {
  return { jsonrpc: "2.0", id, error: { code, message, data } };
}

function complete(id: Id, payload: Fields) {
  return {
    jsonrpc: "2.0",
    id,
    result: { resultType: "complete", _meta: { "io.modelcontextprotocol/serverInfo": identity }, ...payload },
  };
}

function toolError(text: string) {
  return { isError: true, content: [{ type: "text", text }] };
}

function convert(args: Fields) {
  const { amountMinor, from, to } = args;
  if (
    typeof amountMinor !== "number" ||
    !Number.isSafeInteger(amountMinor) ||
    amountMinor < 0 ||
    (from !== "EUR" && from !== "USD" && from !== "GBP") ||
    (to !== "EUR" && to !== "USD" && to !== "GBP") ||
    Object.keys(args).length !== 3
  ) {
    return toolError("Supply amountMinor as a nonnegative safe integer and from/to as EUR, USD or GBP.");
  }
  // Rational cross-rate, with one rounding operation at the destination.
  const rates = { EUR: 60n, USD: 66n, GBP: 50n };
  const cents = (BigInt(amountMinor) * rates[to] + rates[from] / 2n) / rates[from];
  if (cents > Number.MAX_SAFE_INTEGER) return toolError("Converted amount exceeds the safe integer range.");
  const structuredContent = { amountMinor: Number(cents), currency: to };
  return { isError: false, structuredContent, content: [{ type: "text", text: JSON.stringify(structuredContent) }] };
}

export function handleLine(line: string) {
  let message: unknown;
  try {
    message = JSON.parse(line);
  } catch {
    return failure(undefined, -32700, "Parse error");
  }
  if (!object(message) || message.jsonrpc !== "2.0" || typeof message.method !== "string")
    return failure(undefined, -32600, "Invalid request");
  const { id, method, params } = message;
  if (id === undefined) return; // Notifications are one-way.
  if (typeof id !== "string" && !(typeof id === "number" && Number.isSafeInteger(id)))
    return failure(undefined, -32600, "Invalid request ID");
  if (!object(params) || !object(params._meta)) return failure(id, -32602, "Missing params._meta");
  const requested = params._meta["io.modelcontextprotocol/protocolVersion"];
  if (typeof requested !== "string" || !object(params._meta["io.modelcontextprotocol/clientCapabilities"]))
    return failure(id, -32602, "Expected protocolVersion and clientCapabilities in params._meta");
  if (requested !== version)
    return failure(id, -32022, "Unsupported protocol version", { supported: [version], requested });

  switch (method) {
    case "server/discover":
      return complete(id, { ...cache, supportedVersions: [version], capabilities: { tools: {} } });
    case "tools/list":
      return complete(id, { ...cache, tools: [tool] });
    case "tools/call":
      if (params.name !== tool.name) return failure(id, -32602, "Expected tool convert_currency");
      if (params.arguments !== undefined && !object(params.arguments))
        return failure(id, -32602, "Expected an arguments object");
      return complete(id, convert(params.arguments ?? {}));
    default:
      return failure(id, -32601, "Method not found");
  }
}

if (import.meta.main) {
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of lines) {
    const reply = handleLine(line);
    if (reply) process.stdout.write(`${JSON.stringify(reply)}\n`);
  }
}
