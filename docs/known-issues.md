# Known issues

Bugs found but not fixed yet, so they don't get lost. Add an entry when a bug
is found and not fixed in the same change; remove it in the commit that fixes
it (and say so in the commit message).

Each entry: what's wrong, how it was found, a minimal repro, impact, and where
the fix probably goes.

## Open

### Some patterns with `\1` are only checked on very short texts

- **Found by:** the review of the fix for slow patterns.
- **Repro:** `pattern: ^(['"]?)(\w+\s*)+\1$` and the example `hello world foo`.
- **Impact:** low. The issue says that the pattern takes too long to check, although this text wouldn't. The same goes for the regular expressions of rule files. None of the 728 patterns of the public descriptions that we test with refers to a group.
- **Fix:** a better estimate of the steps in `packages/engine/src/schema/match.ts`: count the ways through this text instead of any with its length.

### A very long chain of schemas takes `diff` more than twice as long when it is twice as long

- **Found by:** measuring a hostile input test for #131.
- **Repro:** 64,000 schemas under `x-s`, each with a property `next` that refers to the next one, and a changed `description` in the second version. `apiward diff` takes about 5 seconds, and 1 second for 32,000. Measured on a busy computer, so the exact times can differ.
- **Impact:** a file of several megabytes that is made for this keeps `diff` or `serve` busy for seconds. Real descriptions don't have such chains.
- **Fix:** not looked into yet. It is in the normal comparison (`packages/format-openapi/src/diff/schema.ts`), as it is the same without `--descriptions`.

### Thousands of findings below a very long name take minutes

- **Found by:** a hostile input test for #226.
- **Repro:** an OpenAPI 3.1 schema whose name has 100,000 characters, with 5,000 properties of `type: nope`. The file has less than a megabyte, and `check` takes about a minute. With a name of 10 characters it takes a tenth of a second.
- **Impact:** a file that is made for this keeps `check` busy, and `serve` until its time limit. Real descriptions don't have such names.
- **Fix:** each finding has the whole pointer, which is written and read again for its fingerprint (`Reporter` in `packages/engine/src/engine.ts`). A limit on the length of all pointers together would stop it, or a fingerprint that goes on from the one of the parent.

### A chain of 1,000 schemas under `not` stops `diff`

- **Found by:** writing the hostile input test for #214.
- **Repro:** `S0: { not: { $ref: "#/components/schemas/S1" } }` and so on up to `S999`, with another `maxLength` in the last one. `apiward diff` ends with "Maximum call stack size exceeded" and exit code 3. The same chain under `items` works. `if` and other conditions go the same way in the code, but weren't tried.
- **Impact:** low. Nothing is missed without a word, and real descriptions don't have such chains.
- **Fix:** `hasChanges` in `packages/format-openapi/src/diff/schema.ts` compares what is inside a condition with a call for each level.

### `diff` compares only the first `multipleOf` of several in an `allOf`

- **Found by:** the review of #216.
- **Repro:** `{ type: integer, allOf: [{ multipleOf: 2 }, { multipleOf: 3 }] }` that becomes `{ type: integer, multipleOf: 4 }` is a `constraint-tightened` "from 2 to 4". The old schema took multiples of 6, so 4 is new and 6 is gone.
- **Impact:** low. The change is reported, but its kind and message can be wrong, and a change of the second `multipleOf` alone is missed. We know of no real description with two.
- **Fix:** compare with the smallest number that is a multiple of all of them, in `packages/format-openapi/src/diff/schema.ts` (`scalar`).

### A valid OpenAPI 3.1 schema with 200 levels has an error

- **Found by:** the review of #253.
- **Repro:** a schema with 200 nested `type: object` and `properties`, in an OpenAPI 3.1 file. `apiward check` reports `oas3.1/schema-valid` far inside, because "schema references are nested too deeply". With 100 levels, and in OpenAPI 3.0, it passes.
- **Impact:** low. We know of no real description that is nested so deeply.
- **Fix:** `MAX_DEPTH` in `packages/engine/src/schema/compile.ts` counts references, and the official schema for 3.1 needs several for each level. Being over it should be `unchecked`, as when the stack overflows, and not an error.

## Fixed

| Fixed in | Issue | Found by |
|---|---|---|
| 0.53.0 | A GraphQL description with 200,000 empty lines took 14 seconds to read | The review of #212 |
| 0.53.0 | A GraphQL schema with thousands of nested lists, in a type or a default value, crashed Apiward instead of being reported | Hostile input tests for #212 |
| 0.53.0 | `apiward/likely-typo` took 20 seconds for a schema that requires 5,000 names and has 5,000 other properties | A hostile input test for #187 |
| 0.53.0 | `files: [vendor/shop.graphql]` found no file: folders such as `vendor`, `dist` and `build` were skipped even if the config named them | Trying the GraphQL rules on public schemas |
| 0.50.1 | `function: casing` with `type: camel` or `pascal` took hours for a name with 60 digits, and so did a regular expression such as `^(a+)+$` in a rule file | The fix for the `pattern` of a schema |
| 0.50.1 | A rule with `function: schema` and its own `message` said that a value was wrong when the schema only took too long to check | The same |
| 0.50.0 | A `pattern` such as `^(a+)+$` could keep `check` or the mock busy for hours, and `serve` until its time limit | The limit on the steps of a validation |
| 0.49.1 | Schemas that refer to the next one twice took twice as long at each level, so a small file could keep `check` or the mock busy for hours, and `serve` until its time limit | Review of the fix for #125 |
| 0.45.0 | A `pattern` that isn't a regular expression wasn't reported, made `examples-valid` crash when there was an example, and gave the mock's callers a 500 and then a wrong 422 | [#125](https://github.com/rahuljhs/apiward/issues/125) |
| 0.43.0 | OpenAPI 3.1: references that are relative to an `$id` weren't followed, and `$ref: "#"` below one meant the whole file | Review of 0.42.0 |
| 0.43.0 | `ctx.resolve` in a TypeScript rule found other files only if another rule had selected something in them | [#108](https://github.com/rahuljhs/apiward/issues/108) |
| 0.43.0 | A rule whose `match()` or `search()` pattern can't work selected nothing, without saying why | [#109](https://github.com/rahuljhs/apiward/issues/109) |
| 0.42.0 | OpenAPI: `apiward diff` reported a new `anyOf` of `required` lists as breaking when the schema already required one of them (`label` that becomes `subject` or `label`) | A test with real agents: they weakened a correct schema because of it |
| 0.42.0 | OpenAPI: `apiward diff` didn't compare the responses of webhooks and callbacks | Adding callbacks |
| 0.42.0 | OpenAPI: `apiward diff` took `oneOf: [{ type: integer }, { type: number }]` for a list of types, although it refuses integers | A test of 0.41.0 |
| 0.42.0 | OpenAPI 3.1: a file that only a `$dynamicRef` names wasn't read, and `apiward check` didn't say so when a `$dynamicRef` leads nowhere | Review of 0.41.0 |
| 0.42.0 | OpenAPI: a long `oneOf` that thousands of schemas share kept `apiward diff` busy for a minute, and thousands of made-up type names for seconds | Hostile input for the fixes above |
| 0.41.0 | OpenAPI: `apiward diff` missed `additionalProperties` that went from missing or `true` to a schema, or back | Making known changes to small descriptions |
| 0.41.0 | OpenAPI: `apiward diff` kept only the first of several security requirements with the same scheme, so it missed a removed one, and took another order for a change | Same |
| 0.41.0 | OpenAPI: `apiward diff` didn't compare callbacks and servers, and missed a webhook payload that was removed | Same |
| 0.41.0 | OpenAPI: `apiward diff` missed that a parameter moved from `schema` to `content` or to another media type, and that `allowReserved` was removed | Same |
| 0.41.0 | OpenAPI: `apiward diff` reported a property removed from a request with `additionalProperties: false` as risky; now it is breaking | Same |
| 0.41.0 | OpenAPI 3.1: a `$ref` to an `$anchor` was refused by `apiward check`, and `apiward diff` said nothing about what it couldn't compare behind it, nor behind a `$dynamicRef` | Same |
| 0.41.0 | OpenAPI: `apiward diff` reported `minLength: 0`, `minItems: 0`, `enum: [true, false]` on a boolean, a list of types written as `anyOf`, and `200` that became `2XX` as breaking | Same |
| 0.30.1 | A chain of 1,000 references stopped `apiward check` and `apiward upgrade` ("Maximum call stack size exceeded") | Writing the hostile input test for `kong/circular-schemas` |
| 0.30.1 | `apiward diff` missed changes behind more than 64 references or `allOf` members, without saying so. Now it compares up to 2,000, and more is an error. `allOf` members that share schemas took exponential time | Testing the fix for long chains of references |
| 0.30.1 | A few kilobytes of schemas that share others in `oneOf`, `anyOf` or `allOf` kept `check`, `diff` or `upgrade` busy for hours, and a parameter with an array of itself stopped `diff` with "Maximum call stack size exceeded" | Review of the fix for long chains of references |
| 0.30.1 | `discriminator-property-required` could warn about a schema that inherits the property through more than eight others, and Kong rules stopped after 20 references | Testing the fix for long chains of references |
| 0.30.1 | `apiward upgrade` took quadratic time on a minified file: 18 seconds for 5,000 schemas | Testing the fix for long chains of references |
| 0.30.0 | `kong/circular-schemas` missed a few circles that decK refuses, and reported a few that it accepts: 41 of 1,000 generated sets of schemas. Now it goes through the references as decK's library does, and agrees on 7,000 | Comparing it with decK 1.71.0 on generated schemas |
| 0.28.1 | A file of a few kilobytes made of `""` stopped Apiward: recognising GraphQL took exponential time, so `apiward serve`, the editor and the playground hung on it. Four other patterns took quadratic time on long input | Code scanning (CodeQL) |
| 0.28.0 | Windows: rules in TypeScript ran without reporting anything (the sandbox made file URLs that are wrong there, and skipped a module it didn't load without an error); the GitHub Action couldn't install Apiward on a Windows runner; links in its comment could have absolute paths; output had `\` in paths | The first test run on Windows in CI |
| 0.25.0 | Spectral rules for OpenAPI 3 only (`formats: [oas3]`) also ran on Swagger 2.0, and those for 2.0 only were left out | Trial run of the service with the rulesets of Azure and Adidas |
| 0.25.0 | `apiward:kong` passed descriptions that decK refuses: circular schemas (Stripe), a `$ref` in an extension, and an address that can't be read in the second server | Trial run: 154 real descriptions through decK and Kong |
| 0.19.0 | `apiward init` took schema files in YAML for GraphQL APIs (652 "APIs" in medusa), listed test data and a copy of every old release, and didn't find GraphQL schemas | Running it in 12 open-source projects (`scripts/projects.ts`) |
| 0.19.0 | YAML with a quoted string or a list in brackets that isn't indented strictly was refused, so `apiward diff` couldn't read old revisions of harbor and moby. Now a warning, `yaml/under-indented` | Same |
| 0.19.0 | OpenAPI: `apiward diff` reported `format: int64`, int32 to int64 and the limits of a 64-bit integer in requests as breaking (6,000 times in netbox), and a changed type a second time as a changed format | Same |
| 0.19.0 | `apiward diff --base` started a git process for each file: a minute for an API split into hundreds of files | Same |
| 0.19.0 | `apiward check` printed 28,000 lines for a large API. Now the first few problems of each rule, and a count of the rest | Same |
| 0.19.0 | Code samples that an `x-` extension includes with `$ref` were reported as syntax errors | Same |
| 0.17.0 | OpenAPI: `apiward diff` didn't compare how a field of a form is written (`encoding` in OpenAPI 3, `collectionFormat` of an `in: formData` parameter in 2.0), such as a list that changes from `a,b` to `a=1&a=2` | Adding `request-parameter-style-changed` |
| 0.17.0 | OpenAPI: `apiward diff` took `explode` on a `deepObject` parameter for a change, although it makes no difference | Comparing forms |
| 0.17.0 | `apiward upgrade` wrote YAML into JSON that is in a `.yaml` file | Pasting JSON into the playground |
| 0.16.0 | OpenAPI: `apiward diff` reported a security scheme that only got another name as a breaking change, although clients never see the name | Upgrading real Swagger 2.0 specs and comparing them |
| 0.15.0 | OpenAPI: `apiward diff` reported breaking changes when a file was moved from 3.0 to 3.1 and only the way of writing differed: `nullable: true` against `anyOf` with `type: "null"`, `exclusiveMinimum: true` against a number, null in an `enum` | Upgrading the real specs with `apiward upgrade` and comparing them |
| 0.15.0 | OpenAPI: `apiward diff` took a schema for nullable when one of its `allOf` members was, although another one rules null out | Same |
| 0.14.0 | OpenAPI: `apiward diff` missed changes in a schema that is only used through its parent's `discriminator` (`Cat` extends `Pet` with `allOf`, and operations refer to `Pet`), and `apiward/unused-components` called such a schema unused | Writing the tests for Swagger 2.0, where this is the only way to have variants |
| 0.14.0 | OpenAPI: `apiward diff` missed changes in how a list or object is written in a parameter (`style`, `explode`), and an OAuth flow that was removed | Same |
| 0.13.1 | `check --fix` added `required: true` to a path parameter that had it misspelled (`requred: true`), and then left both. The playground's Fix all did the same with `operationId`, `parameters`, tags and path parameters. Now mistakes are corrected first, and nothing is added where a mistake remains | Putting mistakes in correct files and repairing them: the file has to be what it was (`packages/cli/test/repairs.test.ts` keeps doing it) |
| 0.13.1 | GraphQL: when a type's definition was misspelled, its correct uses were changed to the misspelled name (`check --fix` did so for capitals) | Same |
| 0.13.1 | OpenAPI: Fix all changed a correct name in `required` to match a misspelled property. It is now only a suggestion | Same |
| 0.13.1 | A fix could put quotes around a value that had none and needs none (`urn:a:b`) | Same |
| 0.13.0 | OpenAPI: a `$ref` that no longer leads anywhere (a typo, a deleted file) was compared as "parameter removed" or "allows any type", which passes `apiward diff` for requests; now `reference-lost`. Repairing one could look breaking | Making the same known changes to split and single-file versions of real specs (`packages/cli/test/split.test.ts` keeps doing it) |
| 0.13.0 | OpenAPI: moving `oneOf`/`anyOf` variants to files and changing one in the same edit was reported as a variant removed and another added, not as the change itself | Same |
| 0.13.0 | OpenAPI: moving schemas that a discriminator's `mapping` points to into files was reported as `discriminator-changed` | Same |
| 0.12.0 | OpenAPI: `apiward diff` missed changes in `allOf` when an earlier member set the same keyword: `type`, `enum`, limits, `items`, `additionalProperties`, `oneOf`/`anyOf`, `if`/`then`. Reordering members could look like a change | Making known changes to real specs, one at a time (`packages/cli/test/changes.test.ts` keeps doing it) |
| 0.12.0 | OpenAPI: `apiward diff` missed `oneOf`/`anyOf` being added or removed, changes in variants when `oneOf` became `anyOf`, and names in `required` that no property describes. GitHub's own API had 3 such breaking changes | Same |
| 0.12.0 | GraphQL: `apiward diff` missed changed types of directive arguments, a directive that is no longer `repeatable`, an input that became `@oneOf`, and defaults that were added or removed | Same |
| 0.12.0 | `apiward diff` reported changes at the line where a value starts (in YAML, often the line below the name; in GraphQL, the description above it), and removed `$ref`ed parameters, bodies and responses at the shared definition | Same |
| 0.12.0 | When `apiward diff` couldn't read a file, it didn't say why and ended with "✔ No breaking changes" (exit code 3 was right). A broken referenced file was compared as "allows anything", which could pass | Same |
| 0.11.0 | Every syntax error was reported at line 1 (YAML, JSON and GraphQL) | Putting typos in real specs (`packages/cli/test/typos.test.ts` keeps doing it) |
| 0.11.0 | OpenAPI: a misspelled field was marked at its value, which often starts on the next line | Same |
| 0.11.0 | OpenAPI: misspelled keywords in 3.1 schemas, names in `required` and formats passed without a message, because the specification allows any word there; now `apiward/likely-typo` | Same |
| 0.10.0 | GraphQL: when a field, argument or type was defined twice, mistakes inside the second one weren't reported, and the duplicate was marked at the first one's line | The user, editing the playground's sample |
| Playground, until 2026-12-18 | For some minutes after an update, a browser that had been there before could mix old and new files. The engine then didn't load and no spec showed any problems, with only a small message at the bottom | The user, after 0.9.0; now each version has its own folder, and a load failure is shown in the results |
| Playground, until 2026-12-18 | The page had no styling in light mode | The first Linux run of a check that needs the layout; now both modes are tested, on pull requests too |
| 0.4.1 | OpenAPI 3.1 and 3.2: mistakes inside a schema in another file (`type: strin`) weren't reported | Writing a test for `$self` |
| 0.4.1 | OpenAPI 3.2: a file that was only referred to by its published address (`$self`) wasn't loaded | Writing the `$self` support |
| 0.4.1 | OpenAPI 3.2: replacing `query` parameters with an equivalent `querystring` form was reported as breaking | Adding `querystring` |
| 0.3.0 | JSONPath in custom rules didn't look through `$ref`, so in a spec split into files a rule like `$.paths[*].get` silently checked nothing; `schema` checks didn't look into nested `$ref`s either | Comparing imported rules with Spectral |
| 0.2.2 | `oneOf`/`anyOf` variants sharing a title were matched wrongly, so an unchanged spec could report breaking changes (OpenAI's did on every revision); inserting an inline variant reported type changes in the others | Replaying real API histories |
| 0.2.2 | Changes were missed behind a `$ref` inside `prefixItems`, `patternProperties`, `contains`, `propertyNames`, `unevaluated*`, `not`, `if`/`then`/`else` and `dependentSchemas`, and in a property's second definition when two `allOf` members define it | Checking oasdiff's findings on Plaid's history |
| 0.2.2 | Media types differing only in parameters (`application/json;stream=watch`) were treated as one, hiding changes in the second | Replaying Kubernetes's history |
| 0.2.2 | Reordering a discriminator mapping, or editing a description inside `prefixItems`, `not` and similar keywords, counted as a change | Replaying real API histories |
| 0.2.1 | `apiward diff` missed an API removed from the config (exit 0), and treated a spec that moved to another path as a new API, so breaking changes made in the same PR passed. A deleted spec that was still configured got a misleading message | Building the GitHub Action |
| 2026-12-18 | GraphQL default values weren't type-checked (`first: Int = "ten"`), nor were argument values of applied directives (`@deprecated(reason: 5)`) or default values that expand forever (spec `InputObjectDefaultValueHasCycle`) | Writing the playground's GraphQL sample |
| 2026-12-18 | GitHub Pages doesn't serve dotfiles, so the playground's sample `.apiward.yaml` was a 404 and the 404 page was loaded as the config | `web-smoke.ts --url` against the live site |
| 2026-12-18 | A playground share link pasted into an open tab didn't load (hash-only navigation) | Browser smoke test |
| 2026-12-18 | A spec opened by URL in the playground didn't follow its own relative `$ref`s | Node tests of URL mode |
| 2026-12-18 | `apiward init` wrote a `$schema` URL (`apiward@1`) that doesn't exist yet | Preparing the SchemaStore entry |
| 2026-12-18 | Tier 3 rules could reach the network on Node 24 (no `--allow-net`); now refused there | CI on Node 24 |
