# Benchmarks

Performance budgets are requirements (NFR-PERF-1/2): a cold `apiward check` of each spec must take **< 3 s** and **< 1 GB** peak memory.

```bash
npm run bench:fetch   # download the pinned specs into bench/specs/ (gitignored), verify sha256
npm run bench         # measure each spec in a fresh process; exit 1 if a budget is exceeded. Then show where the time goes
```

| Spec | Source | Size |
|---|---|---|
| `stripe` | stripe/openapi `openapi/spec3.json` | 8.3 MB |
| `github` | github/rest-api-description `api.github.com.json` | 14.7 MB |

Specs are pinned by commit and sha256 in [`specs.json`](specs.json). `JSON.parse` time is shown as the floor for comparison. See [the baseline of existing tools](../docs/benchmarks/2026-12-baseline.md) for why these budgets were chosen.

## Where the time goes

After the budgets, `npm run bench` shows the time of each stage of `check` and `diff`, to tell where a slower version lost it. Each number is the median of 5 cold runs, with the fastest and the slowest. `npm run bench -- --runs 9` takes more of them. This takes about half a minute on a recent Mac.

| Stage | What is in it |
|---|---|
| load Apiward | Importing the code, from source. The published package is JavaScript already, so loading it takes less |
| read | Reading the file, and finding out its format |
| parse | JSON to a tree that knows its positions |
| references and graph | Collecting the references, and putting the API together. References are followed later, in the walk or in the comparison |
| compliance and schemas | The walk over the API with the rules of the specification, which validate schemas, examples and defaults too. Making an issue of each finding is part of it |
| waivers and order | What else `check` does: looking for waivers in the description, and sorting the issues |
| compare | Finding the changes between the two versions |
| classify and locate | What else `diff` does: merging changes in shared schemas, their class, and their lines |
| report | The text that the command prints |

- All rules share one walk, so their time can't be separated within a run. What recommended and custom rules add is the difference between runs with and without them. The 20 custom rules are those of `bench:rules`, which measures them after a warm-up and so shows less.
- The stages of a run add up to its whole time, but medians don't have to: each can be from another run. Starting Node isn't included, as in the budgets.
- `diff` compares a spec with a changed copy, which [`changed.ts`](changed.ts) makes the same way each time. It has about 400 changes, in a mix like that between real versions of these specs.
- Stages have no budgets. They vary too much between computers and with what else is running, so compare two versions on the same one. The budgets above come from a run of their own, without these measurements.
- The measuring is all in [`stages.ts`](stages.ts), which passes its own host, format pack and rule to the engine. Apiward itself has no code for it.

## Which code it is

`npm run bench:profile -- check bench/specs/github.json` shows where the processor time of any command goes: by layer, such as the schema validator or garbage collection, by rule, and by function. It reads the profile that Node takes itself, so Apiward has no code for it. `--runs 9` before the command takes more runs than 5.

## The service, the mock server, the editor and `verify`

`npm run bench:layers` runs each of them in a process of its own, as people do, and measures time, processor time and memory from the outside: at the start, at rest, and after thousands of requests or edits. It takes about four minutes for one version.

```bash
npm run bench:layers -- --only mock,verify
npm run bench:layers -- 0.53.0=/some/folder/node_modules/apiward now=build/apiward   # compare versions
```

There are no budgets, for the same reasons as above. It needs `ps`, so it doesn't work on Windows.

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
