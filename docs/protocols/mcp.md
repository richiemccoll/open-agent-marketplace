# Model Context Protocol

## Interop

### Catalog server over Streamable HTTP

Start a temporary catalog from the repository root with Node 24.

```sh
pnpm typecheck
OAM_CATALOG_DB=:memory: PORT=3188 pnpm exec node apps/merchant-catalog-mcp/dist/server.js
```

In a second terminal, list the tools and search for running shoes under £80. The catalog takes prices in pence.

```sh
url=http://127.0.0.1:3188/mcp
pnpm dlx mcporter@0.18.0 list --http-url "$url" --allow-http --brief
pnpm dlx mcporter@0.18.0 call --http-url "$url" --allow-http search_products query:"running shoes" maxPrice:7999
```

MCPorter and MCP Inspector 2.19.0 both discovered `search_products`, `get_product` and `reserve_item`. Both returned Pace (£59.99), Coast (£74.99) and Ridge (£74.99) and agreed on the product details for `RUN-01`.

Inspector also read `catalog://product/RUN-01`. Calling `reserve_item` with just that SKU prompted for a size. Choosing `8` completed a simulated reservation. Inspector reported no protocol errors in these exchanges. These checks cover the exercised flows only.

### Client adapter over stdio

Run `pnpm vitest run packages/mcp-client-adapter/src/everything.test.ts` to start the Everything reference server and exercise the adapter through the harness. The test compares the discovered inventory with the cases below so a server upgrade that changes the tool list requires review.

Everything 2.4.1 exposed 23 tools. Fourteen returned results.

| Result checked | Tools |
| --- | --- |
| Text replies | `echo`, `get-sum`, `get-annotated-message` |
| Server acknowledgements | `trigger-list-changed`, `trigger-log-messages`, `trigger-long-running-operation`, `trigger-resource-update`, `trigger-event` |
| Structured data and absent HTTP headers on stdio | `get-structured-content`, `get-header-params` |
| Links, embedded resources, PNG and offline gzip round trip | `get-resource-links`, `get-resource-reference`, `get-tiny-image`, `gzip-file-as-resource` |

The other nine cases check how the adapter handles limits.

| Expected outcome | Tools |
| --- | --- |
| Form declined because the adapter only prompts for string enums | `trigger-elicitation-request`, `trigger-multi-step-elicitation` |
| Missing roots, URL elicitation or sampling capability, respectively | `get-roots-list`, `trigger-url-elicitation`, `trigger-sampling-request` |
| Missing task extensions | `simulate-research-query`, `trigger-sampling-request-async`, `trigger-elicitation-request-async` |
| Test policy blocks access to process environment values before dispatch | `get-env` |
