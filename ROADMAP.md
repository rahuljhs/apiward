# Roadmap

Requirement IDs and decisions (D1–D8) refer to [docs/requirements.md](docs/requirements.md).

## Next

**Real use comes before more features.** Try Apiward with 3–5 teams, for example ones that used Optic, or Spectral with oasdiff, and correct what they run into.

Versions are 0.x until then: a minor release can change defaults. 1.0 follows when the configuration and the results have held up for others.

The phases below are the order of the plan, not versions.

## Phase 0: Design ✅
- [x] Requirements, architecture, ADRs, mockups
- [x] Baseline benchmarks of existing tools
- [x] Landscape review of existing tools ([docs/landscape.md](docs/landscape.md))
- [x] Format-neutral core with format packs ([ADR 0007](docs/adr/0007-format-packs.md))
- [x] Name: Apiward (D1); npm `apiward@0.0.1` placeholder published 2026-12-17; `@apiward` scope owned (npm account `apiward`)
- [x] Open questions resolved (D2–D8)
- [x] No domain needed: permanent URLs via the npm package + jsDelivr, schema in SchemaStore (D9)
- [ ] GitHub name `apiward`: appeal filed to convert the suspended account into an organization (optional; GitHub Pages can stay on the personal account)

## Phase 1: End-to-end on JSON ✅
Prove the architecture end to end on real data before building the remaining parsers:
1. [x] Repo tooling: workspace, `node:test`, zero-dependency CI check, format-neutral-core check, bench harness with the Stripe and GitHub specs, vendored suites
2. [x] JSON parser with positions (JSONTestSuite: 100% of y_/n_; 1.8–2× JSON.parse)
3. [x] Engine skeleton: shared Node tree, host interface, `FormatPack` interface, single-pass typed walker; reserve the `generateExample` / `validateInstance` API shape (NFR-EXT-4)
4. [x] OpenAPI format pack with 6 compliance rules (e.g. path params declared, unique `operationId`, unresolved `$ref`)
5. [x] `apiward check` and `explain`, with text, JSON and SARIF output and exit codes
6. [x] **GitHub spec against the budget (< 3 s, < 1 GB): 159 ms, 268 MB** (bench job in CI)

## Phase 2: Foundations ✅
7. [x] RFC 9535 JSONPath (CTS 753/753); selector compiler moves to Phase 3 with Tier 1 rules
8. [x] JSON Schema validator: 2020-12, OAS 3.0 dialect, draft-04 (official suite: 100% of applicable cases); used by `schema-valid` (FR-SC-1) and `examples-valid` (FR-SC-3)
9. [x] YAML 1.2 parser with positions (yaml-test-suite 402/402), alias-expansion limits, ambiguous-scalar warnings (FR-CP-3)
10. [x] GraphQL spike to validate the `FormatPack` interface (NFR-EXT-3): grew into a working pack (SDL parser, 12 compliance rules, 28 change kinds; GitHub schema in 75 ms). Interface changes from ADR 0009 all done (discriminators, shared concepts, resolveName); interface ready to freeze for v1.0

## Phase 3: The Optic replacement (OpenAPI) ✅
- [x] Project model: config (validated by its own JSON Schema), APIs, entry and file-set resolution, lineage, `init` discovery (FR-IN)
- [x] Full spec compliance for 3.0 + 3.1 with verified citations; OAI test documents; 154-spec real-world corpus (FR-SC)
- [x] Custom rules: Tier 1 YAML + Tier 3 TS, sandboxed; rule tests ✔ · rule packs from local paths and npm (`extends`, pinned in `apiward.lock`) ✔ (FR-RU, D5)
- [x] `apiward:recommended` completeness rules (FR-CP-1): 24 rules, tuned on 29 real specs
- [x] Baselines (FR-BL) and waivers (FR-WV)
- [x] Breaking-change diff with version lineage (FR-BC-1–3, 5); checked against oasdiff's 648 cases · acknowledgements (FR-BC-4) ✔
- [x] CLI: `init`, `check`, `explain`, `baseline`, `rules test`, `diff`; text/JSON/SARIF/Markdown
- [x] npm package build (compiled JS, one package, CI install test) and `schema/config-v1.json` ✔ · generated rule reference ✔ · published to npm as apiward@0.1.0 (2026-12-18) ✔ · SchemaStore registration: SchemaStore/schemastore#6925 merged 2026-12-18 (D9) ✔
- [x] Performance budgets met (NFR-PERF-1/2): GitHub 14.7 MB in 0.38 s / 353 MB; 154-spec corpus in 3.7 s

## Phase 4: Developer loop, CI and the service
- [x] LSP server (`apiward lsp`) + VS Code extension ([docs/editors.md](docs/editors.md)); quick fixes, hover and breaking changes ✔
- [x] `apiward check --fix` for clear mistakes
- [x] Watch mode (`apiward check --watch`)
- [x] `apiward mcp`: `check`, `diff` and `explain` as tools for AI agents ([docs/mcp.md](docs/mcp.md))
- [x] Incremental checks: `apiward check --base`, only the APIs a change affects (the editor does this already)
- [x] GitHub Action ([action/](action/README.md)): rules and breaking changes on PRs, one updating comment, annotations, SARIF upload
- [x] GitLab template, and JUnit reports for other CI systems ([docs/ci.md](docs/ci.md))
- [x] Spectral ruleset import (`apiward import spectral`)
- [x] `apiward serve`: the checks over HTTP, for teams to run themselves ([docs/service.md](docs/service.md))
- [x] Service: a Docker image, `POST /v1/compare` for a backend and what its gateway publishes, and a guide for Kong ([docs/gateways.md](docs/gateways.md))
- [x] `extends: [apiward:kong]`: what Kong can't import or ignores, each rule proven with decK and Kong ([docs/kong.md](docs/kong.md))
- [x] `extends: [apiward:secrets]`: credentials that were left in a description, without showing them ([docs/secrets.md](docs/secrets.md))
- [x] Kong's plugins in decK files next to the description ([docs/kong.md](docs/kong.md#plugins-in-a-file-of-their-own))
- [ ] Kong's plugins in Kubernetes manifests (`KongPlugin`)
- [ ] The same for AWS API Gateway, Apigee and Envoy
- [x] Named rule sets, for an API in the config or a request to the service ([docs/configuration.md](docs/configuration.md#rule-sets))
- [x] Service: optional OAuth 2 with the access tokens of an identity provider ([docs/service.md](docs/service.md#oauth-2))
- [x] Spectral rulesets used as they are, also in the playground ([docs/from-spectral.md](docs/from-spectral.md))
- [x] Service: `POST /v1/rules/test` says which APIs a changed rule would stop ([docs/service.md](docs/service.md#try-changed-rules-first))
- [x] A central service for many teams: `gate: { mandatory: [...] }` lists the rules, and `breaking-changes`, that can fail an API; the rest is only reported. Teams send a description and the API's name, and keep no files ([docs/service.md](docs/service.md#decide-what-is-mandatory))
- [x] New-user test: run `init`, `check` and `diff` on the real history of about 10 open-source projects that publish an API description (locally, nothing is posted to them), and fix what is confusing, noisy or wrong

## Phase 5: Reviewers and the web
- [x] Static web playground on GitHub Pages: drop a folder, paste or open by URL; config, custom rules, waivers, baselines, share links, SARIF; browser-tested in CI (D2) ✔
- [x] Playground: compare an old and a new version, and Fix buttons
- [ ] Grow the playground into the web reviewer app (review flow)
- [x] Waivers with an owner and an expiry date
- [ ] Approval of waivers
- [x] OpenAPI 3.2
- [x] Swagger 2.0: its own rules, breaking changes, also between 2.0 and 3.x
- [x] `apiward upgrade`: 2.0 → 3.0 → 3.1 → 3.2
- [ ] Cross-API and lifecycle rules

## Phase 6: More API formats
- [ ] AsyncAPI 2.x/3.x pack (reuses JSON/YAML + JSON Schema)
- [x] GraphQL SDL pack, schema only (D6)
- [ ] GraphQL subgraphs as separate APIs (D7)
- [ ] Cross-format rules on shared concepts; mixed-format projects

## Phase 7: Contract-aware mocking (ADR 0008)
- [x] `@apiward/mock`: `apiward mock` for OpenAPI, examples first then seeded generation (FR-MOCK-1–3; [docs/mock.md](docs/mock.md))
- [x] Request and response validation, `422` problem+json, security schemes (FR-MOCK-4/5/7)
- [x] Multiple API versions, `Deprecation`/`Sunset` headers, reload on change (FR-MOCK-6/8)
- [x] Mocks in the playground, for requests made on its page
- [x] Documentation in three panels with a mock to try each operation, in the playground and [for other pages](docs/embed.md) ([ADR 0010](docs/adr/0010-documentation-view.md))
- [ ] Problems, fixes and breaking changes inside the documentation
- [ ] Documentation for GraphQL
- [x] A mock service that takes descriptions over HTTP: `apiward mock --uploads` (FR-MOCK-15)
- [ ] Validation proxy mode with JSON/SARIF report (FR-MOCK-9)

## Later
- [ ] Tier 2 inline expressions, designed from real rules (D3)
- [ ] Remote rule packs from git refs (D5)
- [ ] Native SwiftUI Mac app over JSON-RPC, if there is demand (D2)
- [ ] Drift check for code-generated specs
- [ ] Health score trends and compliance reports
- [ ] Cross-format consistency rules (D8)
- [ ] Arazzo pack; protobuf pack
- [ ] Mocking extras: latency/failure injection, mocks in the browser that other pages can call, GraphQL/AsyncAPI mocks, stateful mocks (FR-MOCK-11–14)
