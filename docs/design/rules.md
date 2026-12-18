# Apiward rules

Status: **Draft v0.1** · Requirements: FR-RU-1 … FR-RU-14

---

## 1. Layering

Rules come from layers. Each layer can add rules or tighten severities. **Only waivers can relax spec-compliance rules**, and only one issue at a time.

```
1. Spec compliance        built-in, locked          oas3.1/*, oas3.0/*, swagger2/*
2. Extended packs         extends: [...]            apiward:recommended, npm:@acme/api-standards@^2
3. Project rules          .apiward.yaml rules:     acme/plural-collections
4. Per-API overrides      apis.<id>.rules:          orders-v2 → acme/error-format: error
5. Waivers                x-apiward-waive / file   one issue, reason + owner + expiry
```

Later layers win, except that layers 2–4 can never set a compliance rule to `off`.

## 2. Rule anatomy

```yaml
rules:
  acme/error-format:                # stable ID: <namespace>/<name>
    category: design                # compliance|security|design|naming|docs|governance|lifecycle
    formats: [openapi]              # optional; see §3a
    severity: { dev: warn, ci: error }   # or a single value: error|warn|info|hint|off
    message: "{{method}} {{path}} {{code}} must use application/problem+json"
    why: >
      Consumers parse one error shape for all endpoints. RFC 9457 is the standard.
    docs: https://wiki.acme.example/api/errors
    given: $.paths[*][*].responses[?key(@) >= '400']
    then:
      field: content
      function: hasKey
      args: { key: application/problem+json }
    fix: add-problem-json-response  # optional; a built-in or pack-provided fix
    examples:
      good: fixtures/error-ok.yaml
      bad:  fixtures/error-missing.yaml
    tests:
      pass: [fixtures/error-ok.yaml]
      fail:
        - file: fixtures/error-missing.yaml
          expect: [{ pointer: "/paths/~1orders/post/responses/422" }]
```

Required fields: `given`, one of `then` / `assert` / `function`, and `message`. Recommended: `why`, `docs`, `tests`. `apiward rules lint` warns when they are missing.

## 3. The three tiers

### Tier 1: declarative (no code)

`given` (an RFC 9535 JSONPath, or a semantic selector) plus `then` (built-in functions):

| Function | Purpose |
|---|---|
| `truthy` / `falsy` / `defined` / `undefined` | Presence checks |
| `pattern` | Regex `match` / `notMatch` |
| `casing` | `camel`, `pascal`, `kebab`, `snake`, `macro`, `flat` |
| `enumeration` | Value in a fixed list |
| `length` | Min/max length of strings, arrays, objects |
| `hasKey` / `keys` | Required or allowed keys |
| `schema` | Validate the node against an inline JSON Schema |
| `unique` | No duplicates across the selection (e.g. `operationId`) |
| `xor` / `or` | Exactly one / at least one of several fields |
| `refTarget` | `$ref` points into an allowed location |

JSONPath sees through `$ref`s, also into other files, and returns each place once. Set `resolved: false` to query the entry document as written. Two functions extend the standard ones in filters: `key(@)` is the name a value sits under, and `type(@)` its JSON type (`$.paths[?search(key(@), 'admin')]`, `$..[?type(@) == 'array']`).

**Semantic selectors** are shortcuts that follow OpenAPI structure through `$ref`s and work across versions:

```yaml
given: { type: Operation }              # every operation, any version
given: { type: Schema, where: request } # schemas used in request bodies
given: { type: Parameter, in: query }
```

### Tier 2: expressions

For small logic without writing a file. Expressions use a safe JS-like subset parsed by Apiward (no `eval`, no I/O).

```yaml
acme/paginated-lists:
  given: { type: Operation, method: get }
  when:   "responses['200'].content['application/json'].schema.type == 'array'"
  assert: "parameters.some(p => p.name == 'cursor')"
  message: "List endpoint {{path}} must support cursor pagination"
```

### Tier 3: JavaScript / TypeScript

For anything else. Runs sandboxed in a separate process under Node's permission model: no files (except the rule file), network, processes or workers. **Needs Node 26 or later**: Node 24's permission model can't block network access (that arrived in Node 25, which is no longer supported), so Apiward refuses to run Tier 3 rules there (exit 3) instead of running them unsandboxed.

```ts
// rules/id-readonly.ts
import { rule } from "@apiward/rule-api";   // types only, erased at runtime

export default rule({
  id: "acme/id-readonly",
  category: "design",
  given: { type: "Schema" },
  check(schema, ctx) {
    const id = schema.properties?.id;
    if (id && !id.readOnly) {
      ctx.report({
        message: "`id` must be readOnly",
        at: ctx.pointer("properties", "id"),
        fix: { set: { readOnly: true } },
      });
    }
  },
});
```

`ctx` API: `report`, `pointer`, `resolve(ref)`, `api` (ID, status, version lineage), `version` (`3.0` / `3.1` / …), `context` (`dev` / `ci`), `options` (from config).

## 3a. Rules across API formats

Apiward is format-neutral ([ADR 0007](adr/0007-format-packs.md)). A rule reaches nodes in one of three ways:

| Selector | Example | Runs on |
|---|---|---|
| **Shared concept** | `given: { concept: Field }` | Every format that maps the concept: OpenAPI properties, GraphQL fields, AsyncAPI payload properties, protobuf fields |
| **Format type** | `given: { type: ObjectType }` with `formats: [graphql]` | That format only |
| **JSONPath** | `given: $.paths[*]` | Formats whose tree has that shape; declare `formats:` to be explicit |

Concepts available: `Operation`, `Type`, `Field`, `Argument`, `EnumValue`, `Deprecation`, `Description` (ADR 0007, 0009). TypeScript rules (Tier 3) and built-in rules use the same names: a visitor keyed `"concept:Field"` runs for every field in every format that maps it.

```yaml
# One naming rule for REST and GraphQL
acme/field-casing:
  category: naming
  given: { concept: Field }
  then: { function: casing, type: camel }
  message: "Field {{name}} should be camelCase"

# One deprecation rule everywhere: OpenAPI `deprecated: true`, GraphQL @deprecated, proto `deprecated = true`
acme/deprecation-has-reason:
  given: { concept: Deprecation }
  assert: "reason != null && reason.length > 10"
  message: "Deprecations must say what to use instead"

# GraphQL only
acme/mutations-return-payload:
  formats: [graphql]
  given: { type: Field, parent: Mutation }
  assert: "returnType.name.endsWith('Payload')"
  message: "Mutation {{name}} should return a {{name}}Payload type"
```

Tier 3 functions receive `ctx.format` and the node's `concept` and `type`, so one function can handle several formats or decline the ones it doesn't support.

If no `formats:` is declared, the engine works out from the selector which formats a rule can run on and reports a hint when a rule silently matches nothing in a project (`apiward rules lint`).

## 4. Cross-API and lifecycle rules (v1.x)

Rules with `scope: project` receive every API in the project:

```yaml
acme/shared-money-identical:
  scope: project
  function: identicalSchemas
  args: { pointer: "/components/schemas/Money" }

apiward/removed-must-be-deprecated:      # built-in lifecycle rule
  scope: lineage                          # runs on each (predecessor, successor) pair
```

## 5. Quick fixes

A fix is a structured edit that applies to the original file at the issue's location, which is why ranges are kept per file (FR-OUT-2):

```ts
type Fix =
  | { set: Record<string, unknown> }                 // add/replace keys on the node
  | { remove: string[] }
  | { insert: { pointer: string; value: unknown } }
  | { rename: { from: string; to: string } }
  | { named: string; args?: unknown };                // e.g. add-problem-json-response
```

Fixes are applied by `apiward check --fix` and offered as LSP code actions. When editing YAML, comments and formatting are preserved, because the parser keeps exact source ranges.

## 6. Rule packs

A pack is a folder or package with a `apiward-pack.yaml`:

```yaml
name: "@acme/api-standards"
version: 2.3.0
apiward: ">=1.0 <2"        # compatible engine range
extends: [apiward:recommended]
rules: { ... }              # or rules/*.yaml + rules/*.ts
fixes: fixes/*.ts
docs: docs/
```

Referenced as `npm:@acme/api-standards@^2` or a local path such as `./standards`; git refs (`github:acme/api-standards@v2.3.0`) come after v1.0 (D5). Resolved versions are pinned with content hashes in `apiward.lock`.

## 7. Testing rules

```bash
apiward rules test               # runs tests: blocks of every project/local-pack rule
apiward rules test acme/error-format --watch
apiward rules lint               # missing why/docs/tests, slow selectors, ID collisions
```

## 8. Importing a Spectral ruleset

```bash
apiward import spectral                      # .spectral.yaml in this folder
apiward import spectral rules.yaml --namespace acme --output ./acme-rules
```

This writes a rule pack (§6) that is yours to edit, and a starter `.apiward.yaml` if there is none. An existing config is never changed; the command prints the line to add.

| In the ruleset | Becomes |
|---|---|
| Rules using Spectral's core functions | Tier 1 rules with the same meaning. JavaScript filters, `@property`, `^` and aliases are rewritten as standard JSONPath |
| `extends: spectral:oas`, and severities of its rules | The matching Apiward rules with the same severities. Rules Apiward lacks are written into the pack, and Apiward rules that Spectral lacks are listed as `off` |
| Local rulesets in `extends` | Merged into the pack |

**Not imported**, and listed with the reason in the output and in the pack: rules that call your own JavaScript functions (write those as Tier 3 rules), rules for Swagger 2.0 or AsyncAPI, `overrides`, rulesets from npm or a URL, and rulesets written in JavaScript. The importer never runs a ruleset's code.

Results can differ from Spectral's in two ways: a problem in a shared component is reported once, at the component, and a rule that checks a field skips plain values that can't have one. Specification checks (`oas3.x/…`) always run, even if `oas3-schema` was off.

## 9. Naming conventions

- `oas2/…`, `oas3.0/…`, `oas3.1/…`, `oas3.2/…`: built-in OpenAPI compliance rules (locked)
- `asyncapi2/…`, `asyncapi3/…`, `graphql/…`, `arazzo1/…`, `proto/…`: built-in compliance rules of other format packs (locked)
- `diff/<format>/…`: change-catalog entries (e.g. `diff/openapi/response-property-removed`, `diff/graphql/field-removed`)
- `apiward/…`: built-in recommended rules
- `<org>/…`: custom rules; the namespace should match the pack name
