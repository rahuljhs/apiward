# Apiward

**Guards your API contracts.** Apiward is an open-source API contract validator for API developers and reviewers. It tells you whether a contract is spec-compliant, *what it is missing*, and whether a change breaks consumers. It runs the same way in your editor, in CI, in a desktop app and in a static web page.

**OpenAPI first, not OpenAPI only.** The engine is format-neutral; OpenAPI ships first, and AsyncAPI and GraphQL follow as format packs ([ADR 0007](docs/adr/0007-format-packs.md)).

> **Status: design phase.** No code yet. This repo contains the requirements, architecture, decision records and mockups. See [ROADMAP.md](ROADMAP.md).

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

## How it will look

```bash
apiward init                                   # discover specs, write .apiward.yaml
apiward check                                  # validate all APIs (dev context)
apiward check --context ci --base origin/main  # CI: diff-aware, breaking changes, SARIF
apiward explain acme/error-format              # why a rule exists, examples, fix
apiward rules test                             # run your custom rules' tests
apiward mock orders-v2                         # later: contract-aware mock server
apiward mock orders-v2 --proxy https://staging # later: check real traffic against the contract
```

```yaml
# .apiward.yaml
extends: [apiward:recommended, npm:@acme/api-standards@^2]
apis:
  orders-v1: { entry: specs/orders/v1/openapi.yaml, status: deprecated }
  orders-v2: { entry: specs/orders/v2/openapi.yaml, supersedes: orders-v1 }
  orders-graph: { format: graphql, files: ["schema/orders/**/*.graphql"] }   # v1.x
shared: [specs/common/**]
```

Open the visual mockups in [`docs/mockups/`](docs/mockups/index.html) in a browser.

## Documentation

| Document | Contents |
|---|---|
| [Landscape](docs/landscape.md) | Existing tools (OpenAPI, GraphQL, AsyncAPI, protobuf), feature matrix, positioning |
| [Requirements](docs/requirements.md) | Users, functional and non-functional requirements, MVP scope |
| [Architecture](docs/architecture.md) | Engine pipeline, components, host interface, performance and zero-dependency strategy |
| [Rules](docs/rules.md) | Rule model, the three authoring tiers, rule packs, tests |
| [Configuration](docs/configuration.md) | `.apiward.yaml` reference (draft) |
| [Decision records](docs/adr/) | Why TypeScript, zero dependencies, Apache-2.0, format packs, mocking, and more |
| [Rule and change reference](docs/reference.md) | Every built-in rule and breaking-change kind, generated from the code |
| [Benchmarks](docs/benchmarks/2026-12-baseline.md) | Measurements of existing tools that set our targets |
| [Mockups](docs/mockups/) | Desktop/web app, CLI, CI and playground mockups |

## License

[Apache-2.0](LICENSE)
