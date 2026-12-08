# AGENTS.md — apps/

This file overrides the root `AGENTS.md` for anything under `apps/` (nearest file wins). Root rules still apply unless contradicted here.

## What lives here

Deployable services, one container each. No app imports another app; share code through `packages/*`.

## App rules

- Every HTTP service reads its port from the `PORT` environment variable.
- Fastify for servers (ADR-0001, decision 2). Protocol SDK imports are allowed here, never in `packages/harness` or `packages/merchant-core`.
- Each app's README states which protocols it speaks and at which pinned version.

## Precedence check

If a coding agent is asked "which file defines the rules for apps/?", the answer is this file: `apps/AGENTS.md`.
