# 0004: APIs, not files, are the unit of validation

- Status: Accepted
- Date: 2026-12-17

## Context

Repos contain several APIs (`orders/v1`, `orders/v2`) and APIs split across files with shared fragments (`specs/common/money.yaml`). Linting each file on its own gives false errors (a fragment isn't a complete spec), and file-level results can't express version lineage or impact.

## Decision

- Config declares APIs with an entry file each. An API is its entry file plus every file reached through `$ref`.
- Fragment files are validated only in the context of the APIs that use them; `shared` globs mark them explicitly.
- APIs can declare `supersedes` (lineage) and `status` (lifecycle).
- `specward init` discovers root specs automatically.

## Consequences

- No false errors on fragments.
- Breaking-change policy can differ between versions (allowed `v1 → v2`, blocked within `v2`).
- Impact analysis: a changed fragment maps to the affected APIs.
- An issue in a fragment used by several APIs is reported once per location, listing the APIs.
