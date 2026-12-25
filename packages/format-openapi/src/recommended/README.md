# `apiward:recommended` for OpenAPI

Completeness and good-practice rules (FR-CP-1). They are **not** spec compliance: a spec can be valid and still fail them. Unlike the locked `oas3.x/*` rules, each one can be re-ranked or turned `off` in `.apiward.yaml`. Every finding is a `warn` or `info` by default, so the recommended set never fails CI on its own unless a project raises a severity.

The same rules run on OpenAPI 3.0, 3.1 and 3.2. Swagger 2.0 has them too, except `request-body-content` and `media-type-schema`, which are about things that 2.0 doesn't have.

| Rule | Default | Category | Flags |
|---|---|---|---|
| [`apiward/operation-description`](#apiwardoperation-description) | warn | docs | Operation with neither `summary` nor `description` |
| [`apiward/operation-id`](#apiwardoperation-id) | warn | design | Path or webhook operation without `operationId` |
| [`apiward/operation-tags`](#apiwardoperation-tags) | info | docs | Operation without tags |
| [`apiward/tags-defined`](#apiwardtags-defined) | warn | docs | Tag used by an operation but missing from the top-level `tags` list |
| [`apiward/tag-unused`](#apiwardtag-unused) | info | docs | Declared tag no operation uses |
| [`apiward/info-description`](#apiwardinfo-description) | info | docs | `info.description` missing |
| [`apiward/info-contact`](#apiwardinfo-contact) | info | governance | `info.contact` missing or empty |
| [`apiward/info-license`](#apiwardinfo-license) | info | governance | `info.license` missing |
| [`apiward/parameter-description`](#apiwardparameter-description) | info | docs | Parameter without `description` |
| [`apiward/property-description`](#apiwardproperty-description) | off (opt in: `info`) | docs | Schema property without `description` or `title` |
| [`apiward/schema-example`](#apiwardschema-example) | info | docs | Object schema in `components.schemas` without `example`/`examples` |
| [`apiward/success-response`](#apiwardsuccess-response) | warn | design | Operation with no 2xx/3xx (or 101) response |
| [`apiward/error-responses`](#apiwarderror-responses) | warn | design | Operation with no 4xx response |
| [`apiward/request-body-content`](#apiwardrequest-body-content) | warn | design | Request body with an empty `content` map |
| [`apiward/media-type-schema`](#apiwardmedia-type-schema) | warn | design | Structured media type without `schema` |
| [`apiward/unused-components`](#apiwardunused-components) | warn | design | Component no operation reaches |
| [`apiward/likely-typo`](#apiwardlikely-typo) | warn | design | Word that is allowed, but one slip away from one with a meaning |
| [`apiward/schema-satisfiable`](#apiwardschema-satisfiable) | warn | design | Schema that no value fits, such as a minimum above the maximum |
| [`apiward/enum-values-valid`](#apiwardenum-values-valid) | info | design | Value in an `enum` that the type doesn't allow, or that is there twice |
| [`apiward/pattern-portable`](#apiwardpattern-portable) | warn | design | Pattern with a lookahead, a lookbehind or a back reference |
| [`apiward/path-trailing-slash`](#apiwardpath-trailing-slash) | warn | naming | Path ending in `/` |
| [`apiward/path-duplicate`](#apiwardpath-duplicate) | warn | design | Paths that match the same requests |
| [`apiward/servers-defined`](#apiwardservers-defined) | warn | design | No top-level `servers` |
| [`apiward/security-defined`](#apiwardsecurity-defined) | warn | security | Operation with no security requirement |
| [`apiward/server-https`](#apiwardserver-https) | warn | security | `http://` server URL for a non-local host |
| [`apiward/no-apikey-in-query`](#apiwardno-apikey-in-query) | warn | security | `apiKey` security scheme sent `in: query` |
| [`apiward/deprecated-operation-explained`](#apiwarddeprecated-operation-explained) | warn | lifecycle | Deprecated operation with no explanation or sunset |

## `apiward/operation-description`

Every operation needs a `summary` or a `description`. Without one, docs and generated SDKs only show a method and a path.

## `apiward/operation-id`

Path and webhook operations need an `operationId`. SDK generators, mocks and links use it to name things; without it they derive unstable names from the path. Callback operations are exempt.

## `apiward/operation-tags`

Tags group operations in docs and SDKs. Untagged operations end up in a catch-all section.

## `apiward/tags-defined`

A tag used by an operation should appear in the top-level `tags` list, which gives it a description and an order. When the document has no `tags` list at all, this is reported once for the API, listing the tags in use.

## `apiward/tag-unused`

A declared tag that no operation uses shows up as an empty section in docs.

## `apiward/info-description`

`info.description` is the landing page of the API's docs: what it is for and how to get access.

## `apiward/info-contact`

`info.contact` (a name, email or URL) tells consumers who owns the API.

## `apiward/info-license`

`info.license` states the terms the API and its description can be used under.

## `apiward/parameter-description`

Each parameter should say what values it accepts and what it changes.

## `apiward/property-description`

Each schema property should have a `description` (or at least a `title`). Properties that are a `$ref` are skipped: the referenced schema documents itself.

## `apiward/schema-example`

Named object schemas (`components.schemas`) should carry an `example` (3.0) or `examples` (3.1). Docs show it and mocks return it. Enums and scalar schemas are skipped.

## `apiward/success-response`

Every path or webhook operation should document what success looks like: a `2xx`, `2XX`, `3xx` or `101` response. `default` alone doesn't count.

## `apiward/error-responses`

Path operations should document at least one client error (`4xx` or `4XX`). `default` alone doesn't say which client errors can happen, so it doesn't count; the message notes when only `default` is present. Webhooks and callbacks are exempt.

## `apiward/request-body-content`

A request body with an empty `content` map tells clients nothing about what to send.

## `apiward/media-type-schema`

A media type in a request, response, parameter or header should have a `schema`. Opaque types (`application/octet-stream`, `*/*`, `image/*`, `audio/*`, `video/*`, `font/*`, `text/plain`, `application/pdf`, `application/zip`) are exempt.

## `apiward/unused-components`

Reports components (`schemas`, `responses`, `parameters`, `examples`, `requestBodies`, `headers`, `links`, `callbacks`, `pathItems`) that no operation reaches, directly or through other components. It follows `$ref`s, `discriminator.mapping` and references in top-level extensions such as `x-webhooks`, so components that only use each other are still reported. A `$ref` inside an example `value` is literal data, not a reference. Documents with no paths or webhooks (shared component libraries) are skipped. Security schemes are used by name and are not checked here.

## `apiward/likely-typo`

OpenAPI allows any word in some places, so a misspelled one is valid and does nothing: `propreties` in a 3.1 schema, `with_upload` in `required` when the property is `with_uploads`, `format: datetime`, or `scheme: baerer`. This rule reports such a word only when it is a clear typo of exactly one known word.

## `apiward/schema-satisfiable`

Reports a schema that contradicts itself, so that no value fits:

- a lower limit above the upper one: `minimum`, `minLength`, `minItems` or `minProperties`. With `exclusiveMinimum` or `exclusiveMaximum`, equal ones are enough.
- an `enum` without any value that the `type` allows, such as `type: string` with `enum: [1, 2]`, or such a `const`.

Only what is in the same schema is compared, not the parts of an `allOf`. Limits for another type than the schema has do nothing, and aren't reported.

## `apiward/enum-values-valid`

Single values of an `enum` that do nothing: one that the `type` doesn't allow, and one that is there twice. `null` is fine in a schema with `nullable: true`. In Swagger 2.0, a repeated value breaks the specification, and `swagger2/schema-valid` reports it.

## `apiward/pattern-portable`

`pattern` is a JavaScript regular expression, but many tools that read it are written in other languages. RE2 (Go) and Rust's `regex` have no lookaheads (`(?=…)`, `(?!…)`), lookbehinds (`(?<=…)`, `(?<!…)`) or back references (`\1`), and refuse the pattern, or everything that uses it.

Most can be written in another way. This is `^(?!0+$)[0-9]{1,5}$`, a number of up to 5 digits that isn't 0, without the lookahead:

```yaml
type: string
pattern: '^[0-9]{1,5}$'
not: { pattern: '^0+$' }
```

## `apiward/path-trailing-slash`

Many servers and gateways treat `/orders` and `/orders/` as different routes.

## `apiward/path-duplicate`

Paths that differ only in parameter names (`/pets/{id}` and `/pets/{petId}`) or a trailing slash match the same requests.

## `apiward/servers-defined`

Without top-level `servers`, tools resolve URLs relative to wherever the spec is hosted.

## `apiward/security-defined`

An operation with no security requirement (neither its own nor a top-level one) is public. Mark intentionally public operations with `security: []`. When no operation in the API declares any security, this is reported once for the API instead of per operation. Webhooks and callbacks are exempt.

## `apiward/server-https`

Server URLs should use `https`. Local and reserved hosts are exempt: `localhost`, `127.x.x.x`, `[::1]`, `0.0.0.0`, `*.local`, `*.localhost`, `*.test`, `*.example`, `*.invalid` and `example.com`/`.org`/`.net`.

## `apiward/no-apikey-in-query`

API keys in the query string end up in server logs, proxies and browser history. Send them in a header.

## `apiward/deprecated-operation-explained`

A deprecated operation should say why and what replaces it, in its `description`, or announce the date it stops working, with an `x-sunset` extension or a `Sunset` response header (RFC 8594).
