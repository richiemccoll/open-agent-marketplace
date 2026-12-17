import { ReadableStream, type ReadableStreamDefaultController } from "node:stream/web";
import type { FunctionCallItem } from "@oam/model";
import { type FunctionCallOutput, type RunToolOptions, runTool } from "./run-tool.js";
import type { ToolRegistry, UserInput } from "./tools.js";

export interface InputEvent extends UserInput {
  type: "user_input_requested";
  step: number;
  call: FunctionCallItem;
  signal: AbortSignal;
  /** Respond before advancing the iterator. Skipping the event declines the request. */
  respond: (answer?: string) => void;
}

async function ask(
  queue: ReadableStreamDefaultController<InputEvent>,
  step: number,
  call: FunctionCallItem,
  input: UserInput,
  signal: AbortSignal,
) {
  signal.throwIfAborted();
  const answer = Promise.withResolvers<string | undefined>();
  const cancel = () => answer.resolve(undefined);
  signal.addEventListener("abort", cancel, { once: true });
  try {
    queue.enqueue({ ...input, type: "user_input_requested", step, call, signal, respond: answer.resolve });
    return await answer.promise;
  } finally {
    signal.removeEventListener("abort", cancel);
  }
}

// Tool calls run concurrently. Only the prompts need to be handled one at a time.
export async function* executeCalls(
  step: number,
  calls: FunctionCallItem[],
  tools: ToolRegistry,
  options: RunToolOptions,
): AsyncGenerator<InputEvent, FunctionCallOutput[]> {
  const stop = new AbortController();
  const signal = options.signal ? AbortSignal.any([options.signal, stop.signal]) : stop.signal;
  let queue!: ReadableStreamDefaultController<InputEvent>;
  const events = new ReadableStream<InputEvent>({
    start(controller) {
      queue = controller;
    },
  });
  const outputs = Promise.all(
    calls.map((call) =>
      runTool(tools, call, {
        ...options,
        signal,
        requestInput: (input, toolSignal) => ask(queue, step, call, input, toolSignal),
      }),
    ),
  );
  outputs.then(
    () => {
      if (!stop.signal.aborted) queue.close();
    },
    (error) => queue.error(error),
  );
  try {
    for await (const event of events) {
      if (event.signal.aborted) continue;
      yield event;
      event.respond();
    }
    return await outputs;
  } finally {
    stop.abort();
  }
}
