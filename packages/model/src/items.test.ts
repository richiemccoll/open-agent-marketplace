import { describe, expect, it } from "vitest";
import { assertNever, type InputItem, type Item, type StreamEvent } from "./items.js";

// These switches are the real test: each must stay exhaustive, so `tsc` fails as soon as
// the pinned spec adds a variant we don't handle. The runtime assertions are a backstop.

function describeItem(item: Item): string {
  switch (item.type) {
    case "message":
      return `message:${item.role}`;
    case "function_call":
      return `function_call:${item.name}`;
    case "function_call_output":
      return `function_call_output:${item.call_id}`;
    case "reasoning":
      return "reasoning";
    case "compaction":
      return "compaction";
    default:
      return assertNever(item);
  }
}

function describeInputItem(item: InputItem): string {
  switch (item.type) {
    // Four message params share type "message"; narrow further by role (upstream issue #52).
    case "message":
      switch (item.role) {
        case "user":
        case "system":
        case "developer":
        case "assistant":
          return `message:${item.role}`;
        default:
          return assertNever(item);
      }
    case "function_call":
    case "function_call_output":
    case "reasoning":
    case "compaction":
      return item.type;
    // ItemReferenceParam's `type` is optional and nullable in the spec.
    case "item_reference":
    case null:
    case undefined:
      return `item_reference:${item.id}`;
    default:
      return assertNever(item);
  }
}

function streamEventGroup(event: StreamEvent): string {
  switch (event.type) {
    case "response.created":
    case "response.queued":
    case "response.in_progress":
    case "response.completed":
    case "response.failed":
    case "response.incomplete":
      return "lifecycle";
    case "response.output_item.added":
    case "response.output_item.done":
      return "item";
    case "response.content_part.added":
    case "response.content_part.done":
    case "response.reasoning_summary_part.added":
    case "response.reasoning_summary_part.done":
      return "part";
    case "response.output_text.delta":
    case "response.output_text.done":
    case "response.refusal.delta":
    case "response.refusal.done":
    case "response.reasoning.delta":
    case "response.reasoning.done":
    case "response.reasoning_summary_text.delta":
    case "response.reasoning_summary_text.done":
    case "response.function_call_arguments.delta":
    case "response.function_call_arguments.done":
      return "delta";
    case "response.output_text.annotation.added":
      return "annotation";
    case "error":
      return "error";
    default:
      return assertNever(event);
  }
}

// Proves exhaustiveness checking is live: if this switch ever compiled, `assertNever`
// would have stopped catching missing cases, and the @ts-expect-error itself would fail.
export function incompleteSwitch(item: Item): string {
  switch (item.type) {
    case "message":
      return "message";
    default:
      // @ts-expect-error: function_call, function_call_output, reasoning and compaction are unhandled
      return assertNever(item);
  }
}

describe("Item", () => {
  it("narrows each output item by type", () => {
    expect(describeItem({ type: "function_call", name: "search" } as Item)).toBe("function_call:search");
    expect(describeItem({ type: "message", role: "assistant" } as Item)).toBe("message:assistant");
  });
});

describe("InputItem", () => {
  it("narrows messages by role and handles an item reference without a type", () => {
    expect(describeInputItem({ type: "message", role: "developer" } as InputItem)).toBe("message:developer");
    expect(describeInputItem({ id: "msg_1" } as InputItem)).toBe("item_reference:msg_1");
  });
});

describe("StreamEvent", () => {
  it("groups events by kind", () => {
    expect(streamEventGroup({ type: "response.output_text.delta" } as StreamEvent)).toBe("delta");
    expect(streamEventGroup({ type: "error" } as StreamEvent)).toBe("error");
  });
});

describe("assertNever", () => {
  it("throws on a variant the pinned spec doesn't define", () => {
    expect(() => describeItem({ type: "web_search_call" } as unknown as Item)).toThrow(
      'Unhandled variant: {"type":"web_search_call"}',
    );
  });
});
