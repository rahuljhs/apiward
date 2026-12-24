# AI agents (MCP)

`apiward mcp` gives AI agents the same checks that you and CI use, over the [Model Context Protocol](https://modelcontextprotocol.io). An agent that writes an API description can check it, see what a change would break, and correct it before you look.

## Setup

It needs Node 24 or later. In Claude Code, in the project's folder:

```bash
claude mcp add apiward -- npx -y apiward mcp
```

Most other clients have a file with their servers:

```json
{
  "mcpServers": {
    "apiward": { "command": "npx", "args": ["-y", "apiward", "mcp", "/path/to/your/project"] }
  }
}
```

The folder at the end is the project. Without it, it is the folder that the client starts the server in, which is not your project in every client.

To give the agent the version that the project uses, install Apiward there (`npm i -D apiward`) and leave out `-y`.

## Tools

| Tool | What it does | Arguments |
|---|---|---|
| `check` | Checks the project's APIs with the rules in `.apiward.yaml`, or files with the built-in rules | `files`, or `apis`; `limit` |
| `diff` | Breaking changes since a git revision, or between two files, with a way to avoid each | `base` and `apis`, or `old` and `new`; `includeSafe`, `limit` |
| `explain` | What a rule checks, why, and how to fix it. Also for the rules of the project and its packs, with the file that has them | `rule` |

Each runs the command of the same name, so the results are those of the command line. What fails comes first: mandatory rules, errors and breaking changes. The first 50 are listed and all are counted; `limit` changes that.

`check` uses the severities of the context `ci`, so its `pass` is what [CI](ci.md) with `--context ci` says. If `.apiward.yaml` sets another `context` than `dev`, it uses that one. To choose, start the server with `--context <name>`.

If the project has a [`gate`](service.md#decide-what-is-mandatory), `mandatoryRulesThatFail` lists what makes it fail. A mandatory rule can also fail where an issue was accepted; `acceptedIn` then says where that was.

For example, ask: *"Add a `status` filter to `GET /orders` in our API description. Check it, and make sure that nothing breaks compared with origin/main."*

## Does it help?

In [a test with 52 runs](benchmarks/2026-12-agents.md), an agent with these tools reviewed new versions of an API in about a quarter less time. It got the same results without them: with a shell, it found every breaking change by itself.

## What it can't do

- The tools don't write files, also not `apiward.lock`. The agent edits the description itself, with your client's own rules for that.
- Files that the agent names have to be in the project's folder. A description there can refer to files elsewhere with `$ref`, and those are read, as on the command line.
- It doesn't use the network. Remote references aren't followed.
- A check that takes longer than two minutes is stopped.

Rules in TypeScript or JavaScript [run in the sandbox](rules.md), as always.

It speaks version 2026-07-28 of the protocol, and 2025-11-25, 2025-06-18 and 2024-11-05 for earlier clients.
