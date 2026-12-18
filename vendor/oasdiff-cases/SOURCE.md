# oasdiff breaking-change cases (vendored data)

- Source: https://github.com/oasdiff/oasdiff, folder `data/cases/`
- Commit: `79853f8a03da6e3ee3d3928817c861f75fa66608` (2026-12-18)
- License: Apache-2.0 (see `LICENSE`, copied from the repository root)
- Retrieved: 2026-12-17
- Copied: `data/cases/` unchanged (648 cases: `base.yaml`, `revision.yaml`, `case.yaml` with the
  changes oasdiff reports and their levels `error` / `warning` / `info`; 15 cases need options or
  several files and are skipped)
- Used by: `packages/format-openapi/test/diff-oasdiff.test.ts`, which compares Apiward's verdict
  ("is there a breaking change?") with oasdiff's (`error` level). Known, reviewed differences are listed
  with reasons in `packages/format-openapi/test/fixtures/diff/oasdiff-differences.json`.
