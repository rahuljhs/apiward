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
| 3 | Nothing was checked: invalid configuration, a file that can't be read, or an unknown base |

`--context ci` lets a rule be stricter in CI than on your machine: `apiward/operation-description: { severity: { dev: info, ci: error } }`.

## GitHub Actions

Use the [Apiward Action](../action/README.md). It runs both commands, writes one comment, and marks the lines in the pull request.

## GitLab CI

```yaml
apiward:
  image: node:26
  rules:
    - if: $CI_PIPELINE_SOURCE == "merge_request_event"
  script:
    - git fetch --depth=1 origin "$CI_MERGE_REQUEST_DIFF_BASE_SHA"
    - npx --yes apiward@0.26 check --context ci
    - npx --yes apiward@0.26 diff --base "$CI_MERGE_REQUEST_DIFF_BASE_SHA"
```

Name the version, so that a new release doesn't change the result. If Apiward is in your `package.json`, run `npm ci` and leave it out: `npx apiward` then uses that one.

## Other systems

You need Node 24 or later, and the commit to compare with. Many systems fetch only the newest commit, so `diff` can't find the base. Fetch it first:

```bash
git fetch --depth=1 origin main
npx apiward diff --base FETCH_HEAD
```

If a system can't run Node, it can ask [Apiward as a service](service.md).

## Reports for other tools

```bash
npx apiward check --format sarif --output apiward.sarif   # code scanning
npx apiward check --format json                           # your own scripts
npx apiward diff --base origin/main --format markdown     # a changelog
```
