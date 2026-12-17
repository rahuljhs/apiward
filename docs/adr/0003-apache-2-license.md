# 0003: Apache-2.0 license

- Status: Accepted
- Date: 2026-12-17

## Context

The project is open source, aimed at companies that enforce API standards in CI. Legal teams in such companies prefer permissive licenses with an explicit patent grant.

## Decision

License all code under Apache-2.0. Vendored data keeps its upstream license, recorded in `vendor/SOURCES.md`.

## Consequences

- Commercial adoption and redistribution are easy.
- Contributors license their contributions under Apache-2.0 (section 5); we use DCO sign-off instead of a CLA.

## Alternatives considered

- **MIT:** simpler, but no explicit patent grant.
- **AGPL / BSL:** would prevent proprietary hosted forks, but discourages adoption in CI.
