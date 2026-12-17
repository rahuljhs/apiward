# Contributing to Specward

Specward is in the **design phase**. The most useful contributions right now are feedback on the [requirements](docs/requirements.md), [architecture](docs/architecture.md) and [mockups](docs/mockups/): open an issue or discussion.

## Ground rules

- **No runtime dependencies.** Published packages must have an empty `dependencies` field ([ADR 0002](docs/adr/0002-zero-runtime-dependencies.md)). If you think we need one, open an ADR proposal first.
- **The engine is runtime-neutral.** No `node:*` imports in `packages/engine`; use the host interface ([ADR 0006](docs/adr/0006-host-interface.md)).
- **Correctness is test-suite gated.** Changes to parsers and validators must keep the official suites in `vendor/` passing.
- **Performance is a feature.** Changes must keep the `bench/` budgets.
- **Every rule explains itself.** New rules need `why`, `docs` and `tests`.

## Decisions

Significant design changes need an ADR in `docs/adr/` (use the template).

## Sign-off

Sign off your commits (`git commit -s`) to certify the [Developer Certificate of Origin](https://developercertificate.org/). Contributions are licensed under Apache-2.0.
