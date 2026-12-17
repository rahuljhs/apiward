# `.specward.yaml` reference

Status: **Draft v0.1**. Field names may change before v1.0.

Specward looks for `.specward.yaml` (or `.specward.json`) in the current directory and its parents. `specward init` writes a starter file.

## Full example

```yaml
# yaml-language-server: $schema=https://specward.dev/schema/config-v1.json
specward: "^1.0"                 # engine version range; CI fails if the installed engine doesn't match

extends:
  - specward:recommended
  - github:acme/api-standards@v2.3.0

context: dev                     # default context; CLI --context overrides (dev|ci|<custom>)

apis:
  orders-v1:
    entry: specs/orders/v1/openapi.yaml
    status: deprecated           # active (default) | deprecated | retired
    sunset: 2027-06-30
    baseline: .specward/baselines/orders-v1.json

  orders-v2:
    entry: specs/orders/v2/openapi.yaml
    supersedes: orders-v1        # breaking changes vs orders-v1 are allowed and reported
    rules:
      acme/error-format: error   # per-API override

  payments:
    entry: build/openapi/payments.json   # code-generated spec; validated the same way
    generated: true                      # informs drift check (later) and messages

  orders-graph:                  # (v1.x) GraphQL format pack
    format: graphql              # optional; auto-detected from .graphql files
    files: [schema/orders/**/*.graphql]  # GraphQL schemas are a file set, not entry + $refs

  order-events:                  # (v1.x) AsyncAPI format pack
    entry: specs/events/asyncapi.yaml

formats:                         # optional; built-in packs are always available
  - ./tools/specward-format-internal-rpc   # third-party/in-house pack, installed explicitly

shared:
  - specs/common/**              # fragments: validated only through the APIs that use them

rules:
  acme/plural-collections:
    category: naming
    severity: warn
    given: $.paths[*]~
    then: { function: pattern, match: "^/[a-z-]+s(/|$)" }
    message: "Collection path {{value}} should use a plural noun"
  specward/operation-description: { severity: { dev: info, ci: warn } }
  specward/tags-defined: off     # allowed: not a compliance rule
  # oas3.1/path-params-declared: off   ← rejected: compliance rules can only be waived

waivers: .specward/waivers.yaml

remote:
  allow: false                   # remote $refs and packs need explicit opt-in
  hosts: [schemas.acme.example]

output:
  ci: [sarif:specward.sarif, markdown:specward.md]
```

## Fields

| Field | Type | Default | Notes |
|---|---|---|---|
| `specward` | semver range | any | Pins the engine version for identical dev/CI results |
| `extends` | list | `[specward:recommended]` | Rule packs, applied in order |
| `context` | string | `dev` | Picks per-context severities |
| `apis` | map | discovered | Required for multi-API repos; `init` generates it |
| `apis.<id>.format` | string | auto-detected | `openapi`, `asyncapi`, `graphql`, … (ADR 0007) |
| `apis.<id>.entry` | path | required for `$ref`-based formats | Root document of the API |
| `apis.<id>.files` | globs | required for file-set formats | e.g. GraphQL schemas split across `.graphql` files |
| `apis.<id>.status` | enum | `active` | Drives lifecycle rules |
| `apis.<id>.sunset` | date | — | Required by `specward/deprecated-has-sunset` when deprecated |
| `apis.<id>.supersedes` | API ID | — | Version lineage for breaking-change policy |
| `apis.<id>.baseline` | path | `.specward/baselines/<id>.json` | Created by `specward baseline` |
| `apis.<id>.rules` | map | — | Per-API overrides |
| `apis.<id>.generated` | bool | `false` | Marks code-generated specs |
| `shared` | globs | — | Fragment files never validated standalone |
| `rules` | map | — | New rules or severity overrides |
| `waivers` | path | `.specward/waivers.yaml` | See below |
| `formats` | list | built-ins | Extra format packs (trusted code, installed explicitly) |
| `remote.allow` | bool | `false` | Network access for refs and packs |
| `output.<context>` | list | text to stdout | `format:path` entries |

## Waivers file

```yaml
- rule: acme/error-format
  api: orders-v1
  pointer: /paths/~1orders~1{id}/patch/responses/422
  reason: Legacy clients parse the old error shape; removed in v2
  owner: "@payments-team"
  expires: 2027-03-31
```

Inline form, on any node:

```yaml
x-specward-waive:
  - rule: acme/error-format
    reason: Legacy clients parse the old error shape
    owner: "@payments-team"
    expires: 2027-03-31
```

## Generated files

| File | Commit? | Purpose |
|---|---|---|
| `specward.lock` | yes | Pinned pack versions and remote content hashes |
| `.specward/baselines/*.json` | yes | Known existing violations per API |
| `.specward/cache/` | no | Parse cache (add to `.gitignore`) |
