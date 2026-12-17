# 0006: All I/O through a host interface

- Status: Accepted
- Date: 2026-12-17

## Context

The same engine must run in Node/Bun/Deno, a browser Web Worker (static site, no server) and behind a desktop app. Browsers have no file system, restrict cross-origin requests, and need a different sandbox for custom rules.

## Decision

The engine imports nothing runtime-specific. A `Host` object provides `readFile`, `listFiles`, `readAtRevision`, `fetch`, `watch`, `runRule` (sandboxed), `now` and an optional cache. We ship `NodeHost` and `BrowserHost`; the desktop app talks to the CLI over JSON-RPC (LSP).

## Consequences

- The browser playground works with no server, and specs never leave the machine.
- Tests use an in-memory host with a fixed clock, so they are deterministic.
- Network access is impossible unless the host offers it and config allows it.
