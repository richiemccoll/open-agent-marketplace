import type { FunctionCallItem, ModelRequest, StreamEvent } from "@oam/model";
import type { ToolRegistry } from "./tools.js";

export interface Budget {
  maxTokens?: number;
  maxToolCalls?: number;
  maxWallMs?: number;
  maxSpendMinor?: number;
}

export class BudgetExceeded extends Error {
  constructor(readonly limit: keyof Budget) {
    super(`Budget exceeded: ${limit}`);
  }
}

/** Per-run accounting, including model calls made during session compaction. */
export class Meter {
  private tokens = 0;
  private calls = 0;
  private spend = 0;

  constructor(private readonly budget: Budget = {}) {
    for (const [name, value] of Object.entries(budget)) {
      if (!Number.isSafeInteger(value) || value < 0) throw new RangeError(`Invalid budget: ${name}`);
    }
  }

  reserve(calls: FunctionCallItem[], tools: ToolRegistry) {
    const cost = calls.reduce((sum, call) => sum + (tools.get(call.name)?.spendMinor ?? 0), 0);
    if (this.calls + calls.length > (this.budget.maxToolCalls ?? Infinity)) throw new BudgetExceeded("maxToolCalls");
    if (this.spend + cost > (this.budget.maxSpendMinor ?? Infinity)) throw new BudgetExceeded("maxSpendMinor");
    this.calls += calls.length;
    this.spend += cost;
  }

  /** Estimate before dispatch, then reconcile using terminal usage when available. */
  prepare(request: ModelRequest) {
    if (this.budget.maxTokens === undefined) return request;
    const available = this.budget.maxTokens - this.tokens - estimate(request);
    if (available < 1) throw new BudgetExceeded("maxTokens");
    return { ...request, max_output_tokens: Math.min(available, request.max_output_tokens ?? Infinity) };
  }

  /** Track each stream separately. Retries before its first event have no output to charge. */
  track(request: ModelRequest) {
    const body = this.prepare(request);
    let chars = 0;
    const observe = (event: StreamEvent) => {
      if (body.max_output_tokens != null && body.max_output_tokens !== request.max_output_tokens) {
        if ("delta" in event && typeof event.delta === "string") chars += event.delta.length;
        const truncated =
          event.type === "response.incomplete" && event.response.incomplete_details?.reason === "max_output_tokens";
        if (truncated || chars > body.max_output_tokens * 4) throw new BudgetExceeded("maxTokens");
      }
      if (event.type === "response.completed" || event.type === "response.incomplete") {
        this.record(request, event.response.output, event.response.usage?.total_tokens);
      }
    };
    return { body, observe };
  }

  record(request: ModelRequest, output: unknown, total?: number) {
    if (this.budget.maxTokens === undefined) return;
    this.tokens += total ?? estimate(request) + estimate(output);
    if (this.tokens > this.budget.maxTokens) throw new BudgetExceeded("maxTokens");
  }
}

function estimate(value: unknown) {
  return Math.ceil(JSON.stringify(value).length / 4);
}
