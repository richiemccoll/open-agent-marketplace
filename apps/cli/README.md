# @oam/cli

`oam`: a terminal front end for the agent harness.

## Protocols

- **Open Responses `2026-04-24`**: the model's streaming events and items, through `@oam/model`. No vendor SDK.

## Usage

```sh
pnpm oam chat --script apps/cli/scripts/two-tools.yaml [--input <text>] [--max-steps <n>]
```

`--script` is a scripted-provider YAML file (see `packages/model/src/providers/scripted/script.ts`). The agent can call two built-in tools, `get_time` and `calculator`.

| Exit code | Meaning |
| --- | --- |
| `0` | The run finished (answered, or stopped at `--max-steps`) |
| `1` | Runtime error: missing or invalid script, model provider failure |
| `2` | Usage error |

`pnpm oam` builds the CLI with `tsc --build` before running it: Node can't run the TypeScript sources directly, because their imports use `.js` extensions.
