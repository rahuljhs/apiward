# Configuration

Apiward reads `.apiward.yaml` from the current folder or a parent folder. `npx apiward init` writes one. New to Apiward? Begin with [Getting started](getting-started.md).

```yaml
# .apiward.yaml
# yaml-language-server: $schema=https://cdn.jsdelivr.net/npm/apiward/schema/config-v1.json
extends:
  - apiward:recommended
  - ./standards

apis:
  orders-v1:
    entry: specs/orders/v1/openapi.yaml
    status: deprecated
  orders-v2:
    entry: specs/orders/v2/openapi.yaml
    supersedes: orders-v1
    rules:
      apiward/error-responses: error      # only for this API
  catalog:
    format: graphql
    files: ["schema/catalog/**/*.graphql"]

rules:
  apiward/operation-description: { severity: { dev: info, ci: error } }
  apiward/info-license: off
  acme/kebab-case-paths:
    message: "{{property}} must be kebab-case"
    given: "$.paths[*]~"
    then: { function: pattern, match: "^[a-z0-9/{}-]+$" }
```

The second line gives you completion and checking in editors that support YAML schemas. An unknown field is an error, so typos don't go unnoticed. If you name files, as in `npx apiward check openapi.yaml`, this file isn't used: they are checked with the specification's rules and `apiward:recommended`. To use it for them too, name it: `npx apiward check openapi.yaml --config .apiward.yaml`. A file that belongs to an API (`entry` or `files`) is then checked as that API, with its own rules, gate, baseline and waivers.

## Fields

| Field | Default | |
|---|---|---|
| `apis` | | Your APIs, by a name you choose |
| `extends` | `[apiward:recommended]` | [Rule packs](rules.md#sharing-rules) and [Spectral rulesets](from-spectral.md#use-it-as-it-is), in order. `apiward:kong` adds [the rules for Kong](kong.md), `apiward:agents` [those for APIs that AI agents use](agents.md), and `apiward:secrets` [those for leaked credentials](secrets.md). `[]` runs only the specification checks and your own rules |
| `rules` | | Severities of existing rules, and [your own rules](rules.md) |
| `context` | `dev` | Which severity applies when a rule has one per context. `--context ci` overrides it |
| `gate` | none | What is [mandatory](service.md#decide-what-is-mandatory), for `serve` and for the exit codes of `check` and `diff`. An API can have its own |
| `rulesets` | none | Other rules by name: see [Rule sets](#rule-sets) |
| `service` | | For `apiward serve`: [OAuth 2](service.md#oauth-2) |
| `waivers` | `.apiward/waivers.yaml` | Where [waivers](#waivers) are |
| `apiward` | any | The versions of Apiward this project accepts, such as `^0.3.0` |

Each API has:

| Field | |
|---|---|
| `entry` | The main file of an OpenAPI description. Files it refers to are included |
| `files` | For GraphQL: the schema files. Use `entry` or `files`, not both. Patterns such as `**/*.graphql` skip folders such as `node_modules`, `vendor`, `dist` and `build`, unless they start there: `vendor/shop/**/*.graphql`. `apiward diff --base` needs the files in git |
| `endpoint` | For GraphQL: where the API is called, such as `/shop/graphql` or `https://api.example.com/graphql`. [`apiward verify`](verify.md#graphql) compares the requests there. Default: any path that ends with `/graphql` |
| `kong` | [decK files](kong.md#plugins-in-a-file-of-their-own) with this API's plugins, such as `[kong/plugins.yaml]`. `apiward:kong` reads them with the description, and so do [`apiward:secrets`](secrets.md) and rules with `secret` |
| `format` | `openapi` or `graphql`. Usually detected |
| `rules` | Severities for this API only |
| `ruleset` | The [rule set](#rule-sets) for this API, instead of the rules above |
| `tools` | `{ maxCharacters: 40000 }`: `apiward check` and [`apiward tools`](agents.md#a-limit-for-ci) fail if the API is larger |
| `status` | `active` (default), `deprecated` or `retired`. A retired API [can be removed](breaking-changes.md#removing-an-api) |
| `sunset` | The last day of a deprecated API, such as `2027-06-30`. Its [mock](mock.md) sends it |
| `supersedes` | The API this one replaces: see [A new version of an API](breaking-changes.md#a-new-version-of-an-api) |
| `baseline` | Where its [baseline](#baselines) is. Default: `.apiward/baselines/<name>.json` |

`formats`, `shared`, `remote`, `output`, `mock`, and an API's `generated` are accepted but **do nothing yet**, and a message says so. They are reserved for planned features.

## Rule sets

One list of rules doesn't always fit every description: what goes to a gateway needs other checks than the backend's own. Give such rules a name:

```yaml
extends: [apiward:recommended, ./standards]      # for every API without a rule set

rulesets:
  kong:
    extends: [apiward:kong]
    rules:
      acme/rate-limit:
        message: "Every published API needs a rate limit"
        given: $
        then: { field: x-kong-plugin-rate-limiting, function: truthy }
    gate: { mandatory: [specification, kong/*, acme/rate-limit] }

apis:
  orders: { entry: openapi.yaml }
  orders-gateway: { entry: gateway.yaml, ruleset: kong }
```

- **A rule set takes over nothing** from `extends`, `rules` and `gate` above. What it lists is what runs, and always the checks of the specification. For rules that both need, name the same [pack](rules.md#sharing-rules) in both, such as `./standards`.
- `extends` is optional: a rule set can have only rules of your own, also [from a Spectral file](from-spectral.md#use-it-as-it-is). Unlike at the top, nothing is extended when it is left out.
- An API's own `rules` and `gate` come on top of its rule set.
- `onlyFor: ["*-gateway"]` limits which APIs a request to the [service](service.md#rule-sets) can name it for.
- `check`, `baseline`, the editor and the [service](service.md#rule-sets) all follow it. A request to the service can also name a rule set, so the API doesn't have to be listed.
- Waivers are for the whole project.
- `npx apiward explain --api orders-gateway` [shows what applies](#what-applies-to-an-api) to one API.

## Severities

`error` fails the check. `warn`, `info` and `hint` are shown but don't fail it. `off` turns a rule off. Locked specification rules can't be turned off; see the [reference](reference.md).

A severity for a rule that doesn't exist, or whose pack isn't in `extends`, does nothing, and neither does a built-in pack without rules for the format of any API that uses it, such as `apiward:kong` for a GraphQL schema. `apiward check` says so and suggests the right name, but doesn't fail, unless you add [`--strict-config`](ci.md#mistakes-in-the-config).

## What applies to an API

With packs, rule sets, contexts and settings for single APIs, it isn't always obvious what an API is checked with. `npx apiward explain --api orders` shows it:

```
orders: OpenAPI 3.1.0
  Description: specs/orders.yaml
  Rule set:    none: the rules of the project
  Extends:     apiward:recommended    28 rules
               @acme/standards 1.2.0  2 rules (standards/apiward-pack.yaml)
  Baseline:    .apiward/baselines/orders.json (no such file)
  Waivers:     .apiward/waivers.yaml

  58 rules run with the context ci: 20 error, 27 warn, 11 info
     28  specification                                  18 error, 8 warn, 2 info
     28  apiward:recommended                            1 error, 18 warn, 9 info
      2  @acme/standards (standards/apiward-pack.yaml)  1 error, 1 warn

  Rules of the project, and those with a severity that it sets:
    error  acme/title                     @acme/standards (standards/apiward-pack.yaml)
    error  apiward/operation-description  apiward:recommended; severity from .apiward.yaml:4 (dev: warn, ci: error)
    warn   acme/version                   @acme/standards (standards/apiward-pack.yaml); severity from .apiward.yaml:12

  Turned off:
    apiward/property-description  apiward:recommended; off unless the project sets a severity

  Not for this API:
    acme/type-name  only for GraphQL

  The other 55 are built-in rules as they are; --all lists them

  Gate: only these fail (.apiward.yaml:6)
    specification     18 rules with the severity error
    acme/*            2 rules
    traffic/*         not known here: needs recorded traffic (apiward verify)
    breaking-changes  not known here: needs an earlier version (apiward diff --base <git-ref>)
```

- These are the rules that `check` runs. As with `check`, `--context ci` chooses the severities, and a mistake in the config stops it.
- With a rule ID, it only says what becomes of that rule: `npx apiward explain acme/title --api orders`. Without `--api`, `explain` says what a rule checks and why.
- `--all` also lists the built-in rules that the project didn't change. A file written with `--output` always has them.
- If the description can't be read, it shows the rest and what is wrong, and the exit code is 3.

`--format json` always has every rule. Fields can be added to it, but `version` stays 1 as long as the ones below keep their meaning:

| Field | What it has |
|---|---|
| `root`, `config`, `context` | The address of the project's folder, the config file, and the severity context. All other files are relative to `root`, with `/` |
| `rule` | The rule ID, if one was given. `rules`, `off` and `notApplicable` then have only that rule |
| `notes` | What in the config does nothing or can't be used |
| `apis` | One entry for each `--api`, with the fields below |
| `api`, `format`, `version` | The name, `openapi` or `graphql`, and the version. `null` if that isn't known |
| `entry` or `files`, `kong` | The files of the API |
| `problems` | Why no rule can run: `message`, and `file` and `line` if they are known. Otherwise empty |
| `ruleset` | The name of its [rule set](#rule-sets), or `null` |
| `packs` | `name`, `kind` (`built-in`, `local`, `npm` or `spectral`), how many `rules` run and how many `severities` it decides. `applies` is `false` if it has nothing for this format and version |
| `rules`, `off` | The rules that run, and those that are turned off: `id`, `category`, `severity`, `from`, `severityFrom`, `locked`, and with a gate `mandatory`. `byContext` has the severities for each context, if they differ. `keptOn` is there if the config turns off a locked rule, which has no effect |
| `from`, `severityFrom` | `kind`: `specification`, `built-in`, `tools-limit`, `pack`, `spectral`, `config` or `api` (set for this API alone), with `name`, `file` and `line` if there are any. A `severityFrom` of the kind `rule` means that nothing changes the rule's own severity |
| `notApplicable` | Rules of the project, and rules with a severity in the config, that don't run for this API. `why`: `format`, `version`, `pack` (not in `extends`), `limit` (no `tools.maxCharacters`) or `verify` (only `apiward verify` looks at it), and what it `needs` |
| `gate` | `null`, or its `file` and `line`, `acceptBreaking`, `requireBase`, and the `mandatory` entries: `entry`, the `rules` that it stands for, and `checkedBy` (`check`, `diff` or `verify`). `applies` is `false` if there is nothing in it for this API |
| `baseline`, `waivers` | `file`, and whether it `exists` |

What takes a readable description, such as `rules`, is `null` if there are `problems`.

## Waivers

A waiver accepts one problem in one place, with a reason. Put it in `.apiward/waivers.yaml`:

```yaml
- rule: apiward/error-responses
  api: orders-v1
  pointer: /paths/~1orders/get
  reason: Old endpoint, removed with v1
  owner: "@orders-team"
  expires: 2027-03-31
```

`pointer` covers that place and everything inside it. In it, `/` inside a name is written `~1`. `api`, `owner` and `expires` are optional. A problem in one of the API's [`kong` files](kong.md#plugins-in-a-file-of-their-own) also needs `file`, such as `file: kong/plugins.yaml`. An expired waiver stops working and is reported. So is one that can't be used, for example with a misspelled field or a date that doesn't exist: it accepts nothing until it is corrected.

Or write it next to the problem in the API description:

```yaml
x-apiward-waive:
  - rule: apiward/error-responses
    reason: Old endpoint, removed with v1
```

The same file accepts [intended breaking changes](breaking-changes.md#accepting-an-intended-change).

## Baselines

`npx apiward baseline` records today's problems for each API in `.apiward/baselines/`, so `check` fails only on new ones. Commit these files. Run it again after fixing problems, to remove them from the list.

Moving lines around doesn't affect a baseline, and neither does a newer OpenAPI version: the specification rules get new names (`oas3.1/…` becomes `oas3.2/…`), but baselines and waivers know them by both. Only in `rules:` and `gate:` do you have to change them. From Swagger 2.0 to 3.0, `definitions` and so on also move, so run `baseline` again for what was in there. Use `npx apiward check --show-suppressed` to see baselined and waived problems.

## Which files to commit

All of them: `.apiward.yaml`, `.apiward/waivers.yaml`, `.apiward/baselines/` and `apiward.lock`.
