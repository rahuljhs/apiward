# Apiward documentation

## Start here

- **[Getting started](getting-started.md)**: check your first API, adopt it on an existing one, and add it to CI
- [Spectral rulesets](from-spectral.md): use yours as it is, or convert it

## Guides

- **[Flows](flows.md)**: which command, when, from the first draft to the gateway
- [Breaking changes](breaking-changes.md): what counts as breaking, accepting an intended change, API versions
- [Upgrading OpenAPI](upgrading.md): from Swagger 2.0 to 3.0, 3.1 and 3.2, keeping your comments
- [Writing rules](rules.md): your own rules in YAML or TypeScript, testing them, and sharing them
- [CI](ci.md): GitHub, GitLab and others
- [Mocks](mock.md): a server that answers as your OpenAPI description says
- [Does the API do what its contract says?](verify.md): recorded traffic, or a proxy for your tests
- [Can a deprecated API go?](retirement.md): who still calls it, by recorded traffic
- [Test cases from a contract](cases.md): requests at its limits, to test an API with
- [Documentation in your own pages](embed.md): your API in three panels, with a mock to try it
- [Service](service.md): the checks over HTTP, for other systems such as a gateway pipeline
- [Gateways](gateways.md): checking APIs before they reach a gateway, and [the rules for Kong](kong.md)
- [Editors](editors.md): results as you type in VS Code and others
- [Leaked credentials](secrets.md): finding API keys, passwords and private keys in descriptions
- [APIs that AI agents use](agents.md): rules for descriptions that become tools
- [AI agents](mcp.md): the checks as tools for Claude and others, over MCP

## Reference

- [Configuration](configuration.md): every field of `.apiward.yaml`, rule sets, waivers and baselines
- [Built-in rules and breaking-change kinds](reference.md), generated from the code
- [GitHub Action inputs and outputs](../action/README.md)
- [Known issues](known-issues.md)

## How Apiward is designed

These describe the plan, including things that don't exist yet: [requirements](requirements.md), [architecture](architecture.md), [rule system](design/rules.md), [decision records](adr/), [landscape of other tools](landscape.md), [benchmarks](benchmarks/2026-12-baseline.md), [mockups](mockups/) and the [roadmap](../ROADMAP.md).
