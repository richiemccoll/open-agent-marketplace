import { acceptedContent, createRequestStateCodec, inputRequired, type McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

import { type Products, sku } from "./products.js";

type State = { sku: string };
export function reservationCodec(key: string | Uint8Array) {
  return createRequestStateCodec<State>({ key, ttlSeconds: 300, bind: (ctx) => `${ctx.mcpReq.method}\0reserve_item` });
}

const size = z.enum(["6", "7", "8", "9", "10"]);
const colour = z.enum(["blue", "black"]);
// Form schemas omit additionalProperties, which MCP elicitation does not support.
const selection = z.object({ size, colour });
const sizeOnly = z.object({ size });

function failure(text: string) {
  return { isError: true, content: [{ type: "text" as const, text }] };
}

export function registerReservation(
  server: McpServer,
  codec: ReturnType<typeof reservationCodec>,
  products: Pick<Products, "get">,
) {
  server.registerTool(
    "reserve_item",
    {
      description:
        "Simulate a shoe reservation by SKU. RUN-01 is blue. Other pairs come in blue or black. Ask the buyer for missing choices.",
      inputSchema: z.strictObject({ sku }),
      outputSchema: z.strictObject({ sku: z.string(), size, colour, status: z.literal("reserved") }),
    },
    async ({ sku }, ctx) => {
      const item = products.get(sku);
      if (!item) return failure("Unknown SKU. Search the catalog first.");
      const blueOnly = sku === "RUN-01";
      const schema = blueOnly ? sizeOnly : selection;
      const state = ctx.mcpReq.requestState<State>();
      const responses = ctx.mcpReq.inputResponses;
      if (!state) {
        if (responses) return failure("Missing reservation state.");
        return inputRequired({
          requestState: await codec.mint({ sku }, ctx),
          inputRequests: {
            variant: inputRequired.elicit({
              message: `Choose a UK size${blueOnly ? "" : " and colour"} for ${item.name}${blueOnly ? " in blue" : ""}.`,
              requestedSchema: schema,
            }),
          },
        });
      }
      if (state.sku !== sku) return failure("Reservation SKU changed.");
      const choice = acceptedContent(responses, "variant", schema.strict());
      if (!choice) return failure("Reservation cancelled or invalid variant.");
      const result = {
        sku,
        size: choice.size,
        colour: "colour" in choice ? choice.colour : "blue",
        status: "reserved",
      } as const;
      return { structuredContent: result, content: [{ type: "text", text: JSON.stringify(result) }] };
    },
  );
}
