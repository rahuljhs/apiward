# Upgrading to a later OpenAPI version

`apiward upgrade` writes an OpenAPI 3.0 file in 3.1, or a 3.1 file in 3.2. Your comments, blank lines, quotes and order stay, so the change is small enough to review.

```bash
npx apiward upgrade openapi.yaml --dry-run           # what would happen; nothing is written
npx apiward upgrade openapi.yaml                     # to the next version, in place
npx apiward upgrade openapi.yaml --to 3.2            # further, in one go
npx apiward upgrade openapi.yaml --output new.yaml   # to another file
npx apiward upgrade                                  # every API in .apiward.yaml
```

Files that the API refers to with `$ref` are upgraded with it. Remote ones aren't: you get a list of where they are used.

## It checks its own work

After the upgrade, the API is compared with what it was, as `apiward diff` does, and checked against the rules of the new version. You see:

- whether anything changes for clients (nothing should),
- errors that weren't there before, because the new version is stricter. The exit code is then 1,
- places that a person should look at, with their lines.

## From 3.0 to 3.1

| 3.0 | 3.1 |
|---|---|
| `type: string` with `nullable: true` | `type: [string, "null"]` |
| `nullable: true` next to a `$ref` or `allOf` | `anyOf` with the schema and `type: "null"` |
| `nullable: true` next to `oneOf` or `anyOf` | One more variant, `type: "null"` |
| `minimum: 0` with `exclusiveMinimum: true` (or the maximum) | `exclusiveMinimum: 0` |
| `example: x` in a schema | `examples: [x]` |

Two things are unclear in many 3.0 files, so you are asked to look at them:

- **`nullable: true` without a `type` next to it.** By the letter of OpenAPI 3.0 it has no effect, but most people mean it and most tools read it that way. So does the upgrade: null is allowed afterwards. The same goes for an `enum` that doesn't list null.
- **Fields beside a `$ref` in a schema.** OpenAPI 3.0 ignores them. In 3.1 they count. They are kept, and you get their lines.

`format: binary` and `format: byte` stay as they are. They still work in 3.1, and more tools know them than `contentMediaType` and `contentEncoding`.

## From 3.1 to 3.2

What is valid in 3.1 means the same in 3.2, so only the version changes, and the `jsonSchemaDialect` if the file names the one of 3.1. One rule is new: a `discriminator` whose property is optional needs a `defaultMapping`. Which schema that is, only you know, so it is reported as an error.

## Afterwards

Rule IDs start with the version, such as `oas3.0/schema-valid`. If your `.apiward.yaml` or your waivers name some, change them to `oas3.1/…`. Baselines are written again with `npx apiward baseline`. The command tells you which files this is about.
