# Baseline benchmark: existing tools (2026-12-17)

These measurements set Specward's performance budgets (NFR-PERF-1/2).

## Setup

- Machine: Apple Silicon Mac, macOS (Darwin 27.3), Node 26.15, Bun 1.3.12
- Specs:
  - **Stripe**: `stripe/openapi` `openapi/spec3.json`, 7.9 MB, 212,923 lines
  - **GitHub**: `github/rest-api-description` `api.github.com.json`, 14 MB, 379,895 lines
- Each tool ran with its **default ruleset** (Spectral: `spectral:oas`). Wall-clock time and peak resident memory from `/usr/bin/time -l`, single run.

## Linters

| Spec | Spectral (TS) | Redocly CLI (TS) | vacuum (Go) |
|---|---|---|---|
| Stripe | 9.50 s · 465 MB | 1.01 s · 345 MB | 1.41 s · 833 MB |
| GitHub | 21.28 s · 2,796 MB | 2.24 s · 630 MB | 2.63 s · 2,309 MB |

Issues reported on GitHub's spec: Spectral 861; Redocly 1,736 errors + 2,293 warnings; vacuum 5 errors + 26,834 warnings + 11,797 info. **The rulesets differ**, so this compares rough scale, not an exact ranking.

## Parsing and traversal floor

| Step | Stripe (Node / Bun) | GitHub (Node / Bun) |
|---|---|---|
| `JSON.parse` | 18 / 11 ms | 30 / 24 ms |
| YAML parse, no positions (`js-yaml`) | 81 / 85 ms | 148 / 137 ms |
| **YAML parse with positions (`yaml` `parseDocument`)** | **660 / 532 ms** | **1,126 / 840 ms** |
| Full walk of the parsed object tree | 3 / 6 ms | 6 / 9 ms |

YAML inputs were produced by converting the JSON specs with `js-yaml`.

## Conclusions

1. Engine design dominates: two TypeScript tools differ by about 10× in time and 4× in memory.
2. Traversal is nearly free; repeated per-rule passes and `$ref` copying are the cost.
3. Position-tracking YAML parsing is the largest fixed cost in JS and the main target for our own parser.
4. Budgets: GitHub spec **< 3 s and < 1 GB** cold, with the recommended ruleset.

## Reproduce

```bash
npm i @stoplight/spectral-cli @redocly/cli @quobix/vacuum js-yaml yaml
echo 'extends: ["spectral:oas"]' > .spectral.yaml
/usr/bin/time -l npx spectral lint github.json -r .spectral.yaml -q
/usr/bin/time -l npx redocly lint github.json
/usr/bin/time -l npx vacuum lint github.json
```

These tools are installed only for benchmarking, never as Specward dependencies.
