# Does the API do what its contract says?

`apiward check` finds mistakes in a contract, and [`apiward mock`](mock.md) checks clients against it. `apiward verify` checks the third side: the real API. A contract can pass every rule and still be wrong about the server, and generated clients and AI agents only have the contract.

It compares requests and answers that already happen, such as those of your integration tests, so there are no extra tests to write.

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

Each problem is listed once, at its place in the contract, however many requests show it. It works for Swagger 2.0 and OpenAPI 3.0, 3.1 and 3.2.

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

Waivers work too. With a [gate](configuration.md), a rule has to be in `mandatory` to fail, such as `traffic/*`. That leaves out the two `info` rules, as no recording has every documented answer; name them if they have to pass, too. If one of several APIs has such a gate and got no request, the exit code is 3. `apiward check` can't look at these rules, and says so.

## Recordings

- **HAR**, which browsers (developer tools, Network, export), proxies and many test tools write.
- **One request and answer per line**, which is easy to write from a test's HTTP client:

```json
{"request": {"method": "POST", "url": "/v1/orders", "headers": {}, "body": {"count": 1}}, "response": {"status": 201, "headers": {}, "body": {"id": 7}}}
```

`url` is an address or only its path, with the query. A `body` that is text is taken as it was sent; anything else is JSON. Leave `body` out if there was none, and write `null` if you don't know it. Bodies must not be compressed.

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
- GraphQL.
