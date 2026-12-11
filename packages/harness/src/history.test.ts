import { fileURLToPath } from "node:url";
import type { FunctionCallItem, Item, MessageItem } from "@oam/model";
import { validateAgainst } from "@oam/test-kit";
import { describe, expect, it } from "vitest";
import { toInputItem } from "./history.js";

// TASK-012 step 12.2: see internal/docs/backlog/E02-agent-harness/TASK-012.md → Breakdown.

const spec = fileURLToPath(new URL("../../test-kit/schemas/open-responses/2026-04-24/openapi.json", import.meta.url));
const itemParamSchema = `${spec}#/components/schemas/ItemParam`;

const call: FunctionCallItem = {
  type: "function_call",
  id: "fc_1_0",
  call_id: "call_1_0",
  name: "get_price",
  arguments: '{"sku":"espresso"}',
  status: "completed",
};

const message: MessageItem = {
  type: "message",
  id: "msg_3_0",
  status: "completed",
  role: "assistant",
  content: [{ type: "output_text", text: "Espresso costs €3.00.", annotations: [] }],
};

describe("toInputItem", () => {
  it("turns a function_call output item into a function_call input item", () => {
    expect(toInputItem(call)).toEqual({
      type: "function_call",
      id: "fc_1_0",
      call_id: "call_1_0",
      name: "get_price",
      arguments: '{"sku":"espresso"}',
    });
  });

  it("turns an assistant message into an assistant message input item", () => {
    expect(toInputItem(message)).toEqual({
      type: "message",
      role: "assistant",
      id: "msg_3_0",
      content: [{ type: "output_text", text: "Espresso costs €3.00." }],
    });
  });

  it("keeps only output_text parts of a message", () => {
    const mixed = {
      ...message,
      content: [{ type: "refusal", refusal: "No." }, ...message.content],
    } as MessageItem;
    expect(toInputItem(mixed)).toMatchObject({ content: [{ type: "output_text", text: "Espresso costs €3.00." }] });
  });

  it.each([
    ["function_call", call],
    ["message", message],
  ])("produces a schema-valid ItemParam for %s", async (_type, item) => {
    expect(await validateAgainst(itemParamSchema, toInputItem(item))).toEqual({ valid: true, issues: [] });
  });

  it("throws on output items the loop doesn't handle yet", () => {
    const reasoning = { type: "reasoning", id: "rs_1", summary: [] } as Item;
    expect(() => toInputItem(reasoning)).toThrow("Unsupported output item: reasoning");
  });
});
