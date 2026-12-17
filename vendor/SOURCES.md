# Vendored data

The files under `vendor/` are **test data, not code**. They are never shipped or imported at runtime (ADR 0002). Each source is pinned to a commit and keeps its upstream license.

| Directory | Source | Commit | License | Copied on | What was copied |
|---|---|---|---|---|---|
| `JSONTestSuite/` | https://github.com/nst/JSONTestSuite | `1ef36fa01286573e846ac449e8683f8833c5b26a` | MIT (`JSONTestSuite/LICENSE`) | 2026-12-17 | `test_parsing/*.json` (318 files: 95 `y_`, 188 `n_`, 35 `i_`) and `LICENSE` |
| `jsonpath-compliance-test-suite/` | https://github.com/jsonpath-standard/jsonpath-compliance-test-suite | `9c3681e0822c4ac3c806c5c9b07c3737bc7d82be` | BSD-2-Clause (`LICENSE`, `NOTICE`) | 2026-12-17 | `cts.json` (753 cases), `LICENSE`, `NOTICE` |

## Updating

Download the new commit's tarball, replace the copied files, update the commit and date above, and run `npm test`.
