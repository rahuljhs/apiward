# Specward

**Guards your API contracts.** Specward is an open-source OpenAPI validator for API developers and reviewers. It tells you whether a contract is spec-compliant, *what it is missing*, and whether a change breaks consumers. It runs the same way in your editor, in CI, in a desktop app and in a static web page.

> **Status: design phase.** No code yet. This repo contains the requirements, architecture, decision records and mockups. See [ROADMAP.md](ROADMAP.md).

## Why another validator?

Spectral, Redocly and Postman already exist. Specward focuses on the gaps:

| Gap today | Specward |
|---|---|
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
specward init                                   # discover specs, write .specward.yaml
specward check                                  # validate all APIs (dev context)
specward check --context ci --base origin/main  # CI: diff-aware, breaking changes, SARIF
specward explain acme/error-format              # why a rule exists, examples, fix
specward rules test                             # run your custom rules' tests
```

```yaml
# .specward.yaml
extends: [specward:recommended, github:acme/api-standards@v2]
apis:
  orders-v1: { entry: specs/orders/v1/openapi.yaml, status: deprecated }
  orders-v2: { entry: specs/orders/v2/openapi.yaml, supersedes: orders-v1 }
shared: [specs/common/**]
```

Open the visual mockups in [`docs/mockups/`](docs/mockups/index.html) in a browser.

## Documentation

| Document | Contents |
|---|---|
| [Requirements](docs/requirements.md) | Users, functional and non-functional requirements, MVP scope |
| [Architecture](docs/architecture.md) | Engine pipeline, components, host interface, performance and zero-dependency strategy |
| [Rules](docs/rules.md) | Rule model, the three authoring tiers, rule packs, tests |
| [Configuration](docs/configuration.md) | `.specward.yaml` reference (draft) |
| [Decision records](docs/adr/) | Why TypeScript, zero dependencies, Apache-2.0, and more |
| [Benchmarks](docs/benchmarks/2026-12-baseline.md) | Measurements of existing tools that set our targets |
| [Mockups](docs/mockups/) | Desktop/web app, CLI, CI and playground mockups |

## License

[Apache-2.0](LICENSE)
