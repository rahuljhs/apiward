# OpenAPI Initiative schema tests (vendored data)

- Source: https://github.com/OAI/OpenAPI-Specification
- License: Apache-2.0 (see `LICENSE`, from the `v3.1-dev` branch)
- Retrieved: 2026-12-17

| Folder | Source path | Commit |
|---|---|---|
| `v3.0/pass/` (6 docs) | `tests/v3.0/pass/` on `main` before the schemas moved to `_archive_` | `f3c113a0ab6190e36198bd78168e811da2346d21` |
| `v3.1/pass/` (35 docs) | `tests/schema/pass/` on `v3.1-dev` | `642ee90575f60233302ad3e82f9de83e02996532` |
| `v3.1/fail/` (12 docs) | `tests/schema/fail/` on `v3.1-dev` | `642ee90575f60233302ad3e82f9de83e02996532` |
| `v3.2/pass/` (37 docs), `v3.2/fail/` (33 docs) | `tests/schema/` on `v3.2-dev` (retrieved 2026-12-18) | `6bb6201217169d9d685533bb8878329f2a4fc930` |

Upstream runs these against `schema-base.yaml` (pass must validate, fail must not).
Apiward's `packages/format-openapi/test/conformance.test.ts` requires no errors for
pass documents (with a documented list of semantic findings in excerpts) and at
least one error for fail documents. There are no 3.0 fail documents upstream;
3.0 negative cases live in `packages/format-openapi/test/fixtures/conformance/`.

`anchors/v2.0.ids` (from https://spec.openapis.org/oas/v2.0.html, 2026-12-19),
`anchors/v3.0.4.ids`, `anchors/v3.1.1.ids` and `anchors/v3.2.1.ids` list the `id` attributes of
https://spec.openapis.org/oas/v3.0.4.html, v3.1.1.html (retrieved 2026-12-17) and v3.2.1.html (2026-12-18),
used to check that every rule's citation points to an existing section.
