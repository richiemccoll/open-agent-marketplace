import { setTimeout as sleep } from "node:timers/promises";
import { type ModelProvider, ModelProviderError, type StreamEvent } from "@oam/model";
import type { Meter } from "./budget.js";

export interface RetryNotice {
  retry: number;
  delayMs: number;
  error: ModelProviderError;
}

export interface ResilienceOptions {
  maxRetries?: number;
  retryBaseMs?: number;
  idleTimeoutMs?: number;
  turnTimeoutMs?: number;
  onRetry?: (notice: RetryNotice) => void;
}

/** Wrap both normal turns and session compaction in the same limits. */
export function guardedProvider(
  provider: ModelProvider,
  options: ResilienceOptions,
  signal: AbortSignal,
  meter: Meter,
): ModelProvider {
  const { maxRetries = 2, retryBaseMs = 250, idleTimeoutMs = 30_000, turnTimeoutMs = 120_000 } = options;
  for (const [key, n] of Object.entries({ maxRetries, retryBaseMs, idleTimeoutMs, turnTimeoutMs })) {
    if (!Number.isSafeInteger(n) || n < 0 || n > 2_147_483_647) throw new RangeError(`Invalid ${key}`);
  }

  async function retry<T>(start: () => Promise<T>, turn: AbortSignal): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      turn.throwIfAborted();
      try {
        return await start();
      } catch (error) {
        turn.throwIfAborted();
        if (
          attempt >= maxRetries ||
          !(error instanceof ModelProviderError) ||
          (error.kind !== "rate_limited" && error.kind !== "server_error")
        )
          throw error;
        const cap = Math.min(30_000, retryBaseMs * 2 ** attempt);
        const delayMs = Math.max(error.retryAfterMs ?? 0, Math.floor(Math.random() * cap));
        options.onRetry?.({ retry: attempt + 1, delayMs, error });
        try {
          await sleep(Math.min(delayMs, turnTimeoutMs), undefined, { signal: turn });
        } catch (reason) {
          turn.throwIfAborted();
          throw reason;
        }
      }
    }
  }

  const compact = provider.compact?.bind(provider);
  return {
    ...(provider.supportsPreviousResponseId && { supportsPreviousResponseId: true }),
    ...(compact && {
      async compact(input, model) {
        const turn = deadline(signal, turnTimeoutMs, "turn_timeout");
        try {
          const request = { input };
          meter.prepare(request);
          const output = await retry(() => interruptible(compact(input, model, turn.signal), turn.signal), turn.signal);
          if (output) meter.record(request, output);
          return output;
        } finally {
          turn.close();
        }
      },
    }),
    async *stream(request) {
      const { body, observe } = meter.track(request);
      const turn = deadline(signal, turnTimeoutMs, "turn_timeout");
      async function next(source: AsyncIterator<StreamEvent>) {
        const idle = deadline(turn.signal, idleTimeoutMs, "idle_timeout");
        try {
          return await interruptible(source.next(), idle.signal);
        } catch (error) {
          if (idle.signal.aborted) turn.abort(idle.signal.reason);
          throw error;
        } finally {
          idle.close();
        }
      }
      try {
        // Only opening the iterator and reading the first event may be repeated.
        const { iterator, first } = await retry(async () => {
          const iterator = provider.stream(body, turn.signal)[Symbol.asyncIterator]();
          try {
            return { iterator, first: await next(iterator) };
          } catch (error) {
            close(iterator);
            throw error;
          }
        }, turn.signal);
        let current = first;

        try {
          while (!current.done) {
            observe(current.value);
            yield current.value;
            turn.signal.throwIfAborted();
            current = await next(iterator);
          }
        } finally {
          if (!current.done) {
            turn.abort(new Error("Stream closed"));
            close(iterator);
          }
        }
      } finally {
        turn.close();
      }
    },
  };
}

// An uncooperative generator can stay blocked in next() even after cancellation.
function close(iterator: AsyncIterator<StreamEvent>) {
  void iterator.return?.().catch(() => {});
}

function deadline(parent: AbortSignal, ms: number, kind: "idle_timeout" | "turn_timeout") {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new ModelProviderError(kind, `${kind} after ${ms} ms`)), ms);
  return {
    signal: AbortSignal.any([parent, controller.signal]),
    abort: (reason: unknown) => controller.abort(reason),
    close: () => clearTimeout(timer),
  };
}

async function interruptible<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  const { promise, reject } = Promise.withResolvers<never>();
  const stop = () => reject(signal.reason);
  signal.addEventListener("abort", stop, { once: true });
  if (signal.aborted) stop();
  try {
    return await Promise.race([work, promise]);
  } finally {
    signal.removeEventListener("abort", stop);
  }
}
