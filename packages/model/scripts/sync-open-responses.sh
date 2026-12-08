#!/usr/bin/env sh
# Vendors the pinned Open Responses OpenAPI spec and regenerates src/open-responses.gen.ts.
# Run from packages/model: pnpm openresponses:sync
set -eu

V=2026-04-24 # pinned spec version; bump, re-run, review the diff of both outputs
D=../test-kit/schemas/open-responses/$V

mkdir -p "$D"
curl -fsSL "https://www.openresponses.org/openapi/$V/openapi.json" -o "$D/openapi.json"

# WORKAROUND (remove when fixed upstream): the spec's `discriminator`s have no `mapping`,
# so openapi-typescript replaces every `type` enum with the schema name
# (e.g. "ReasoningItemParam" instead of "reasoning"). Strip them from a temp copy only;
# the vendored spec stays byte-identical to upstream.
# https://github.com/openresponses/openresponses/issues/23 (and #52 for ItemParam)
TMP=$(mktemp)
trap 'rm -f "$TMP"' EXIT
jq 'walk(if type == "object" then del(.discriminator) else . end)' "$D/openapi.json" >"$TMP"

# TS 5 because openapi-typescript needs the compiler API, which TS 7 lacks (ADR-0001 decision 14).
pnpm dlx --package openapi-typescript@7.13.0 --package typescript@5.9.3 \
  openapi-typescript "$TMP" -o src/open-responses.gen.ts
