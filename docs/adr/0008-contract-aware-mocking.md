# 0008: Contract-aware mocking as a separate package, not a separate app

- Status: Accepted
- Date: 2026-12-17
- Built so far: the mock server (FR-MOCK-1 to 8), and a service that takes descriptions (FR-MOCK-15). `apiward verify` compares real traffic with the contract, from a recording or as a proxy (FR-MOCK-9 and 10). It is a command of its own, because it takes recordings too, and reports like `check`.

## Context

API developers want mock responses from a contract before the backend exists, and reviewers want evidence that real traffic matches the contract. Mock servers exist (Prism, Microcks, WireMock, Mockoon, Postman mock servers), but they parse and validate specs with their own code, so their idea of "valid" can drift from the linter's.

A mock server needs nearly everything Apiward already builds: parsing, `$ref` resolution, the API model from `.apiward.yaml`, example extraction, the JSON Schema validator, the issue model and, later, format packs.

Mocking is also a different kind of software: a long-running network service instead of static analysis, with different risks (ports, traffic, secrets in headers).

## Decision

1. Mocking lives in this repo as a **separate package, `@apiward/mock`**, run as `apiward mock`. The CLI loads it only when that command runs, so users who only lint never load an HTTP server.
2. It reuses the engine and the config. **There is one definition of "valid" across lint, CI and mocking.**
3. The mock is **contract-aware**, not just an example server:
   - invalid requests get the operation's own error response, or else a `422` `application/problem+json` response, listing the violated rules in the standard issue format;
   - responses come from explicit examples first, then from generation that is **deterministic for a given seed**;
   - scenarios are selected with `Prefer: code=…, example=…` (with a query-string fallback);
   - responses are checked against the contract before they're sent, so the mock never serves an invalid response;
   - version lineage is respected: several API versions can be served together, and deprecated ones send `Deprecation` and `Sunset` headers.
4. **Validation proxy mode** (`--proxy <upstream>`) forwards real traffic and reports every request and response that breaks the contract, without changing the traffic. This is the runtime counterpart of the drift check (FR-BC-6).
5. The engine exposes two public APIs, designed in v1.0 even though mocking ships later:
   - `generateExample(schema, { seed })`, also used by the "add example" quick fix;
   - `validateInstance(schema, value)`, also used by the compliance checks on examples (FR-SC-3).
6. Format packs gain an **optional `mock` capability** (OpenAPI first; GraphQL resolvers with generated data and AsyncAPI example messages later).
7. Zero dependencies still apply: the server uses `node:http`. In the web app, a Service Worker can serve mocks with no server.
8. Mocking ships **after v1.2**. It does not delay the v1.0 "Optic replacement" scope.

## Consequences

- No second parser or validator, and mock results agree with lint results.
- The engine must keep `generateExample` and `validateInstance` fast and stable, because they become public APIs.
- The CLI's install size and attack surface don't grow for lint-only users.
- Proxy mode handles real traffic, so it needs strict defaults: bind to localhost, never store bodies, redact credentials in reports.
- Stateful mocks (create → read back) are deferred; most mock tools that offer them become small databases, which is out of scope for now.

## Alternatives considered

- **Separate app or repo:** duplicates the engine and config, so its validation drifts from the linter's, which is the inconsistency Apiward exists to remove.
- **Mock built into the main CLI package:** an HTTP server in every CI install, for a feature many CI users don't need.
- **Integrate an existing mock server (e.g. Prism):** breaks the zero-dependency rule, and it would validate with different code from ours.
