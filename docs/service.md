# Apiward as a service

`apiward serve` offers the checks over HTTP, so that other systems can use them: a pipeline that deploys to an API gateway, a developer portal, or a tool that isn't written for Node. You run it yourself. It stores nothing. The only requests it makes are for the keys of your identity provider, if you [use OAuth 2](#oauth-2).

```bash
npx apiward serve                          # http://127.0.0.1:8080, built-in and recommended rules
npx apiward serve --config ./api-rules     # with your own rules
```

Or with Docker, where `./api-rules` has your `.apiward.yaml`:

```bash
docker run -p 8080:8080 -v ./api-rules:/rules:ro ghcr.io/rahuljhs/apiward
```

[Checking APIs before they reach a gateway](gateways.md) shows a whole pipeline.

## Check before a deployment

`POST /v1/precheck` runs the rules and looks for breaking changes. Send the new version as `spec` and, to look for breaking changes, the previous version of the same file as `base`:

```bash
jq -n --rawfile spec openapi.yaml --rawfile base previous.yaml '{ api: "orders", $spec, $base }' |
  curl -sS --fail-with-body -H 'Content-Type: application/json' -d @- http://localhost:8080/v1/precheck > result.json &&
  jq -r '.report' result.json && jq -e '.pass' result.json > /dev/null
```

The last line prints what was found, and fails when the API shouldn't be deployed, or when the service couldn't say:

```
✖ orders did not pass

Breaking changes
  openapi.yaml:17:78  Maximum for query parameter "limit" lowered from 10 to 5
  If it is intended, deprecate first and remove later, or …

Also found, but not a reason to stop: 2 warnings
```

`report` names up to 10 places of each rule. The rest of the result has everything:

```json
{
  "version": 1,
  "pass": false,
  "reasons": ["1 breaking change"],
  "advice": ["If it is intended, deprecate first and remove later, or …"],
  "report": "✖ orders did not pass\n\n…",
  "notChecked": [],
  "gate": null,
  "check": { "pass": true, "summary": { "errors": 0, "warnings": 2, "infos": 1, "accepted": 0 }, "issues": [] },
  "diff": { "pass": false, "summary": { "breaking": 1, "failing": 1 }, "changes": [] },
  "rules": { "revision": "5f0c1b2a9d3e" }
}
```

- The HTTP status is 200 whenever there is a result, also when `pass` is false. Other statuses mean that nothing was checked, so **treat everything except 200 with `"pass": true` as a no**.
- `base` is optional. Without it only the rules count, and `diff` is null. If breaking changes are mandatory, the report says that they were not checked, and `notChecked` has `breaking-changes`. To insist on it, see [Breaking changes](#breaking-changes). If the gate names rules of [`apiward verify`](verify.md), such as `traffic/*`, `notChecked` has `traffic`: the service has no recorded requests. Take it from git, such as `git show v1.4.0:openapi.yaml`, and not from a gateway.
- What fails is up to you: see [Decide what is mandatory](#decide-what-is-mandatory).
- With `api`, the settings of that API in `.apiward.yaml` apply: its own rules, accepted breaking changes, waivers, baseline, and [limit for AI agents](agents.md#a-limit-for-ci).

### Several APIs at once

If a pipeline deploys several APIs together, `POST /v1/precheck/batch` checks them in one request. Each item takes the same fields as `/v1/precheck`:

```bash
jq -n --rawfile orders orders.yaml --rawfile base orders-previous.yaml --rawfile payments payments.yaml \
  '{ items: [{ api: "orders", spec: $orders, $base }, { api: "payments", spec: $payments }] }' |
  curl -sS --fail-with-body -H 'Content-Type: application/json' -d @- http://localhost:8080/v1/precheck/batch > result.json &&
  jq -r '.report' result.json && jq -e '.pass' result.json > /dev/null
```

`results` has one entry for each item, in the same order. Here `payments.yaml` isn't an API description:

```json
{
  "version": 1,
  "pass": false,
  "report": "✖ 2 of 2 APIs did not pass\n\n…",
  "summary": { "apis": 2, "passed": 0, "failed": 1, "unchecked": 1 },
  "revision": "5f0c1b2a9d3e",
  "results": [
    { "api": "orders", "pass": false, "result": { "version": 1, "pass": false, "reasons": ["1 breaking change"] }, "problem": null },
    { "api": "payments", "pass": false, "result": null, "problem": { "title": "What was sent can't be used", "status": 422, "code": "DESCRIPTION_UNREADABLE", "detail": "…" } }
  ]
}
```

- `pass` is true only if every item passed. As for one API, treat everything except 200 with `"pass": true` as a no.
- `result` is the whole answer of `/v1/precheck`, shortened here. An item that can't be checked has a [`problem`](#endpoints) instead, and the others keep their results. The HTTP status is then still 200. It is another one only if the whole request is refused.
- All items are checked with the same rules, those of `revision`, also when the rules change in the meantime.
- A batch counts as one request: `--max-body` and `--timeout` are for all items together, and one worker checks them one after another. If the time is up, the items that are done keep their results. The one that was being checked has `TIMEOUT`, and those after it `NOT_REACHED`.
- A batch can have 50 items, or as many as `--max-batch` says. With more, the answer is 413 and nothing is checked. The results can have 16 million characters together, or less with more than 4 `--workers`. An item that doesn't fit any more has `TOO_LARGE`: send it to `/v1/precheck`.

## Decide what is mandatory

Without further settings, errors and breaking changes fail a precheck. With a `gate` in `.apiward.yaml`, the team that owns the rules lists what is mandatory. Only that fails. Everything else is still reported, also errors.

```yaml
# api-rules/.apiward.yaml
gate:
  mandatory:
    - specification                # errors against OpenAPI or GraphQL itself
    - breaking-changes
    - apiward/security-defined     # a built-in rule
    - acme/*                       # all rules of your own

apis:
  payments:
    gate:                          # instead of the list above, for this API
      mandatory: [specification, breaking-changes, apiward/security-defined, acme/*, audit/*]
```

- A mandatory rule fails whatever its severity is, also as a warning.
- A name that matches no rule in use is a mistake in the rules, so that a typo can't turn the gate off.
- A description that can't be read never passes.
- An `x-apiward-waive` in a description doesn't count for mandatory rules. Waivers in the rules folder do.
- `npx apiward check` and `diff` use the gate of their own project for the exit code.

The teams that send their APIs need no settings and no files. They send the description and the name of the API. An API that isn't listed under `apis:` uses the common gate.

### Rule sets

If some descriptions need other rules, such as the ones that go to a gateway, give those rules [a name](configuration.md#rule-sets) under `rulesets`, with a `gate` of their own. The request says which one it wants:

```json
{ "api": "orders", "ruleset": "kong", "spec": "…" }
```

Without `ruleset`, the general rules apply. The result has the name in `rules.ruleset`, so you can see in a log what an API was checked with. To decide it yourself for an API, list it: `apis: { orders-gateway: { ruleset: kong } }`. A request for that API then can't ask for another one.

To keep a rule set for what it was made for, say which APIs can ask for it:

```yaml
rulesets:
  kong:
    onlyFor: ["*-gateway"]      # names of APIs; * is any text
    extends: [apiward:kong]
```

### Kong's plugins

If the plugins for Kong are in [a decK file](kong.md#plugins-in-a-file-of-their-own) and not in the description, send that too. `precheck` and `check` take it:

```json
{ "api": "orders", "ruleset": "kong", "spec": "…", "kong": "…" }
```

Several files go into `"kong": { "files": { "global.yaml": "…", "orders.yaml": "…" } }`. The rules must have `apiward:kong` or [`apiward:secrets`](secrets.md), or a rule with `secret`: otherwise the answer is an error, and not a result that leaves the file out. The service never reads the files that `kong` names in `.apiward.yaml`, so send them with each request. If one is missing, `notChecked` in the result has `kong`, and the report of a precheck says so; SARIF has it in `toolExecutionNotifications`. With several files, or [waivers](configuration.md#waivers) for them, use the same paths as in the config. A single text counts as the only file of the API.

### Breaking changes

The service stores nothing, so it can only compare with what the request has in `base`. A request without one passes if the rules do, and the report says what was not checked. To make it fail instead:

```yaml
gate:
  mandatory: [specification, breaking-changes]
  requireBase: true
```

For the first version of an API, there is nothing to compare with. The team then sends the description itself as `base`.

### Intended breaking changes

Removing a deprecated operation doesn't fail, so the normal way is to deprecate first and remove later, or to publish a new version next to the old one. If that isn't always possible, allow a reason with `acceptBreaking: true` in the `gate`. A request can then have one:

```json
{ "api": "orders", "spec": "…", "base": "…", "acceptBreaking": "All clients moved to /v2, see API-214" }
```

The changes are then listed with `"accepted": { "by": "request", "reason": "…" }`. They are not remembered, and don't have to be: after the deployment, `base` is the new version. Without `acceptBreaking: true`, the reason is ignored and the changes fail.

### What the service can't know

It believes what a request says: the name of the API, and that `base` is the version in use. So the gate protects against mistakes, not against a team that wants to get around it. Let the pipeline fill in both, from a template that the central team owns, and keep the log: it names the client of each request with [OAuth 2](#oauth-2).

## Compare a backend with its gateway

What a gateway publishes differs from the backend on purpose, so `diff` isn't made for it. `POST /v1/compare` asks whether the backend does what the gateway promises to clients:

```json
{ "backend": "…", "gateway": "…", "gatewayPrefix": "/shop" }
```

| In the result | Meaning | Fails |
|---|---|---|
| `withoutBackend` | The gateway publishes it, but the backend doesn't have it | Yes |
| `differences` | The two describe a shared operation differently | If clients of the gateway would break |
| `notPublished` | The backend has it, but the gateway doesn't publish it | No |
| `security` | Clients log in differently | No |

Extensions such as `x-kong-…` or `x-amazon-apigateway-…`, and servers, don't count. A path prefix is found by comparing the paths, and is in the result. If it is wrong, or the gateway's description has several backends, give it as `gatewayPrefix`, or as `backendPrefix` when only the backend has one.

## Endpoints

| Endpoint | What it does |
|---|---|
| `POST /v1/precheck` | Rules and breaking changes, with one answer |
| `POST /v1/precheck/batch` | The same for [several APIs](#several-apis-at-once), with the same rules |
| `POST /v1/check` | Rules. With `Accept: application/sarif+json` the result is SARIF |
| `POST /v1/diff` | Changes from `base` to `spec`. With a rule set that extends `apiward:agents`, also [changed descriptions](breaking-changes.md#changed-descriptions), with the old and new one under `text`. Many changes have their [old and new value](breaking-changes.md#old-and-new-values-for-scripts) under `details` |
| `POST /v1/compare` | A backend, and what a gateway publishes of it |
| `POST /v1/upgrade` | The description in a later OpenAPI version (`to`: 3.0, 3.1 or 3.2) |
| `POST /v1/rules/test` | [What changed rules would mean](#try-changed-rules-first), before they are in use |
| `GET /v1/rules` | The rules in use, yours included, and their revision. `?ruleset=kong` lists those of a rule set. `?limit=50` answers with the first 50, and `next`: send it as `after` for the ones that follow |
| `GET /health` | For load balancers and containers. Until 0.43 it was `/healthz` |
| `GET /metrics` | [How the service is doing](#monitoring), with `--metrics` |
| `GET /openapi.json` | All of this in OpenAPI 3.1, to generate a client from |

To see and try them in a browser, start the service with `--docs` and open `/docs`. The page needs no token, but the requests that it sends do: fill it in under **Authorization**.

Problems with a request come as [problem details](https://www.rfc-editor.org/rfc/rfc9457), with a `detail` that tells people what to do and a `code` for programs. The texts can change, but a code keeps its meaning:

```json
{ "title": "The request can't be read", "status": 400, "code": "UNKNOWN_FIELD", "detail": "unknown field \"files\"; check takes spec, api, ruleset, kong" }
```

| `code` | Status | |
|---|---|---|
| `INVALID_REQUEST` | `400` | The request isn't valid JSON or UTF-8, or isn't an object |
| `UNKNOWN_FIELD` | `400` | The request has a field that this operation doesn't take |
| `MISSING_FIELD` | `400` | A field that is needed is missing |
| `INVALID_FIELD` | `400` | A field has a value that can't be used |
| `AMBIGUOUS_ENTRY` | `400` | Several files could be the description to use: name one in `entry` |
| `UNKNOWN_RULESET` | `400`, `404` | The service has no rule set with this name |
| `RULESET_NOT_ALLOWED` | `400` | The rule set can't be used for this API, or lacks rules that the request needs |
| `TOKEN_REQUIRED` | `401` | There is no token, or not the right one |
| `TOKEN_INVALID` | `401` | The access token can't be used, for example because it has expired |
| `SCOPE_MISSING` | `403` | The access token lacks a scope |
| `LOCAL_ONLY` | `403` | Without a token, the service only answers to localhost |
| `NOT_FOUND` | `404` | There is nothing at this path |
| `METHOD_NOT_ALLOWED` | `405` | The path takes another method, which is in `Allow` |
| `TOO_LARGE` | `413` | The request is larger than the service takes, has too many items, or needs more memory than there is |
| `UNSUPPORTED_CONTENT_TYPE` | `415` | Another `Content-Type` is needed |
| `UNSUPPORTED_ENCODING` | `415` | The request is compressed |
| `DESCRIPTION_UNREADABLE` | `422` | The text isn't an API description, or is nested too deeply |
| `DESCRIPTION_NOT_SUPPORTED` | `422` | The operation can't be used for this kind of description |
| `UPGRADE_NOT_POSSIBLE` | `422` | The description can't be changed to this version, or already has it |
| `FORMATS_DIFFER` | `422` | `spec` and `base` are different kinds of descriptions |
| `RULES_INVALID` | `422` | The rules in the request have a mistake |
| `INTERNAL_ERROR` | `500` | Something went wrong in the service. Its log has the details |
| `BUSY` | `503` | There are too many requests. Wait as long as `Retry-After` says |
| `IDENTITY_PROVIDER_UNREACHABLE` | `503` | The token can't be checked at the moment. Wait as long as `Retry-After` says |
| `TIMEOUT` | `504` | It took longer than the service allows |
| `NOT_REACHED` | `503` | Only for an item of a batch: the batch was stopped before it. Send it again |

Later versions can have more codes, so go by the status if you don't know one. Each answer with `503` has a `Retry-After`. Unknown fields are refused, because a typo in `base` would otherwise skip the comparison.

### Sending a description

`spec` and `base` are the text of a file. If an API has several files, send them by name, and `$ref`s between them work:

```json
{ "spec": { "files": { "openapi.yaml": "…", "schemas/order.yaml": "…" }, "entry": "openapi.yaml" } }
```

If you need nothing else, send the file as it is:

```bash
curl -sS -H 'Content-Type: application/yaml' --data-binary @openapi.yaml 'http://localhost:8080/v1/check?api=orders'
```

References to files that aren't in the request, and to other servers, are never followed.

## Your rules

The rules come from a folder with an [`.apiward.yaml`](configuration.md), the same as for the command line, the editor and CI. Keep it in git. Then changes to the rules are reviewed, and every place gives the same answer.

```yaml
# api-rules/.apiward.yaml
extends: [apiward:recommended]
rules:
  acme/operation-summary:
    severity: error
    message: "Operations need a summary"
    given: "$.paths[*]['get','put','post','delete','patch']"
    then: { field: summary, function: truthy }
```

There is no endpoint to change rules: whoever can call the service could then turn off the rule that stops them. You can [try changed rules](#try-changed-rules-first) though.

When a file in the folder changes, for example after `git pull`, the service loads the rules again without a restart. If there is a mistake in them, it logs it and goes on with the last good ones. `GET /v1/rules` then lists the `mistakes`, and `upToDate` in `GET /health` is false. Each result has the `revision` of the rules it was made with. The same files have the same revision on every machine.

[Waivers](configuration.md) in the folder work too. An API description can also waive an issue in itself, with `x-apiward-waive` and a reason. Such issues are listed with `accepted`, and `summary.accepted` counts them, if you want to look at them before a deployment.

If your style guide is a Spectral ruleset, [use it as it is](from-spectral.md#use-it-as-it-is): `extends: [./payments.spectral.yaml]`.

Rules in TypeScript need Node 26 or later, as they do elsewhere.

## Try changed rules first

A stricter rule can stop teams that did nothing wrong. `POST /v1/rules/test` says which APIs would start to fail, before the rule is in use:

```json
{
  "rules": { "files": { ".apiward.yaml": "…", "payments.spectral.yaml": "…" } },
  "specs": [
    { "api": "orders", "spec": "…" },
    { "api": "orders", "ruleset": "kong", "spec": "…" }
  ]
}
```

`rules` can also be just the text of `.apiward.yaml`. The service checks each description with its own rules and with the changed ones, and compares:

```
✖ 1 of 12 APIs would start to fail

orders
  acme/operation-summary failed in 3 places

Rules
  + acme/operation-summary
    mandatory: acme/operation-summary
```

That is the `report`. `pass` is false if an API would start to fail, `apis` has the result of each one (`newly-fails`, `still-passes`, …) with its `newIssues`, and `rules` lists what was added or removed, became mandatory or got another severity.

[`examples/rules/test-rules.sh`](../examples/rules/test-rules.sh) does it for a folder of rules and a folder of descriptions, such as in the pull request that changes the rules:

```bash
./test-rules.sh ./api-rules ./descriptions          # or with a rule set: … kong
```

- **Nothing changes in the service.** The rules in the request are used for that request and then forgotten.
- **Send the descriptions along.** The service keeps none. Take them from the teams' repositories or your API catalog, and send several requests if there are many: each has to fit into `--timeout` and `--max-body`.
- Waivers and baselines that you don't send are those of the service.
- Breaking changes aren't looked for, because rules have no part in them.
- Rules in TypeScript only run if the service has the same ones already, since a request can't bring code. For new ones, and for packs from npm, start a second service with the new rules and compare the results.

## Who can use it

| | Set | Requests need |
|---|---|---|
| Everyone who can reach it | nothing | nothing. By default, that is only this computer |
| Who has the shared token | `APIWARD_TOKEN` | `Authorization: Bearer <that token>` |
| Who gets a token from your identity provider | `service.oauth2` in the config | `Authorization: Bearer <access token>` |

`/health` and `/openapi.json` need no token in any case. Use one of the two: with both set, the service doesn't start.

### OAuth 2

Each team has its own client at your identity provider (Keycloak, Okta, Entra ID, Auth0 and so on), and you add or remove teams there. Apiward only needs to know which tokens to accept:

```yaml
# .apiward.yaml of the service
service:
  oauth2:
    issuer: https://login.acme.io/realms/acme
    audience: apiward
    scopes: [apiward.check]
```

| Field | |
|---|---|
| `issuer` | The provider's address, exactly as in the `iss` field of its tokens |
| `audience` | What the token must have in `aud`. Without it, a token for any other service of yours would work here too |
| `scopes` | Optional. The token must have all of them, in `scope`, `scp` or `roles` |

A pipeline gets a token with its own client, and sends it like the shared one:

```bash
token=$(curl -sS --fail -u "$CLIENT_ID:$CLIENT_SECRET" -d grant_type=client_credentials -d scope=apiward.check \
  https://login.acme.io/realms/acme/protocol/openid-connect/token | jq -r .access_token)
curl -sS -H "Authorization: Bearer $token" -H "Content-Type: application/yaml" \
  --data-binary @openapi.yaml https://apiward.acme.io/v1/precheck
```

- The provider must give out **JWT** access tokens (RFC 9068) and publish its metadata at `/.well-known/openid-configuration` or `/.well-known/oauth-authorization-server`. Opaque tokens aren't supported.
- An answer of 401 says what is wrong with the token, 403 which scope is missing.
- The log names the client of each request, so you can see which team it was.
- The keys are read again every 10 minutes, and when a token has a new one. If the provider is down, the keys that are known stay in use. If it was down from the start, the answer is 503 until it is back.
- The address must be `https://`, except for localhost. For a certificate of your own, set `NODE_EXTRA_CA_CERTS` to its file.
- A change under `service:` needs a restart, so a change of the rules can never open the service.

## Settings

| Option | Default | |
|---|---|---|
| `--port` | 8080 | |
| `--host` | 127.0.0.1 | Only this computer can reach it. `0.0.0.0` lets others in |
| `APIWARD_TOKEN` (variable) | none | The shared token: see [Who can use it](#who-can-use-it) |
| `--config` | the closest `.apiward.yaml` | A file, or the folder it is in |
| `--context` | from the config | [Severity context](configuration.md), such as `ci` |
| `--timeout` | 30 | Seconds until a request is stopped |
| `--max-body` | 32 | Size of a request in MB |
| `--max-batch` | 50 | Items in [a batch](#several-apis-at-once), at most 1000 |
| `--workers` | up to 4 | How many requests are checked at the same time |
| `--docs` | off | A page at `/docs` that shows [the endpoints](#endpoints), with a form to try them |
| `--metrics` | off | Numbers for Prometheus at `/metrics`: see [Monitoring](#monitoring) |

Most descriptions are checked in milliseconds and need little memory. For very large ones (GitHub's has 14 MB), allow about 500 MB for each worker. When too much arrives at once, the answer is 503 with `Retry-After`.

Ask for [a token](#who-can-use-it) if other computers can reach the service. It speaks plain HTTP, so put it behind a proxy with TLS if the network isn't yours. The log has a line for each request with its path, status, duration and the OAuth 2 client, never what was sent.

## Monitoring

With `--metrics`, `GET /metrics` tells how the service is doing, in the text format of Prometheus. Many other tools read it too.

```yaml
# prometheus.yml
scrape_configs:
  - job_name: apiward
    authorization: { credentials_file: /etc/prometheus/apiward-token } # if the service asks for a token
    static_configs: [{ targets: ["apiward:8080"] }]
```

It needs [the same token](#who-can-use-it) as the checks. With OAuth 2, use `oauth2` in the configuration of Prometheus instead of `authorization`.

| Metric | |
|---|---|
| `apiward_http_request_duration_seconds` | Requests and how long they took, by `operation` (such as `precheck`) and `status`. It is a histogram, so `…_count` is the number of requests. `status` is `cancelled` if the client didn't wait |
| `apiward_problems_total` | Requests that were answered with a problem, by its [`code`](#endpoints): `TOO_LARGE`, `BUSY`, `TIMEOUT` and so on |
| `apiward_requests_active`, `apiward_requests_queued` | Requests that a worker is doing, and that wait for one |
| `apiward_request_bytes_held` | Size of the requests that aren't answered yet |
| `apiward_workers`, `apiward_workers_max` | Workers there are, and `--workers` |
| `apiward_worker_stops_total` | Workers that had to be replaced, by `reason`: `timeout`, `memory`, `error`, or `start` if one couldn't start |
| `apiward_rules_up_to_date` | 0 if the files of the rules have a mistake, so that older rules are in use |
| `apiward_rules_reloads_total` | Times that changed rules were loaded, by `result`: `success` or `failure` |
| `apiward_rules_loaded_timestamp_seconds`, `apiward_rules_info` | When the rules in use were loaded, and their `revision` |
| `apiward_build_info` | The `version` of Apiward |
| `process_cpu_seconds_total`, `process_resident_memory_bytes`, `process_start_time_seconds` | Processor, memory and start of the service |

Three alerts to start with:

```yaml
- alert: ApiwardIsFull # more --workers, or another instance
  expr: apiward_requests_queued > 0
  for: 5m
- alert: ApiwardUsesOldRules
  expr: apiward_rules_up_to_date == 0
  for: 5m
- alert: ApiwardStopsRequests # too slow or too large: see --timeout
  expr: increase(apiward_worker_stops_total[15m]) > 0
```

- Nothing in it comes from a request: no names of APIs, paths, clients or texts. Paths that the service doesn't have are all counted as `other`.
- A batch is one request. An item that couldn't be checked isn't in `apiward_problems_total`, but a worker that was stopped is counted.
- Each instance has its own numbers, which start at 0 with it.
- Requests to `/metrics` and `/health` that work aren't in the log.
