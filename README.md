# Apiward

[![CI](https://github.com/rahuljhs/apiward/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/rahuljhs/apiward/actions/workflows/ci.yml) [![npm](https://img.shields.io/npm/v/apiward)](https://www.npmjs.com/package/apiward) [![License: Apache-2.0](https://img.shields.io/npm/l/apiward)](LICENSE)

**Catches API changes that break your clients, before you merge them.** Apiward checks OpenAPI and GraphQL descriptions on every pull request: what a change would break, what is wrong or missing, and whether your team's own rules are kept.

## Quick start

With [Node.js](https://nodejs.org) 24 or later there is nothing to install. Fetch two versions of a sample API and compare them:

```bash
curl -sSfO "https://raw.githubusercontent.com/rahuljhs/apiward/main/packages/web/samples/changes/{old/bookshop-1.4,new/bookshop-1.5}.yaml"
npx apiward diff bookshop-1.4.yaml bookshop-1.5.yaml
```

```
✖ breaking GET /books/{id}/reviews was removed  operation-removed  bookshop-1.4.yaml:41:5
    instead:   Keep it, mark it `deprecated: true` and say what replaces it. …
…
✖ 4 breaking changes fail this check
```

Then check your own: `npx apiward check openapi.yaml` says what is wrong and what is missing. [Getting started](docs/getting-started.md) takes it from there.

## What it does

- **The same answer every time.** Fixed rules decide, not an AI model: the same files, config and version give the same result on your machine, in CI and in the browser.
- **CI fails until someone decides.** A breaking change is fixed, or accepted with a written reason, and an owner and expiry date if you want. Old problems go in a baseline, so only new ones fail.
- **It says what to do.** Each issue names its line, why it matters and the rule behind it. Each breaking change comes with a way to avoid it.
- **Free and private.** Open source with no runtime dependencies. No account, and your files stay on your machine.

**[Try it in your browser →](https://rahuljhs.github.io/apiward/)** Drop a spec or a whole repo folder, paste one, or open one by URL. It runs entirely on the page; nothing is uploaded.

<a href="https://rahuljhs.github.io/apiward/?sample=changes"><picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/rahuljhs/apiward/main/docs/images/playground-dark.png">
  <img src="https://raw.githubusercontent.com/rahuljhs/apiward/main/docs/images/playground-light.png" alt="The playground compares two versions of a bookshop API and lists four breaking changes, each linked to its line and with advice on how to avoid it">
</picture></a>

*What would break your clients? [Open this example](https://rahuljhs.github.io/apiward/?sample=changes).*

On GitHub, [the Action](action/README.md) runs both checks and [comments on the pull request](https://github.com/rahuljhs/apiward-demo/pull/1). For [other CI systems](docs/ci.md), it is two commands.

**Do you write APIs with an AI agent?** Give it the same checks that CI will run, so that it can correct its work first: `claude mcp add apiward -- npx -y apiward mcp`, or [set up another client](docs/mcp.md).

## Why another validator?

**OpenAPI first, not OpenAPI only.** The engine is format-neutral; OpenAPI and GraphQL work today, and AsyncAPI is planned ([ADR 0007](docs/adr/0007-format-packs.md)).

Every feature below exists *somewhere*, but spread across separate tools: Spectral or vacuum for linting, oasdiff for breaking changes, separate baseline and waiver tools, and a different set again for GraphQL. Optic, the tool that combined linting and breaking changes, was archived in January 2026. buf shows what one integrated tool looks like for protobuf; **Apiward aims to be that for OpenAPI, then for other API formats.** See the [landscape review](docs/landscape.md).

| Gap today | Apiward |
|---|---|
| Lint and breaking changes are separate tools with separate configs | **One engine, one config**: compliance, custom rules, breaking changes, baselines, waivers |
| Each API format needs its own toolchain | **Format packs**: the same rules, baselines, waivers and reports for OpenAPI and GraphQL; more planned |
| "Line 42: invalid" | Every issue explains **why it matters** and cites the **spec section** or rule doc |
| Split files linted standalone give false errors | **APIs are the unit**, not files: validation starts at each entry point and follows `$ref`s |
| Legacy APIs drown in violations | **Baselines**: CI fails only on *new* violations |
| `# disable` comments live forever | **Waivers** with reason, owner and expiry |
| Local and CI results drift | **One config, pinned engine and rule versions**, so dev and CI give identical results |
| Mocks have their own idea of what is valid | **The same engine**: the mock refuses what the contract does, and says why |
| Documentation, mocks and checks read a contract differently | **The same engine**: [documentation for your own pages](docs/embed.md), with a mock to try each operation |
| Breaking changes found in production | **Version-aware breaking-change diff** (`v1 → v2` may break; `v2 → v2` may not) |
| Slow on large specs | **Performance budget**: GitHub's 380k-line spec in < 3 s, < 1 GB |
| Deep dependency trees | **Zero runtime dependencies** |

## Using it

```bash
npx apiward init                          # find the specs in this repo, write .apiward.yaml
npx apiward check                         # check every API: compliance + your rules
npx apiward serve                         # the checks over HTTP, for other systems
npx apiward mock openapi.yaml             # a server that answers as the description says
npx apiward mcp                           # the checks as tools for AI agents
npx apiward check --format sarif          # for GitHub code scanning (also: json, junit)
npx apiward check --fix                   # correct misspelled fields and other clear mistakes
npx apiward baseline                      # accept today's issues; CI fails only on new ones
npx apiward diff --base origin/main       # breaking changes since main (exit 2)
npx apiward upgrade openapi.yaml          # Swagger 2.0 → OpenAPI 3.0 → 3.1 → 3.2, with your comments
npx apiward explain oas3.1/path-params-declared   # why a rule exists
npx apiward rules test                    # run your custom rules' tests
npx apiward import spectral               # coming from Spectral? convert your .spectral.yaml
```

```yaml
# .apiward.yaml
extends: [apiward:recommended]        # and your own: ./standards, or a package from npm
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

## What works today

**Status: 0.43.** Swagger 2.0 and OpenAPI 3.0, 3.1 and 3.2 compliance, `apiward:recommended`, custom rules, rule packs, baselines, waivers and breaking-change detection work today, for OpenAPI and GraphQL SDL. Mocks and documentation are for Swagger 2.0 and OpenAPI. Node 24 or later; TypeScript custom rules need Node 26. See [ROADMAP.md](ROADMAP.md).

## Documentation

- **[Getting started](docs/getting-started.md)**: your first check, existing APIs, CI
- **[Flows](docs/flows.md)**: which command, when, from the first draft to the gateway
- [Breaking changes](docs/breaking-changes.md) · [Upgrading OpenAPI](docs/upgrading.md) · [Writing rules](docs/rules.md) · [CI](docs/ci.md) · [Mocks](docs/mock.md) · [Documentation in your pages](docs/embed.md) · [Editors](docs/editors.md) · [AI agents](docs/mcp.md) · [Service](docs/service.md) · [Gateways](docs/gateways.md) · [Spectral rulesets](docs/from-spectral.md)
- Reference: [configuration](docs/configuration.md), [built-in rules and change kinds](docs/reference.md), [GitHub Action](action/README.md)

[All documentation](docs/README.md), including the design and decision records.

## License

[Apache-2.0](LICENSE)
