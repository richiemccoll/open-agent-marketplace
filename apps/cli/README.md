# @oam/cli

`oam`: a terminal front end for the agent harness.

## Protocols

- **Open Responses `2026-04-24`**: the model's streaming events and items, through `@oam/model`. No vendor SDK.

## Usage

```sh
# Scripted model (the default provider): offline and deterministic
pnpm oam chat --script apps/cli/scripts/two-tools.yaml [--input <text>] [--max-steps <n>]

# Any Open Responses server
OAM_API_KEY=… pnpm oam chat --provider openresponses --base-url <url> --model <name> [--input <text>]

# Anthropic Messages API (translated to and from Open Responses)
OAM_API_KEY=… pnpm oam chat --provider anthropic [--model claude-opus-5-5] [--base-url <url>] [--input <text>]
```

- `--script` is a scripted-provider YAML file (see `packages/model/src/providers/scripted/script.ts`).
- `--base-url` and `--model` fall back to `OAM_BASE_URL` and `OAM_MODEL`. The API key comes only from `OAM_API_KEY`, never a flag, so it stays out of shell history. Local servers don't need one.
- `--provider anthropic` needs `OAM_API_KEY`. `--model` falls back to `OAM_MODEL`, then `claude-opus-5-5`. `--base-url` defaults to `https://api.anthropic.com/v1`; `OAM_BASE_URL` is ignored because it usually points at an Open Responses server.
- The provider is never inferred: without `--provider`, the CLI uses the scripted provider even if `OAM_*` variables are set.

The agent can call two built-in tools, `get_time` and `calculator`.

| Exit code | Meaning |
| --- | --- |
| `0` | The run finished (answered, or stopped at `--max-steps`) |
| `1` | Runtime error: missing or invalid script, network or HTTP error, failed model response |
| `2` | Usage or configuration error (unknown flag, missing `--script`, `--base-url` or `--model`) |

`pnpm oam` builds the CLI with `tsc --build` before running it: Node can't run the TypeScript sources directly, because their imports use `.js` extensions.
