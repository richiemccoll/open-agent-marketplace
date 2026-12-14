import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import seed from "./products.json" with { type: "json" };

const sku = z.string().regex(/^[A-Z0-9-]{1,32}$/);
const price = z.int().nonnegative();
const product = z.strictObject({
  sku,
  name: z.string().min(1).max(120),
  priceMinor: price.describe("Price in pence"),
  currency: z.literal("GBP"),
});
const products = z
  .array(product)
  .parse(seed)
  .sort((a, b) => a.priceMinor - b.priceMinor || a.sku.localeCompare(b.sku, "en"));
const bySku = new Map(products.map((item) => [item.sku, item]));
if (bySku.size !== products.length) throw new Error("Duplicate catalog SKU");

const limit = 5;
const searchInput = z.strictObject({
  query: z.string().trim().min(1).max(100),
  maxPrice: price.optional().describe("Inclusive maximum in pence. For under £80 use 7999."),
});

function search({ query, maxPrice }: z.infer<typeof searchInput>) {
  const words = query.toLowerCase().split(/\s+/);
  const matches = products.filter((item) => {
    if (maxPrice !== undefined && item.priceMinor > maxPrice) return false;
    const name = item.name.toLowerCase();
    return words.every((word) => name.includes(word));
  });
  return { products: matches.slice(0, limit), total: matches.length };
}

function success<T extends Record<string, unknown>>(value: T) {
  return { structuredContent: value, content: [{ type: "text" as const, text: JSON.stringify(value) }] };
}

export function createCatalog() {
  const server = new McpServer({ name: "merchant-catalog", version: "0.0.0" });
  server.registerTool(
    "search_products",
    {
      description:
        "Find products by name. Returns the five cheapest matches in price then SKU order and the full match count.",
      inputSchema: searchInput,
      outputSchema: z.strictObject({ products: z.array(product).max(limit), total: z.int().nonnegative() }),
    },
    (args) => success(search(args)),
  );
  server.registerTool(
    "get_product",
    {
      description: "Look up a catalog product by its exact SKU.",
      inputSchema: z.strictObject({ sku }),
      outputSchema: product,
    },
    ({ sku }) => {
      const item = bySku.get(sku);
      if (!item)
        return {
          isError: true,
          content: [{ type: "text", text: "Unknown SKU. Use search_products to find an available product." }],
        };
      return success(item);
    },
  );
  for (const item of products) {
    server.registerResource(
      item.sku,
      `catalog://product/${item.sku}`,
      { title: item.name, mimeType: "application/json" },
      (uri) => ({
        contents: [{ uri: uri.href, mimeType: "application/json", text: JSON.stringify(item) }],
      }),
    );
  }
  return server;
}
