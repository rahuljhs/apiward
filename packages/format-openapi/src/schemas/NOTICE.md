# Bundled schemas

These files ship with the package and are used at runtime by the
`swagger2/schema-valid`, `oas3.0/schema-valid`, `oas3.1/schema-valid` and `oas3.2/schema-valid` rules. They are unmodified copies.

| File | Source | `$id` | License |
|---|---|---|---|
| `swagger-2.0.json` | https://spec.openapis.org/oas/2.0/schema/2017-08-27 | `http://swagger.io/v2/schema.json#` | Apache-2.0 (`LICENSE`) |
| `oas-3.0.json` | https://spec.openapis.org/oas/3.0/schema/2024-10-18 | same | Apache-2.0 (`LICENSE`) |
| `oas-3.1.json` | https://spec.openapis.org/oas/3.1/schema/2026-11-05 | same | Apache-2.0 (`LICENSE`) |
| `oas-3.1-dialect.json` | https://spec.openapis.org/oas/3.1/dialect/2024-11-10 | same | Apache-2.0 (`LICENSE`) |
| `oas-3.1-meta.json` | https://spec.openapis.org/oas/3.1/meta/2024-11-10 | same | Apache-2.0 (`LICENSE`) |
| `oas-3.2.json` | https://spec.openapis.org/oas/3.2/schema/2026-11-12 | same | Apache-2.0 (`LICENSE`) |
| `oas-3.2-dialect.json` | https://spec.openapis.org/oas/3.2/dialect/2026-02-26 | same | Apache-2.0 (`LICENSE`) |
| `oas-3.2-meta.json` | https://spec.openapis.org/oas/3.2/meta/2026-02-26 | same | Apache-2.0 (`LICENSE`) |
| `json-schema-2020-12/*.json` | https://json-schema.org/draft/2020-12/schema and `meta/{core,applicator,unevaluated,validation,meta-data,format-annotation,content}` | same | BSD-3-Clause (`json-schema-2020-12/LICENSE`, from json-schema-org/json-schema-spec) |
| `json-schema-draft-04/schema.json` | http://json-schema.org/draft-04/schema, which Swagger 2.0's schema refers to | same | BSD-3-Clause (the same license as 2020-12) |

OpenAPI schemas: Copyright The Linux Foundation / OpenAPI Initiative; pinned source in
`vendor/oai-schemas/SOURCE.md`. From 3.1, Schema Objects are validated against the OAS
dialect (like OAI's `schema-base.yaml`), which is why the dialect and the JSON Schema
2020-12 meta-schemas are bundled.
