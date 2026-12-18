# `.apiward.yaml` reference

Status: **Draft v0.2**. Field names may change before v1.0.

**Implemented** (validated by [`config-v1.json`](../packages/engine/src/project/config-v1.json)): `apiward` engine pin, `extends` (`apiward:recommended`, local pack folders, `npm:` packs pinned in `apiward.lock`), `apis` (`entry`, `files`, `format`, `status`, `sunset`, `supersedes`, `baseline`, `rules`, `generated`), `context`, `rules` (Tier 1 definitions, `{ module: … }` Tier 3 rules, severity overrides), `waivers`, inline `x-apiward-waive`. **Not yet:** git/URL packs (after v1.0, D5), `formats`, `remote`, `output`, `mock`. Unknown top-level fields are rejected so typos are caught.

Apiward looks for `.apiward.yaml` (or `.apiward.json`) in the current directory and its parents. `apiward init` writes a starter file.

## Full example

```yaml
# Optional once the schema is in SchemaStore (D9); editors then match .apiward.yaml automatically:
# yaml-language-server: $schema=https://cdn.jsdelivr.net/npm/apiward/schema/config-v1.json
apiward: "^1.0"                 # engine version range; CI fails if the installed engine doesn't match

extends:
  - apiward:recommended
  - npm:@acme/api-standards@^2

context: dev                     # default context; CLI --context overrides (dev|ci|<custom>)

apis:
  orders-v1:
    entry: specs/orders/v1/openapi.yaml
    status: deprecated           # active (default) | deprecated | retired
    sunset: 2027-06-30
    baseline: .apiward/baselines/orders-v1.json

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
  - ./tools/apiward-format-internal-rpc   # third-party/in-house pack, installed explicitly

shared:
  - specs/common/**              # fragments: validated only through the APIs that use them

rules:
  acme/plural-collections:
    category: naming
    severity: warn
    given: $.paths[*]~
    then: { function: pattern, match: "^/[a-z-]+s(/|$)" }
    message: "Collection path {{value}} should use a plural noun"
  apiward/operation-description: { severity: { dev: info, ci: warn } }
  apiward/tags-defined: off     # allowed: not a compliance rule
  # oas3.1/path-params-declared: off   ← rejected: compliance rules can only be waived

waivers: .apiward/waivers.yaml

remote:
  allow: false                   # remote $refs and packs need explicit opt-in
  hosts: [schemas.acme.example]

output:
  ci: [sarif:apiward.sarif, markdown:apiward.md]

mock:                            # (after v1.2) apiward mock, ADR 0008
  host: 127.0.0.1                # default; never 0.0.0.0 unless set explicitly
  port: 4010
  seed: 42                       # deterministic generated data
  apis: [orders-v1, orders-v2]   # mounted by server URL path (/v1, /v2)
  invalidRequestStatus: 422      # or 400
  proxy:
    upstream: https://staging.acme.example   # enables validation proxy mode
    report: [json:apiward-proxy.json]
```

## Fields

| Field | Type | Default | Notes |
|---|---|---|---|
| `apiward` | semver range | any | Pins the engine version for identical dev/CI results |
| `extends` | list | `[apiward:recommended]` | Rule packs, applied in order |
| `context` | string | `dev` | Picks per-context severities |
| `apis` | map | discovered | Required for multi-API repos; `init` generates it |
| `apis.<id>.format` | string | auto-detected | `openapi`, `asyncapi`, `graphql`, … (ADR 0007) |
| `apis.<id>.entry` | path | required for `$ref`-based formats | Root document of the API |
| `apis.<id>.files` | globs | required for file-set formats | e.g. GraphQL schemas split across `.graphql` files |
| `apis.<id>.status` | enum | `active` | Drives lifecycle rules |
| `apis.<id>.sunset` | date | — | Required by `apiward/deprecated-has-sunset` when deprecated |
| `apis.<id>.supersedes` | API ID | — | Version lineage for breaking-change policy |
| `apis.<id>.baseline` | path | `.apiward/baselines/<id>.json` | Created by `apiward baseline` |
| `apis.<id>.rules` | map | — | Per-API overrides |
| `apis.<id>.generated` | bool | `false` | Marks code-generated specs |
| `shared` | globs | — | Fragment files never validated standalone |
| `rules` | map | — | New rules or severity overrides |
| `waivers` | path | `.apiward/waivers.yaml` | See below |
| `formats` | list | built-ins | Extra format packs (trusted code, installed explicitly) |
| `remote.allow` | bool | `false` | Network access for refs and packs |
| `mock.host` / `mock.port` | string / int | `127.0.0.1` / `4010` | Where `apiward mock` listens |
| `mock.seed` | int | `0` | Seed for generated data |
| `mock.apis` | list | all APIs | Which APIs to serve |
| `mock.invalidRequestStatus` | int | `422` | Status for requests that break the contract |
| `mock.proxy.upstream` | URL | — | Turns on validation proxy mode |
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

Acknowledging an intentional breaking change (FR-BC-4): `apiward diff` prints the entry to add.

```yaml
- change: operation-removed          # change kind
  api: orders-v1
  subject: "GET /orders/{}/legacy"   # exact subject, or a prefix ending in *
  reason: Announced in the 2026-10 changelog; clients migrated
  owner: "@payments-team"
  expires: 2027-03-31
```

An edit to a shared schema is reported once, with the places that use it. Its subject names the schema (`response schema Order total`), and acknowledging that covers every place. Acknowledging a single operation's subject covers only that operation.

Removing a whole API from the config is a breaking change too (`api-removed`, with the API's ID as the subject). It is allowed when the base revision already had the API as `status: retired`.

Inline form, on any node:

```yaml
x-apiward-waive:
  - rule: acme/error-format
    reason: Legacy clients parse the old error shape
    owner: "@payments-team"
    expires: 2027-03-31
```

## Baseline file

`apiward baseline` writes one file per API (default `.apiward/baselines/<id>.json`). Commit it. Entries match on the issue fingerprint (rule, API, JSON pointer, message), never on line numbers, so unrelated edits don't invalidate it. Running `apiward baseline` again prunes entries that were fixed.

```json
{
  "apiward": "baseline/v1",
  "api": "orders-v1",
  "issues": [
    {"rule":"apiward/operation-description","pointer":"/paths/~1orders/get","fingerprint":"3f0c…","message":"…"}
  ]
}
```

Baselined and waived issues are still in JSON and SARIF output (SARIF marks them as accepted `suppressions`, so code scanning hides them) but never fail a run. `apiward check --show-suppressed` lists them in text output.

## `apiward.lock`

Written the first time a project uses `npm:` packs; commit it. It pins each npm pack's version and a sha256 of its files. If an installed pack changes (an upgrade, or different content at the same version) `apiward check` exits 3 until someone reviews the change and runs `apiward lock`. Local packs (`./standards`) aren't locked: they live in your repository and are reviewed with it.

## Generated files

| File | Commit? | Purpose |
|---|---|---|
| `apiward.lock` | yes | Pinned pack versions and remote content hashes |
| `.apiward/baselines/*.json` | yes | Known existing violations per API |
| `.apiward/cache/` | no | Parse cache (add to `.gitignore`) |
