# yaml-test-suite (vendored data)

- Source: https://github.com/yaml/yaml-test-suite (branch `data`)
- Commit: `6ad3d2c62885d82fc349026c136ef560838fdf3d`
- License: MIT (see `LICENSE`, copied from the `main` branch)
- Retrieved: 2026-12-17
- Copied: for every test case directory (including numbered sub-cases such as `3RLN/03`), the files
  `in.yaml`, `in.json` (expected JSON, may be a stream of several documents), `error` (present when
  the input must be rejected) and `===` (test name) into `tests/`. Event streams and `out.yaml` were
  not copied. 402 cases.
- Used by: `packages/engine/test/yaml-suite.test.ts`. Data only; never shipped or imported at runtime.
