import type { Tool } from "./tools.js";

// Two local tools for the CLI and tests. Arguments are untrusted: the schemas reject anything
// unexpected before `execute` runs, and nothing here evaluates input as code.

export function createGetTimeTool(options: { now?: () => Date } = {}): Tool {
  const now = options.now ?? (() => new Date());
  return {
    name: "get_time",
    description: "Get the current date and time, in UTC and in a given time zone.",
    parameters: {
      type: "object",
      properties: {
        timezone: { type: "string", description: "IANA time zone, e.g. Europe/Nicosia. Defaults to UTC." },
      },
      additionalProperties: false,
    },
    execute: (args) => {
      const timezone = typeof args.timezone === "string" ? args.timezone : "UTC";
      const date = now();
      return { timezone, utc: date.toISOString(), local: formatLocal(date, timezone) };
    },
  };
}

/** `YYYY-MM-DD HH:mm:ss` in `timezone`. Throws a RangeError for an unknown zone. */
function formatLocal(date: Date, timezone: string): string {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: timezone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  }).formatToParts(date);
  const part = (type: Intl.DateTimeFormatPartTypes) => parts.find((p) => p.type === type)?.value ?? "";
  return `${part("year")}-${part("month")}-${part("day")} ${part("hour")}:${part("minute")}:${part("second")}`;
}

const OPERATIONS = {
  add: (a: number, b: number) => a + b,
  subtract: (a: number, b: number) => a - b,
  multiply: (a: number, b: number) => a * b,
  divide: (a: number, b: number) => {
    if (b === 0) throw new Error("Division by zero");
    return a / b;
  },
} as const;

type Operation = keyof typeof OPERATIONS;

export function createCalculatorTool(): Tool {
  return {
    name: "calculator",
    description: "Apply one arithmetic operation to two numbers.",
    parameters: {
      type: "object",
      properties: {
        operation: { enum: Object.keys(OPERATIONS) },
        a: { type: "number" },
        b: { type: "number" },
      },
      required: ["operation", "a", "b"],
      additionalProperties: false,
    },
    // Ajv has already checked the shape, so these casts are safe.
    execute: (args) => ({ result: OPERATIONS[args.operation as Operation](args.a as number, args.b as number) }),
  };
}
