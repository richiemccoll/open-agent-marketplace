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
    case "message":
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
      throw new Error(`Unsupported output item: ${item.type}`);
  }
}
