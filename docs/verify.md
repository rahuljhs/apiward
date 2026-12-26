# Does the API do what its contract says?

`apiward check` finds mistakes in a contract, and [`apiward mock`](mock.md) checks clients against it. `apiward verify` checks the third side: the real API. A contract can pass every rule and still be wrong about the server, and generated clients and AI agents only have the contract.

It compares requests and answers that already happen, such as those of your integration tests, so there are no extra tests to write. For what your tests leave out, [`apiward cases`](cases.md) makes requests at the limits of the contract.

```bash
npx apiward verify traffic.har                                   # a recording, and the APIs in .apiward.yaml
npx apiward verify traffic.har --spec openapi.yaml               # a recording and one description
npx apiward verify --proxy http://localhost:3000                 # or let your tests run through it
```

```text
openapi.yaml
  openapi.yaml:15:7  error  POST /orders accepts a wrong request: The body at /cuont: property "cuont" is not allowed; it answered 201 (line 4 of traffic.jsonl)  traffic/wrong-request-refused
  openapi.yaml:24:77  error  The 200 of GET /orders breaks its schema at /*/id: must be integer (got string) (2 times, first in line 1 of traffic.jsonl)  traffic/body-valid

✖ 2 errors in 1 API

orders: 7 requests for 2 of 3 operations, with 3 of 5 documented answers
  1 wrong request got an error, as it should
```

Each problem is listed once, at its place in the contract, however many requests show it. It works for Swagger 2.0, OpenAPI 3.0, 3.1 and 3.2, and [GraphQL](#graphql).

## What it reports

| Rule | Severity | |
|---|---|---|
| `traffic/status-documented` | error | A status that the operation doesn't have, not even as `4XX` or `default` |
| `traffic/media-type-documented` | error | A media type that the answer doesn't have, or a body where the contract has none |
| `traffic/body-valid` | error | A body that breaks its schema, isn't valid JSON, or is missing |
| `traffic/header-valid` | error | A header that breaks its schema, or a required one that is missing |
| `traffic/wrong-request-refused` | error | A request that breaks the contract and got a `2xx`, such as an unknown field with `additionalProperties: false`, or a missing required parameter |
| `traffic/operation-documented` | warn | A request that got a `2xx`, for an operation that the contract doesn't have. Any other status can come from a gateway |
| `traffic/header-documented` | info | A header that the contract doesn't have there. Usual headers of HTTP and gateways aren't reported, such as `Date` or `ETag` |
| `traffic/not-covered` | info | Operations and documented answers that no request got. `default` isn't one of them |

Messages have names of fields, but no values from requests or answers, as those can be secret. In `/*/id`, the `*` stands for any item of a list, or a name that the schema doesn't have. For an operation that the contract doesn't have, the message only shows the first part of the path and what other paths of the contract have, and `{…}` for the rest.

Change severities in [`.apiward.yaml`](configuration.md) as for other rules, or turn one off:

```yaml
# .apiward.yaml
apis:
  orders: { entry: openapi.yaml }
rules:
  traffic/header-documented: off
```

Waivers work too. With a [gate](configuration.md), a rule has to be in `mandatory` to fail, such as `traffic/*`. That leaves out the two `info` rules, as no recording has every documented answer; name them if they have to pass, too. If one of several APIs has such a gate and got no request, the exit code is 3. `apiward check` can't look at these rules, and says so. GraphQL has nothing for `traffic/status-documented`, `traffic/header-valid` and `traffic/header-documented`: the exit code is 3 if an API's own gate names one of them, and with a gate for all APIs there is a note. `traffic/*` means those that the format has.

## GraphQL

A recording is also compared with the GraphQL schemas in `.apiward.yaml`, or with one that you name:

```bash
npx apiward verify traffic.jsonl --spec schema.graphql
```

```text
schema.graphql
  schema.graphql:4:3  info   No request for Query.search  traffic/not-covered
  schema.graphql:13:7  error  The API accepts a wrong request: NewOrder has no field "cuont"; it answered 200 (line 2 of traffic.jsonl)  traffic/wrong-request-refused
  schema.graphql:20:11  error  Order.status must be Status!, and an answer has null without an error that explains it (line 1 of traffic.jsonl)  traffic/body-valid
  schema.graphql:21:10  error  Order.total must be Float, and an answer has a text (line 1 of traffic.jsonl)  traffic/body-valid

✖ 3 errors, 1 info in 1 API

schema.graphql: 3 requests for 2 of 3 operations
  1 answer has errors
```

It reads each query, chooses its operation as the GraphQL specification says, and compares:

- **The request:** fields, arguments and variables with the schema: types, enums, required ones, input objects and `@oneOf`. A mistake is only a problem if the API answered with data (`traffic/wrong-request-refused`). If it answered with an error, it did what it should. The same goes for a query that can't be read, or that has several operations and doesn't name one. A field of `Query` or `Mutation` that the schema doesn't have is `traffic/operation-documented`.
- **The data:** with the fields that the query asks for, through aliases, fragments, `@skip` and `@include` (`traffic/body-valid`). For an interface or a union, the type comes from `__typename`. If the query doesn't ask for it, only what is right for every type is compared.
- **The errors:** a status of 200 alone is no success. An answer needs `data` or `errors`, in the form that GraphQL has. A `null` where the schema has none is a problem, unless the `path` of an error explains it. An error that the API reports isn't a problem in itself; the report counts the answers that have one.

A subgraph of Apollo Federation doesn't have to write down `_service`, `_entities` and what belongs to them, nor a base for `extend type`. Custom scalars can have any value. The operations in the report are the fields of `Query` and `Mutation`, and `traffic/not-covered` lists those that no answer had; a null that an error explains isn't one. Messages have names from the query, but no values.

Requests count if their path ends with `/graphql`. If the API is somewhere else, or if there are several GraphQL APIs, name the endpoint of each. With a full address, only requests to that host count if there are any. Requests at the endpoint of another API of the project are left out, also with `--api`, unless `--server` says that the API is there. An OpenAPI description of the project only gets a request at the endpoint of a GraphQL API if it has this very path, such as `/graphql`, and the request asks for nothing of the GraphQL schema, or has no query that can be read:

```yaml
# .apiward.yaml
apis:
  shop: { files: ["shop/**/*.graphql"], endpoint: /shop/graphql }
  users: { files: ["users/**/*.graphql"], endpoint: https://users.example.com/query }
```

Without endpoints, nobody knows which requests are for which of several GraphQL APIs. They are left out with a message, and the exit code is 3 if you named one with `--api`, or if one has rules for traffic in its [gate](configuration.md). The exit code is also 3 if a request fits the endpoints of several.

With `--spec`, use `--server http://localhost:3000/query`. This also works with `--api`, for one API that was called somewhere else. A request that asks only for fields that the schema doesn't have is taken for one to another API, unless others at the same host ask for something that the schema has, or the endpoint or `--server` names the host. The same goes for a problem with a request that any API could get, such as `{ __typename }` or a query that can't be read.

The report counts what can't be compared: batches of several queries, persisted queries without their text, requests without a query, subscriptions, uploads, answers in several parts (`@defer`), redirects, and errors that don't come from GraphQL, such as a 502 of a gateway. If nothing else is there, the exit code is 3. That is also so if no answer has data of a field of `Query` or `Mutation` and nothing is wrong, as when a token has expired and each answer only has errors: then nothing was verified. Problems that were found are still in the report. `--proxy` can't compare GraphQL yet. It leaves such APIs out with a message, but doesn't start if one of them has rules for traffic in its gate; name the others with `--api`.

If the `files` of a GraphQL API match nothing, `apiward verify` says so and the exit code is 3, as for any file that can't be read; the other APIs are still compared. With `--proxy`, that API is only left out, as it couldn't be compared anyway.

## Recordings

- **HAR**, which browsers (developer tools, Network, export), proxies and many test tools write.
- **One request and answer per line**, which is easy to write from a test's HTTP client:

```json
{"request": {"method": "POST", "url": "/v1/orders", "headers": {}, "body": {"count": 1}}, "response": {"status": 201, "headers": {}, "body": {"id": 7}}}
```

`url` is an address or only its path, with the query. A `body` that is text is taken as it was sent; anything else is JSON. Leave `body` out if there was none, and write `null` if you don't know it. Bodies must not be compressed. A line can also have `"startedDateTime": "2026-12-01T10:00:00Z"`, as in HAR files.

[`apiward diff --traffic`](breaking-changes.md#what-recorded-traffic-uses) reads the same recordings, and says which breaking changes hit what clients really use.

Several files can be named. A line that can't be read stops the command, so that nothing is left out without a word. Requests without an answer are counted. Recordings can have passwords and tokens in them: they stay on your computer, but don't commit them.

## Through a proxy

```bash
npx apiward verify --proxy http://localhost:3000
```

It listens on `http://127.0.0.1:4020`, and forwards each request to the API without changing it, except for `Host`. Let your tests call it instead of the API. The log shows each request and each new problem. When you stop it with Ctrl-C (or `SIGTERM`), it prints the report, and the exit code says whether something was wrong. In CI, on Linux or macOS:

```bash
npx apiward verify --proxy http://localhost:3000 --format junit --output verify.xml & VERIFY=$!
API_URL=http://127.0.0.1:4020 npm test
kill -INT $VERIFY; wait $VERIFY
```

Start your tests when `curl` gets an answer from it, or after a moment. Nothing is stored: a body is compared and forgotten. The log has paths, but no queries, headers or bodies. It only answers to this computer unless you set `--host`. WebSockets aren't forwarded.

## Which requests count

Tests often call an API at another host than the contract says. So a request counts if its path is below that of one of the contract's `servers`, at any host. If some requests went to a host in `servers`, only those count. Paths and operations can have `servers` of their own. When the API is at another path, name it:

```bash
npx apiward verify traffic.har --server http://localhost:3000
```

Then the contract's paths start right after that address, and only requests to it count. What was left out is counted. If no request fits, the exit code is 3: nothing was checked, and that isn't a pass.

## Old APIs

Accept what is wrong now, and fail only on new problems:

```bash
npx apiward verify traffic.har --write-baseline
```

This writes `.apiward/baselines/<api>.traffic.json`, next to the [baseline](configuration.md) of `check`. Commit it. What no request covered isn't written there.

## Options

| Option | |
|---|---|
| `--spec <file>` | Compare with this description, without a config. Can be repeated |
| `--api <id>` | Only this API from `.apiward.yaml`. Can be repeated |
| `--server <url>` | Where the API was called |
| `--proxy <url>` | Forward requests to this address, instead of reading a recording |
| `--port`, `--host`, `--max-body <MB>` | With `--proxy`: 4020, `127.0.0.1` and 10. Larger bodies are forwarded, but not looked into |
| `--write-baseline` | Accept what is wrong now |
| `--format <text\|json\|sarif\|junit>` | `json` also has how much was covered, as `traffic` |
| `--output <file>` | Write the report to a file |

Exit codes: 0 no errors, 1 the API breaks its contract, 3 something couldn't be read or compared.

## What it doesn't do

- Send requests of its own. It only sees what your tests do; `traffic/not-covered` says what they don't.
- Check credentials: recordings often leave them out. The same goes for required cookies if there is no `Cookie` header, and for a required `Set-Cookie`.
- Look into multipart forms, XML, event streams and binary bodies. The report counts them.
- Report `readOnly` fields that a request has, because a server may ignore them.
- Report fields of an answer that the schema doesn't mention, unless it forbids them.
- For GraphQL: report directives that the schema doesn't have, variables that aren't used, fragments that can never apply, or a status that doesn't fit the answer.
