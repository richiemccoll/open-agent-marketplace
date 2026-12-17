import { createInterface } from "node:readline";
import { withInterrupt } from "./interrupt.js";
import { main } from "./main.js";

let reader: ReturnType<typeof createInterface> | undefined;
let lines: AsyncIterator<string> | undefined;

async function readLine(signal: AbortSignal) {
  if (signal.aborted) return;
  reader ??= createInterface({ input: process.stdin, terminal: false, crlfDelay: Infinity });
  lines ??= reader[Symbol.asyncIterator]();
  const close = () => reader?.close();
  signal.addEventListener("abort", close, { once: true });
  try {
    const next = await lines.next();
    return next.done ? undefined : next.value.trim();
  } finally {
    signal.removeEventListener("abort", close);
  }
}

try {
  process.exitCode = await withInterrupt((signal) =>
    main(process.argv.slice(2), { stdout: process.stdout, stderr: process.stderr, readLine }, process.env, signal),
  );
} finally {
  reader?.close();
}
