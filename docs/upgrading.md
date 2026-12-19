# Upgrading to a later OpenAPI version

`apiward upgrade` writes a Swagger 2.0 file in OpenAPI 3.0, a 3.0 file in 3.1, or a 3.1 file in 3.2. Your comments, blank lines, quotes and order stay, so you can review the change. (From 2.0, parts of the file move. Their comments move with them.)

```bash
npx apiward upgrade openapi.yaml --dry-run           # what would happen; nothing is written
npx apiward upgrade openapi.yaml                     # to the next version, in place
npx apiward upgrade swagger.yaml --to 3.1            # further, in one go
npx apiward upgrade openapi.yaml --output new.yaml   # to another file
npx apiward upgrade                                  # every API in .apiward.yaml
```

Files that the API refers to with `$ref` are upgraded with it. Remote ones aren't: you get a list of where they are used.

To try it without installing anything, paste or drop your file in the [playground](https://rahuljhs.github.io/apiward/) and press **Upgrade**. It runs in your browser, can be undone, and **Download** saves the result. After a URL is opened there, the files it fetched are upgraded too.

## It checks its own work

After the upgrade, the API is compared with what it was, as `apiward diff` does, and checked against the rules of the new version. You see:

- whether anything changes for clients (nothing should),
- errors that weren't there before, because the new version is stricter. The exit code is then 1,
- places that a person should look at, with their lines.

## From 2.0 to 3.0

| Swagger 2.0 | OpenAPI 3.0 |
|---|---|
| `host`, `basePath`, `schemes` | `servers` |
| `definitions`, `parameters`, `responses`, `securityDefinitions` | Under `components`. All references follow |
| `in: body` parameter, `consumes` | `requestBody` with its media types |
| `in: formData` parameters | `requestBody` with one schema, and `encoding` for lists |
| `schema` and `examples` of a response, `produces` | `content` with its media types |
| `type`, `enum` and so on in a parameter or header | In its `schema` |
| `collectionFormat` | `style` and `explode` |
| `type: basic`, `flow` | `type: http`, `flows` |
| `discriminator: kind`, `type: file`, `x-nullable` | `discriminator: { propertyName: kind }`, `format: binary`, `nullable` |

You are asked to look at these:

- **No `consumes` or `produces`.** Swagger 2.0 doesn't ask for them and OpenAPI 3.0 needs a media type, so it becomes `application/json`.
- **No `schemes`.** The server then starts with `//`, as nobody knows if it is http or https.
- **Names such as `List«Pet»`.** OpenAPI 3.0 doesn't allow them for components. They get a new name, also where they are used. Generated code may have other class names then.
- **What 3.0 can't say**, such as lists separated by tabs.

The name of a body parameter is gone afterwards: OpenAPI 3.0 has no place for it, and clients never sent it.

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

Rule IDs start with the version, such as `swagger2/schema-valid` or `oas3.0/schema-valid`. If your `.apiward.yaml` names some, change them to the new one. Baselines and waivers know a rule by its name in every version, so they keep working. The exception is Swagger 2.0: `definitions` and others move below `components`, so run `npx apiward baseline` again, and correct waivers for places in there. The command tells you which files this is about.
