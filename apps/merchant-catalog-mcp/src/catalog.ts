import { McpServer, ResourceNotFoundError, ResourceTemplate } from "@modelcontextprotocol/server";
import { z } from "zod";
import { type Products, price, product, resultLimit, sku } from "./products.js";
import { registerReservation, type reservationCodec } from "./reservation.js";

const searchInput = z.strictObject({
  query: z.string().trim().min(1).max(100),
  maxPrice: price.optional().describe("Inclusive maximum in pence. For under £80 use 7999."),
});

function success<T extends Record<string, unknown>>(value: T) {
  return { structuredContent: value, content: [{ type: "text" as const, text: JSON.stringify(value) }] };
}

export function createCatalog(products: Products, codec: ReturnType<typeof reservationCodec>) {
  const listHint = { ttlMs: 60_000, cacheScope: "public" } as const;
  const server = new McpServer(
    { name: "merchant-catalog", version: "0.0.0" },
    {
      requestState: { verify: codec.verify },
      cacheHints: {
        "tools/list": listHint,
        "resources/list": listHint,
        "resources/templates/list": listHint,
      },
    },
  );
  registerReservation(server, codec, products);
  server.registerTool(
    "search_products",
    {
      description:
        "Find products by name. Returns the five cheapest matches in price then SKU order and the full match count.",
      inputSchema: searchInput,
      outputSchema: z.strictObject({ products: z.array(product).max(resultLimit), total: z.int().nonnegative() }),
    },
    (args) => success(products.search(args)),
  );
  server.registerTool(
    "get_product",
    {
      description: "Look up a catalog product by its exact SKU.",
      inputSchema: z.strictObject({ sku }),
      outputSchema: product,
    },
    ({ sku }) => {
      const item = products.get(sku);
      if (!item)
        return {
          isError: true,
          content: [{ type: "text", text: "Unknown SKU. Use search_products to find an available product." }],
        };
      return success(item);
    },
  );
  const mimeType = "application/json";
  server.registerResource(
    "product",
    new ResourceTemplate("catalog://product/{sku}", {
      list: () => ({
        resources: products
          .list()
          .map(({ sku, name }) => ({ uri: `catalog://product/${sku}`, name: sku, title: name, mimeType })),
      }),
    }),
    { mimeType },
    (uri, variables) => {
      const item = typeof variables.sku === "string" && products.get(variables.sku);
      if (!item) throw new ResourceNotFoundError(uri.href);
      return { contents: [{ uri: uri.href, mimeType, text: JSON.stringify(item) }] };
    },
  );
  return server;
}
