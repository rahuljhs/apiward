# Contributing to Apiward

Apiward is in the **design phase**. The most useful contributions right now are feedback on the [requirements](docs/requirements.md), [architecture](docs/architecture.md) and [mockups](docs/mockups/): open an issue or discussion.

## Ground rules

- **No runtime dependencies.** Published packages must have an empty `dependencies` field ([ADR 0002](docs/adr/0002-zero-runtime-dependencies.md)). If you think we need one, open an ADR proposal first.
- **The engine is runtime-neutral.** No `node:*` imports in `packages/engine`; use the host interface ([ADR 0006](docs/adr/0006-host-interface.md)).
- **Correctness is test-suite gated.** Changes to parsers and validators must keep the official suites in `vendor/` passing.
- **Performance is a feature.** Changes must keep the `bench/` budgets.
- **Every rule explains itself.** New rules need `why`, `docs` and `tests`.

## Development

Requirements: Node 24 or later. Node runs the TypeScript sources directly, so there is no build step.

```bash
npm install                 # installs the only dev dependencies: typescript, @types/node
npm test                    # node:test across all packages
npm run typecheck           # tsc for everything, plus tsconfig.core.json (engine and format packs, no Node/DOM types)
npm run check:deps          # zero-dependency and format-neutral-engine rules
npm run ci                  # all of the above, as CI runs it

npm run apiward -- check path/to/openapi.json          # run the CLI from source
npm run apiward -- check spec.json --format sarif      # text | json | sarif
npm run apiward -- explain oas3.1/path-params-declared

npm run bench:fetch         # download the pinned Stripe and GitHub specs (once)
npm run bench               # check them against the performance budgets
```

Code style: erasable TypeScript only (no enums, namespaces or constructor parameter properties), because Node strips types rather than compiling them.

## Releasing (maintainers)

From an up-to-date `main`:

```bash
npm run release patch               # or minor, major, or a version such as 1.0.0-rc.1
npm run release patch -- --dry-run  # only show what would change
```

This sets the version everywhere, runs the checks, commits and pushes. [`release.yml`](.github/workflows/release.yml) then tests and builds again, publishes to npm, creates the GitHub release and its tag, and moves the `v0.2`-style tag that GitHub Action users follow. Versions with a suffix (`-rc.1`) go to npm's `next` tag and don't move it.

npm trusts that workflow file by name ([trusted publishing](https://docs.npmjs.com/trusted-publishers)), so there is no token to store. If a step fails, use "Re-run failed jobs". Renaming the file, the repository or the `npm` environment means setting up the trust again:

```bash
npm trust github apiward --file release.yml --repo rahuljhs/apiward --env npm --allow-publish
```

## Decisions

Significant design changes need an ADR in `docs/adr/` (use the template).

## Sign-off

Sign off your commits (`git commit -s`) to certify the [Developer Certificate of Origin](https://developercertificate.org/). Contributions are licensed under Apache-2.0.
