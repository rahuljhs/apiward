# APIs that AI agents use

Many tools turn an OpenAPI description into tools for an AI agent: each operation becomes a tool, its `operationId` the name, and its schemas the input. They are often stricter than the specification. For such an API, add these rules (one is an error, one a warning, and eleven are suggestions; one more is off until you turn it on):

```yaml
# .apiward.yaml
extends: [apiward:recommended, apiward:agents]
```

To see them at work, open the sample **Tasks** in the [playground](https://rahuljhs.github.io/apiward/).

`apiward:recommended` already has two rules that matter here:

- [`apiward/operation-id`](../packages/format-openapi/src/recommended/README.md#apiwardoperation-id): without an `operationId`, a tool gets a made-up name.
- [`apiward/pattern-portable`](../packages/format-openapi/src/recommended/README.md#apiwardpattern-portable): one pattern with a lookahead can make an agent refuse all tools of an API. It is a warning. To let it fail, write `rules: { apiward/pattern-portable: error }`.

`apiward diff` then also lists every changed `summary` and `description` with the old and the new text, because agents go by them. See [Changed descriptions](breaking-changes.md#changed-descriptions).

## GraphQL

Agents that use a GraphQL API learn its schema by introspection. For a schema, `apiward:agents` has these rules:

| Rule | In GraphQL |
|---|---|
| [`agents/type-described`](#agentstype-described) | A type without a description, or with fields or arguments that have none |
| [`agents/money-is-exact`](#agentsmoney-is-exact) | An amount as `Float`. A `total` counts too, as a `Float` isn't a count |
| [`agents/money-has-currency`](#agentsmoney-has-currency) | An amount without a currency next to it or above it, also in arguments and input types. An argument can say it too: `price(currency: Currency!)` |
| [`agents/quantity-has-unit`](#agentsquantity-has-unit) | `duration: Int` without a unit, or an argument for it such as `weight(unit: WeightUnit)` |
| [`agents/list-has-limit`](#agentslist-has-limit) | A field of `Query` that answers with a list and has no argument such as `first`, `last` or `limit`. Connections, lists of enum values and fields that take a list, such as `nodes(ids: [ID!]!)`, are left out, and so are those whose description says how many there are: "At most 20" |

All of them are suggestions. A severity in `rules:` counts for both formats. The rest of this page is about OpenAPI, unless it says otherwise.

## The size of the API

If every operation becomes a tool, an agent reads the names, texts and input schemas of all of them with each request. One more operation makes every task a little more expensive.

```bash
npx apiward tools                  # the APIs of the project, or name files
npx apiward tools --format json
```

```text
shop: 11 operations, 13,900 characters
  3,210   23%  POST /orders  createOrder
  …
```

This is the length of `{"name", "description", "inputSchema"}` for each operation, as JSON without spaces. The parameters are fields of the input, and the request body is the field `body`. A shared schema is counted once in each tool that uses it. Answers, examples, cookies and `readOnly` fields aren't counted. What makes your tools can do some of this differently, so compare versions of an API rather than trust the exact number. How many tokens it is depends on the model.

### A limit for CI

With a limit, a pull request that makes the API much larger fails, with exit code 1 and the largest operations in the output:

```bash
npx apiward tools --max-characters 40000
```

Or give each API its own:

```yaml
# .apiward.yaml
apis:
  shop: { entry: openapi.yaml, tools: { maxCharacters: 40000 } }
```

`apiward check` then reports an API that is larger, as `apiward/tools-limit`, and so do the editor, the GitHub Action, [`apiward serve`](service.md) and the [`check` tool for AI agents](mcp.md): an agent sees that it wrote too much before it pushes. It is an error like any other, so a baseline or a waiver can accept it, `rules:` can make it a warning, and with a [gate](configuration.md) it has to be in `mandatory` to fail.

`apiward tools` fails too, and lists the operations. There, `--max-characters` counts instead of the limits in the config. An API that is too large to measure is over any limit. GraphQL isn't measured, so a limit does nothing there.

To see which operations grew, keep an earlier result and compare:

```bash
npx apiward tools --format json --output before.json
npx apiward tools --compare before.json
```

```text
shop: 11 → 12 operations, 13,900 → 15,250 characters (+10%)
  +910            new  POST /orders/{id}/refunds  createRefund
  +440  2,770 → 3,210  POST /orders  createOrder
```

Without a limit, the exit code is 0 for any change. `--format json` has the same as `compared`. Operations are compared by method and path, so one with another path is gone and new.

`apiward diff` shows how the size changed, next to the [changed descriptions](breaking-changes.md#changed-descriptions). GraphQL schemas aren't measured.

To give an agent Apiward's own checks as tools, see [AI agents](mcp.md).

## `agents/operation-id-is-tool-name`

Common limits for the name of a tool are 1 to 64 letters, digits, `_` and `-`. An `operationId` such as `things.add one/now` is valid in OpenAPI, and can't be such a name. Only the operations that `paths` leads to are checked. Webhooks and callbacks aren't, as an agent doesn't call them, and neither are path items under `components` that no path refers to.

The other rules are opinions about what an agent needs. To change one, or turn it off, write for example `rules: { agents/list-has-limit: off }`. They look at the same operations. Where a `$ref` leads to a file that isn't loaded, they say nothing, and neither do they about a schema with more than 200 parts (its `allOf`, `oneOf` and `anyOf` members and the references to them, all together).

## `agents/create-is-repeatable`

When an answer gets lost, an agent sends the request again. Without a key by which the API recognizes the second request, that makes two orders or two payments. So a `POST` that answers with `201` needs a required key: a header or query parameter such as `Idempotency-Key` or `Repeatability-Request-ID`, or a field in the body such as `idempotencyKey` or `clientToken`. A key that can be left out is reported too, because an agent does leave it out.

`Idempotency-Key` is the usual name for the header, but some models can't write a `-` in the name of an argument. Whatever makes the tools has to choose a simpler name there, such as `idempotency_key`, or send the header itself.

A `POST` that only searches or calculates answers with `200`, and isn't reported. If a second request does no harm, [waive](configuration.md) the issue.

The [mock server](mock.md#test-retries) can leave requests without an answer, to test what an agent does then.

## `agents/error-has-code`

An agent decides by the error what to do next: correct the request, wait, or ask. An error (`4xx`, `5xx` or `default`) with a JSON body needs a `code` or a `type`, by itself or inside `error` or `errors`. An `error` with fixed values, or next to an `error_description` as in OAuth 2.0, counts too. A `type` that is always `about:blank` says nothing. A required property with another name counts too, if `enum` or `const` lists its values, such as `name: { enum: [INVALID_REQUEST] }`. Values that only say that there is an error, or whether, such as `status: { enum: [success, error] }`, don't. Errors without a described JSON body aren't reported. A schema that several errors share is reported once, at the schema.

## `agents/list-has-limit`

All that an operation answers goes into the context of the agent, and a long list can fill it. A `GET` that answers with a list needs a query parameter such as `limit` or `page_size` with a `maximum`, or `maxItems` on the list. A list inside a page counts when its property has a usual name, such as `data`, `items` or `results`, or the name of the last part of the path, such as `locations` in `GET /v2/locations`. With a parameter for a position, such as `cursor` or `page`, the only list in the answer counts, whatever its name. `errors`, `warnings` and `links` are left out there, and so is an answer with an `id`: that is one thing with a list in it.

## `agents/page-says-more`

An agent often takes the first page for the whole list, and then adds up or reports a part of it. A `GET` with a query parameter for a position, such as `cursor`, `page`, `offset` or `starting_after`, and a list in its answer needs a sign that there is more:

- a property such as `next_cursor`, `has_more`, `total`, `totalOrders` or `links`, next to the list or in an object such as `meta` or `pagination`, or
- a described response header such as `Link` or `X-Total-Count`.

A sum or a date isn't one, such as `totalAmount` or `nextPaymentDate`. If the API sends such a header already, describing it is enough. What counts as a list is the same as for [`agents/list-has-limit`](#agentslist-has-limit).

## `agents/list-can-be-narrowed`

An agent that looks for one order in a list without filters reads page after page, and all of them go into its context. This rule reports a `GET` that answers with a page of a list, if its query parameters only say where the page starts, how long it is and how the answer looks, such as `sort`, `fields` or `include`. Any other query parameter counts as a filter, and so does a date.

It is off by default. Many lists are always short, such as the labels of an issue, and a description doesn't say so. To turn it on:

```yaml
rules: { agents/list-can-be-narrowed: info }
```

Then [waive](configuration.md) it for the lists that stay short.

## `agents/body-refuses-unknown`

Agents sometimes make up a field, or misspell one. If the API ignores it, the agent never learns that a part of its request was lost. A JSON or form request body with described fields needs `additionalProperties: false`, or `unevaluatedProperties: false` from OpenAPI 3.1 on. Before 3.1, a body with `allOf` isn't reported, because `additionalProperties: false` would refuse the fields of its parts. Only the body itself is checked, not the objects in it. A schema under `additionalProperties` is fine, as other fields are then what the body is for.

If the API ignored unknown fields before, refusing them breaks clients that send some, and `apiward diff` says so.

## `agents/argument-has-simple-name`

The names of query and path parameters, form fields and fields in the request body become the names of a tool's arguments. Not every model can write every name: with some, each call of a tool with an argument such as `order.key` fails. This rule reports names with other characters than letters, digits and `_`, such as `filter[name]`, `$top` or `order-key`, also in objects inside the body or a parameter.

Headers aren't reported, and neither are fields that are `readOnly`. Many APIs can't rename a parameter any more. There, turn the rule off, and let whatever makes the tools choose simpler names.

## `agents/money-has-currency`

Without a currency, an agent has to guess whether `1000` means dollars, cents or yen. A number or string whose name is or ends with `amount`, `price`, `cost`, `fee`, `balance` or `subtotal`, such as `unitPrice`, needs one of these. A word such as `net`, `due` or `max` can follow, as in `amountDue`.

- a property with `currency` in its name next to it, or in an object around it, or
- a currency, or a word such as "cents", in its name or description.

The same goes for query parameters such as `minAmount`: there, another parameter with `currency` in its name counts. Amounts inside a parameter that is a list or an object are checked too.

A schema that is used in several places is reported if one of them has no currency. If a part of the object can't be read, nothing is reported. Points, miles and percentages aren't money, and neither are names such as `space_amount` or fixed values such as `low` and `high`. A `price` can also be the ID of one: a text is only checked if it has a description that doesn't say so, a `pattern`, a `format`, or an example that starts with a digit. Other names, such as `total`, aren't checked, as they are often a count.

## `agents/money-is-exact`

Most clients read `type: number` as a binary floating point number. It can't hold 0.1 exactly, so sums are off by a cent sooner or later. An integer in the smallest unit, such as cents, or a string such as `"12.50"` is safe. The rule looks at the same names as [`agents/money-has-currency`](#agentsmoney-has-currency), but not at query parameters, as a filter isn't added up.

Another type breaks the clients of an existing API, and `apiward diff` says so. Turn the rule off there: `rules: { agents/money-is-exact: off }`.

## `agents/quantity-has-unit`

An agent that reads `duration: 30` can't tell seconds from milliseconds, and one that sends `timeout: 30` guesses. A number whose name is or ends with `duration`, `timeout`, `ttl`, `interval`, `weight`, `distance` or `volume` needs a unit:

- in its name, such as `timeout_ms` or `durationSeconds`,
- in its description, such as "In seconds" or "The number of billing cycles", or
- in a property next to it that is or ends with `unit`, such as `weight_unit`, or in an object around it. For a parameter, another parameter counts.

`width` and `height` are checked only next to a `weight` or `depth`, as with a parcel, because those of an image are in pixels. A `weight`, `volume` or `distance` with a `maximum` of 1 or 100, or with a description such as "relative weight", is a factor and has no unit. An `interval` next to `frequency` counts what that says. Other names, such as `length` or `quantity`, aren't checked, as they mostly count something.

## `agents/type-described`

Only for GraphQL. Names and descriptions are all that an agent sees of a schema. Each type is reported once, with the first fields, input fields and arguments that have no description. Not reported are `id`, and the arguments and types of the Relay specification, such as `first`, `cursor` and `OrderConnection`. The fields of `Query` and `Mutation` themselves are checked by [`apiward/operation-description`](../packages/format-openapi/src/recommended/README.md#apiwardoperation-description).

## `agents/accepted-says-next`

An agent that gets `202 Accepted` and nothing else can't tell whether the work is done, still running or waiting for a person. Some then report it as done, and others send it again. A `202` needs one of these:

- a body with described properties, such as an `id` or a `status`,
- a header that leads on, such as `Location`, `Operation-Location` or `Retry-After`,
- a link (`links`) to the operation that shows the result,
- a callback (`callbacks`) that brings it, or
- a description, of the answer or the operation, that says how to see that it is done, such as "Poll `GET /exports/{id}`" or "Sends a webhook when it is ready". The word "webhook" or "email" alone isn't enough.

An empty object isn't enough. "This is asynchronous" isn't either: it doesn't say where to look.

## `agents/busy-says-when`

An agent that gets `429 Too Many Requests` or `503 Service Unavailable` has to decide when to try again. Without a hint it tries at once, which makes things worse, or gives up. If an operation documents one of these, the answer needs one of these:

- a header such as `Retry-After`, or one that names a reset, such as `X-RateLimit-Reset`,
- a property in the JSON body, such as `retry_after` or `reset_at`, also inside `error`, or
- a description, of the answer or the operation, that says how long to wait, such as "Try again in 30 seconds", "100 requests per minute" or "Use exponential backoff". "Try again later" isn't enough, and neither is a time in the operation's description that is about something else.

An answer that operations share with `$ref` is reported once. So are copies with the same description, at the first of them, with the number of other operations. `default` and ranges such as `5XX` aren't checked.

## `agents/description-tells-apart`

An agent chooses between tools by their names and descriptions. If two operations have the same description, only the names are left. Often one of them was copied, and says something wrong. The rule compares the `description` of each operation, or its `summary` if it has none, and ignores case and spaces. Operations that share one are reported together, at the first of them.

If their summaries differ, the message says so. That helps where the tools are made from both texts, as [`apiward tools`](#the-size-of-the-api) counts them, but not everything that makes tools does that. Operations that are `deprecated` aren't compared, and neither are `HEAD` and `OPTIONS`.
