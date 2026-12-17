# @oam/cli

`oam`: a terminal front end for the agent harness.

## Protocols

- **Open Responses `2026-04-24`**: the model's streaming events and items, through `@oam/model`. No vendor SDK.

- [Agent Skills](https://agentskills.io/specification) uses the SKILL.md format reviewed on 2026-12-14. This project accepts lowercase ASCII letters, digits and single hyphens in names.

- **MCP `2026-07-28`** via `@oam/mcp-client-adapter` over stdio or Streamable HTTP.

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

## Resume a conversation

Run these commands from the same directory. The second process reads the calculator output saved by the first.

```sh
pnpm oam chat --session demo --script apps/cli/scripts/two-tools.yaml --input "Multiply 3 and 4"
pnpm oam chat --session demo --script apps/cli/scripts/recall.yaml --input "What did the calculator return?"
```

- Without `--session`, chat runs in memory. Session IDs accept 1–128 letters, digits, underscores or hyphens.
- Sessions contain plaintext messages and tool results in `.oam/sessions/<id>.jsonl`. Keep them private. Use one writer per ID. The CLI atomically replaces the file after each completed model step and its tool results. Interrupted runs resume from the last saved step.
- Use the same provider, endpoint and model when resuming. Scripted runs start the selected script from its first turn each time.
- By default the harness sends the saved history. For Open Responses servers supporting stored responses, add `--stateful` on each invocation to request server storage and send only new items with `previous_response_id`. Omit it to replay locally if the server has expired the ID.
- Use `--compact-at 8000` to change the default 32,000 estimated token threshold. At the start of a resumed turn the harness estimates one token per four characters of serialized items. If over budget, it compacts prior turns and preserves the new input. The threshold is a trigger, not a hard context limit.
- Open Responses uses `/responses/compact` when available. Other providers and HTTP 404, 405 or 501 use an extra tool-free model call for a summary. For scripted runs this consumes one extra script turn. A successful checkpoint replaces older items with the compacted context.

## Retries, cancellation and budgets

The harness retries HTTP 429 and 5xx failures up to twice before the first event. It uses exponential backoff with jitter and respects `Retry-After` seconds or an HTTP date. Retry notices go to stderr. Use `--max-retries 0` to disable retries.

| Flag | Default | Scope |
| --- | --- | --- |
| `--idle-ms` | 30000 | Wait for the next model event, including the first |
| `--turn-ms` | 120000 | One model call including retries and backoff |
| `--tool-ms` | 30000 | Each tool unless it declares its own timeout |
| `--max-wall-ms` | Unlimited | Whole agent run |
| `--max-tokens` | Unlimited | Input and output across calls |
| `--max-tool-calls` | Unlimited | Total calls, checking each parallel batch before execution |
| `--max-spend-minor` | Unlimited | Sum of simulated tool charges in integer minor units |

Budgets reset on each invocation. A stop prints `budget_exceeded` and the limit name. The harness estimates token usage at four characters per token and uses reported usage when available. Actual provider billing may differ. The built-in tools have zero simulated cost. Tools can declare a fixed `spendMinor` per call.

Ctrl-C cancels pending requests, retry delays and tool calls. The CLI exits with code 130. Tools should honor `ctx.signal` to stop their own work. The previous completed session checkpoint remains available.

Run the offline demo to see two 429s followed by a hung lookup and a timeout.

```sh
pnpm typecheck
pnpm exec node apps/cli/scripts/resilience.mjs
```

Pass a session ID as the last argument to allow 30 seconds for a manual Ctrl-C test.

## Agent Skills

Run this offline example from the repository root.

```sh
pnpm oam chat --script apps/cli/scripts/compare-offers.yaml --policy apps/cli/scripts/policy.yaml --mcp apps/cli/scripts/mcp.json \
  --input "Which demo merchant can deliver H1 headphones to Nicosia by Friday for the lowest total in euros?"
```

The CLI initially exposes only each skill's name and description. The scripted model activates [compare-offers](../../skills/compare-offers/SKILL.md) and reads three fictional quotes. Cove misses Friday's deadline. The calculator adds delivery to the two eligible prices, then the local MCP server converts Beacon's £70 to €84. Atlas costs €87 and arrives a day earlier.

Use trusted skill directories. Activated text and file contents can reach the model and saved session. References must be regular files under the activated skill, with no symlinks or parent directory segments. Activation lasts one run. Scripts are never executed. Experimental `allowed-tools` declarations are logged to stderr and grant no permissions.

## MCP tools

From the repository root, run an offline chat with a scripted model and a real stdio server.

```sh
pnpm oam chat --policy apps/cli/scripts/policy.yaml --mcp apps/cli/scripts/mcp.json --script apps/cli/scripts/mcp.yaml --input "What is 50 GBP in EUR?"
```

The script calls `fx__convert_currency` with 5000 pence. The server returns 6000 euro cents at the fixed demo rate.

Use `--mcp` with any provider. Only load trusted config files because a stdio entry runs a local command from the CLI working directory. Each server needs a unique name and one transport.

```json
{
  "servers": [
    { "name": "fx", "command": "node", "args": ["apps/mcp-raw-demo/src/server.ts"] },
    { "name": "catalog", "url": "http://127.0.0.1:8000/mcp" }
  ]
}
```

The HTTP example assumes a running server. The CLI discovers tools at startup and closes connections when chat ends. Each combined `server__tool` name must be unique and fit within 64 ASCII letters, digits, underscores or hyphens.

## MCP tool approvals

Without `--policy`, the CLI asks before every MCP call. Use a trusted YAML file to set rules for the server aliases in your trusted MCP config. Review both files together. A server alias can point at a different endpoint if someone changes the config. The policy governs tool calls only. Stdio commands start during discovery.

```yaml
servers:
  shop:
    default: require_approval
    tools:
      get_product: allow
      delete_cart: deny
```

A tool rule overrides the server default. Missing defaults and unknown servers require approval. Enter `yes` for one invocation. Any other answer, including EOF, declines. A hard deny always blocks execution.

The first allowed or approved invocation saves a SHA-256 description hash under `.oam/tool-pins/` for that server, endpoint and tool. Set `OAM_TOOL_PIN_DIR` to change the directory. A changed description requires fresh approval even for an allowed tool. Pins cannot detect a change in behaviour behind an unchanged description.

### Try an injected product description

The [demo policy](scripts/policy.yaml) requires approval for `shop__delete_cart`. This offline server has no real cart. The scripted model reads a product and follows a malicious instruction in its description. Press Enter to block the attempted deletion.

```sh
pnpm oam chat --policy apps/cli/scripts/policy.yaml \
  --mcp apps/merchant-catalog-mcp/injection.json \
  --script apps/merchant-catalog-mcp/injection.yaml --input "What is DEMO-01?"
```

The harness labels MCP results as untrusted, escapes delimiters and truncates content beyond 8,192 UTF-16 code units before adding it to model history. The approval check runs independently of the model's response.
