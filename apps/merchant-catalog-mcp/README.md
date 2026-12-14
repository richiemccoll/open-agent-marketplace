# Merchant catalog

This local Fastify service speaks [MCP 2026-07-28 over Streamable HTTP](https://modelcontextprotocol.io/specification/2026-07-28/basic/transports/streamable-http) at `POST /mcp`. It uses Node’s built-in `node:sqlite` module.

From the repository root, start the catalog in one terminal.

```sh
pnpm --filter @oam/merchant-catalog-mcp start
```

In another terminal, run the scripted model against the live local catalog.

```sh
pnpm oam chat --mcp apps/merchant-catalog-mcp/catalog.json \
  --script apps/merchant-catalog-mcp/running-shoes.yaml \
  --input "Find me running shoes under £80"
```

The service listens on `127.0.0.1:3100`. Set `PORT` to change the port and use the same port in your client config. In MCP Inspector, connect to `http://127.0.0.1:3100/mcp` with the modern protocol era.

## Product storage

The service creates `apps/merchant-catalog-mcp/.oam/catalog.sqlite` on first start and seeds it with fictional GBP products from [products.json](src/products.json). Existing databases retain edits and deletions across restarts. To try a new seed, point `OAM_CATALOG_DB` at a fresh file. Use `:memory:` for a disposable catalog.

One synchronous connection serves the local catalog. Only products persist.

## Catalog operations

- `search_products` matches all query words against the name, ignoring case. The optional `maxPrice` is inclusive and measured in pence, so the script sends `7999` for “under £80”. The response includes the total match count and up to five products ordered by price, then SKU.
- `get_product` looks up an exact SKU such as `RUN-01`. Both tools return structured JSON and equivalent text.
- Each product also has a readable JSON resource, for example `catalog://product/RUN-01`. Use a resource when the client already knows the product URI.
