# Apiward requirements

> **This is the plan from before the first release, kept for its reasons and for the requirement IDs.** Apiward has changed since: Swagger 2.0, OpenAPI 3.2, GraphQL, the editor extension, the playground, the service and mocks exist, in another order than planned here, and the version numbers below (v1.0, v1.x) were not used. For what works today, see the [documentation](README.md); for what is next, the [roadmap](../ROADMAP.md).

Written 2026-12-17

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
| **Rule author** (often the platform owner) | Write, test and publish custom rules | YAML/TS rules, `apiward rules test`, playground |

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
| FR-IN-10 | `apiward init` discovers root specs (documents with an `openapi`/`swagger` key that no other spec references) and writes a starter config. | M |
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
| FR-CP-1 | Built-in `apiward:recommended` ruleset flags missing descriptions, error responses (4xx/5xx), examples, servers, security, tags, and request/response schemas. | M |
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
| FR-RU-6 | Rules can carry fixtures; `apiward rules test` runs them. | M |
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
| FR-BL-1 | `apiward baseline` records the current violations per API to a committed file. | M |
| FR-BL-2 | With a baseline, only new violations fail; fixed violations are reported as progress and can be pruned automatically. | M |
| FR-BL-3 | Baseline entries match on rule ID plus a stable location fingerprint (JSON pointer, not line numbers), so unrelated edits don't invalidate them. | M |
| FR-WV-1 | Waive an individual issue with reason, owner and optional expiry, inline (`x-apiward-waive`) or in a waivers file. | S |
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
| FR-OUT-6 | `apiward explain <rule-id>` prints the rule's rationale, examples and fix. | M |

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
| FR-SF-11 | **Service** for teams to run themselves: the checks over HTTP with the team's rules from files. It has no endpoint that changes rules, stores nothing and makes no requests. | S |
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

### 4.10 Contract-aware mocking

See [ADR 0008](adr/0008-contract-aware-mocking.md). `apiward mock` ([guide](mock.md)) has FR-MOCK-1 to FR-MOCK-8 and FR-MOCK-15, and `apiward verify` ([guide](verify.md)) FR-MOCK-9 and FR-MOCK-10. The playground answers requests that are made in its docs, without a Service Worker, so other pages can't call it (FR-MOCK-12). The rest is planned.

| ID | Requirement | Pri |
|---|---|---|
| FR-MOCK-1 | `apiward mock <api…>` serves HTTP mocks for OpenAPI APIs defined in `.apiward.yaml`, using the same engine and config as `check`. | S |
| FR-MOCK-2 | Responses use explicit examples first, then data generated from the schema; generation is deterministic for a given seed. | S |
| FR-MOCK-3 | Scenario selection with `Prefer: code=<status>, example=<name>, dynamic=true`, with a query-string fallback for clients that can't set headers. | S |
| FR-MOCK-4 | Requests are validated against the contract; violations return the operation's own error response, or else `422` (configurable) `application/problem+json`, listing issues in the standard issue format, and are logged. | S |
| FR-MOCK-5 | Every response is validated before it is sent; an invalid example produces a clear error (with the issue) instead of an invalid response. | S |
| FR-MOCK-6 | Several APIs and versions can be served together (mounted by server URL path or by port); deprecated APIs send `Deprecation` and `Sunset` headers. | S |
| FR-MOCK-7 | Security schemes are honoured: a request missing the credentials an operation requires gets `401`/`403` as described in the contract. | S |
| FR-MOCK-8 | Mocks reload when the spec changes. | S |
| FR-MOCK-9 | **Validation of traffic:** `apiward verify` compares recorded traffic, or with `--proxy <upstream>` forwards traffic unchanged and reports every request and response that breaks the contract (live log plus JSON/SARIF summary). | S |
| FR-MOCK-10 | Proxy findings use rule IDs and fingerprints, so baselines and waivers apply to them as to lint issues. | L |
| FR-MOCK-11 | Latency and failure injection (fixed or random delay, error rate per operation). | L |
| FR-MOCK-12 | In-browser mocks in the web app via a Service Worker. | L |
| FR-MOCK-13 | Format packs can provide an optional `mock` capability: GraphQL (resolvers with generated data), AsyncAPI (publish example messages). | L |
| FR-MOCK-14 | Stateful mocks (resources created by `POST` can be read back). | L |
| FR-MOCK-15 | A mock service takes descriptions over HTTP and serves each one at an address of its own: token for changes, a process and limits for each description, expiry. | L |

---

## 5. Non-functional requirements

| ID | Requirement | Pri |
|---|---|---|
| NFR-PERF-1 | Cold `check` of the GitHub REST spec (14 MB, ~380k lines, JSON) with `apiward:recommended`: **< 3 s** on a 2024-class laptop. | M |
| NFR-PERF-2 | Same run: **peak memory < 1 GB**. | M |
| NFR-PERF-3 | Incremental re-check after editing one file of a split spec: **< 300 ms** p95. | S |
| NFR-PERF-4 | Benchmarks (Stripe and GitHub specs, JSON and YAML) run in CI; a regression of more than 10% fails the build. | M |
| NFR-DEP-1 | **Zero runtime dependencies** in the shipped engine and CLI. CI enforces an empty `dependencies` field. | M |
| NFR-DEP-2 | Dev dependencies limited to the TypeScript compiler and `@types/node` (types only, never shipped). | M |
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
| NFR-EXT-4 | The engine exposes example generation and validation of values (`Schemas`) as public APIs, designed in v1.0 (used by quick fixes and FR-SC-3, later by mocking). | M |
| NFR-MOCK-1 | The mock server and proxy have zero runtime dependencies (`node:http`, `node:https`). | S |
| NFR-MOCK-2 | Safe defaults: bind to `127.0.0.1`; proxy mode never stores request or response bodies; credentials (`Authorization`, cookies, API-key parameters) are redacted in logs and reports. | S |
| NFR-MOCK-3 | Proxy overhead < 5 ms p95 per request for payloads under 100 KB. | S |
| NFR-OSS-1 | License Apache-2.0; public roadmap; contribution guide; rule docs generated from rule metadata. | M |

---

## 6. MVP (v1.0) scope: "the Optic replacement"

v1.0 is the smallest release a team running Optic, or Spectral plus oasdiff, could switch to:

> **OpenAPI 3.0/3.1 (JSON and YAML) · locked spec compliance · custom rules (YAML + TS) · baselines · lineage-aware breaking-change diff · CLI with text/JSON/SARIF**

**In:** FR-IN-1/2/5–12 · FR-SC-1–6 · FR-CP-1/3 · FR-RU-1/3–9/13/14 (FR-RU-8: local paths and npm only, see D5) · FR-BL-1–3 · FR-BC-1–3 · FR-OUT-1–3/5/6 · FR-SF-1/3 · FR-FMT-1/2/3/5/7 · all **M** NFRs.

v1.0 ships the OpenAPI format only, on a format-neutral core (ADR 0007).

**Explicitly not in v1.0:** LSP and editor extensions, watch mode, PR comment, GitHub Action, Spectral import, Tier 2 expressions, waivers, web playground, Swagger 2.0, OpenAPI 3.2, health score, other formats, mocking and the validation proxy. See [ROADMAP.md](../ROADMAP.md).

### Additional requirement from the decisions below

| ID | Requirement | Pri |
|---|---|---|
| FR-CP-3 | `apiward/yaml-ambiguous-scalar` warns about YAML 1.1-style values that YAML 1.2 reads differently (`on`/`off`/`yes`/`no`/`y`/`n`, `NO` as a country code, `version: 3.10` read as the number 3.1, leading-zero numbers). The engine never reinterprets them. | M |

## 7. Decisions

Resolved on 2026-12-17.

| # | Question | Decision | Reason |
|---|---|---|---|
| D1 | Project name | **Apiward** (`apiward` on npm, `@apiward/*` scope, github.com/rahuljhs/apiward) | `specward` was taken on npm by a related spec-driven development CLI, and the GitHub org was taken; "api" fits the multi-format scope. Domain not yet checked |
| D2 | Desktop app | **Web app first** (static, same engine); a **native SwiftUI Mac app later** if there is demand, talking to the CLI over JSON-RPC | The web app covers macOS, Windows and Linux for free; SwiftUI keeps zero third-party dependencies, whereas Tauri would add a framework |
| D3 | Tier 2 expressions | **Not in v1.0** | Tier 1 YAML and Tier 3 TS cover all cases; design the expression language from real rules later |
| D4 | YAML 1.1 quirks | **Warn, never reinterpret** (FR-CP-3) | Ambiguous scalars cause real bugs in real specs; silently reinterpreting them would hide the bug |
| D5 | Remote rule packs | **Local paths and npm only in v1.0**, pinned with hashes in `apiward.lock`; git refs later | Determinism and supply-chain safety |
| D6 | GraphQL client operations | **Schema only** in the first GraphQL pack | Different audience (client developers); graphql-eslint covers operations |
| D7 | GraphQL federation | **Out of scope**; each subgraph is linted as its own API | Composition is the core business of Apollo and Hive |
| D8 | Cross-format consistency rules | **Later; no decision needed now** | Adds a new config key when built; existing configs keep working |
| D9 | Domain and permanent URLs | **No domain.** Permanent URLs (config JSON Schema, problem `type` URIs) are files in the `apiward` npm package, served by jsDelivr (`https://cdn.jsdelivr.net/npm/apiward/…`, the latest release; *amended 2026-12-18*: `apiward@1/…` 404s until 1.0, so the config schema uses the unversioned URL and carries its major version in the file name, `config-v1.json`); the config schema is also registered in SchemaStore so editors match `.apiward.yaml` with no URL. Docs and the web app go on GitHub Pages | `apiward.dev`/`.com` are taken; a second GitHub account `apiward`, created to hold the name, was auto-suspended (appeal asks to convert it into an organization). The npm package is owned and works, and the major version in the URL keeps schemas stable across releases |

## 8. Validate demand before and during Phase 1

Interview 3–5 teams that ran Optic in CI or combine Spectral with oasdiff. Check that "one tool, baselines, breaking changes that know API versions" is enough reason to switch, and record what they would need on day one. Adjust §6 if it isn't.
