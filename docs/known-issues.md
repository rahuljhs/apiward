# Known issues

Bugs found but not fixed yet, so they don't get lost. Add an entry when a bug
is found and not fixed in the same change; remove it in the commit that fixes
it (and say so in the commit message).

Each entry: what's wrong, how it was found, a minimal repro, impact, and where
the fix probably goes.

## Open

### `apiward diff` misses an API that was removed from the config

- **What's wrong:** `diff --base` only looks at the APIs in the current `.apiward.yaml`. Removing an API from the config (with or without deleting its spec) is not reported, and the exit code is 0.
- **Found:** 2026-12-18, while building the GitHub Action.
- **Repro:** commit a config with APIs `a` and `b`; remove `b` from the config and delete its spec; run `apiward diff --base HEAD`. It reports only `a` and exits 0.
- **Related:** if the spec is deleted but the config still lists it, `diff` says "not a recognized API description" (exit 3) instead of saying the file is missing.
- **Impact:** a PR that deletes a whole API passes the breaking-change check, including in the GitHub Action.
- **Fix probably goes in:** `diffProject` in `packages/cli/src/diff.ts`: also read the config at the base revision and report APIs that are gone. `status: retired` should probably make the removal allowed; a rename of the API's ID should not count as a removal.

## Fixed

| Fixed in | Issue | Found by |
|---|---|---|
| 2026-12-18 | GraphQL default values weren't type-checked (`first: Int = "ten"`), nor were argument values of applied directives (`@deprecated(reason: 5)`) or default values that expand forever (spec `InputObjectDefaultValueHasCycle`) | Writing the playground's GraphQL sample |
| 2026-12-18 | GitHub Pages doesn't serve dotfiles, so the playground's sample `.apiward.yaml` was a 404 and the 404 page was loaded as the config | `web-smoke.ts --url` against the live site |
| 2026-12-18 | A playground share link pasted into an open tab didn't load (hash-only navigation) | Browser smoke test |
| 2026-12-18 | A spec opened by URL in the playground didn't follow its own relative `$ref`s | Node tests of URL mode |
| 2026-12-18 | `apiward init` wrote a `$schema` URL (`apiward@1`) that doesn't exist yet | Preparing the SchemaStore entry |
| 2026-12-18 | Tier 3 rules could reach the network on Node 24 (no `--allow-net`); now refused there | CI on Node 24 |
