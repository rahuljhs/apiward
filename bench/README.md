# Benchmarks

Performance budgets are requirements (NFR-PERF-1/2): a cold `apiward check` of each spec must take **< 3 s** and **< 1 GB** peak memory.

```bash
npm run bench:fetch   # download the pinned specs into bench/specs/ (gitignored), verify sha256
npm run bench         # measure each spec in a fresh process; exit 1 if a budget is exceeded
```

| Spec | Source | Size |
|---|---|---|
| `stripe` | stripe/openapi `openapi/spec3.json` | 8.3 MB |
| `github` | github/rest-api-description `api.github.com.json` | 14.7 MB |

Specs are pinned by commit and sha256 in [`specs.json`](specs.json). `JSON.parse` time is shown as the floor for comparison. See [the baseline of existing tools](../docs/benchmarks/2026-12-baseline.md) for why these budgets were chosen.
