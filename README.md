# Open Agent Marketplace

A hands-on reference architecture for learning agentic protocols: MCP, A2A, Open Responses, AG-UI, A2UI, ACP-client, AGNTCY, AP2, UCP, ACP-commerce, x402, ANP, WebMCP, Agent Skills, AGENTS.md, OpenTelemetry, SPIFFE, OAuth 2.x, OpenSandbox and OpenEnv.

## Getting started

Requires Node 24 (`nvm use` reads `.nvmrc`) and pnpm 10 (`corepack enable` picks the pinned version).

```sh
pnpm install   # install all workspace packages
pnpm check     # typecheck (tsc --build) + lint (Biome) + test (Vitest)
pnpm --filter @oam/shared test   # test one package
pnpm new:package <name>          # scaffold packages/<name> as @oam/<name> (see AGENTS.md)
```
