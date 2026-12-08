# Vendored protocol schemas

One folder per pinned protocol version: `schemas/<protocol>/<version>/`, e.g. `schemas/mcp/2026-07-28/`.

Every folder contains a `SOURCE.md`:

```md
# Source

- **Origin:** <URL the schema files were downloaded from>
- **Commit / version:** <git commit SHA or release tag>
- **Retrieved:** YYYY-MM-DD
- **Local changes:** none | <what was changed and why>
```

Rules:

- Never edit a vendored schema silently. If a change is needed, record it under **Local changes**.
- The version folder must match the version pinned in `internal/docs/protocols/<protocol>.md`.
- Biome ignores this directory, so files stay byte-identical to upstream.
