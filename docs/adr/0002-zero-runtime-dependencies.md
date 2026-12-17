# 0002: Zero runtime dependencies

- Status: Accepted
- Date: 2026-12-17

## Context

The maintainer wants close to zero dependencies on other projects. Validators run in CI with access to source code and tokens, which makes supply-chain risk real. Dependencies also grow the browser bundle and make it harder to control performance (position-tracking YAML parsing is the largest fixed cost we measured).

## Decision

- Published packages have an **empty `dependencies`** field. The only dev dependency is `typescript`.
- We write our own JSON parser, YAML 1.2 parser, JSON Schema validator, RFC 9535 JSONPath, LSP subset, output writers and semver.
- We use platform built-ins: `util.parseArgs`, `util.styleText`, `fs.glob`, `fs.watch`, `node:test`, native TS type stripping, `URL`, `RegExp`. These were verified on Node 26 on 2026-12-17, including `--permission` blocking file reads, child processes and workers.
- Official test suites and OAI meta-schemas are vendored as **data** in `vendor/`, with licenses and pinned commits.
- CI enforces this rule, and also that `packages/engine` has no `node:*` or bare imports.

## Consequences

- About 8–10k lines of infrastructure code to write and maintain, roughly 2–3 months of work up front.
- Correctness of parsers and validators is gated by the official suites (NFR-CORR-1).
- Tighter control over performance and error messages.
- The desktop/web UIs need their own code viewer (read-only for v1) instead of Monaco or CodeMirror.

## Alternatives considered

- **Few vetted dependencies** (`yaml`, `ajv`, `jsonpath-plus`): faster to start, but slower YAML parsing with positions (~1.1 s on GitHub's spec), larger bundle, and the supply chain stays open.
