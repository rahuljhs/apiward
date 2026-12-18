# Vendored data

The files under `vendor/` are **test data, not code**. They are never shipped or imported at runtime (ADR 0002). Each source is pinned to a commit and keeps its upstream license.

| Directory | Source | Commit | License | Copied on | What was copied |
|---|---|---|---|---|---|
| `JSONTestSuite/` | https://github.com/nst/JSONTestSuite | `1ef36fa01286573e846ac449e8683f8833c5b26a` | MIT (`JSONTestSuite/LICENSE`) | 2026-12-17 | `test_parsing/*.json` (318 files: 95 `y_`, 188 `n_`, 35 `i_`) and `LICENSE` |
| `jsonpath-compliance-test-suite/` | https://github.com/jsonpath-standard/jsonpath-compliance-test-suite | `9c3681e0822c4ac3c806c5c9b07c3737bc7d82be` | BSD-2-Clause (`LICENSE`, `NOTICE`) | 2026-12-17 | `cts.json` (753 cases), `LICENSE`, `NOTICE` |
| `JSON-Schema-Test-Suite/` | https://github.com/json-schema-org/JSON-Schema-Test-Suite | `b529d5fbf5e200f4723c3a7f895ca1e8aeb07572` | MIT (`LICENSE`) | 2026-12-17 | `validation/tests/*.json` (required tests only) → `tests/` |
| `oai-schemas/` | https://github.com/OAI/spec.openapis.org | `20c5433b4dbc51e5052207ab9b88565bfa96d81c` | Apache-2.0 (`LICENSE`) | 2026-12-17 | OAS 3.0 schema (2024-10-18), OAS 3.1 schema (2026-11-05), dialect and meta (2024-11-10), OAS 3.2 schema (2026-11-12), dialect and meta (2026-02-26); see `oai-schemas/SOURCE.md` |
| `oai-tests/` | https://github.com/OAI/OpenAPI-Specification (`tests/`) | `6bb6201217169d9d685533bb8878329f2a4fc930` (3.2), `642ee90575f60233302ad3e82f9de83e02996532` (3.1), `f3c113a0ab6190e36198bd78168e811da2346d21` (3.0) | Apache-2.0 (`LICENSE`) | 2026-12-17 | Schema pass/fail documents (see its `SOURCE.md`) |
| `openapi-corpus/` | APIs.guru openapi-directory and 7 API repositories (see its `SOURCE.md`) | pinned per source | per source | 2026-12-17 | `manifest.json` only (154 specs by URL + sha256); files fetched into the gitignored `specs/` |
| `openapi-history/` | 11 public API repositories (OpenAI, Discord, Box, Twilio, Immich, Plaid, Qdrant, Adyen, Kubernetes, GitHub GraphQL, Saleor) | pinned per revision in `manifest.json` | per source | 2026-12-18 | `manifest.json` and `expected.json` (counts) only; revisions fetched into the gitignored `specs/` |
| `yaml-test-suite/` | https://github.com/yaml/yaml-test-suite (branch `data`) | `6ad3d2c62885d82fc349026c136ef560838fdf3d` | MIT (`LICENSE`) | 2026-12-17 | `tests/` (402 cases: in.yaml, in.json, error, === name) |
| `graphql-js-kitchen-sink/` | https://github.com/graphql/graphql-js (tag `v16.15.0`) | `2b4f68feaed36fd3b221764a467c6fa78a0c9797` | MIT (`LICENSE`) | 2026-12-17 | `kitchenSinkSDL` as a `.graphql` file (parser test) |
| `graphql-swapi/` | https://github.com/graphql/swapi-graphql | `a3bdd9417584833daa9238c6397bb33ded1428dc` | MIT (`LICENSE`, from `LICENSE-examples`) | 2026-12-17 | Star Wars API schema (valid-schema test) |
| `rulesets-adidas/` | https://github.com/adidas/api-guidelines | `222b294d13872d55befbf61b3ee60998fcb9e57b` | MIT (`LICENSE`) | 2026-12-17 | Spectral ruleset (custom-rule expressiveness test) |
| `rulesets-azure/` | https://github.com/Azure/azure-api-style-guide | `66454975aaef74abe6ce9ddab5cc7b5d45259849` | MIT (`LICENSE`) | 2026-12-17 | Spectral ruleset (custom-rule expressiveness test) |
| `rulesets-digitalocean/` | https://github.com/digitalocean/openapi | `d4b5cb62a031a84c4356854ced9d37d566a66759` | Apache-2.0 (`LICENSE`) | 2026-12-17 | Spectral ruleset (custom-rule expressiveness test) |
| `oasdiff-cases/` | https://github.com/oasdiff/oasdiff (`data/cases`) | `79853f8a03da6e3ee3d3928817c861f75fa66608` | Apache-2.0 (`LICENSE`) | 2026-12-17 | `data/cases/` (648 base/revision cases) |

## Updating

Download the new commit's tarball, replace the copied files, update the commit and date above, and run `npm test`.
