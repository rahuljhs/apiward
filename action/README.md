# Apiward GitHub Action

Checks your OpenAPI and GraphQL contracts on pull requests: rule violations, and breaking changes against the base branch. Results go into one pull request comment that is updated on every push, inline annotations, and the job summary.

See it at work on an [example pull request](https://github.com/rahuljhs/apiward-demo/pull/1) that breaks two APIs.

## Setup

Your repository needs an `.apiward.yaml`; `npx apiward init` writes one. Then add `.github/workflows/apiward.yml`:

```yaml
name: API contracts
on: pull_request

permissions:
  contents: read
  pull-requests: write   # for the comment

jobs:
  apiward:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7
      - uses: rahuljhs/apiward/action@v0.56
```

The default shallow checkout is enough: the Action fetches the base commit itself.

If your config uses npm rule packs (`extends: npm:…`), install them first with `npm ci`.

## What fails the check

| Exit code | Meaning |
|---:|---|
| 0 | No errors, and no breaking changes that aren't acknowledged |
| 1 | Rule violations with severity `error` |
| 2 | Breaking changes |
| 3 | Invalid config, unreadable spec, or the base commit couldn't be fetched |

Issues in a [baseline or waiver](../docs/configuration.md) don't fail it. For an intentional breaking change, the comment has the entry to add to the waivers file. To report without blocking merges, set `continue-on-error: true` on the step.

The first comment is posted only when something failed or the contract changed, so unrelated pull requests stay quiet. After that it is kept up to date, including when everything is fixed.

## Inputs

| Input | Default | |
|---|---|---|
| `version` | the release this Action was made for | Apiward version or npm range, or the path of a packed `.tgz` |
| `working-directory` | `.` | Where to look for `.apiward.yaml` (also in parent folders) |
| `config` | | Config file, relative to `working-directory` |
| `context` | `ci` | Severity context |
| `base` | the PR's base | Git revision to compare with. Without one, events other than pull requests and merge groups run the rules only |
| `comment` | `true` | Write the pull request comment |
| `annotations` | `true` | Show errors and breaking changes on the changed files (GitHub shows up to 10 errors and 10 warnings per step) |
| `sarif` | `false` | Upload rule results to code scanning; needs `security-events: write` |
| `strict-config` | `false` | Fail if something in the config or a waiver does nothing, such as a misspelled rule. Without it, these are warnings in the log |
| `node-version` | `26` | Node to set up. **Later steps in the job use it too.** Empty uses the Node already on the PATH (24 or later; TypeScript rules need 26) |
| `github-token` | the job's token | Used to fetch the base commit and write the comment |

## Outputs

`exit-code`, `errors`, `warnings`, `breaking`, `report-file` (Markdown) and `sarif-file`.

## Pull requests from forks

GitHub gives them a read-only token, so there is no comment. The check, the annotations and the job summary still work. Don't switch to `pull_request_target` to get the comment: custom rules and specs from the fork would then run with a token that can write to your repository.

## Several projects in one repository

Use the Action once per project with a different `working-directory` or `config`. Each gets its own comment.

## Limits

- Runs end to end on GitHub's Linux runners. Its tests also run on Windows and macOS, so it works on those runners too, but that isn't tried on GitHub itself.
