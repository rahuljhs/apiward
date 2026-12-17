# Specward architecture

Status: **Draft v0.1** · Last updated: 2026-12-17 · Requirements: [requirements.md](requirements.md)

---

## 1. Overview

Specward is **one engine with several thin front-ends**. The engine is a pure TypeScript library with no runtime dependencies and no runtime-specific APIs. Everything that touches the outside world (files, network, clock, sandboxing) is provided by a **host**.

```
                         .specward.yaml   (committed, pinned versions)
                                 │
 ┌───────────────────────────────┴────────────────────────────────┐
 │                        @specward/engine                         │
 │  load → parse → resolve → detect → validate → rules → diff →   │
 │                    baseline/waivers → report                    │
 └──────┬───────────────┬───────────────┬───────────────┬─────────┘
        │ Host API      │               │               │
 ┌──────┴─────┐  ┌──────┴─────┐  ┌──────┴──────┐  ┌─────┴────────┐
 │ CLI / CI   │  │ LSP server │  │ Desktop app │  │ Web playground│
 │ NodeHost   │  │ NodeHost   │  │ (SwiftUI or │  │ BrowserHost   │
 │ (Bun/Deno) │  │ → VS Code, │  │  Tauri) via │  │ (Web Worker,  │
 │ single bin │  │ JetBrains, │  │  LSP/JSON-  │  │  static site) │
 │            │  │ Xcode, vim │  │  RPC        │  │               │
 └────────────┘  └────────────┘  └─────────────┘  └───────────────┘
```

Key decisions (each has an ADR):

| Decision | ADR |
|---|---|
| TypeScript core | [0001](adr/0001-typescript-core.md) |
| Zero runtime dependencies | [0002](adr/0002-zero-runtime-dependencies.md) |
| Apache-2.0 license | [0003](adr/0003-apache-2-license.md) |
| APIs, not files, are the unit of validation | [0004](adr/0004-api-as-unit-of-validation.md) |
| Single-pass visitor rule engine | [0005](adr/0005-single-pass-visitor-engine.md) |
| Host interface for all I/O | [0006](adr/0006-host-interface.md) |

---

## 2. Repository layout (planned)

```
specward/
├── packages/
│   ├── engine/          # @specward/engine: pure TS, zero deps, no node:* imports
│   │   ├── parse/       #   json.ts, yaml/ (lexer, parser, composer), source-map.ts
│   │   ├── resolve/     #   ref graph, cycle handling, API assembly
│   │   ├── schema/      #   JSON Schema validator (2020-12, OAS 3.0 dialect, draft-04 for 2.0)
│   │   ├── jsonpath/    #   RFC 9535 implementation + compiler to visitor selectors
│   │   ├── rules/       #   rule model, registry, layering, built-in functions
│   │   ├── compliance/  #   built-in spec-compliance rules per OAS version
│   │   ├── diff/        #   semantic diff + breaking-change classifier
│   │   ├── baseline/    #   fingerprints, baseline + waiver application
│   │   └── report/      #   text, json, sarif, junit, markdown
│   ├── cli/             # @specward/cli: NodeHost, commands, watch, single binary
│   ├── lsp/             # @specward/lsp: hand-written JSON-RPC + LSP subset
│   ├── vscode/          # VS Code extension (thin LSP client)
│   ├── web/             # static playground: BrowserHost, hand-written code viewer
│   └── rules-recommended/  # specward:recommended rule pack
├── conformance/         # public corpus: valid/invalid specs per compliance rule
├── vendor/              # official test suites + OAI meta-schemas (data only, with licenses)
├── bench/               # Stripe/GitHub specs, perf harness, budgets
└── docs/
```

---

## 3. The pipeline

```
 ┌─────────┐   ┌─────────┐   ┌──────────┐   ┌────────┐   ┌───────────┐
 │ 1 Load  │──▶│ 2 Parse │──▶│ 3 Resolve│──▶│4 Detect│──▶│5 Validate │
 │ host.read│  │ → Node  │   │ ref graph│   │version │   │ compliance│
 └─────────┘   │  tree w/ │   │ per API  │   └────────┘   │ + rules   │
               │ positions│   └──────────┘                │ (1 pass)  │
               └─────────┘                                └─────┬─────┘
                                                                 ▼
 ┌──────────┐   ┌──────────────────┐   ┌─────────────────────────────┐
 │ 8 Report │◀──│ 7 Baseline/waive │◀──│ 6 Diff (optional, --base)   │
 └──────────┘   └──────────────────┘   └─────────────────────────────┘
```

### 3.1 Load

The engine asks the host for files by URI (`file:///…`, `https://…`, `mem:///…` in the browser). Loading is lazy: only files reachable from an API's entry point are read. Content is hashed (for caching and determinism).

### 3.2 Parse → `Node` tree with positions

Both parsers produce the same compact tree, which is what every later stage uses. There is no second "plain object" copy.

```ts
type Node =
  | { kind: "object"; entries: Entry[]; range: Range }
  | { kind: "array";  items: Node[];    range: Range }
  | { kind: "scalar"; value: string | number | boolean | null; range: Range; style?: ScalarStyle };
type Entry = { key: string; keyRange: Range; value: Node };
type Range = { file: FileId; start: number; end: number };   // byte offsets; line/col computed on demand
```

- **JSON parser:** hand-written, single pass, ~400 lines. Benchmark floor: `JSON.parse` takes 30 ms on the GitHub spec, and we aim for ≤ 4× that while also recording positions.
- **YAML 1.2 parser:** hand-written lexer → parser → composer, core schema only (YAML 1.1 booleans optionally warned). Anchors/aliases are resolved with expansion limits (NFR-SEC-2). Today's position-tracking YAML parsers cost about 1.1 s on the GitHub spec (see [benchmarks](benchmarks/2026-12-baseline.md)). This is the main performance lever and the main correctness risk; yaml-test-suite gates every release.
- Line/column is computed from a per-file line-start index only when an issue is reported, so parsing stays cheap.

### 3.3 Resolve → API graph

- Build a graph of files and `$ref` edges, starting at each API's entry point (ADR 0004).
- `$ref`s are **not inlined or cloned**. A `Ref` edge points to the target `Node`, and visitors follow it on demand. This is the main reason we avoid Spectral's memory blow-up (2.8 GB).
- Cycles are detected and recorded, and are legal where the spec allows them (recursive schemas).
- 3.1 `$id`/`$anchor`/`$dynamicRef` and 3.0 `$ref`-sibling semantics are applied per version.
- A fragment file can belong to several APIs; results are reported per API, deduplicated per file location.
- The reverse index (file → APIs) powers impact analysis (FR-SF-10) and incremental re-checks.

### 3.4 Detect version

Read `openapi` / `swagger` from the entry document and select the meta-schema, the JSON Schema dialect and the compliance rule set.

### 3.5 Validate: one pass, all rules (ADR 0005)

The Spectral benchmark shows that making a separate pass over the spec for each rule (with `$ref` resolution on top) is what makes it slow. Instead:

1. **Compile** every active rule's `given` JSONPath into a selector that can be matched **during a single walk** of the tree. Most OpenAPI-oriented paths (`$.paths[*][*].responses`, `$..properties`) compile to a small state machine.
2. **Group** selectors by the OpenAPI *semantic type* they reach (Operation, Parameter, Schema, Response…). A typed walker knows each node's semantic type from the OAS structure (like Redocly's type-tree visitor), so a rule on `Schema` only fires at schemas, wherever they appear and however they are reached via `$ref`.
3. **Walk once** per API. At each node, run the matching rules. Schema nodes reached via several `$ref`s are visited once per *context* only if a rule needs the context, otherwise once.
4. Rare selectors that can't compile (filters with complex expressions) fall back to evaluating JSONPath on the tree after the walk. They are reported in `--timings` so rule authors can see the cost.

Spec compliance is implemented as built-in rules on the same engine, plus the meta-schema validation, which runs as a typed walk with the JSON Schema validator.

### 3.6 Diff (optional)

When `--base <ref>` is given, the host provides the files at that revision (e.g. via `git show`). Both revisions are parsed and resolved, then compared **semantically** per operation, parameter, request body, response and schema, following `$ref`s. Each change is classified as `breaking` / `risky` / `safe`, with separate request and response rules (FR-BC-2). Version lineage (`supersedes`) decides whether a break fails CI (FR-BC-3).

### 3.7 Baseline and waivers

- **Fingerprint** = rule ID + API ID + JSON pointer of the nearest semantic node (e.g. `/paths/~1orders/post/responses`) + a normalized hash of the message arguments. Line numbers are never part of the fingerprint, so unrelated edits don't invalidate a baseline (FR-BL-3).
- Waivers match on the same fingerprint, or on a JSON pointer prefix for inline `x-specward-waive`.

### 3.8 Report

All output formats render from one `Result` model:

```ts
interface Issue {
  ruleId: string;              // "oas3.1/path-params-declared", "acme/error-format"
  severity: "error" | "warn" | "info" | "hint";
  category: "compliance" | "security" | "design" | "naming" | "docs" | "governance" | "lifecycle";
  message: string;
  why: string;                 // why it matters
  docs: string;                // spec section or rule doc URL
  api: string;                 // "orders-v2"
  location: { uri: string; pointer: string; range: { start: Pos; end: Pos } };
  fix?: Fix;                   // structured edit, applied by CLI --fix or LSP quick fix
  state: "new" | "baselined" | "waived" | "expired-waiver";
  fingerprint: string;
}
```

Outputs: text, JSON, SARIF 2.1.0, JUnit, Markdown, and LSP diagnostics. Output is sorted deterministically (NFR-DET-1).

---

## 4. The host interface (ADR 0006)

The engine never imports `node:*` or touches globals such as `fetch` or `Date`. Each environment implements:

```ts
interface Host {
  readFile(uri: string): Promise<Uint8Array>;
  listFiles?(glob: string): AsyncIterable<string>;        // init / discovery
  readAtRevision?(uri: string, rev: string): Promise<Uint8Array>; // --base (git)
  fetch?(url: string): Promise<Uint8Array>;               // only if remote refs are allowed
  watch?(uris: string[], onChange: (uri: string) => void): Disposable;
  runRule(code: RuleModule, input: RuleInput): Promise<RuleOutput>; // sandboxed (see §6)
  now(): Date;                                            // waiver expiry; fixed in tests
  cache?: KeyValueStore;                                  // parsed-file cache
}
```

| Host | Files | Sandbox for custom rules | Distribution |
|---|---|---|---|
| `NodeHost` (CLI, CI, LSP) | `node:fs` | Worker thread started with `--permission`, no fs/net/child access (verified on Node 26) | npm, single binary (Bun/Deno compile or Node SEA), Docker |
| `DenoHost` (optional) | `Deno.readFile` | Deno permissions | JSR |
| `BrowserHost` (playground) | Dropped folder (`webkitdirectory`) or File System Access API, kept in memory | Dedicated Web Worker, no network (CSP) | Static site, GitHub Pages |
| Desktop app | Via the LSP/JSON-RPC protocol to a bundled CLI binary | Same as NodeHost | Signed app bundle |

---

## 5. Zero-dependency strategy (ADR 0002)

| Need | Source |
|---|---|
| JSON parser with positions | **Own** (~400 lines) · tested with JSONTestSuite |
| YAML 1.2 parser with positions | **Own** (~3–4k lines) · tested with yaml-test-suite |
| JSON Schema validator (draft-04, OAS 3.0 dialect, 2020-12) | **Own** (~2–3k lines) · tested with JSON-Schema-Test-Suite |
| JSONPath (RFC 9535) + compiler | **Own** (~1–1.5k lines) · tested with the JSONPath compliance test suite |
| LSP (JSON-RPC over stdio) | **Own** subset (~800 lines) |
| SARIF / JUnit / Markdown writers | **Own** (~300 lines) |
| Semver for rule-pack pins | **Own** (~150 lines) |
| CLI args, colors, glob, watch, tests | Built-ins: `util.parseArgs`, `util.styleText`, `fs.glob`, `fs.watch`, `node:test` |
| Regex (`pattern`) | Native ECMA-262 `RegExp`, which is what JSON Schema specifies |
| TS rule loading | Native TypeScript type stripping (Node ≥ 23, Bun, Deno); JavaScript only in the browser for v1 |
| Code viewer in web/desktop | **Own** read-only virtualized viewer with highlighting (~1k lines); editing later |

Vendored **data** (not code) lives in `vendor/` with upstream licenses and a `vendor/SOURCES.md` listing pinned commits: yaml-test-suite, JSON-Schema-Test-Suite, JSONPath CTS, JSONTestSuite, the OAI meta-schemas.

**Enforcement:** CI fails if `dependencies` in any published `package.json` is non-empty, or if `packages/engine` imports `node:*` or any bare specifier.

---

## 6. Custom-rule execution

- **Tier 1 (YAML)** and **Tier 2 (expressions)** run inside the engine. They are data, so they need no sandbox. Tier 2 expressions are parsed by our own small expression parser (no `eval`).
- **Tier 3 (JS/TS)** runs in the host's sandbox:
  - Rule modules are loaded once per worker. The engine sends compact node views (not the whole tree) and gets back reports and fixes.
  - Calls are batched per walk to keep message overhead low; budgeted with a per-rule time limit (default 2 s per API) and reported in `--timings`.
  - Helper API (`@specward/rule-api`, types only) provides `ctx.report`, `ctx.resolve(ref)`, `ctx.pointer`, `ctx.api`, `ctx.version`.

See [rules.md](rules.md).

---

## 7. Performance strategy

Budgets (NFR-PERF): GitHub spec cold check **< 3 s, < 1 GB**; incremental **< 300 ms**.

| Lever | Expected effect |
|---|---|
| One tree, no plain-object copy, no `$ref` cloning | Memory: avoids the 2.3–2.8 GB seen in other tools |
| Single-pass typed visitor with compiled selectors | CPU: avoids the per-rule full-spec pass behind Spectral's 21 s |
| Own YAML parser that builds the tree directly | The ~1.1 s position-tracking YAML parse is the largest fixed cost today |
| Lazy line/column calculation | Parsing does not build line tables per node |
| Per-file parse cache keyed by content hash | Incremental checks only re-parse changed files |
| Reverse dependency index | Only re-validate APIs affected by a change |
| Worker threads per API | Parallel checks in monorepos with many APIs |

The `bench/` harness runs the Stripe and GitHub specs (JSON and YAML) in CI and fails on budget breaches or regressions over 10% (NFR-PERF-4).

---

## 8. Determinism and caching

- Output ordering: API ID → file URI → position → rule ID.
- Rule packs and remote `$ref`s are pinned by version and content hash in `specward.lock` (generated, committed).
- No network access by default; `--allow-remote` or config opt-in.
- `host.now()` is injectable, so waiver-expiry behaviour is testable.

---

## 9. Testing strategy

| Layer | How |
|---|---|
| Parsers, JSON Schema, JSONPath | Official test suites in `vendor/`, 100% pass, exclusions documented |
| Compliance rules | `conformance/`: one valid and one invalid spec per rule, with expected issues |
| Rules (built-in and custom) | Fixtures declared on the rule, run by `specward rules test` |
| Diff / breaking changes | Paired before/after specs with expected classifications |
| End-to-end | Golden-file outputs (text/JSON/SARIF) for sample repos with multiple APIs and split files |
| Performance | `bench/` budgets in CI |
| Cross-runtime | Test matrix: Node LTS, Bun, Deno, headless browser |

---

## 10. Risks

| Risk | Mitigation |
|---|---|
| YAML parser bugs give wrong results | Gate on yaml-test-suite; fuzz against `JSON → YAML → parse` round trips; ship JSON support first |
| JSON Schema 2020-12 hard corners (`$dynamicRef`, `unevaluated*`) | Official suite; may ship them after the rest of 2020-12 if needed |
| Building parsers delays product value | Order the work: JSON → JSONPath → JSON Schema → YAML, so JSON specs work early |
| JS rules too slow over worker boundaries | Batching, compact node views, timings; move hot community rules into Tier 1 functions |
| Performance budget missed in TypeScript | Swappable parser interface; a WASM parser is possible later without changing the engine API (ADR 0001) |
