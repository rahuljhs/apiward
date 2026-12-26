# Writing rules

Apiward comes with [built-in rules](reference.md). Add your own to check your team's API style guide. Most rules are a few lines of YAML.

## Your first rule

This one requires lower-case paths with dashes:

```yaml
# .apiward.yaml
apis:
  bookshop: { entry: openapi.yaml }

rules:
  shop/kebab-case-paths:
    message: "{{property}} must be kebab-case"
    why: One naming style makes URLs predictable for everyone who uses our APIs.
    severity: error
    given: "$.paths[*]~"
    then: { function: pattern, match: "^(/([a-z0-9-]+|\\{[A-Za-z]+\\}))+$" }
```

- **The name** is `<your prefix>/<rule>`. Prefixes of built-in rules, such as `apiward/`, are reserved.
- **`given`** selects what to look at.
- **`then`** says what must be true of it.
- **`message`** is what people see. **`why`** is printed below it, and **`howToFix`** says what to do about it.

You can try rules live in the [playground](https://rahuljhs.github.io/apiward/).

## Selecting: `given`

**By kind.** This is the easiest, and works however your files are split up:

```yaml
# .apiward.yaml
rules:
  shop/get-has-summary:
    message: Every GET needs a summary
    given: { type: Operation, method: get }
    then: { field: summary, function: truthy }
  shop/query-parameters-snake-case:
    message: "{{value}} must be snake_case"
    given: { type: Parameter, in: query }
    then: { field: name, function: casing, type: snake }
```

`type` is the OpenAPI object: `Operation`, `PathItem`, `Parameter`, `RequestBody`, `Response`, `MediaType`, `Schema` and so on. Narrow it down with:

| Filter | Example |
|---|---|
| `method` | `{ type: Operation, method: [post, put] }` |
| `key`: the name it sits under | `{ type: Response, key: { match: "^[45]" } }` |
| `where` | `{ type: Schema, where: request }` |
| `parent` | `{ type: Schema, parent: Parameter }` |
| Any property | `{ type: Parameter, in: header, required: true }` |

**By concept**, for rules that apply to both OpenAPI and GraphQL: `{ concept: Field }` selects schema properties and GraphQL fields. The concepts are `Operation`, `Type`, `Field`, `Argument`, `EnumValue`, `Deprecation` and `Description`.

**By path**, with [JSONPath](https://www.rfc-editor.org/rfc/rfc9535):

| Path | Selects |
|---|---|
| `$.paths[*]['get', 'post']` | All GET and POST operations |
| `$.paths[*]~` | The names of the paths: `~` at the end selects names |
| `$..[?@.type == 'array']` | Everything with `type: array` |
| `$.paths[*][*].responses[?key(@) >= '400']` | Error responses. `key(@)` is the name a value sits under |
| `$..[?type(@.enum) == 'array']` | Everything with a list of enum values |

`match(key(@), 'am.*')` in a filter compares the whole name, and `search(key(@), 'am')` finds a part of it. Their patterns are [I-Regexp](https://www.rfc-editor.org/rfc/rfc9485), a small dialect: `^` and `$` are ordinary characters, and there is no `\d` or `\w`. Apiward tells you about a pattern that can't work.

Paths see through `$ref`, also into other files, and return each place once. To look at the file as written, set `resolved: false`.

## Checking: `then`

`field` picks a property of what was selected, such as `summary` or `info.contact`. `field: "@key"` is its name. Without `field`, the selected value itself is checked. `then` can be a list of checks.

| Function | Passes when the value | Options |
|---|---|---|
| `truthy`, `falsy` | is present and not empty, or the opposite | |
| `defined`, `undefined` | is present, or absent | |
| `pattern` | matches a regular expression | `match`, `notMatch` |
| `casing` | is written in a style | `type`: `camel`, `pascal`, `kebab`, `snake`, `macro`, `cobol`, `flat` |
| `enumeration` | is in a list | `values` |
| `length` | has a length (text, list, object) or size (number) within limits | `min`, `max` |
| `hasKey` | has a property | `key` |
| `keys` | has the right properties | `required`, `allowed`, `pattern` |
| `or`, `xor` | has at least one, or exactly one, of some properties | `properties` |
| `schema` | is valid against a JSON Schema | `schema` |
| `alphabetical` | is sorted | `keyedBy` |
| `unique` | appears only once among everything selected | |
| `refTarget` | has a `$ref` that points to an allowed place | `allow`, `deny` |

Most functions ignore a missing value. To require it, add a `truthy` or `defined` check.

## All fields of a rule

| Field | |
|---|---|
| `given`, `then`, `message` | Required |
| `secret` | Instead of these three: a regular expression for [tokens of your own](secrets.md#tokens-of-your-own), which looks at every value and never shows it |
| `severity` | `error`, `warn` (default), `info`, `hint` or `off`, or one per context: `{ dev: info, ci: error }` |
| `why`, `howToFix`, `docs` | Why it matters, what to do about it, and a link to your style guide |
| `category` | `compliance`, `security`, `design` (default; `security` for a rule with `secret`), `naming`, `docs`, `governance` or `lifecycle` |
| `formats` | `[openapi]` or `[graphql]`, if the rule is for one only |
| `versions` | `["2.0"]`, `["3.0", "3.1"]`, or `["3"]` for all 3.x, if the rule is for some versions only |
| `resolved` | `false` to ignore what `$ref` points to |
| `tests` | See below |

In `message` you can use `{{property}}` (the name of the place), `{{value}}`, `{{path}}` (the full location), `{{error}}` (what the function found) and `{{description}}`.

## Testing rules

Give a rule small example files: some that must pass, and some that must fail in a certain place.

```yaml
# .apiward.yaml
rules:
  shop/get-has-summary:
    message: Every GET needs a summary
    given: { type: Operation, method: get }
    then: { field: summary, function: truthy }
    tests:
      pass: [fixtures/good.yaml]
      fail:
        - file: fixtures/bad.yaml
          expect: [{ pointer: /paths/~1books/get }]
```

```bash
npx apiward rules test
```

## Rules in TypeScript

When YAML isn't enough, write a function. This needs **Node 26 or later**.

```ts
// rules/list-has-limit.ts
export default {
  id: "shop/list-has-limit",
  severity: "warn",
  why: "Lists without a limit get slow as data grows.",
  given: { type: "Operation", method: "get" },
  check(operation: any, ctx: any) {
    const names = (operation.parameters ?? []).map((p: any) => (p.$ref ? ctx.resolve(p.$ref) : p)?.name);
    if (!names.includes("limit")) ctx.report({ message: "This list needs a `limit` parameter" });
  },
};
```

```yaml
# .apiward.yaml
rules:
  shop/list-has-limit: { module: ./rules/list-has-limit.ts }
```

`check` gets the selected value as plain data, and a context:

| | |
|---|---|
| `ctx.report({ message, at })` | Report a problem. `at` is optional: `ctx.pointer("parameters", 0)` points inside the selected value |
| `ctx.resolve(ref)` | What a `$ref` points to, also in another file of the API; `undefined` if there is nothing. It starts at the file of the selected value, so it can't follow a `$ref` that is inside a value from another file |
| `ctx.options` | `options:` from the configuration |
| `ctx.api`, `ctx.version`, `ctx.format`, `ctx.context` | The API's ID, its specification version, `openapi` or `graphql`, and `dev` or `ci` |

A rule must be a single file without imports. It runs in a sandbox: it can't read files, use the network or start programs, so a rule pack can't harm your machine.

## Sharing rules

To use the same rules in several projects, put them in a **rule pack**: a folder with an `apiward-pack.yaml`.

```yaml
# apiward-pack.yaml
name: "@acme/api-standards"
version: 1.0.0
extends: [apiward:recommended]
rules:
  acme/operation-tags:
    message: Every operation needs a tag
    given: { type: Operation }
    then: { field: tags, function: truthy }
```

Instead of listing rules, `rules:` can name files: `rules: [rules/*.yaml, rules/*.ts]`.

Use it from a folder or from npm:

```yaml
# .apiward.yaml
extends:
  - ./standards                       # a folder in this repository
  - npm:@acme/api-standards@^1        # after npm install --save-dev @acme/api-standards
```

npm packs are pinned in `apiward.lock`, which you commit. When you update a pack, `check` stops until you review the change and run `npx apiward lock`.

Later entries win: packs in order, then your project's `rules:`, then the `rules:` of a single API. `npx apiward explain --api <name>` [shows the result](configuration.md#what-applies-to-an-api), and where each severity comes from.
