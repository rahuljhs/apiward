# CI

Two commands cover a pull request. They work the same everywhere:

```bash
npx apiward check --context ci
npx apiward diff --base origin/main
```

| Exit code | Meaning |
|---:|---|
| 0 | Fine |
| 1 | `check` found errors, or an API is larger than the [limit of `tools`](agents.md#a-limit-for-ci) |
| 2 | `diff` found breaking changes that weren't accepted |
| 3 | Nothing was checked: invalid configuration, a file that can't be read, an unknown base, or an `--api` that doesn't exist. With `--strict-config` also [a mistake in the config](#mistakes-in-the-config); then everything was checked, and there is a report |

`--context ci` lets a rule be stricter in CI than on your machine: `apiward/operation-description: { severity: { dev: info, ci: error } }`.

## GitHub Actions

Use the [Apiward Action](../action/README.md). It runs both commands, writes one comment, and marks the lines in the pull request.

## GitLab CI

```yaml
include:
  - remote: https://raw.githubusercontent.com/rahuljhs/apiward/v0.53/gitlab/apiward.yml
```

This adds [a job](../gitlab/apiward.yml) to merge request pipelines. It runs both commands, and the merge request lists what fails under its test results. To change something, such as the image or the stage, add a job named `apiward` with only that to your `.gitlab-ci.yml`.

The job installs the newest patch of the version in the address. Set the variable `APIWARD_VERSION` to an exact version, so that a new release doesn't change the result. If your rules come from npm packages, the job has to install them:

```yaml
apiward:
  before_script: [npm ci]
```

GitLab instances that can't reach GitHub can keep a copy of the file.

## Other systems

You need Node 24 or later, and the commit to compare with. Many systems fetch only the newest commit, so `diff` can't find the base. Fetch it first:

```bash
git fetch --depth=1 origin main
npx apiward diff --base FETCH_HEAD
```

If a system can't run Node, it can ask [Apiward as a service](service.md).

## Projects with many APIs

```bash
npx apiward check --base origin/main
```

This checks only the APIs that changed since `origin/main`, and names the others. An API counts as changed when any file it uses did, also one that it refers to, its baseline, or its decK files. A change to the config, the waivers or the rules counts for every API, and so does anything that git can't compare.

Run `check` without `--base` on the main branch. Some results change although no file did: a waiver expires, or a new version of Apiward finds more.

## Reports for other tools

```bash
npx apiward check --format sarif --output apiward.sarif   # code scanning
npx apiward check --format junit --output apiward.xml     # the test results of GitLab, Jenkins, Azure DevOps, CircleCI
npx apiward check --format json                           # your own scripts
npx apiward diff --base origin/main --format markdown     # a changelog
```

With a [`gate`](service.md#decide-what-is-mandatory), the JSON of `check` has `mandatoryRulesThatFail` for each API that has one, and `mandatory: true` on the issues that make it fail.

`diff` has `--format junit` too. In these reports a failed test is a problem that makes the command fail. Warnings and accepted breaking changes are skipped tests, and an API without problems is one test that passed.

## How a definition is reached

A problem is reported where it is written, which can be a file that no operation names itself. With `--trace`, the JSON reports of `check` and `diff` also say which operations lead there, and through which references:

```bash
npx apiward check --format json --trace
npx apiward diff --base origin/main --format json --trace
```

This is what a change in `Order` gets, a schema in `schemas/order.yaml`:

```json
{
  "trace": {
    "uses": [
      {
        "name": "GET /orders",
        "uri": "openapi.yaml",
        "pointer": "/paths/~1orders/get",
        "hops": [
          {
            "uri": "openapi.yaml",
            "pointer": "/paths/~1orders/get/responses/200/$ref",
            "to": { "uri": "openapi.yaml", "pointer": "/components/responses/Orders" }
          },
          {
            "uri": "openapi.yaml",
            "pointer": "/components/responses/Orders/content/application~1json/schema/$ref",
            "to": { "uri": "schemas/order.yaml", "pointer": "/Order" }
          }
        ]
      }
    ]
  }
}
```

| Field | What it has |
|---|---|
| `uses` | The 3 closest operations, each with one of the shortest ways. For a problem in a path item itself, `name` is the path. If the path item is behind a `$ref`, `pointer` is that of the path |
| `hops` | The references in order: where each is written, and the definition that it leads `to`. The problem is in the last definition. Empty if it is in the operation itself |
| `more` | How many other operations lead there |
| `atLeast` | `true` if the description is so large that not all of these were counted |
| `cycle` | The definition refers to itself, directly or through others. This is a reference that leads back to it, or to a definition around it. The hops never go around in circles |

A problem stays one problem, however many operations lead to it, and nothing else in the report changes. Addresses are written as in the rest of the report: `check` has the whole address of a file, and `diff` the path from the project's folder.

In `diff`, a trace leads to `after`, or to `before` if there is no `after`. It has the operations that the change is about: for a change in what clients send, those that take the schema in a request.

It is an option because it makes the report 2 to 3 times as large. The other formats don't have it, nor do the [service](service.md) and the [tools for AI agents](mcp.md).

Some things have no trace, or an incomplete one:

- What no operation leads to, such as `info`, or a component that isn't used. Security schemes too: operations name them without a reference.
- What only an extension (`x-…`) refers to.
- A `$dynamicRef` counts as a reference to the schema that it names. Other schemas that can take its place aren't listed for it. The `mapping` of a discriminator counts, but not schemas that only extend the one with the discriminator.
- An operation that is more than 50 references away is only counted. When all traces for an API are longer than 20 million characters, the operations of the least severe problems are only counted too.
- GraphQL has no `$ref`, so there are no traces.

## What a new version of Apiward changes

A new version, another rule or another severity can change the results without a change to your API. To see how, keep the JSON report of the old one and compare:

```bash
npx apiward check --format json --output before.json
npm install --save-dev apiward@latest
npx apiward check --compare before.json
```

```text
agents/money-has-currency  116 → 96  20 gone
agents/page-says-more        0 → 1   1 new

Compared with before.json: 20 gone, 1 new, 312 in both (--all lists them)
```

A rule with many that are gone may have been corrected, or may have stopped working. `--all` lists each one. `--format json` has the same lists as `gone`, `new` and `severityChanged`, for example for a comment on the pull request that updates Apiward.

- The exit code is 0 for any result, as this only compares. It is 3 if an API can't be checked.
- [Baselined and waived](configuration.md#baselines) issues count too: accepting one doesn't make it go away.
- An API that is only in one of the two runs isn't compared, and the result says so.
- If a rule gets another name, its issues are gone under the old one and new under the new one. If your API changed in between, that shows up too, so compare on the same commit.

## Mistakes in the config

Some mistakes in `.apiward.yaml` don't stop a check: a misspelled rule, a rule whose pack isn't extended, or a waiver or baseline that can't be used. `check` warns about them on stderr. The JSON report has them in `configWarnings`, and SARIF in `toolConfigurationNotifications`. JUnit reports leave them out.

A waiver [in an API description](configuration.md#waivers) that can't be used, for example because of a misspelled field, counts as such a mistake too, also when you check a file without a config. In the text report it is below the issues.

```bash
npx apiward check --strict-config   # exit code 3 if there are any, with a complete report
```

The GitHub Action has the input `strict-config: true` for this. Leave it off if a config has to work with several versions of Apiward: a rule that only the newer one knows is a mistake for the older one.
