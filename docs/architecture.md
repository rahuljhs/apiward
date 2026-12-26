# Apiward architecture

> **This is the plan from before the first release, kept for its reasons and for the requirement IDs.** Apiward has changed since: Swagger 2.0, OpenAPI 3.2, GraphQL, the editor extension, the playground, the service and mocks exist, in another order than planned here, and the version numbers below (v1.0, v1.x) were not used. For what works today, see the [documentation](README.md); for what is next, the [roadmap](../ROADMAP.md).

Written 2026-12-17 · Requirements: [requirements.md](requirements.md)

---

## 1. Overview

Apiward is **one engine with several thin front-ends**. The engine is a pure TypeScript library with no runtime dependencies and no runtime-specific APIs. Everything that touches the outside world (files, network, clock, sandboxing) is provided by a **host**. Everything specific to an API description format (OpenAPI, GraphQL, AsyncAPI…) is provided by a **format pack** (§4, ADR 0007). The core knows about neither.

```
                         .apiward.yaml   (committed, pinned versions)
                                 │
 ┌───────────────────────────────┴────────────────────────────────┐
 │                  @apiward/engine  (format-neutral)             │
 │  load → parse → assemble → detect → validate → rules → diff →  │
 │                    baseline/waivers → report                    │
 │ ┌─────────────────────── Format packs ─────────────────────────┐│
 │ │ openapi (v1.0) │ asyncapi │ graphql │ arazzo │ protobuf │ …  ││
 │ └──────────────────────────────────────────────────────────────┘│
 └──────┬───────────────┬───────────────┬───────────────┬─────────┘
        │ Host API      │               │               │
 ┌──────┴─────┐  ┌──────┴─────┐  ┌──────┴──────┐  ┌─────┴────────┐
 │ CLI / CI   │  │ LSP server │  │ Desktop app │  │ Web playground│
 │ NodeHost   │  │ NodeHost   │  │ (SwiftUI,   │  │ BrowserHost   │
 │ (Bun/Deno) │  │ → VS Code, │  │  later) via │  │ (Web Worker,  │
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
| Format packs; OpenAPI is the first one | [0007](adr/0007-format-packs.md) |
| Contract-aware mocking as a separate package | [0008](adr/0008-contract-aware-mocking.md) |

---

## 2. Repository layout (planned)

```
apiward/
├── packages/
│   ├── engine/          # @apiward/engine: pure TS, zero deps, no node:* imports, format-neutral
│   │   ├── model/       #   shared Node tree, ranges, source maps, shared concepts
│   │   ├── syntax/      #   json.ts, yaml/ (lexer, parser, composer): shared by JSON/YAML formats
│   │   ├── graph/       #   API graph, cycle handling, reverse index (file → APIs)
│   │   ├── schema/      #   JSON Schema validator (2020-12, OAS 3.0 dialect, draft-04)
│   │   ├── jsonpath/    #   RFC 9535 implementation + compiler to visitor selectors
│   │   ├── rules/       #   rule model, registry, layering, built-in functions, typed walker
│   │   ├── diff/        #   diff framework: input/output direction, classification, lineage policy
│   │   ├── baseline/    #   fingerprints, baseline + waiver application
│   │   ├── format/      #   FormatPack interface + registry
│   │   └── report/      #   text, json, sarif, junit, markdown
│   ├── format-openapi/  # OpenAPI 2.0/3.0/3.1/3.2: types, $ref resolution, compliance, change catalog
│   ├── format-asyncapi/ # (later) reuses syntax/ and schema/
│   ├── format-graphql/  # (later) own SDL parser, types, compliance, change catalog
│   ├── mock/            # @apiward/mock: mock server (node:http), and the proxy of `apiward verify`
│   ├── docs/            # @apiward/docs: documentation in three panels, for the playground and other pages (ADR 0010)
│   ├── cli/             # @apiward/cli: NodeHost, commands, watch, single binary
│   ├── lsp/             # @apiward/lsp: hand-written JSON-RPC + LSP subset
│   ├── vscode/          # VS Code extension (thin LSP client)
│   ├── web/             # static playground: BrowserHost, hand-written code viewer
│   └── rules-recommended/  # apiward:recommended rule pack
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

The format pack chooses the parser: OpenAPI, AsyncAPI and Arazzo use the shared JSON/YAML parsers; GraphQL and protobuf packs bring their own. Every parser produces the same compact tree, which is what every later stage uses. There is no second "plain object" copy. Parsers for non-JSON syntaxes also record each node's original syntax kind (e.g. `ObjectTypeDefinition`) so messages and fixes can speak the format's language.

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

### 3.3 Assemble → API graph

The format pack decides how files form an API (`FormatPack.assemble`): OpenAPI and AsyncAPI follow `$ref`s from an entry file; GraphQL combines a set of `.graphql` files (`files:` globs) and merges `extend type` definitions; protobuf follows `import`s. For OpenAPI:

- Build a graph of files and `$ref` edges, starting at each API's entry point (ADR 0004).
- `$ref`s are **not inlined or cloned**. A `Ref` edge points to the target `Node`, and visitors follow it on demand. This is the main reason we avoid Spectral's memory blow-up (2.8 GB).
- Cycles are detected and recorded, and are legal where the spec allows them (recursive schemas).
- 3.1 `$id`/`$anchor`/`$dynamicRef` and 3.0 `$ref`-sibling semantics are applied per version.
- A fragment file can belong to several APIs; results are reported per API, deduplicated per file location.
- The reverse index (file → APIs) powers impact analysis (FR-SF-10) and incremental re-checks.

### 3.4 Detect format and version

The format comes from config (`apis.<id>.format`) or from asking each registered pack's `detect()` (file extension plus the first bytes, e.g. an `openapi:` or `asyncapi:` key, or `type Query`). The pack then reports the version. For OpenAPI: read `openapi` / `swagger` from the entry document and select the meta-schema, the JSON Schema dialect and the compliance rule set.

### 3.5 Validate: one pass, all rules (ADR 0005)

The Spectral benchmark shows that making a separate pass over the spec for each rule (with `$ref` resolution on top) is what makes it slow. Instead:

1. **Compile** every active rule's `given` JSONPath into a selector that can be matched **during a single walk** of the tree. Most OpenAPI-oriented paths (`$.paths[*][*].responses`, `$..properties`) compile to a small state machine.
2. **Group** selectors by the *semantic type* they reach. The format pack supplies the type tree (OpenAPI: Operation, Parameter, Schema, Response…; GraphQL: ObjectType, Field, Argument…) and maps types onto shared concepts (`Operation`, `Type`, `Field`, `Argument`, `EnumValue`, `Deprecation`, `Description`). A typed walker knows each node's semantic type (like Redocly's type-tree visitor), so a rule on `Schema` only fires at schemas, wherever they appear and however they are reached via `$ref`, and a rule on the shared concept `Field` fires on OpenAPI properties and GraphQL fields alike. Rules declare which formats they apply to (see [rules.md](rules.md)).
3. **Walk once** per API. At each node, run the matching rules. Schema nodes reached via several `$ref`s are visited once per *context* only if a rule needs the context, otherwise once.
4. Rare selectors that can't compile (filters with complex expressions) fall back to evaluating JSONPath on the tree after the walk. They are reported in `--timings` so rule authors can see the cost.

Spec compliance is implemented as built-in rules on the same engine, plus the meta-schema validation, which runs as a typed walk with the JSON Schema validator.

### 3.6 Diff (optional)

When `--base <ref>` is given, the host provides the files at that revision (e.g. via `git show`). Both revisions are parsed and assembled, then compared **semantically** per semantic type, following references. The core diff framework handles matching, direction and policy; the format pack's change catalog names the changes (e.g. OpenAPI `response-property-removed`, GraphQL `field-removed`, `argument-required-added`). Each change is classified as `breaking` / `risky` / `safe` by **direction**: inputs (OpenAPI requests, GraphQL arguments and input types) may widen but not narrow; outputs (responses, GraphQL object fields) may grow but not shrink (FR-BC-2). Version lineage (`supersedes`) decides whether a break fails CI (FR-BC-3).

### 3.7 Baseline and waivers

- **Fingerprint** = rule ID + API ID + JSON pointer of the nearest semantic node (e.g. `/paths/~1orders/post/responses`) + a normalized hash of the message arguments. Line numbers are never part of the fingerprint, nor is the `detail` that a rule adds to its message, so unrelated edits don't invalidate a baseline (FR-BL-3).
- Waivers match on the same fingerprint, or on a JSON pointer prefix for inline `x-apiward-waive`.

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
  format: string;              // "openapi", "graphql", …
  location: { uri: string; pointer: string; range: { start: Pos; end: Pos } };  // pointer: JSON pointer or a format's path (e.g. "Query.order(id)")
  fix?: Fix;                   // structured edit, applied by CLI --fix or LSP quick fix
  state: "new" | "baselined" | "waived" | "expired-waiver";
  fingerprint: string;
}
```

Outputs: text, JSON, SARIF 2.1.0, JUnit, Markdown, and LSP diagnostics. Output is sorted deterministically (NFR-DET-1).

---

## 4. Format packs (ADR 0007)

The core is format-neutral. A format pack provides everything that depends on the API description format:

```ts
interface FormatPack {
  id: string;                                   // "openapi", "graphql", "asyncapi"
  detect(uri: string, head: Uint8Array): number;// confidence 0–1
  parse(bytes: Uint8Array, uri: string): ParseResult;
  references?(graph, version): ApiReferences;   // optional: operations and every $ref, for `--trace`
  assemble(api: ApiSpec, host: Host): ApiGraph; // entry + refs, or a file set
  version(graph: ApiGraph): string;
  types: SemanticTypeTree;                      // format types + shared-concept mapping
  compliance(version: string): Rule[];          // locked, cited
  diff: ChangeCatalog;                          // change kinds + direction rules
  printer?: SourceEditor;                       // source-preserving edits for quick fixes
  mock?(graph, version, options): ApiMock;      // optional: route matching, response selection (ADR 0008)
}
```

| Part | Core (format-neutral) | Format pack |
|---|---|---|
| Files, cache, watch, sandbox | ✅ via Host | — |
| Syntax | JSON, YAML (shared) | Own parser if not JSON/YAML (GraphQL SDL, protobuf) |
| References and API assembly | Graph, cycles, reverse index | What a reference is; how files form an API |
| Meaning of nodes | Typed walker, shared concepts | Semantic type tree |
| Compliance | Rule engine, locking | The rules, with spec citations |
| Custom rules, layering, baselines, waivers | ✅ | — |
| Breaking changes | Matching, input/output direction, lineage policy | Change catalog |
| Reports, LSP, web | ✅ | Optional syntax highlighting grammar |

### Shared concepts

| Concept | OpenAPI | GraphQL | AsyncAPI | Protobuf |
|---|---|---|---|---|
| `Operation` | operation | Query / Mutation / Subscription field | operation | rpc |
| `Type` | schema | object / input / interface / union | payload schema | message |
| `Field` | property | field / input field | payload property | field |
| `Argument` | parameter | argument | channel parameter | — |
| `EnumValue` | enum entry | enum value | enum entry | enum value |
| `Deprecation` | `deprecated: true` | `@deprecated` | `deprecated: true` | `deprecated = true` |
| `Description` | `description` | description string | `description` | leading comment |

A concept is only added when at least two formats have a clear equivalent.

### Planned packs

| Pack | Syntax | Effort | Order |
|---|---|---|---|
| `openapi` (2.0, 3.0, 3.1, 3.2) | JSON/YAML + JSON Schema | Main MVP work | v1.0 |
| `asyncapi` (2.x, 3.x) | JSON/YAML + JSON Schema, reused | Low: types, compliance, catalog | v1.x |
| `graphql` (SDL, Oct 2021 spec) | Own SDL parser (~1.5–2k lines) | Medium | v1.x |
| `arazzo` (1.0, 1.1) | JSON/YAML | Low; cross-document rules against OpenAPI APIs | later |
| `protobuf` (proto3, editions) | Own parser | Medium; buf already covers lint and breaking well | later |

Format packs are trusted, in-process code. Rule packs are untrusted and sandboxed (§7). Third-party format packs must be installed explicitly; a rule pack can never pull one in.

### Contract-aware mocking (ADR 0008)

Mocking is a separate package, `@apiward/mock`, that the CLI loads only for `apiward mock`. It reuses the engine:

```
                       ┌──────────────── @apiward/mock ────────────────┐
 client ──request──▶   │ route match (format pack mock capability)      │
                       │   → validate(request) ── issues ──▶ the operation's own error, or 422 problem+json
                       │   → pick response: Prefer header → example → generate(seed)
                       │   → validate(response) ── never serve invalid
 client ◀─response──   │   + Deprecation / Sunset headers from API lineage │
                       └────────────────────────────────────────────────┘

 Proxy mode:  client ──▶ apiward verify --proxy ──▶ real upstream
                          validates both directions, reports issues, never alters traffic
```

What the engine gives it (`packages/engine/src/schema/generate.ts` and `mock.ts`):

```ts
class Schemas {                                    // the schemas of one API
  generate(schema: SchemaAt, options: { seed: number; prefer?: "examples" | "generated"; direction?: "input" | "output" }): { value; errors };
  validate(schema: SchemaAt, value: unknown, direction?: "input" | "output"): SchemaError[];
}
interface FormatPack { mock?(graph, version, options): ApiMock }   // finds the operation for a request, and answers
```

`direction` matters because `readOnly` properties are not allowed in requests and `writeOnly` properties are not allowed in responses. The same direction model drives breaking-change classification (§3.6).

| Host | Mock transport |
|---|---|
| NodeHost | `node:http` / `node:https`, bound to `127.0.0.1` by default |
| BrowserHost | Service Worker intercepting `fetch` in the web app (later) |

---

## 5. The host interface (ADR 0006)

The engine never imports `node:*` or touches globals such as `fetch` or `Date`. Each environment implements:

```ts
interface Host {
  readFile(uri: string): Promise<Uint8Array>;
  listFiles?(glob: string): AsyncIterable<string>;        // init / discovery
  readAtRevision?(uri: string, rev: string): Promise<Uint8Array>; // --base (git)
  fetch?(url: string): Promise<Uint8Array>;               // only if remote refs are allowed
  watch?(uris: string[], onChange: (uri: string) => void): Disposable;
  runRule(code: RuleModule, input: RuleInput): Promise<RuleOutput>; // sandboxed (see §7)
  now(): Date;                                            // waiver expiry; fixed in tests
  cache?: KeyValueStore;                                  // parsed-file cache
}
```

| Host | Files | Sandbox for custom rules | Distribution |
|---|---|---|---|
| `NodeHost` (CLI, CI, LSP) | `node:fs` | Worker thread started with `--permission`, no fs/net/child access (verified on Node 26) | npm, single binary (Bun/Deno compile or Node SEA), Docker |
| `DenoHost` (optional) | `Deno.readFile` | Deno permissions | JSR |
| `BrowserHost` (playground) | Dropped folder (`webkitdirectory`) or files, kept in memory; or a spec opened by URL, whose same-origin `$ref`s are fetched (other hosts stay remote, FR-IN-9) | Dedicated Web Worker; the CSP allows only same-origin scripts, plus https fetches for URL mode | Static site on GitHub Pages: `packages/web`, built by `scripts/build-web.ts` (tsc, no bundler), browser-tested by `scripts/web-smoke.ts` |
| Desktop app | Via the LSP/JSON-RPC protocol to a bundled CLI binary | Same as NodeHost | Signed app bundle |

---

## 6. Zero-dependency strategy (ADR 0002)

| Need | Source |
|---|---|
| JSON parser with positions | **Own** (~400 lines) · tested with JSONTestSuite |
| YAML 1.2 parser with positions | **Own** (~3–4k lines) · tested with yaml-test-suite |
| JSON Schema validator (draft-04, OAS 3.0 dialect, 2020-12) | **Own** (~2–3k lines) · tested with JSON-Schema-Test-Suite |
| JSONPath (RFC 9535) + compiler | **Own** (~1–1.5k lines) · tested with the JSONPath compliance test suite |
| GraphQL SDL parser (format pack, later) | **Own** (~1.5–2k lines) · tested against the GraphQL spec grammar and a corpus of public schemas |
| Protobuf parser (format pack, later) | **Own** · tested against a corpus of public `.proto` files |
| LSP (JSON-RPC over stdio) | **Own** subset (~800 lines) |
| SARIF / JUnit / Markdown writers | **Own** (~300 lines) |
| Semver for rule-pack pins | **Own** (~150 lines) |
| CLI args, colors, glob, watch, tests | Built-ins: `util.parseArgs`, `util.styleText`, `fs.glob`, `fs.watch`, `node:test` |
| Regex (`pattern`) | Native ECMA-262 `RegExp`, which is what JSON Schema specifies |
| TS rule loading | Native TypeScript type stripping (Node ≥ 23, Bun, Deno); JavaScript only in the browser for v1 |
| Code viewer in web/desktop | **Own** read-only virtualized viewer with highlighting (~1k lines); editing later |

Vendored **data** (not code) lives in `vendor/` with upstream licenses and a `vendor/SOURCES.md` listing pinned commits: yaml-test-suite, JSON-Schema-Test-Suite, JSONPath CTS, JSONTestSuite, the OAI meta-schemas.

**Enforcement:** CI fails if `dependencies` in any published `package.json` is non-empty, or if `packages/engine` or any `packages/format-*` imports `node:*` or any bare specifier. A further check fails if `packages/engine` mentions a format-specific concept (e.g. imports from a format pack), which keeps the core format-neutral.

---

## 7. Custom-rule execution

- **Tier 1 (YAML)** and **Tier 2 (expressions)** run inside the engine. They are data, so they need no sandbox. Tier 2 expressions are parsed by our own small expression parser (no `eval`).
- **Tier 3 (JS/TS)** runs in the host's sandbox:
  - Rule modules are loaded once per worker. The engine sends compact node views (not the whole tree) and gets back reports and fixes.
  - Calls are batched per walk to keep message overhead low; budgeted with a per-rule time limit (default 2 s per API) and reported in `--timings`.
  - Helper API (`@apiward/rule-api`, types only) provides `ctx.report`, `ctx.resolve(ref)`, `ctx.pointer`, `ctx.api`, `ctx.version`.

See [rules.md](rules.md).

---

## 8. Performance strategy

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

The `bench/` harness runs the Stripe and GitHub specs (JSON) in CI and fails on budget breaches. It also shows the time of each stage of `check` and `diff`, without budgets. YAML, and failing on regressions over 10% (NFR-PERF-4), are still to come. `bench/ui.ts` does the same for the documentation in Chrome.

---

## 9. Determinism and caching

- Output ordering: API ID → file URI → position → rule ID.
- Rule packs and remote `$ref`s are pinned by version and content hash in `apiward.lock` (generated, committed).
- No network access by default; `--allow-remote` or config opt-in.
- `host.now()` is injectable, so waiver-expiry behaviour is testable.

---

## 10. Testing strategy

| Layer | How |
|---|---|
| Parsers, JSON Schema, JSONPath | Official test suites in `vendor/`, 100% pass, exclusions documented |
| Compliance rules | `conformance/`: one valid and one invalid spec per rule, with expected issues |
| Rules (built-in and custom) | Fixtures declared on the rule, run by `apiward rules test` |
| Diff / breaking changes | Paired before/after specs with expected classifications |
| End-to-end | Golden-file outputs (text/JSON/SARIF) for sample repos with multiple APIs and split files |
| Performance | `bench/` budgets in CI |
| Cross-runtime | Test matrix: Node LTS, Bun, Deno, headless browser |

---

## 11. Risks

| Risk | Mitigation |
|---|---|
| YAML parser bugs give wrong results | Gate on yaml-test-suite; fuzz against `JSON → YAML → parse` round trips; ship JSON support first |
| JSON Schema 2020-12 hard corners (`$dynamicRef`, `unevaluated*`) | Official suite; may ship them after the rest of 2020-12 if needed |
| Building parsers delays product value | Order the work: JSON → JSONPath → JSON Schema → YAML, so JSON specs work early |
| JS rules too slow over worker boundaries | Batching, compact node views, timings; move hot community rules into Tier 1 functions |
| Performance budget missed in TypeScript | Swappable parser interface; a WASM parser is possible later without changing the engine API (ADR 0001) |
| Format-pack interface shaped too closely around OpenAPI | Write a GraphQL pack spike (types + change catalog, no full parser) before freezing the interface at v1.0 |
| Shared concepts become a lowest common denominator | Keep them few; format-specific types remain the default for rules; add a concept only when two formats need it |
