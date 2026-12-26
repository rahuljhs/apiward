# Apiward

[CONTRIBUTING.md](CONTRIBUTING.md) has the ground rules, commands and release steps. This file adds what is easy to miss.

## Before pushing

- Run `npm run ci` and read the result before you push, because a red pull request costs a full CI round.
- For changes to the playground, or to anything it bundles (the engine and the format packs), also run `npm run test:web`. `npm run ci` doesn't cover it.
- `docs/reference.md` is generated. Change the rule, then run `npm run docs:reference`.
- `contracts/` has the OpenAPI descriptions of our own services, and is generated too. They keep every rule that we recommend, also those with severity `info`, without waivers: `packages/cli/test/own-services.test.ts` checks it, and new rule sets count there by themselves. When an endpoint changes, change its `description.ts`, then run `npm run contracts`. CI fails on a breaking change; an intended one needs a waiver in `contracts/.apiward/waivers.yaml`.
- Importing `action/src/main.ts` runs the whole Action, so put code that tests need in its own module.

## Rules

- A bug you find and don't fix in the same change goes in `docs/known-issues.md`, so it isn't lost in a chat or a commit message.
- Every kind of description we support needs a sample in the playground (`packages/web/samples`), because that is where people try it first.
- Fix the code behind a code scanning alert instead of dismissing the alert. If no reasonable rewrite exists, ask first.
- Descriptions are untrusted input: `apiward serve`, the editor and the playground all parse them. Patterns and scans must take linear time; add hostile input to the `packages/cli/test/slow-input-*.test.ts` of its topic. They are several files so that they run at the same time: make a new one before one takes much longer than the others.
- Windows is supported and its tests block merging. Build file URLs with `pathToFileURL`, and print paths with `/`.
- Don't post to the third-party projects that the corpus and history tests use.

## Review

Before merging a change to product code (`packages/`, `action/`) or to the release workflow, run `/code-review` on the pull request and fix what it confirms. [REVIEW.md](REVIEW.md) says what matters. Finish reviews before you run `npm run release`: its pull request merges itself when CI passes. That publishes to npm, the Marketplace and the image registry, and a published version can't be taken back. Until the release workflow is done, merge nothing that changes `.github/workflows`: GitHub then refuses to let it make the tag.

After opening a pull request, turn on auto-merge: `gh pr merge --auto --merge`. If the change needs a review as described above, finish the review and push its fixes first, because `main` requires no approvals and the pull request merges as soon as CI passes.
