import type { InputItem, ModelProvider, ModelRequest } from "@oam/model";
import { lastMessageText, toInputItem } from "./history.js";
import type { Conversation, Session } from "./session.js";

/** A rough budget for serialized items, including tool arguments and results. */
export function estimateTokens(item: InputItem): number {
  return Math.ceil(JSON.stringify(item).length / 4);
}

export async function resume(
  session: Session,
  provider: ModelProvider,
  input: InputItem[],
  model?: string,
): Promise<Conversation> {
  const prior = await session.store.load(session.id);
  if (!prior?.items.length) return { items: input };
  const items = [...prior.items, ...input];
  const threshold = session.compactAt ?? 32_000;
  if (items.reduce((sum, item) => sum + estimateTokens(item), 0) <= threshold) {
    return { ...prior, items };
  }

  // Compact only previous turns. The new question stays verbatim and starts a fresh response chain.
  if (provider.compact) {
    const output = await provider.compact(prior.items, model);
    if (output) return { items: [...output.map(toInputItem), ...input] };
  }
  const summary = await summarize(provider, prior.items, model);
  return { items: [summary, ...input] };
}

async function summarize(provider: ModelProvider, items: InputItem[], model?: string): Promise<InputItem> {
  const request: ModelRequest = {
    input: [
      ...items,
      {
        type: "message",
        role: "user",
        content:
          "Summarize the preceding conversation for a future turn. Preserve facts, decisions, tool results and unresolved questions.",
      },
    ],
    stream: true,
    ...(model !== undefined && { model }),
  };
  let text = "";
  for await (const event of provider.stream(request)) {
    if (event.type === "response.completed") text = lastMessageText(event.response.output).trim();
  }
  if (!text) throw new Error("Cannot compact session without a completed summary");
  // A user-level summary also works with backends that require a user message first.
  return { type: "message", role: "user", content: `Conversation summary: ${text}` };
}
