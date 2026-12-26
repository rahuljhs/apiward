# Flows

Which part of Apiward to use, and when. All of them use the same rules and the same `.apiward.yaml`.

| You want to | Use | Flow |
|---|---|---|
| Write or change an API | The editor, `check --watch`, the playground | [1](#1-write-an-api) |
| Let clients start before the API exists | `mock` | [10](#10-mock-an-api) |
| Stop mistakes before they are merged | The GitHub Action, or `check` and `diff` in CI | [2](#2-review-a-change) |
| Start with an API that has a lot of problems | `baseline` | [3](#3-adopt-it-on-an-existing-api) |
| Break clients on purpose | A waiver with a reason, or a new version | [4](#4-make-a-breaking-change) |
| Have the same rules in many repositories | A rule pack | [5](#5-share-rules-between-teams) |
| Check APIs of many teams in one place | `serve` | [6](#6-check-centrally-before-a-deployment) |
| Publish an API with a gateway | `serve`, `apiward:kong` | [7](#7-publish-with-a-gateway) |
| Get to a newer OpenAPI version | `upgrade` | [8](#8-move-to-a-newer-openapi-version) |
| Use your Spectral ruleset, or replace Spectral | `extends`, `import spectral` | [9](#9-use-a-spectral-ruleset) |

```mermaid
flowchart LR
  write["1 · Write<br/>editor, check --watch"] --> review["2 · Review<br/>check + diff on the pull request"]
  review --> precheck["6 · Precheck<br/>the central team's mandatory rules"]
  precheck --> gateway["7 · Gateway<br/>its own rules, then deploy"]
  review -. "breaks clients" .-> decide["4 · Accept it with a reason,<br/>or make a new version"]
  decide -.-> review
```

You don't need all of them. One team with one repository has enough with 1 and 2.

## 1. Write an API

1. `npx apiward init` finds the descriptions in the repository and writes `.apiward.yaml`.
2. See problems while you type in [VS Code and other editors](editors.md), or on each save with `npx apiward check --watch`.
3. `npx apiward check --fix` corrects what has only one sensible answer, such as a misspelled field.

Without a project, paste the description in the [playground](https://rahuljhs.github.io/apiward/). It stays in your browser.

More: [Getting started](getting-started.md)

## 2. Review a change

```mermaid
flowchart LR
  pr["Pull request"] --> check["check<br/>is it correct?"]
  pr --> diff["diff<br/>does it break clients?"]
  check --> comment["One comment,<br/>marks at the lines"]
  diff --> comment
  comment --> result{"Errors or<br/>breaking changes?"}
  result -- no --> merge["Merge"]
  result -- yes --> fix["Correct it, or accept it"]
```

On GitHub the [Action](../action/README.md) does all of this. Elsewhere, run two commands:

```bash
npx apiward check --context ci
npx apiward diff --base origin/main
```

More: [CI](ci.md)

## 3. Adopt it on an existing API

1. `npx apiward check` shows what there is.
2. `npx apiward baseline` records it. Commit the files in `.apiward/baselines`.
3. From now on only **new** problems fail. Run `baseline` again after you corrected some, and the list gets shorter.

More: [Getting started](getting-started.md#3-already-have-a-long-list-of-problems)

## 4. Make a breaking change

`diff` fails, and prints a line that starts with `to accept:`. There are three ways on:

| Situation | What to do |
|---|---|
| It can be done without breaking clients | Follow the advice in the output, such as adding a field instead of renaming one |
| The clients know, or there are none | Put the line in `.apiward/waivers.yaml`, with a reason. Reviewers see it in the pull request |
| Clients need time | Make a new version next to the old one |

For a new version:

1. Add it with `supersedes: orders-v1`, and set the old one to `status: deprecated`. `diff` lists what differs between them, and doesn't fail for it.
2. See who still calls the old one, with [`apiward retirement traffic.har`](retirement.md). When nobody uses it, set it to `status: retired` and merge that.
3. Then remove it.

Meanwhile, [the documentation in your pages](embed.md#versions-or-several-apis) can show both, for readers to choose.

More: [Breaking changes](breaking-changes.md)

## 5. Share rules between teams

1. Write the rules of your style guide [in YAML or TypeScript](rules.md), with examples that `npx apiward rules test` runs.
2. Publish them as an npm package, or keep them in a folder.
3. Each repository has `extends: [apiward:recommended, "npm:@acme/api-standards@^1"]`. `apiward.lock` pins what is used, so a new version doesn't surprise anyone.

More: [Sharing rules](rules.md#sharing-rules)

## 6. Check centrally before a deployment

For a platform team that doesn't want to add files to every repository. The teams send only their descriptions.

```mermaid
sequenceDiagram
  participant T as Team's pipeline
  participant A as Apiward service
  participant R as Rules in git (central team)
  R->>A: .apiward.yaml with the mandatory rules
  T->>A: POST /v1/precheck with the new version
  Note over T,A: and, if it should look for breaking changes,<br/>the previous version as "base"
  A-->>T: pass, or the reasons why not
  T->>T: deploy, or stop
```

1. The central team keeps `.apiward.yaml` in a repository, and says there what is mandatory: `gate: { mandatory: [specification, breaking-changes, acme/*] }`.
2. It runs [the container image](service.md) with that folder.
3. Each pipeline sends its description, and goes on only if `pass` is true. Other findings are in the answer, but don't stop it.
4. Descriptions that need other rules, such as the ones for a gateway, name a [rule set](configuration.md#rule-sets): `"ruleset": "kong"`.
5. A breaking change that is intended is sent again with `acceptBreaking: "the reason"`, if the central team allows that with `acceptBreaking: true`.

More: [Service](service.md)

## 7. Publish with a gateway

```mermaid
flowchart LR
  backend["Backend's<br/>description"] --> p1["precheck<br/>your rules"]
  p1 --> tags["Add the<br/>gateway's tags"]
  tags --> p2["precheck<br/>the gateway's rule set"]
  p2 --> compare["compare<br/>(optional)"]
  compare --> deploy["deck gateway sync"]
```

The gateway's version of a description has other paths, servers and security on purpose. So it is checked with a rule set of its own, and `POST /v1/compare` says whether the backend does what it promises.

More: [Gateways](gateways.md), [the rules for Kong](kong.md)

## 8. Move to a newer OpenAPI version

1. `npx apiward upgrade openapi.yaml --dry-run` says what changes, and what you have to look at.
2. `npx apiward upgrade openapi.yaml` goes one version further: 2.0 → 3.0 → 3.1 → 3.2. Comments stay.
3. `npx apiward diff --base main` shows that clients don't notice.

More: [Upgrading OpenAPI](upgrading.md)

## 9. Use a Spectral ruleset

1. Use your ruleset as it is with `extends: [./.spectral.yaml]`, or convert it with `npx apiward import spectral`. Both list what can't be used.
2. `npx apiward check`, and compare with what Spectral said.
3. Add `diff`, which Spectral has no counterpart for.

More: [Spectral rulesets](from-spectral.md)

## 10. Mock an API

1. `npx apiward mock openapi.yaml` answers as the description says, with its examples or made-up data. When you save the file, the answers change.
2. Clients send their requests to it. One that breaks the contract gets the API's own error with the reasons, or `422` if the description has none for it.
3. For a whole team, one server can take descriptions over HTTP: `APIWARD_TOKEN=<secret> npx apiward mock --uploads ./mocks --host 0.0.0.0`.

To look at the answers without installing anything, choose **Docs** in the [playground](https://rahuljhs.github.io/apiward/) and open an operation. The same view can be [in your own pages](embed.md).

More: [Mocks](mock.md)

## GraphQL

Flows 1 to 6 work for GraphQL schemas too. List the files: `catalog: { format: graphql, files: ["schema/**/*.graphql"] }`. `upgrade`, `compare`, `mock` and `apiward:kong` are for OpenAPI only.
