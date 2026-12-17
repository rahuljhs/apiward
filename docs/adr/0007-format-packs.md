# 0007: Format packs: a format-neutral core, with OpenAPI as the first pack

- Status: Accepted
- Date: 2026-12-17

## Context

Specward starts with OpenAPI, but teams also describe APIs in GraphQL SDL, AsyncAPI, Arazzo and protobuf. For each format, linting and breaking-change detection are usually separate tools with separate configs (see [landscape](../landscape.md)): graphql-eslint plus graphql-inspector, Spectral plus oasdiff. buf shows that one tool can do both well for one format.

The parts of Specward that make it different (rule layering, baselines, waivers, version lineage, reports, LSP, the browser host) have nothing to do with a specific format. Only parsing, references, the meaning of each node, spec compliance and breaking-change rules do.

If the core assumes OpenAPI (`$ref`, `paths`, JSON/YAML only), adding GraphQL later means a rewrite.

## Decision

1. The **core is format-neutral**. Everything specific to a format lives in a **format pack** behind one interface (below).
2. **OpenAPI is implemented as a format pack** using only that public interface, from day one. If the interface isn't good enough for OpenAPI, it isn't good enough.
3. All formats share **one document model**: a tree of `object` / `array` / `scalar` nodes with source ranges. Formats that aren't JSON/YAML (GraphQL SDL, protobuf) parse their own syntax and map it onto this model, keeping each node's original syntax kind (e.g. `ObjectTypeDefinition`).
4. Each pack defines a **semantic type tree** (OpenAPI: Operation, Parameter, Schema…; GraphQL: ObjectType, Field, Argument, EnumValue…). Packs also map their types onto a small set of **shared concepts** so a rule can work across formats:

   | Shared concept | OpenAPI | GraphQL | AsyncAPI | Protobuf |
   |---|---|---|---|---|
   | `Operation` | operation | Query / Mutation / Subscription field | operation | rpc |
   | `Type` | schema | object / input / interface / union type | message payload schema | message |
   | `Field` | schema property | field / input field | payload property | field |
   | `Argument` | parameter | argument | channel parameter | — |
   | `EnumValue` | enum entry | enum value | enum entry | enum value |
   | `Deprecation` | `deprecated: true` | `@deprecated` | `deprecated: true` | `deprecated = true` |
   | `Description` | `description` | description string | `description` | leading comment |

   Rules that use shared concepts (e.g. "fields are camelCase", "deprecations need a reason") run on every format. Rules that use format-specific types run only on that format.
5. **Breaking-change classification** uses a shared **input/output** distinction. OpenAPI's request/response asymmetry and GraphQL's input/output asymmetry are the same idea: widening an input is safe, narrowing it is breaking, and the reverse holds for outputs. Each pack supplies the format-specific change catalog on top.
6. Built-in format packs ship in the repo and follow the zero-dependency rule (ADR 0002), so GraphQL and protobuf need hand-written parsers.
7. Format packs are **trusted code** that runs in-process, like the engine. Rule packs are untrusted and sandboxed. Third-party format packs are supported but must be installed explicitly; they are never fetched implicitly as part of a rule pack.

### Format pack interface (draft)

```ts
interface FormatPack {
  id: string;                                   // "openapi", "graphql", "asyncapi"
  detect(uri: string, head: Uint8Array): number;// confidence 0–1, for init/auto-detection
  parse(bytes: Uint8Array, uri: string): ParseResult;     // → shared Node tree + syntax kinds
  references(doc: Document): Reference[];       // $ref, GraphQL `extend type`, proto imports
  assemble(api: ApiSpec, host: Host): ApiGraph; // entry+refs (OpenAPI) or file set (GraphQL)
  version(graph: ApiGraph): string;             // "3.1.0", "October2021", "proto3"
  types: SemanticTypeTree;                      // format types + shared-concept mapping
  compliance(version: string): Rule[];          // built-in locked rules, with spec citations
  diff: ChangeCatalog;                          // change kinds + breaking/risky/safe per direction
  printer?: SourceEditor;                       // source-preserving edits for quick fixes
}
```

## Consequences

- The MVP still ships **OpenAPI only**, but the engine, rules, baselines, waivers, diff framework, reports, LSP and web host are format-neutral from the first commit.
- Adding a format means writing a pack: parser, semantic types, compliance rules and a change catalog. No changes to the core.
- Rule authors get cross-format rules ("every operation has a description") alongside format-specific ones.
- A project can mix formats: `orders-rest-v2` (OpenAPI) and `orders-graph` (GraphQL) in one config, report and baseline.
- Zero-dependency format packs mean more parsers to write. Planned order, by cost and demand: AsyncAPI (reuses the JSON/YAML and JSON Schema code) → GraphQL SDL (~1.5–2k-line parser) → Arazzo → protobuf (where buf is already strong).
- The shared concepts must stay small; we only add one when at least two formats have a clear equivalent.

## Alternatives considered

- **OpenAPI-specific core, separate tools for other formats later:** faster to start, but repeats today's split-tool problem and means a rewrite later.
- **Convert other formats into OpenAPI:** lossy (GraphQL unions and interfaces, protobuf `oneof`, AsyncAPI channels), and issues would point at generated content rather than the user's source.
- **Wrap existing tools** (graphql-inspector, buf): breaks the zero-dependency rule, and gives inconsistent rules, results and reports across formats.
