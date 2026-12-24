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

## Your own rules

`npm run bench:rules` measures what 20 custom rules add to a check of `github`. They come from public Spectral rulesets. The budget is 300 ms on a recent Mac, and 1,200 ms in CI, where the machines are slower and vary more.

## Documentation in a browser

`npm run bench:ui` opens the same specs in Chrome with [`<apiward-docs>`](../docs/embed.md), once as they are and once at the size of a phone with the processor 4 times slower. It checks that each of 40 operations and the mock's answer are really there. Each time includes the browser's layout.

| | Budget | Slow, phone size |
|---|---:|---:|
| Until the documentation is shown | 1000 ms | 3000 ms |
| Opening an operation, with the mock's answer (95%) | 100 ms | 200 ms |
| Each letter in the search (95%) | 50 ms | 100 ms |
| Elements on the page | 6000 | 6000 |

The script may have 170 kB, compressed.

## AI agents

`node bench/agents/run.ts` gives Claude Code the same tasks with and without [`apiward mcp`](../docs/mcp.md). It uses up the Claude limit of whoever runs it, so CI doesn't. See [the results and how to repeat them](../docs/benchmarks/2026-12-agents.md).
