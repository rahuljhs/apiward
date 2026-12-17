# JSON-Schema-Test-Suite (vendored data)

- Source: https://github.com/json-schema-org/JSON-Schema-Test-Suite
- Commit: `b529d5fbf5e200f4723c3a7f895ca1e8aeb07572` (HEAD on 2026-12-17)
- License: MIT (see `LICENSE`)
- Copied: `validation/tests/*.json` (top-level required tests only; not `optional/` or `proposals/`) → `tests/`

Each test case has an optional `compatibility` constraint (e.g. `"7"`, `"<=2019"`, `"=2020"`) selecting the dialects it applies to,
optional `tags` (`format-annotation` / `format-assertion`), and optional `externalSchemas` (replacing the old `remotes/` directory).
Run by `packages/engine/test/schema-suite.test.ts` for draft-04 and draft 2020-12.
