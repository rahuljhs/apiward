# 0009: GraphQL spike: what the format-pack interface needs before v1.0

- Status: Proposed
- Date: 2026-12-17

## Context

NFR-EXT-3 asks for a GraphQL spike before the `FormatPack` interface (ADR 0007) is frozen at v1.0. The spike had to cover the semantic types and the change catalog. OpenAPI alone can't show whether the interface is really format-neutral. GraphQL is the most different format on the roadmap:

- it has its own syntax;
- an API is a set of files rather than an entry file plus `$ref`s;
- names are resolved schema-wide;
- validation is mostly cross-file.

The spike is `packages/format-graphql` (`@apiward/format-graphql`). It is built only on the public interface as of commit d89bc40, which added `assembleFiles`, `ApiGraph.roots`, `recommended` and `diff`. It contains:

| Part | What it does |
|---|---|
| SDL parser | Hand-written for the September 2025 spec. Covers descriptions, block strings, `\u{…}` escapes, surrogate pairs, `extend`, interfaces implementing interfaces, repeatable directives and `@oneOf`. It parses into the shared node tree with UTF-16 ranges. |
| Merged schema model | Combines all files with `extend` applied. Every element keeps its file, JSON pointer and node. |
| Compliance rules | 12 locked rules with verified anchors into spec.graphql.org/September2025. They cover unique names, extension targets, reserved `__` names, known types, input/output positions, root operation types, non-empty types, union members, interface implementation (covariance, arguments, transitive interfaces), directive definitions, locations and repetition, deprecated required inputs, input-object non-null cycles and `@oneOf`. |
| Change catalog | 28 kinds, classified by the input/output direction model. |

### Results on real schemas

| Schema | Size | Full check | Findings |
|---|---|---|---|
| GitHub (octokit/graphql-schema v16.0.0) | 1.52 MB | 75 ms (parse 18 ms) | 0 |
| GitHub v15.26.1 | 1.22 MB | 57 ms | 2, both real: `EnterpriseOwnerInfo` defines `repositoryDeployKeySetting` and `repositoryDeployKeySettingOrganizations` twice. Fixed upstream in v16. |
| Saleor (BSD-3) | 1.08 MB | 50 ms | 0 |
| SWAPI (vendored) | 36 KB | — | 0 |
| graphql-js v16.15.0 kitchen sink (vendored) | — | — | Parses with 0 diagnostics. It is not a valid schema by design, so the corpus test only parses it. |

The graphql-js **v17** kitchen sink fails to parse, correctly. It uses the `DIRECTIVE_DEFINITION` location, which is a proposal and not part of the September 2025 spec.

The diff of GitHub v15.26.1 → v16.0.0 took 78 ms, including assembling both revisions. It found 1,799 changes: 50 breaking, 61 risky and 1,688 safe. The breaking changes include:

- the removed `AnnouncementBannerI` interface;
- `Enterprise.announcement`;
- `PullRequestParameters.allowedMergeMethods` changing from `[String!]` to an enum list.

## Decision

Keep the interface. These parts worked unchanged:

- **`parse` / `ParseResult` / `Diagnostic`.**
- **The shared node tree.** Definitions are keyed by name (`/types/User/fields/email`), so pointers, and therefore fingerprints and baselines, survive reordering.
- **`assembleFiles` + `ApiGraph.roots`.**
- **`RuleContext.reportAt` and `RuleVisitors.end`.** Schema-wide rules run once on a merged model, cached per graph in a `WeakMap`.
- **The diff contract.** `ChangeCatalog`, `RawChange.subject`, and per-direction `classify`, where the `"none"` direction is useful for type-system-only elements.

Before freezing the interface at v1.0, make these changes, roughly in order of importance:

1. **`ApiGraph.entry` should be optional when `roots` is set.** `checkApi` stops when there is no `entry`, and crash reports point at it. For a file set the "entry" is arbitrary; the spike uses the first file. The engine should use `roots[0]` for file sets and treat `entry` as meaningful only for entry-plus-references formats.

2. **Add a discriminator to `TypeDef`.** A map whose values have different kinds can't give each value its own semantic type. GraphQL's `types` map mixes objects, inputs and enums; AsyncAPI and protobuf will hit the same problem. The spike works around it with distinct property names (`fields` / `inputFields` / `values`). Proposal: `TypeDef.select?: { key: string; types: Record<string, string> }`. The walker would read `key` on the node (e.g. `kind: "INPUT_OBJECT"`) to choose the child type.

3. **Let packs say where shared concepts are.** `Operation` (a field of the query, mutation or subscription root type) and `Deprecation` (`@deprecated`) depend on name resolution, not on tree shape, so a structural type tree can't express them. Proposal: `FormatPack.concepts?(graph): Iterable<{ concept; doc; pointer; node }>`, computed from the pack's own model, which the engine merges into the visit stream for FR-FMT-4 rules.

4. **Separate "references the walker follows" from "names a rule can resolve".** `refOf` returns `undefined` for GraphQL, because following named types during the walk would visit each type many times. As a result, `RuleContext.resolve` can't take a rule from a field's type to its definition. Proposal: `FormatPack.resolveName?(graph, name): Target | undefined`, exposed on `RuleContext`. Custom Tier 1 rules need it for GraphQL selectors such as "fields whose type is a connection".

5. **Give `Diagnostic` an optional severity.** The engine treats every diagnostic as an error. `graphql/executable-definition` (a query inside a schema file) should be a warning, and so should YAML's unknown tags and duplicate keys.

6. **Document what `version` means for formats without an in-document version.** The pack returns the spec edition it validates against (`"2025"`). A config field `apis.<id>.version` would let a team pin an older edition.

7. **Document or tighten `classify` fallbacks.** When a kind doesn't list a direction, `classify` falls back to `both` and then `breaking`. Catalogs must spell out `none`, or the default should be `safe` for `none`. This easily causes misclassification; the spike lists every direction it uses.

8. **Smaller items:**
   - `ChangeSide` could take an optional `key`, to point at a name the way `reportAt(…, keyOf)` does. `reportAt` needs the parent node for that, which every pack will have to carry.
   - Extension pointers (`/typeExtensions/0/...`) are index-based. They shift if extensions are reordered; key them by name if baselines on extensions turn out to matter.

## Consequences

- Before v1.0, the GraphQL pack exists as a working spike: parser, compliance rules, diff, real-world corpus. It isn't wired into the CLI or config until FR-FMT-9 (v1.x).
- Items 1–5 are interface changes that must land before the freeze. Items 6–8 are documentation or additive.
- Named types are plain strings in the tree, not `$ref`s. Rules that need definitions use the merged model, or `resolveName` once item 4 exists.

## Alternatives considered

- **A synthetic merged document as `entry`.** One tree for the whole file set would avoid `roots`. It was rejected because issue locations must point at real files, and every node would need two locations.
- **Following named types as references during the walk.** This makes `resolve` work for free. It was rejected because the walker would visit each type once per use, and types keep the semantic type of their first use rather than their own.
- **Converting SDL to introspection JSON** and validating that. It was rejected because positions, extensions and per-file locations are lost.
