#!/bin/sh
set -eu
cd "$(dirname "$0")/.."
pnpm exec tsc --build packages/harness
exec pnpm exec node packages/harness/test/demo-m1.mjs "$@"
