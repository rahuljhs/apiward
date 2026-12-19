# OpenAPI meta-schemas (vendored data)

- Source: https://github.com/OAI/spec.openapis.org (the files published at https://spec.openapis.org)
- Commit: `20c5433b4dbc51e5052207ab9b88565bfa96d81c` (HEAD on 2026-12-17)
- License: Apache-2.0 (see `LICENSE`)

| File | Source path | `$id` | Dialect |
|---|---|---|---|
| `swagger-2.0-schema-2017-08-27.json` | `oas/2.0/schema/2017-08-27` | `http://swagger.io/v2/schema.json#` | draft-04 |
| `oas-3.0-schema-2024-10-18.json` | `oas/3.0/schema/2024-10-18` | `https://spec.openapis.org/oas/3.0/schema/2024-10-18` | draft-04 |
| `oas-3.1-schema-2026-11-05.json` | `oas/3.1/schema/2026-11-05` | `https://spec.openapis.org/oas/3.1/schema/2026-11-05` | 2020-12 |
| `oas-3.1-dialect-2024-11-10.json` | `oas/3.1/dialect/2024-11-10` | `https://spec.openapis.org/oas/3.1/dialect/2024-11-10` | 2020-12 |
| `oas-3.1-meta-2024-11-10.json` | `oas/3.1/meta/2024-11-10` | `https://spec.openapis.org/oas/3.1/meta/2024-11-10` | 2020-12 |
| `oas-3.2-schema-2026-11-12.json` | `oas/3.2/schema/2026-11-12` | `https://spec.openapis.org/oas/3.2/schema/2026-11-12` | 2020-12 |
| `oas-3.2-dialect-2026-02-26.json` | `oas/3.2/dialect/2026-02-26` | `https://spec.openapis.org/oas/3.2/dialect/2026-02-26` | 2020-12 |
| `oas-3.2-meta-2026-02-26.json` | `oas/3.2/meta/2026-02-26` | `https://spec.openapis.org/oas/3.2/meta/2026-02-26` | 2020-12 |

The 2.0 file was downloaded from https://spec.openapis.org/oas/2.0/schema/2017-08-27 on 2026-12-19. The 3.2 files were added on 2026-12-18 from the same commit. The 3.1 and 3.2 document schemas validate Schema Objects only loosely (`$dynamicRef: "#meta"`); the dialect and meta files describe
the OAS schema vocabulary (`discriminator`, `xml`, `externalDocs`, `example`). These were the newest dated versions on the site.
