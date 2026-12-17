# 0005: Single-pass typed visitor rule engine

- Status: Accepted
- Date: 2026-12-17

## Context

Spectral runs each rule's JSONPath over the document separately, on top of resolving `$ref`s, and took 21 s and 2.8 GB on GitHub's spec. Redocly walks a typed tree once and dispatches rules by node type, and took 2.2 s. A full walk of the GitHub spec's object tree costs under 10 ms, so traversal itself is not the bottleneck: repeated work and copying are.

## Decision

- Parse into one compact tree with positions, and never clone it for `$ref` resolution (refs are edges).
- Compile rule selectors (JSONPath and semantic selectors) into matchers that fire during a **single typed walk** per API.
- Dispatch by OpenAPI semantic type (Operation, Schema, Parameter…), so rules work through `$ref`s and across spec versions.
- Selectors that can't be compiled fall back to post-walk evaluation, reported in `--timings`.

## Consequences

- Rule cost scales with matching nodes, not with the number of rules times the document size.
- The JSONPath implementation needs a compiler as well as an interpreter.
- Rule authors get a typed, version-independent way to select nodes.
