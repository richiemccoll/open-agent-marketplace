import { assertNever, type InputItem, type StreamEvent } from "../../items.js";
import { type ModelProvider, ModelProviderError, type ModelRequest } from "../../provider.js";
import { type Answer, createdEvent, turnEvents } from "./events.js";
import type { Script, ScriptBody, ScriptFailure, ScriptMatch } from "./script.js";

const DEFAULT_MODEL = "scripted-model-1";

/** What a resolved turn does, tagged so it can be handled with an exhaustive switch. */
type Body = Answer | { kind: "fail"; failure: ScriptFailure["fail"] };

/**
 * A fake model that replays `script`. Each `stream()` call consumes the next turn, failure turns
 * included, so a retry after an injected failure gets the following turn.
 */
export function createScriptedProvider(script: Script): ModelProvider {
  const model = script.model ?? DEFAULT_MODEL;
  let turnsUsed = 0;

  return {
    // An async generator: nothing runs until the first next(), so errors always reach the consumer.
    async *stream(request: ModelRequest): AsyncGenerator<StreamEvent> {
      const turn = ++turnsUsed;
      const scripted = script.turns[turn - 1];
      if (scripted === undefined) {
        throw new ModelProviderError(
          "script_exhausted",
          `Script has ${script.turns.length} turn(s); this is call ${turn}`,
        );
      }

      const body = toBody("match" in scripted ? pickBranch(scripted, request, turn) : scripted);
      switch (body.kind) {
        case "fail":
          yield* failingStream(body.failure, turn, model);
          return;
        case "text":
        case "calls":
          yield* turnEvents(body, turn, model);
          return;
        default:
          assertNever(body);
      }
    },
  };
}

async function* failingStream(failure: ScriptFailure["fail"], turn: number, model: string) {
  switch (failure) {
    case 429:
      throw new ModelProviderError("rate_limited", "Injected failure: 429 Too Many Requests", { status: 429 });
    case 500:
      throw new ModelProviderError("server_error", "Injected failure: 500 Internal Server Error", { status: 500 });
    case "malformed":
      // A real transport would hand the client a frame it can't parse after the stream has started.
      yield createdEvent(turn, model);
      throw new ModelProviderError("malformed_event", "Injected failure: malformed event after response.created");
    default:
      assertNever(failure);
  }
}

// ── Matchers ────────────────────────────────────────────────────────────────

/** The first branch whose `when` matches the last tool output; a branch without `when` always matches. */
function pickBranch(turn: ScriptMatch, request: ModelRequest, turnNumber: number): ScriptBody {
  const output = lastToolOutput(request);
  const branch = turn.match.find(
    ({ when }) => when === undefined || output?.includes(when.last_tool_output_contains) === true,
  );
  if (branch === undefined) {
    throw new ModelProviderError(
      "script_no_match",
      `Turn ${turnNumber}: no match branch applies to the last tool output`,
    );
  }
  const { when: _when, ...body } = branch;
  return body as ScriptBody;
}

/** The text of the last `function_call_output` in the request input, if any. */
function lastToolOutput(request: ModelRequest): string | undefined {
  if (!Array.isArray(request.input)) return undefined;
  const last = (request.input as InputItem[]).findLast((item) => item.type === "function_call_output");
  if (last?.type !== "function_call_output") return undefined;
  if (typeof last.output === "string") return last.output;
  return last.output.map((part) => ("text" in part && typeof part.text === "string" ? part.text : "")).join("");
}

// ── Script shape → tagged body ──────────────────────────────────────────────

function toBody(body: ScriptBody): Body {
  if ("text" in body) return { kind: "text", text: body.text };
  if ("function_calls" in body) return { kind: "calls", calls: body.function_calls };
  return { kind: "fail", failure: body.fail };
}
