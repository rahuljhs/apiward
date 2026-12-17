# Specward requirements

Status: **Draft v0.1** · Last updated: 2026-12-17

Requirement IDs are stable and can be cited in issues, ADRs and tests. Priority: **M** = MVP (v1.0), **S** = should (v1.x), **L** = later.

---

## 1. Problem

API teams write OpenAPI contracts by hand (spec-first) or generate them from code. Existing tools can lint these contracts, but they:

- report *that* something is wrong, not *what is missing* or *why it matters*;
- treat files instead of APIs, so specs split across files give false errors;
- make adoption on legacy APIs painful (hundreds of existing violations, no ratchet);
- give different results locally and in CI;
- are slow or memory-hungry on large specs (Spectral: 21 s and 2.8 GB on GitHub's spec, see [benchmarks](benchmarks/2026-12-baseline.md));
- pull in large dependency trees;
- cover one format each: teams with OpenAPI *and* GraphQL (or AsyncAPI) run separate linters and diff tools, with separate configs, rules and reports.

See [landscape.md](landscape.md) for the tool-by-tool comparison.

## 2. Users

| Persona | Goal | Main surfaces |
|---|---|---|
| **API developer** | Write a correct, complete contract quickly; get feedback while typing | Editor (LSP), CLI watch mode, pre-commit |
| **API reviewer** | Judge a contract change: is it compliant, does it break consumers, are waivers justified? | PR comment, desktop/web review app |
| **Platform / governance owner** | Define org-wide API standards once and enforce them everywhere | Rule packs, CI, compliance reports |
| **Rule author** (often the platform owner) | Write, test and publish custom rules | YAML/TS rules, `specward rules test`, playground |

Out of scope as users: API *consumers* (they use docs portals, not validators).

## 3. Guiding principles

1. **Spec first, strictly.** Compliance means compliance; it cannot be switched off silently.
2. **Explain, don't just flag.** Every issue answers *what*, *where*, *why it matters* and *how to fix*.
3. **Same result everywhere.** Editor, CLI, CI, app and browser run the same engine with the same config.
4. **Adoptable on day one.** Legacy APIs can adopt without fixing everything first.
5. **Fast and small.** Performance and memory budgets are requirements, not wishes.
6. **No runtime dependencies.** We own our supply chain.
7. **OpenAPI first, not OpenAPI only.** The core is format-neutral; formats plug in (ADR 0007).

---

## 4. Functional requirements

### 4.1 Inputs and project model

| ID | Requirement | Pri |
|---|---|---|
| FR-IN-1 | Read specs in JSON and YAML 1.2. | M |
| FR-IN-2 | Support OpenAPI 3.0.x and 3.1.x. | M |
| FR-IN-3 | Support Swagger 2.0. | S |
| FR-IN-4 | Support OpenAPI 3.2. | S |
| FR-IN-5 | Detect the spec version automatically from the document. | M |
| FR-IN-6 | Treat an **API** (an entry file plus every file reached through `$ref`) as the unit of validation. | M |
| FR-IN-7 | Declare several APIs in one repo (e.g. `orders-v1`, `orders-v2`) with an entry file each. | M |
| FR-IN-8 | Declare shared fragment files that are never validated standalone, only in the context of APIs that use them. | M |
| FR-IN-9 | Resolve local, relative-file and (opt-in) remote `$ref`s, including circular references. | M |
| FR-IN-10 | `specward init` discovers root specs (documents with an `openapi`/`swagger` key that no other spec references) and writes a starter config. | M |
| FR-IN-11 | Declare version lineage between APIs (`supersedes`) and lifecycle status (`active`, `deprecated`, `retired`). | M |
| FR-IN-12 | Validate code-generated specs exactly like hand-written ones. | M |

### 4.2 Spec compliance (built-in, locked)

| ID | Requirement | Pri |
|---|---|---|
| FR-SC-1 | Validate structure against the official OpenAPI meta-schemas for each supported version. | M |
| FR-SC-2 | Validate the spec-text requirements that the meta-schemas cannot express (e.g. path template params declared, unique `operationId`, security schemes defined, `$ref` sibling rules per version, response codes valid). | M |
| FR-SC-3 | Validate `example`/`examples`/`default` values against their schemas, using the correct dialect per version (3.0 subset; JSON Schema 2020-12 for 3.1). | M |
| FR-SC-4 | Every compliance rule cites the spec section it enforces, e.g. `oas3.1 §4.8.9`, with a link. | M |
| FR-SC-5 | Compliance rules cannot be disabled; they can only be waived individually (FR-WV). | M |
| FR-SC-6 | Maintain a public conformance corpus: at least one valid and one invalid spec per compliance rule. | M |

### 4.3 Completeness ("what is missing")

| ID | Requirement | Pri |
|---|---|---|
| FR-CP-1 | Built-in `specward:recommended` ruleset flags missing descriptions, error responses (4xx/5xx), examples, servers, security, tags, and request/response schemas. | M |
| FR-CP-2 | Compute a health score per API (0–100) and a completeness checklist. | S |

### 4.4 Custom rules

See [rules.md](rules.md) for the full model.

| ID | Requirement | Pri |
|---|---|---|
| FR-RU-1 | **Tier 1:** declarative YAML rules (`given` JSONPath, `then` built-in function). | M |
| FR-RU-2 | **Tier 2:** inline expressions (`when` / `assert`). | S |
| FR-RU-3 | **Tier 3:** rule functions in JavaScript or TypeScript with a typed helper API. | M |
| FR-RU-4 | Rules run sandboxed: no file system or network access beyond what the host grants. | M |
| FR-RU-5 | Severity can differ per context (e.g. `dev: warn`, `ci: error`). | M |
| FR-RU-6 | Rules can carry fixtures; `specward rules test` runs them. | M |
| FR-RU-7 | Rules carry docs, good/bad examples and an optional quick fix. | M |
| FR-RU-8 | Rule packs are distributed as npm packages or git refs, version-pinned in config. | M |
| FR-RU-9 | Rule layering: spec compliance → `extends` packs → project config → per-API overrides → waivers. Lower layers may add or tighten rules, never remove compliance rules. | M |
| FR-RU-10 | Cross-API rules (e.g. shared schema must be identical across APIs, no duplicate paths across APIs). | S |
| FR-RU-11 | Lifecycle rules across versions (e.g. an operation removed in v2 must be `deprecated` in v1; deprecated APIs need a sunset date). | S |
| FR-RU-12 | Import Spectral rulesets (`.spectral.yaml`, including JS custom functions where possible). | S |
| FR-RU-13 | Rule IDs are stable across releases; renames ship with aliases. | M |
| FR-RU-14 | Rule categories: `compliance`, `security`, `design`, `naming`, `docs`, `governance`, `lifecycle`. | M |

### 4.5 Baselines and waivers

| ID | Requirement | Pri |
|---|---|---|
| FR-BL-1 | `specward baseline` records the current violations per API to a committed file. | M |
| FR-BL-2 | With a baseline, only new violations fail; fixed violations are reported as progress and can be pruned automatically. | M |
| FR-BL-3 | Baseline entries match on rule ID plus a stable location fingerprint (JSON pointer, not line numbers), so unrelated edits don't invalidate them. | M |
| FR-WV-1 | Waive an individual issue with reason, owner and optional expiry, inline (`x-specward-waive`) or in a waivers file. | S |
| FR-WV-2 | Expired waivers turn back into violations and are reported as expired. | S |
| FR-WV-3 | Reports list all active waivers. | S |

### 4.6 Breaking-change detection

| ID | Requirement | Pri |
|---|---|---|
| FR-BC-1 | Compare an API between two revisions (`--base <git-ref>` or two files) as a semantic diff, not a text diff. | M |
| FR-BC-2 | Classify each change as `breaking`, `risky` or `safe`, separately for requests and responses (e.g. adding a required request param is breaking; adding a response field is safe). | M |
| FR-BC-3 | Breaking changes within the same API version fail CI; between an API and its successor (`supersedes`) they are reported but allowed. | M |
| FR-BC-4 | Intentional breaks can be acknowledged (waiver with reason). | S |
| FR-BC-5 | Generate a human-readable changelog from the diff. | S |
| FR-BC-6 | **Drift check:** compare a committed spec with a code-generated one. | L |

### 4.7 Reporting and output

| ID | Requirement | Pri |
|---|---|---|
| FR-OUT-1 | Each issue includes: rule ID, severity, category, message, file, line/column, JSON pointer, *why it matters*, doc link, and a fix if available. | M |
| FR-OUT-2 | Issues inside split files point to the original file and line, not a bundled copy. | M |
| FR-OUT-3 | Output formats: human text, JSON, SARIF 2.1.0. | M |
| FR-OUT-4 | Output formats: JUnit XML, Markdown (PR comment). | S |
| FR-OUT-5 | Exit codes: `0` ok, `1` rule violations, `2` breaking changes, `3` tool or config error. | M |
| FR-OUT-6 | `specward explain <rule-id>` prints the rule's rationale, examples and fix. | M |

### 4.8 Surfaces

| ID | Requirement | Pri |
|---|---|---|
| FR-SF-1 | **CLI:** `init`, `check`, `explain`, `baseline`, `rules test`, `diff`. | M |
| FR-SF-2 | **CLI watch mode:** re-validate on save, incrementally. | S |
| FR-SF-3 | **CI:** diff-aware mode (`--base`) reports only issues in changed APIs and new violations. | M |
| FR-SF-4 | **CI:** a GitHub Action and a GitLab CI template; a Docker image. | S |
| FR-SF-5 | **LSP server:** diagnostics, hover explanations, quick fixes, go-to-definition for `$ref`. | S |
| FR-SF-6 | **VS Code extension** using the LSP server. | S |
| FR-SF-7 | **Desktop/web reviewer app:** validate view, review (diff) view, ruleset browser, waiver approval. | L |
| FR-SF-8 | **Static web playground:** runs entirely in the browser; drop a folder; try custom rules; shareable reproduction links. | S |
| FR-SF-9 | Pre-commit hook integration. | S |
| FR-SF-10 | Impact analysis: when a shared fragment changes, report which APIs are affected. | S |

### 4.9 API formats (format packs)

See [ADR 0007](adr/0007-format-packs.md).

| ID | Requirement | Pri |
|---|---|---|
| FR-FMT-1 | All format-specific behaviour (parsing, references, API assembly, semantic types, compliance rules, change catalog, source edits) lives behind the `FormatPack` interface. | M |
| FR-FMT-2 | OpenAPI is delivered as a format pack using only the public interface. | M |
| FR-FMT-3 | Each API in config has a format, given explicitly (`format:`) or auto-detected. | M |
| FR-FMT-4 | Rules can target shared concepts (`Operation`, `Type`, `Field`, `Argument`, `EnumValue`, `Deprecation`, `Description`) and run on every format that maps them. | S |
| FR-FMT-5 | Rules declare the formats they apply to (`formats: [openapi]`); rules without a declaration apply only to formats that support their selectors. | M |
| FR-FMT-6 | One project can mix formats; reports, baselines, waivers and exit codes cover all of them together. | S |
| FR-FMT-7 | Breaking-change classification uses a shared input/output direction model; each pack supplies its change catalog. | M |
| FR-FMT-8 | **AsyncAPI** 2.x/3.x pack. | S |
| FR-FMT-9 | **GraphQL** SDL pack: schemas split across files, `extend type`, directives, descriptions; compliance with the GraphQL spec's type-system validation; breaking/dangerous/safe change catalog. | S |
| FR-FMT-10 | **Arazzo** pack, with rules that check workflow steps against the referenced OpenAPI APIs. | L |
| FR-FMT-11 | **Protobuf** pack. | L |
| FR-FMT-12 | Third-party format packs can be installed explicitly; rule packs can never install them. | L |

---

## 5. Non-functional requirements

| ID | Requirement | Pri |
|---|---|---|
| NFR-PERF-1 | Cold `check` of the GitHub REST spec (14 MB, ~380k lines, JSON) with `specward:recommended`: **< 3 s** on a 2024-class laptop. | M |
| NFR-PERF-2 | Same run: **peak memory < 1 GB**. | M |
| NFR-PERF-3 | Incremental re-check after editing one file of a split spec: **< 300 ms** p95. | S |
| NFR-PERF-4 | Benchmarks (Stripe and GitHub specs, JSON and YAML) run in CI; a regression of more than 10% fails the build. | M |
| NFR-DEP-1 | **Zero runtime dependencies** in the shipped engine and CLI. CI enforces an empty `dependencies` field. | M |
| NFR-DEP-2 | Dev dependencies limited to the TypeScript compiler. | M |
| NFR-DEP-3 | Official test suites (yaml-test-suite, JSON-Schema-Test-Suite, JSONPath CTS, JSONTestSuite) and OAI meta-schemas are vendored as data, with their licenses. | M |
| NFR-PORT-1 | The engine core uses no runtime-specific APIs (no `node:*`); all I/O goes through a host interface. | M |
| NFR-PORT-2 | Runs on Node (current LTS), Bun and Deno, and in modern browsers (Web Worker). | M |
| NFR-PORT-3 | Ships as a single self-contained binary for macOS (arm64/x64), Linux (arm64/x64) and Windows (x64). | S |
| NFR-PORT-4 | Browser bundle of the engine < 2 MB uncompressed. | S |
| NFR-DET-1 | Results are deterministic: same inputs, config and versions give byte-identical JSON output. | M |
| NFR-DET-2 | No network access unless remote `$ref`s or remote rule packs are explicitly allowed; remote content is cached and pinned by hash. | M |
| NFR-SEC-1 | Custom rules run with no file system, network or process access (Node permission model / Deno permissions / Web Worker). | M |
| NFR-SEC-2 | The YAML parser rejects billion-laughs style alias expansion beyond configurable limits. | M |
| NFR-CORR-1 | Parsers and validators pass 100% of the applicable official test suites (documented exclusions only). | M |
| NFR-PRIV-1 | The playground and desktop app never upload specs; all processing is local. | M |
| NFR-UX-1 | Every error message is actionable and written in plain language; parse errors include a code frame. | M |
| NFR-EXT-1 | The engine core contains no format-specific code; CI fails if `packages/engine` imports from a format pack. | M |
| NFR-EXT-2 | Format packs follow the same zero-dependency, runtime-neutral and performance rules as the engine. | M |
| NFR-EXT-3 | Before the format-pack interface is frozen at v1.0, a GraphQL spike (types and change catalog) validates it. | M |
| NFR-OSS-1 | License Apache-2.0; public roadmap; contribution guide; rule docs generated from rule metadata. | M |

---

## 6. MVP (v1.0) scope

**In:** FR-IN-1/2/5–12 · FR-SC-1–6 · FR-CP-1 · FR-RU-1/3–9/13/14 · FR-BL-1–3 · FR-BC-1–3 · FR-OUT-1–3/5/6 · FR-SF-1/3 · FR-FMT-1/2/3/5/7 · all **M** NFRs.

v1.0 ships the OpenAPI format only, on a format-neutral core.

**Out (next):** LSP/VS Code, PR comment, GitHub Action, Spectral import, waivers, playground, AsyncAPI and GraphQL packs (v1.1–v1.3); desktop app, drift check, Arazzo, protobuf (later). See [ROADMAP.md](../ROADMAP.md).

## 7. Open questions

| # | Question | Notes |
|---|---|---|
| Q1 | Final project name and npm/GitHub availability of `specward` | Check before first publish |
| Q2 | Desktop app: SwiftUI (native macOS, no third-party deps) vs Tauri (cross-platform) | Decide before v1.2; the engine interface supports both |
| Q3 | Inline expression language for Tier 2: JS expression subset or our own mini-language? | Must stay sandboxable in the browser |
| Q4 | Support YAML 1.1 quirks (e.g. `yes`/`no` booleans) as warnings? | Specs written for older tools may rely on them |
| Q5 | Is remote rule-pack fetching in scope for v1, or only local paths and npm? | Affects NFR-DET-2 |
| Q6 | GraphQL: lint only the schema, or also client operations (`.graphql` queries) against it? | Operations need a second document kind in the GraphQL pack |
| Q7 | GraphQL federation (subgraphs composed into a supergraph): in scope for the GraphQL pack? | Composition rules are a large area; Apollo and Hive cover it commercially |
| Q8 | Cross-format consistency rules (e.g. REST `Order` schema matches GraphQL `Order` type)? | Needs an explicit mapping between APIs in config |
