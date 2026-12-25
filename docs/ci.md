# CI

Two commands cover a pull request. They work the same everywhere:

```bash
npx apiward check --context ci
npx apiward diff --base origin/main
```

| Exit code | Meaning |
|---:|---|
| 0 | Fine |
| 1 | `check` found errors |
| 2 | `diff` found breaking changes that weren't accepted |
| 3 | Nothing was checked: invalid configuration, a file that can't be read, an unknown base, or an `--api` that doesn't exist. With `--strict-config` also [a mistake in the config](#mistakes-in-the-config); then everything was checked, and there is a report |

`--context ci` lets a rule be stricter in CI than on your machine: `apiward/operation-description: { severity: { dev: info, ci: error } }`.

## GitHub Actions

Use the [Apiward Action](../action/README.md). It runs both commands, writes one comment, and marks the lines in the pull request.

## GitLab CI

```yaml
include:
  - remote: https://raw.githubusercontent.com/rahuljhs/apiward/v0.49/gitlab/apiward.yml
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

## Mistakes in the config

Some mistakes in `.apiward.yaml` don't stop a check: a misspelled rule, a rule whose pack isn't extended, or a waiver or baseline that can't be used. `check` warns about them on stderr. The JSON report has them in `configWarnings`, and SARIF in `toolConfigurationNotifications`. JUnit reports leave them out.

```bash
npx apiward check --strict-config   # exit code 3 if there are any, with a complete report
```

The GitHub Action has the input `strict-config: true` for this. Leave it off if a config has to work with several versions of Apiward: a rule that only the newer one knows is a mistake for the older one.
