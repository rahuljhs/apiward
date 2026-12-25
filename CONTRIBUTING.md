# Contributing to Apiward

The most useful contributions right now are reports from real APIs: a false alarm, a problem or breaking change that was missed, or a step in the [docs](docs/README.md) that didn't work. Open an issue with a small example.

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

npm run test:web            # the playground and the documentation for other pages, in Chrome
npm run docs:images         # its screenshots in docs/images, after a visible change

npm run bench:fetch         # download the pinned Stripe and GitHub specs (once)
npm run bench               # check them against the performance budgets, and show where the time goes
npm run bench:ui            # the same for the documentation, in Chrome
```

Code style: erasable TypeScript only (no enums, namespaces or constructor parameter properties), because Node strips types rather than compiling them.

## Releasing (maintainers)

From an up-to-date `main`:

```bash
npm run release patch               # or minor, major, or a version such as 1.0.0-rc.1
npm run release patch -- --dry-run  # only show what would change
```

Or press the button: Actions → [Start a release](https://github.com/rahuljhs/apiward/actions/workflows/start-release.yml) → Run workflow. It does the same on GitHub, and stops if something else is merged right after the release's pull request.

This sets the version everywhere, runs the checks, and opens a pull request that merges itself when CI passes. [`release.yml`](.github/workflows/release.yml) then tests and builds again, publishes to npm, creates the GitHub release and its tag, moves the `v0.2`-style tag that GitHub Action users follow, and updates the listing in the [MCP registry](https://registry.modelcontextprotocol.io) from `server.json`. Versions with a suffix (`-rc.1`) go to npm's `next` tag, and don't move that tag or change the listing.

npm trusts that workflow file by name ([trusted publishing](https://docs.npmjs.com/trusted-publishers)), so there is no token to store. If a step fails, use "Re-run failed jobs". Renaming the file, the repository or the `npm` environment means setting up the trust again:

```bash
npm trust github apiward --file release.yml --repo rahuljhs/apiward --env npm --allow-publish
```

## Automation

| What | Where |
|---|---|
| Tests on Linux (Node 24 and 26), Windows, the npm package, the image, the playground in Chrome, the extension in VS Code, performance | `ci.yml`, on every pull request. `main` only takes pull requests that passed it |
| Real projects and histories, the newest VS Code and Node, tests on macOS | `weekly.yml`. A failure opens an issue |
| Updates of actions, dev dependencies and the base image | Dependabot, as pull requests |
| The release button | `start-release.yml`. Needs "Allow GitHub Actions to create and approve pull requests" in the repository's settings |
| Publishing, release notes, the `v0.x` tag, the MCP registry, then installing what was published | `release.yml` |
| Code scanning, secret scanning | GitHub's settings for the repository |

## Decisions

Significant design changes need an ADR in `docs/adr/` (use the template).

## License

Contributions are licensed under [Apache-2.0](LICENSE), like the rest. Only send what you have the right to.
