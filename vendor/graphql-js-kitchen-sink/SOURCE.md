# graphql-js kitchen-sink SDL (vendored data)

- Source: https://github.com/graphql/graphql-js, `src/__testUtils__/kitchenSinkSDL.ts` (tag `v16.15.0`)
- Commit: `2b4f68feaed36fd3b221764a467c6fa78a0c9797`
- License: MIT (see `LICENSE`, from the same commit)
- Retrieved: 2026-12-17
- Copied: the template string exported as `kitchenSinkSDL`, unescaped (`` \` `` → `` ` ``) into `kitchen-sink.graphql`.
- Used by: `packages/format-graphql/test/corpus.test.ts`. It exercises every SDL construct but is **not a valid schema** (it references undefined types and directives on purpose), so it is used for parsing only.
- Why v16 and not v17: v17's copy uses the `DIRECTIVE_DEFINITION` location, a proposal that is not in the September 2025 spec.
