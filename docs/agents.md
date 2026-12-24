# APIs that AI agents use

Many tools turn an OpenAPI description into tools for an AI agent: each operation becomes a tool, its `operationId` the name, and its schemas the input. They are often stricter than the specification. For such an API, add these rules:

```yaml
# .apiward.yaml
extends: [apiward:recommended, apiward:agents]
```

To see them at work, open the sample **Tasks** in the [playground](https://rahuljhs.github.io/apiward/).

`apiward:recommended` already has two rules that matter here:

- [`apiward/operation-id`](../packages/format-openapi/src/recommended/README.md#apiwardoperation-id): without an `operationId`, a tool gets a made-up name.
- [`apiward/pattern-portable`](../packages/format-openapi/src/recommended/README.md#apiwardpattern-portable): one pattern with a lookahead can make an agent refuse all tools of an API. It is a warning. To let it fail, write `rules: { apiward/pattern-portable: error }`.

`apiward diff` then also lists every changed `summary` and `description` with the old and the new text, because agents go by them. See [Changed descriptions](breaking-changes.md#changed-descriptions).

To give an agent Apiward's own checks as tools, see [AI agents](mcp.md).

## `agents/operation-id-is-tool-name`

Common limits for the name of a tool are 1 to 64 letters, digits, `_` and `-`. An `operationId` such as `things.add one/now` is valid in OpenAPI, and can't be such a name. Only the operations that `paths` leads to are checked. Webhooks and callbacks aren't, as an agent doesn't call them, and neither are path items under `components` that no path refers to.
