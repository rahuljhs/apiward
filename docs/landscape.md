# Landscape: existing tools and where Apiward fits

Status: researched 2026-12-17. Tool capabilities change quickly, so re-check before quoting this externally. Vendor claims are marked as such.

---

## 1. Summary

Every individual feature Apiward plans exists *somewhere*. **No open-source tool combines them in one engine with one config.** The tool that came closest, Optic (linting and breaking changes together, with rules that apply only to new surface area), was **archived in January 2026** with no announced successor.

In 2026 the API-governance community is saying this out loud. Kin Lane's July 2026 post is titled *"There is no platform for API governance"*. It lists the gaps Spectral leaves at scale: no shared rulesets across repos, no health over time, no drift detection, pass/fail only so "everything is a warning and the real issue drowns", and review that is "hostile to the non-engineers".

For protobuf, **buf** already shows what an integrated tool looks like: lint and breaking-change detection with one config, run from the CLI, editor and CI. **Apiward aims to be that integrated tool for OpenAPI first, and then for other API formats** (ADR 0007).

## 2. OpenAPI tools

| Tool | Lang / license | Strengths | Gaps relative to Apiward |
|---|---|---|---|
| **vacuum** (pb33f) | Go · MIT | Spectral-compatible; OpenAPI 3.0/3.1/3.2, AsyncAPI 3, Arazzo; language server; `--fix`; custom functions in Go or JS; offline HTML report; dashboard; 12 output formats incl. SARIF, JUnit; online demo | No API/version-lineage model; no baseline found; 2.3 GB peak on GitHub's spec in [our benchmark](benchmarks/2026-12-baseline.md) |
| **Speakeasy `openapi` linter** | Go · open-sourced Feb 2026 | 64 rules (style, semantic, OWASP, schema); custom rules in TypeScript (esbuild + goja); `--fix`, `--dry-run`, `list-rules`; single binary. *Vendor benchmark:* 1.67 s / 376 MB on Plaid's 81k-line spec vs Spectral 30 s | No JSONPath selectors, no watch mode; SARIF/JUnit "on the roadmap"; no breaking changes |
| **Redocly CLI** | TS | Fastest in our benchmark (2.2 s on GitHub's spec); `apis:` config for multiple APIs; configurable rules without code; ignore-file generation (a simple baseline) | Focused on docs; no breaking-change detection; no expiry or owner on ignores |
| **Spectral** | TS · Apache-2.0 | The de-facto ruleset format; large ecosystem of rulesets | 21 s / 2.8 GB on GitHub's spec; described as stalled or "largely dormant" in 2026 (one source is a competitor) |
| **oasdiff** | Go | Mature breaking-change detection (100+ checks, ERR/WARN/INFO), changelog, GitHub Action, many output formats | Diff only; no linting or custom rules; a second tool to run and configure |
| **Optic** | TS | Lint plus breaking changes in one tool; rules on added/changed surface only | **Archived 2026-01-12**; Optic Labs is now part of Atlassian |
| **API Commons** (Kin Lane) | Apache-2.0 | About 15 small, forkable tools: browser validator, **Governance Baseline**, **Waivers** (scope, reason, owner, expiry), scorecards, coverage, governance graph, MCP server | Separate tools built on Spectral, so they inherit its speed; not one engine or config |
| **IBM openapi-validator**, **Azure LintDiff** | — | Company-specific Spectral-based rulesets; LintDiff compares against the previous version | Built for one company's conventions |
| Postman, SwaggerHub, 42Crunch, Zuplo | Commercial | Governance, security audit, platform integration | Tied to the vendor's platform; specs leave your machine |

## 3. Other API formats

| Format | Main tools | What they cover | Notes for Apiward |
|---|---|---|---|
| **GraphQL** | **graphql-inspector** (The Guild / Hive): diff with breaking / dangerous / non-breaking, CLI, GitHub Action. **graphql-eslint**: schema and operation linting with custom rules; powers Hive's Schema Policy. **graphql-schema-linter**: standalone linter. Apollo GraphOS: commercial schema checks | Strong, but linting and breaking changes are **separate tools** with separate configs; breaking-change detection can't express custom or domain-specific semantics (open Hive issue) | Same gap as OpenAPI: no single engine combining lint, breaking changes, baseline and waivers |
| **Protobuf / gRPC** | **buf**: 40+ lint rules, 50+ breaking-change rules, `buf breaking --against '.git#branch=main'`, editor + CI + registry; stable v1.x | **Already integrated**, the model to learn from | Low priority. If added, it would serve cross-format rules and reviews, not compete with buf on its own |
| **AsyncAPI** | AsyncAPI CLI `validate`; Spectral's AsyncAPI ruleset; vacuum (AsyncAPI 3) | Validation and linting | Closest to OpenAPI (JSON/YAML, JSON Schema), so the cheapest format to add |
| **Arazzo** | vacuum; Spectral rulesets | Validation and linting of workflows | Workflows reference OpenAPI operations: cross-document rules |
| **JSON Schema** | Many validators | Validation | Apiward already needs a JSON Schema validator internally |

## 4. Feature matrix

✅ yes · ◐ partial or separate tool · ❌ no · ? not verified

| Capability | Apiward (planned) | vacuum | Speakeasy | Redocly | Spectral | oasdiff | Optic | API Commons |
|---|---|---|---|---|---|---|---|---|
| Spec compliance | ✅ locked, cited | ✅ | ✅ | ✅ | ✅ | ❌ | ✅ | ✅ |
| Custom rules (declarative) | ✅ | ✅ | ? | ✅ | ✅ | ❌ | ✅ | ✅ |
| Custom rules (code) | ✅ JS/TS, sandboxed | ✅ Go/JS | ✅ TS | ✅ JS | ✅ JS | ❌ | ✅ | ✅ via Spectral |
| Auto-fix | ✅ | ✅ | ✅ | ◐ | ❌ | ❌ | ❌ | ? |
| Editor / LSP | ✅ | ✅ | ? | ✅ | ✅ | ❌ | ❌ | ❌ |
| Breaking changes | ✅ | ? | ❌ | ❌ | ❌ | ✅ | ✅ | ❌ |
| Breaking policy by API version (lineage) | ✅ | ❌ | ❌ | ❌ | ❌ | ❌ | ❌ | ❌ |
| Multiple APIs per repo as first-class | ✅ | ❌ | ❌ | ✅ | ❌ | ❌ | ◐ | ❌ |
| Baseline (fail on new only) | ✅ | ? | ❌ | ◐ ignore file | ❌ | n/a | ✅ | ◐ separate tool |
| Waivers with owner and expiry | ✅ | ❌ | ❌ | ❌ | ❌ | ❌ | ❌ | ◐ separate tool |
| "Why it matters" on every issue | ✅ | ◐ | ✅ | ◐ | ❌ | ◐ | ◐ | ◐ |
| Runs fully in the browser | ✅ same engine | ◐ demo | ❌ | ◐ | ◐ | ❌ | ❌ | ✅ |
| Large-spec performance target | ✅ < 3 s, < 1 GB | ◐ fast, memory-heavy | ✅ (vendor claim) | ✅ | ❌ | ? | ? | ❌ (Spectral) |
| Runtime dependencies | **0** | Go modules | Go modules + goja | npm tree | npm tree | Go modules | npm tree | npm tree |
| Other formats | ✅ via format packs | AsyncAPI, Arazzo | ❌ | AsyncAPI, Arazzo | AsyncAPI | ❌ | ❌ | AsyncAPI, Arazzo |
| Maintained | — | ✅ | ✅ | ✅ | ◐ | ✅ | ❌ archived | ✅ new |

## 5. Positioning

1. **The Optic replacement.** Lint and breaking changes in one engine, with rules that can apply to changed surface only. Teams with Optic in CI are looking for a successor now.
2. **Breaking-change policy that knows API versions.** `supersedes`, deprecate-before-remove, sunset dates. Not found in any tool surveyed.
3. **Messages for reviewers.** Spec citations, "why it matters", baselines and waivers as first-class parts of review.
4. **One engine everywhere.** Same results in CLI, CI, editor and browser, with zero dependencies and specs that never leave the machine.
5. **One governance model across API formats.** The same rules, baselines, waivers and reports for OpenAPI, GraphQL and AsyncAPI, while the single-format tools stay separate.

### Mocking (not yet researched in depth)

Mock servers that work from OpenAPI include Prism, Microcks, WireMock, Mockoon and Postman mock servers. Apiward's mock (ADR 0008) is not meant to compete on breadth. Its angle is that it uses **the same engine and config as the linter**, rejects contract-breaking requests with rule-level explanations, respects API version lineage, and offers a **validation proxy** that checks real traffic against the contract. Research these tools properly before mocking work starts (Phase 7).

## 6. What we should learn from them

| From | Lesson |
|---|---|
| buf | One config for lint and breaking changes; `--against` with a git ref; a stability promise (no breaking CLI changes in v1.x) |
| Spectral | Its ruleset format is the lingua franca, so importing it is how users migrate |
| vacuum | Offline single-file HTML reports; many output formats; the language server is expected, not optional |
| oasdiff | A breaking-change catalog with clear severities and stable check IDs |
| graphql-inspector | Three-level classification (breaking / dangerous / safe) maps well to our breaking / risky / safe |
| API Commons | Waivers need scope, reason, owner and expiry; coverage ("what fraction of the spec do rules inspect") is a useful metric |
| Optic | Rules on changed surface only make adoption painless; a lack of a sustainability plan kills good tools |

## Sources

- vacuum: [GitHub](https://www.github.com/daveshanley/vacuum) · [docs](https://quobix.com/vacuum/)
- [Speakeasy: Why we built our own OpenAPI linter (2026-02-09)](https://www.speakeasy.com/blog/why-we-built-our-own-openapi-linter)
- [Optic repository (archived)](https://github.com/opticdev/optic) · [Optic is dead: 2026 migration guide](https://dev.to/deepaksatyam/optic-is-dead-a-2026-migration-guide-for-openapi-breaking-changes-4go2) · [Optic: Beyond API linting](https://useoptic.com/blog/beyond-api-linting)
- [oasdiff](https://www.github.com/Tufin/oasdiff) · [Nordic APIs: Using oasdiff](https://nordicapis.com/using-oasdiff-to-detect-breaking-changes-in-apis/)
- [There is no platform for API governance (2026-07-20)](https://raw.githubusercontent.com/api-evangelist/posts/main/_posts/2026-07-20-there-is-no-platform-for-api-governance.md) · [The open API governance toolchain (2026-07-14)](https://raw.githubusercontent.com/api-evangelist/posts/main/_posts/2026-07-14-the-open-api-governance-toolchain.md)
- [Spectral](https://github.com/stoplightio/spectral) · [IBM openapi-validator](https://github.com/ibm/openapi-validator) · [Azure openapi-validator](https://github.com/Azure/azure-openapi-validator)
- GraphQL: [GraphQL Inspector](https://the-guild.dev/graphql/inspector) · [Inspector diff docs](https://the-guild.dev/graphql/inspector/docs/essentials/diff) · [Hive issue #6649](https://github.com/graphql-hive/console/issues/6649) · [Hive Schema Policy](https://the-guild.dev/blog/hive-introducing-schema-policy) · [graphql-schema-linter](https://npmjs.com/package/graphql-schema-linter) · [graphql.org: governance tooling](https://graphql.org/learn/governance-tooling)
- Protobuf: [Buf CLI](https://buf.build/cli) · [Buf breaking changes](https://buf.build/docs/breaking/)
- Our measurements: [benchmarks/2026-12-baseline.md](benchmarks/2026-12-baseline.md)
