# Apiward

**Guards your API contracts.** Apiward is an open-source API contract validator for API developers and reviewers. It tells you whether a contract is spec-compliant, *what it is missing*, and whether a change breaks consumers. It runs the same way in your editor, in CI, in a desktop app and in a static web page.

**OpenAPI first, not OpenAPI only.** The engine is format-neutral; OpenAPI ships first, and AsyncAPI and GraphQL follow as format packs ([ADR 0007](docs/adr/0007-format-packs.md)).

**[Try it in your browser →](https://rahuljhs.github.io/apiward/)** Drop a spec or a whole repo folder, paste one, or open one by URL. It runs entirely on the page; nothing is uploaded.

```bash
npx apiward check openapi.yaml    # or: npm i -D apiward
```

> **Status: 0.2.** OpenAPI 3.0/3.1 compliance, `apiward:recommended`, custom rules, rule packs, baselines, waivers and breaking-change detection work today, for OpenAPI and GraphQL SDL. Node 24 or later; TypeScript custom rules need Node 26. See [ROADMAP.md](ROADMAP.md).

## Why another validator?

Every feature below exists *somewhere*, but spread across separate tools: Spectral or vacuum for linting, oasdiff for breaking changes, separate baseline and waiver tools, and a different set again for GraphQL. Optic, the tool that combined linting and breaking changes, was archived in January 2026. buf shows what one integrated tool looks like for protobuf; **Apiward aims to be that for OpenAPI, then for other API formats.** See the [landscape review](docs/landscape.md).

| Gap today | Apiward |
|---|---|
| Lint and breaking changes are separate tools with separate configs | **One engine, one config**: compliance, custom rules, breaking changes, baselines, waivers |
| Each API format needs its own toolchain | **Format packs**: the same rules, baselines, waivers and reports for OpenAPI, AsyncAPI and GraphQL |
| "Line 42: invalid" | Every issue explains **why it matters**, cites the **spec section** or rule doc, and offers a **quick fix** where possible |
| Split files linted standalone give false errors | **APIs are the unit**, not files: validation starts at each entry point and follows `$ref`s |
| Legacy APIs drown in violations | **Baselines**: CI fails only on *new* violations |
| `# disable` comments live forever | **Waivers** with reason, owner and expiry |
| Local and CI results drift | **One config, pinned engine and rule versions**, so dev and CI give identical results |
| Breaking changes found in production | **Version-aware breaking-change diff** (`v1 → v2` may break; `v2 → v2` may not) |
| Slow on large specs | **Performance budget**: GitHub's 380k-line spec in < 3 s, < 1 GB |
| Deep dependency trees | **Zero runtime dependencies** |

## Using it

```bash
npx apiward init                          # find the specs in this repo, write .apiward.yaml
npx apiward check                         # check every API: compliance + your rules
npx apiward check --format sarif          # for GitHub code scanning (also: json)
npx apiward baseline                      # accept today's issues; CI fails only on new ones
npx apiward diff --base origin/main       # breaking changes since main (exit 2)
npx apiward explain oas3.1/path-params-declared   # why a rule exists
npx apiward rules test                    # run your custom rules' tests
npx apiward import spectral               # coming from Spectral? convert your .spectral.yaml
```

On GitHub, the [Apiward Action](action/README.md) runs both checks on pull requests and reports them in one comment. See it on an [example pull request](https://github.com/rahuljhs/apiward-demo/pull/1).

```yaml
# .apiward.yaml
extends: [apiward:recommended, npm:@acme/api-standards@^2]
apis:
  orders-v1: { entry: specs/orders/v1/openapi.yaml, status: deprecated }
  orders-v2: { entry: specs/orders/v2/openapi.yaml, supersedes: orders-v1 }
  orders-graph: { format: graphql, files: ["schema/orders/**/*.graphql"] }
rules:
  acme/operation-tags:
    message: Every operation needs a tag
    given: "$.paths[*]['get','put','post','delete','patch']"
    then: { field: tags, function: truthy }
```

Exit codes: `0` clean, `1` rule violations, `2` breaking changes, `3` tool or config error.

The original design mockups are in [`docs/mockups/`](docs/mockups/index.html).

## Documentation

| Document | Contents |
|---|---|
| [Landscape](docs/landscape.md) | Existing tools (OpenAPI, GraphQL, AsyncAPI, protobuf), feature matrix, positioning |
| [Requirements](docs/requirements.md) | Users, functional and non-functional requirements, MVP scope |
| [Architecture](docs/architecture.md) | Engine pipeline, components, host interface, performance and zero-dependency strategy |
| [Rules](docs/rules.md) | Rule model, the three authoring tiers, rule packs, tests |
| [Configuration](docs/configuration.md) | `.apiward.yaml` reference |
| [GitHub Action](action/README.md) | Setup, inputs, outputs and permissions |
| [Decision records](docs/adr/) | Why TypeScript, zero dependencies, Apache-2.0, format packs, mocking, and more |
| [Rule and change reference](docs/reference.md) | Every built-in rule and breaking-change kind, generated from the code |
| [Known issues](docs/known-issues.md) | Bugs found and not fixed yet, and recently fixed ones |
| [Benchmarks](docs/benchmarks/2026-12-baseline.md) | Measurements of existing tools that set our targets |
| [Mockups](docs/mockups/) | Desktop/web app, CLI, CI and playground mockups |

## License

[Apache-2.0](LICENSE)
