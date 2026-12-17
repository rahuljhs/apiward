# 0001: TypeScript for the engine core

- Status: Accepted
- Date: 2026-12-17

## Context

The engine must run in a CLI, CI, an LSP server, a desktop app and a **static website**. Custom rules must be easy to write for API developers, the project is open source, and Spectral users should be able to migrate. Large specs are a real requirement.

Benchmark (see [benchmarks](../benchmarks/2026-12-baseline.md)), GitHub spec, 14 MB:

| Tool | Language | Time | Peak memory |
|---|---|---|---|
| Spectral | TypeScript | 21.3 s | 2.8 GB |
| Redocly | TypeScript | 2.2 s | 630 MB |
| vacuum | Go | 2.6 s | 2.3 GB |

The 10× spread between two TypeScript tools shows that engine design matters more than language.

## Decision

Write the engine in TypeScript, with no runtime-specific APIs (ADR 0006), and target Node LTS, Bun, Deno and browsers.

## Consequences

- Custom rules in JS/TS run natively: no embedded JS interpreter to maintain.
- The browser playground uses the same engine with no WASM toolchain.
- The contributor pool is large, which matters for an open-source project.
- Performance needs deliberate design (ADR 0005) and budgets enforced in CI. The worst case is reading very large single-file YAML specs in the editor (about 1 s today with off-the-shelf parsers).
- The parser sits behind an interface, so a faster implementation (e.g. Rust compiled to WASM) can replace it later without API changes.

## Alternatives considered

- **Rust core + embedded JS engine (QuickJS/Boa):** fastest and compiles to WASM, but harder for contributors, and Tier 3 rules need an embedded interpreter in CLI builds.
- **Go core:** fast and a single binary, but browser support via WASM is heavy, and JS rules would need an embedded interpreter.
- **Swift core:** fits a native macOS app, but browser support and the contributor pool are weak.
