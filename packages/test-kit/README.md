# @oam/test-kit

Shared helpers every protocol task uses for wire-level conformance tests (TASK-003).

| Helper | What it does |
| --- | --- |
| `recordHttp(file)` | undici dispatcher that makes real requests and appends each request/response pair to a JSONL fixture. Secret headers are redacted. |
| `replayHttp(file)` | `MockAgent` serving those pairs offline, in order. Network access is disabled. |
| `validateAgainst(schema, payload)` / `assertValid(...)` | Ajv JSON Schema draft 2020-12 validation. Issues carry the JSON Pointer of the failing field. |
| `parseSse(text)` / `SseParser` / `parseSseJson(text, guard)` | `text/event-stream` parsing per the HTML Living Standard. |

## Record once, replay forever

```ts
import { fetch } from "undici";
import { recordHttp, replayHttp } from "@oam/test-kit";

const file = "fixtures/mcp-initialize.jsonl";
const dispatcher = process.env.RECORD ? recordHttp(file) : replayHttp(file).dispatcher;
const res = await fetch("http://localhost:3001/mcp", { dispatcher, method: "POST", body: "..." });
```

Use undici's own `fetch`/`request` (the `undici` package), not Node's global `fetch`: the global one bundles a different undici version.

## Schemas

Vendored protocol schemas live in `schemas/<protocol>/<version>/`. Each folder has a `SOURCE.md` (see [schemas/README.md](schemas/README.md)). For a file path, `validateAgainst` first registers every other `*.json` in the same folder, so `$ref`s between them resolve offline.

To validate against one schema inside a larger document (e.g. an OpenAPI file), add a JSON Pointer fragment:

```ts
await validateAgainst("schemas/open-responses/2026-04-24/openapi.json#/components/schemas/ResponseResource", payload);
```

## Commands

```sh
pnpm --filter test-kit test           # unit tests (local Fastify echo server)
pnpm --filter test-kit demo:invalid   # shows a deliberately invalid fixture failing with pointers
```
