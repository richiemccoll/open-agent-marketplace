# Raw MCP currency server

This demo implements the [MCP 2026-07-28](https://modelcontextprotocol.io/specification/2026-07-28) stateless core over stdio with Node 24. It exposes one tool and uses no SDK. Run from the repository root.

```sh
pnpm exec node apps/mcp-raw-demo/src/server.ts < apps/mcp-raw-demo/fixtures/requests.jsonl
```

The four lines exercise discovery, listing, currency conversion and unsupported version handling. Compare the output with [the recorded responses](fixtures/responses.jsonl). To try just one request without discovery, pipe the third line into the server.

```sh
sed -n '3p' apps/mcp-raw-demo/fixtures/requests.jsonl | pnpm exec node apps/mcp-raw-demo/src/server.ts
```

The demo uses fixed rates of €1 = $1.10 and £1 = €1.20. The argument `amountMinor` and the result are integer minor units. Conversion rounds half up once. The sample converts 1250 EUR cents into 1375 USD cents. No external service or real payment is involved.

## Wire contract

- One UTF-8 JSON-RPC message per line. Stdout carries only protocol responses.
- Include the protocol version and client capabilities in every request's `params._meta`. No `initialize` handshake or session ID is required.
- `server/discover` reports supported versions and capabilities. `tools/list` returns the input and output schemas. Both results are public and cacheable for 60 seconds.
- `tools/call` returns structured content with a matching text representation. Invalid tool arguments produce an `isError` result. Invalid request metadata and unknown tools produce JSON-RPC errors.
- The [version negotiation rules](https://modelcontextprotocol.io/specification/2026-07-28/basic/lifecycle) specify error `-32022` for unsupported versions.
