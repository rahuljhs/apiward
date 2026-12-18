# Known issues

Bugs found but not fixed yet, so they don't get lost. Add an entry when a bug
is found and not fixed in the same change; remove it in the commit that fixes
it (and say so in the commit message).

Each entry: what's wrong, how it was found, a minimal repro, impact, and where
the fix probably goes.

## Open

**OpenAPI 3.2: a file referred to only by its published address isn't loaded.**
With `$self: https://example.com/apis/main`, `$ref: https://example.com/apis/shared#/…`
finds a local file whose `$self` is that address only if another, relative `$ref` (by
file path) loads it. Otherwise the reference is listed as not checked
(`apiward/remote-ref-unchecked`, info). Found while writing the `$self` support. The fix
probably goes in `packages/format-openapi/src/assemble.ts`: map addresses next to `$self`
to files next to the document.

**OpenAPI 3.2: replacing `query` parameters with an equivalent `querystring` parameter is
reported as breaking.** The same URLs can stay valid, but `apiward diff` sees the query
parameters removed and, if it is required, a new parameter. Waive it if the query string
didn't change. Found while adding `querystring`. The fix probably goes in `params()` in
`packages/format-openapi/src/diff/catalog.ts`: compare the parameters with the properties
of the querystring schema.

## Fixed

| Fixed in | Issue | Found by |
|---|---|---|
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
