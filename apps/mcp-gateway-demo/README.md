# MCP gateway demo

A local Fastify gateway routes [MCP 2026-07-28 Streamable HTTP](https://modelcontextprotocol.io/specification/2026-07-28/basic/transports/streamable-http) requests to two merchant catalogs. It listens on `127.0.0.1:3200/mcp`. Override `PORT` or the comma-separated `CATALOG_PORTS` (default `3101,3102`) as needed.

## Finish a reservation on a second replica

Run these commands from the repository root in one shell. Each catalog gets an independent in-memory SQLite database with the same seed. Both share a signing key so either one can verify the reservation state.

```sh
pnpm typecheck
export OAM_CATALOG_STATE_KEY="$(openssl rand -hex 32)"
NODE_BIN="$(pnpm exec node -p process.execPath)"
PORT=3101 OAM_CATALOG_DB=:memory: "$NODE_BIN" apps/merchant-catalog-mcp/dist/server.js &
first=$!
PORT=3102 OAM_CATALOG_DB=:memory: "$NODE_BIN" apps/merchant-catalog-mcp/dist/server.js &
second=$!
```

Wait for both listening messages. In a second terminal start the gateway.

```sh
pnpm --filter @oam/mcp-gateway-demo start
```

In a third terminal run the scripted chat.

```sh
pnpm oam chat --policy apps/cli/scripts/policy.yaml --mcp apps/mcp-gateway-demo/gateway.json \
  --script apps/merchant-catalog-mcp/reserve.yaml --tool-ms 180000 \
  --input "Reserve the blue trainers"
```

On a fresh gateway the logs show discovery on 3101, tool listing on 3102 and the first reservation call on 3101. Type `yes` to approve the simulated reservation. At the size prompt, run `kill "$first"` in the first shell. Enter `8` in the chat. The retry reaches 3102 and completes the simulated reservation. Run another search while 3101 is down.

```sh
pnpm oam chat --policy apps/cli/scripts/policy.yaml --mcp apps/mcp-gateway-demo/gateway.json \
  --script apps/merchant-catalog-mcp/running-shoes.yaml \
  --input "Find me running shoes under £80"
```

Stop the remaining catalog with `kill "$second"` in the first shell and stop the gateway with Ctrl-C.

## Routing behaviour

- The gateway logs `Mcp-Method` and `Mcp-Name`. It denies `get_product` with HTTP 403 before parsing the body. The tool remains visible in discovery. Catalog tool names use plain ASCII. Replicas validate the forwarded headers against the JSON-RPC body.
- The adapter reuses each client's cached tool list for 60 seconds. Each new CLI invocation creates a fresh client.
- A refused connection tries the next replica. If every replica refuses, the gateway returns 503. An ambiguous failure such as a connection reset returns 502 to avoid repeating a tool that may already have run.

Run `pnpm --filter @oam/mcp-gateway-demo test` for an automated demonstration using temporary ports. The tests start and stop their own replicas.
