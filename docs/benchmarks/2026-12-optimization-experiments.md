# Optimization experiments for #241

These measurements were taken on the same Mac and Node v26.15.1 in one session. The benchmark medians are useful for comparing this branch with its parent, but their ranges overlap and they are not a CI performance guarantee.

## Changes kept

- JSONPath descendant queries now visit a node's written children without first allocating an `Item` for every child. Named selectors read the matching property directly. Wildcards and filters still visit all applicable children, in the same order.
- Schema validation skips building a deduplication `Set` when there are fewer than two errors.
- Duplicate-key detection in the JSON parser builds its `Set` without an intermediate array.
- The required-property rule avoids allocating a temporary `oneOf`/`anyOf` array for each schema.
- Schema diff comparison reuses the kept variant's format and type data across alternatives.

## Measurements

Nine cold runs of the existing harness, unchanged parent versus this branch:

| Command | Parent | Branch | Notes |
|---|---:|---:|---|
| `check` Stripe, time / peak RSS | 283 ms / 239 MB | 288 ms / 241 MB | No measurable improvement |
| `check` GitHub, time / peak RSS | 441 ms / 342 MB | 432 ms / 343 MB | Within run-to-run variation |
| `diff` Stripe, total / compare stage | 635 / 401 ms | 616 / 374 ms | About 3% total and 7% compare-stage improvement in this run |
| `diff` GitHub, total / compare stage | 600 / 273 ms | 593 / 271 ms | No material change |

The custom-rule benchmark is more relevant to the JSONPath change. Its paired five-run median measured 20 rules adding **310 ms** on the parent and **282 ms** on the branch, moving below the existing 300 ms budget in that run. A second branch run varied substantially, so treat the exact gain as provisional. CPU profiles of the benchmark loop showed JSONPath `run` self time fall from about **441 ms to 321 ms**, and child creation from **344 ms to 234 ms**, across the whole benchmark process. This supports the allocation reduction even though the end-to-end benchmark is noisy.

The standard `check` budgets still pass. Memory use was effectively unchanged by these changes.

## Experiments not kept

- Changing `getEntry`'s index cutoff from 16 to 8 did not help; 32 was slower on GitHub. Keep 16.
- A lazy Proxy view to avoid converting the node tree for schema retrieval was slower and used more memory on GitHub (459 ms / 348 MB versus 426 ms / 343 MB in that comparison). Reverted.
- A per-location weak cache for compiled example validators did not move the profile. Reverted.
- The existing issue comments already record why Node's compile cache (persistent user files) and `WeakRef` retention (about 40 MB per repeated check) were not adopted.

Repeat the main measurements with:

```bash
npm run bench -- --runs 9
npm run bench:rules
npm run bench:profile -- diff bench/specs/diff-stripe-before.json bench/specs/diff-stripe-after.json
```
