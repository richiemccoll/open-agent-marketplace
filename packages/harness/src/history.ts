import type { InputItem, Item } from "@oam/model";

/**
 * Converts an output item (what the model returned) into an input item (what the next request sends).
 * The two schemas are similar but not identical: input items drop `status`, and assistant content
 * parts drop `annotations` and `logprobs`.
 */
export function toInputItem(item: Item): InputItem {
  switch (item.type) {
    case "function_call":
      return {
        type: "function_call",
        id: item.id,
        call_id: item.call_id,
        name: item.name,
        arguments: item.arguments,
      };
    case "compaction":
      return { type: "compaction", id: item.id, encrypted_content: item.encrypted_content };
    case "function_call_output":
      return { type: item.type, id: item.id, call_id: item.call_id, output: item.output };
    case "message":
      // Native compaction may retain earlier user messages alongside the encrypted summary.
      if (item.role !== "assistant") {
        return {
          type: "message",
          role: item.role,
          id: item.id,
          content: item.content.map((part) => {
            if (part.type !== "input_text") throw new Error("Unsupported compacted message content");
            return { type: "input_text" as const, text: part.text };
          }),
        };
      }
      return {
        type: "message",
        role: "assistant",
        id: item.id,
        content: item.content.flatMap((part) =>
          part.type === "output_text" ? [{ type: "output_text" as const, text: part.text }] : [],
        ),
      };
    case "reasoning":
      // Sent back unchanged: some providers (Anthropic's thinking blocks) reject a history whose
      // reasoning was edited, and `encrypted_content` is how they carry it between turns.
      return {
        type: "reasoning",
        id: item.id,
        // The output schema allows any content part here; the input schema only summary_text.
        summary: item.summary.flatMap((part) =>
          part.type === "summary_text" ? [{ type: "summary_text" as const, text: part.text }] : [],
        ),
        ...(item.encrypted_content != null && { encrypted_content: item.encrypted_content }),
      };
    default:
      throw new Error("Unsupported response item");
  }
}

/** The text of the last assistant message in the output, or "" if there is none. */
export function lastMessageText(output: Item[]): string {
  const message = output.findLast((item) => item.type === "message" && item.role === "assistant");
  if (message?.type !== "message") return "";
  return message.content.map((part) => (part.type === "output_text" ? part.text : "")).join("");
}
