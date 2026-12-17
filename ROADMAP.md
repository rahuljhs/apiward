# Roadmap

Requirement IDs refer to [docs/requirements.md](docs/requirements.md).

## Phase 0: Design (current)
- [x] Requirements, architecture, ADRs, mockups
- [x] Baseline benchmarks of existing tools
- [x] Landscape review of existing tools ([docs/landscape.md](docs/landscape.md))
- [x] Format-neutral core with format packs ([ADR 0007](docs/adr/0007-format-packs.md))
- [ ] Name availability check (npm, GitHub org, domain)
- [ ] Resolve open questions Q2–Q8

## Phase 1: Foundations (zero-dependency infrastructure)
Built in this order so JSON specs work early:
1. [ ] Repo tooling: workspace, `node:test`, zero-deps CI check, bench harness, vendored suites
2. [ ] JSON parser with positions (JSONTestSuite)
3. [ ] RFC 9535 JSONPath + selector compiler (JSONPath CTS)
4. [ ] JSON Schema validator: 2020-12, OAS 3.0 dialect, draft-04 (JSON-Schema-Test-Suite)
5. [ ] YAML 1.2 parser with positions (yaml-test-suite), alias-expansion limits

## Phase 2: MVP, v1.0 (OpenAPI)
- [ ] Format-neutral core + `FormatPack` interface; OpenAPI as the first pack (FR-FMT-1/2)
- [ ] GraphQL spike (types + change catalog only) to validate the interface before freezing it (NFR-EXT-3)
- [ ] Project model: config, APIs, entry resolution, shared fragments, `init` (FR-IN)
- [ ] Spec compliance 3.0 + 3.1 with citations, conformance corpus (FR-SC)
- [ ] Single-pass rule engine; Tier 1 + Tier 3 rules; rule tests (FR-RU)
- [ ] `specward:recommended` completeness rules (FR-CP-1)
- [ ] Baselines (FR-BL)
- [ ] Breaking-change diff with lineage (FR-BC-1–3)
- [ ] CLI: `init`, `check`, `explain`, `baseline`, `rules test`, `diff`; text/JSON/SARIF; exit codes
- [ ] Performance budgets met in CI (NFR-PERF-1/2)

## Phase 3: v1.1, developer loop and CI polish
- [ ] LSP server + VS Code extension
- [ ] Watch mode, incremental checks
- [ ] Markdown PR comment, JUnit, GitHub Action, GitLab template, Docker image
- [ ] Spectral ruleset import
- [ ] Tier 2 expressions

## Phase 4: v1.2, reviewers and the web
- [ ] Waivers with expiry and approval
- [ ] Static web playground
- [ ] OpenAPI 3.2 and Swagger 2.0
- [ ] Cross-API and lifecycle rules

## Phase 5: v1.3, more API formats
- [ ] AsyncAPI 2.x/3.x pack (reuses JSON/YAML + JSON Schema)
- [ ] GraphQL SDL pack: own parser, compliance, breaking/dangerous/safe catalog
- [ ] Cross-format rules on shared concepts; mixed-format projects

## Later
- [ ] Desktop reviewer app (SwiftUI or Tauri, see Q2)
- [ ] Drift check for code-generated specs
- [ ] Health score trends and compliance reports
- [ ] Arazzo pack (workflows checked against OpenAPI APIs)
- [ ] Protobuf pack
- [ ] GraphQL operations and federation (Q6, Q7)
