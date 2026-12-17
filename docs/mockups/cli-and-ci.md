# CLI & CI output: mockups

> **Design mockups, non-functional.** All output below is sample data for a fictional `orders` API.
> Exact wording, colors and layout will change. The *information* shown is what we're agreeing on.

---

## `apiward init`: auto-discovery

```console
$ apiward init
Scanning for OpenAPI documents…  (git-tracked files, 412 scanned)

Found 3 APIs (root documents: have an `openapi:`/`swagger:` key and aren't only $ref'd by others)

  API           Entry                               Version  Files  Notes
  orders-v1     specs/orders/v1/openapi.yaml        3.0.3       4   looks deprecated (info.x-deprecated)
  orders-v2     specs/orders/v2/openapi.yaml        3.1.0       6   supersedes orders-v1? (same title, higher major)
  payments-v1   specs/payments/v1/openapi.json      3.1.0       3

Shared fragments (referenced by more than one API, never validated alone):
  specs/common/money.yaml     ← orders-v1, orders-v2, payments-v1
  specs/common/problem.yaml   ← orders-v1, orders-v2, payments-v1

? Mark orders-v2 as superseding orders-v1?            › Yes
? Create a baseline for existing violations?           › Yes (orders-v1: 41, orders-v2: 0, payments-v1: 3)
? Extend an org ruleset? (blank for none)              › npm:@acme/api-standards@^2

Wrote .apiward.yaml
Wrote .apiward.lock                       (acme/api-standards 2.1.0, sha256:9f3c…)
Wrote .apiward/baselines/orders-v1.json  (41 entries)
Wrote .apiward/baselines/payments-v1.json (3 entries)

Next: apiward check
```

---

## `apiward check` (dev context, default)

```console
$ apiward check
apiward 0.1.0 · .apiward.yaml · context dev · 112 rules

orders-v2  specs/orders/v2/openapi.yaml  (OpenAPI 3.1.0, 6 files)

  specs/orders/v2/openapi.yaml
    34:3   error  `orderId` in path template is not declared on POST          oas3.1/path-params-declared
                  OpenAPI 3.1.0 §4.8.9 · fix available
    31:13  warn   422 response should offer application/problem+json          acme/error-format
                  fix available
    36:20  warn   operationId `add_order_item` should be camelCase            acme/operation-id-camel
                  fix available
    51:11  warn   API key sent in query string                                apiward/no-apikey-in-query

  specs/orders/v2/paths/orders.yaml
     6:5   warn   GET /orders returns a list but has no `cursor` parameter    acme/paginated-lists

  specs/orders/v2/schemas/order.yaml
    41:18  error  example "yesterday" does not match format: date-time        oas3.1/example-matches-schema
    12:7   info   property `id` should be readOnly                            acme/id-readonly

orders-v1  [deprecated]  ✓ no new issues  (41 in baseline)
payments-v1              ✓ no issues     (3 in baseline)

✖ 2 errors · 5 warnings · 1 info   (3 fixable: run `apiward fix`)
  0.41 s · parse 0.12 s · rules 0.21 s
```

### Watch mode

```console
$ apiward check --watch
👀 watching 13 files across 3 APIs. Ctrl-C to stop
[14:02:11] specs/common/money.yaml changed → re-checking orders-v1, orders-v2, payments-v1
[14:02:11] ✓ 0 new issues · 0.08 s (2 files re-parsed)
```

---

## `apiward check --context ci --base origin/main`

```console
$ apiward check --context ci --base origin/main --format pretty,sarif=apiward.sarif,markdown=apiward.md
apiward 0.1.0 · context ci · base origin/main (4e1c9a2) · head b77d013

Changed files: specs/orders/v2/openapi.yaml, specs/orders/v2/schemas/order.yaml
Affected APIs: orders-v2   (orders-v1, payments-v1 unaffected: skipped)

orders-v2
  BREAKING  GET /orders/{orderId} 200: response property `total` removed       diff/openapi/response-property-removed
            within major version v2: not allowed (orders-v2 supersedes orders-v1; use v3 or a waiver)
  risky     OrderStatus enum gained `on_hold` (response)                       diff/openapi/response-enum-added
  risky     GET /orders query `limit` maximum lowered 500 → 100                diff/openapi/param-range-narrowed

  NEW  error  openapi.yaml:34:3   `orderId` not declared on POST               oas3.1/path-params-declared
  NEW  error  openapi.yaml:31:13  422 missing application/problem+json         acme/error-format   (warn in dev → error in ci)

Baseline: 41 → 39 existing violations (↓2, run `apiward baseline update` to record)
Waivers:  2 active · 1 expires in 9 days (apiward/no-apikey-in-query)

✖ FAILED: 1 breaking change, 2 new errors
  wrote apiward.sarif (2 results) · apiward.md (PR comment)
  exit code 2
```

### Exit codes

| Code | Meaning | Typical CI action |
|---:|---|---|
| `0` | No new errors, no disallowed breaking changes | Pass |
| `1` | Rule violations at `error` severity (new since baseline in `ci` context) | Fail the check |
| `2` | Disallowed breaking changes (may also include violations) | Fail; require a version bump or approved waiver |
| `3` | Tool or config error: invalid `.apiward.yaml`, unreadable file, unresolvable `$ref`, lockfile mismatch | Fail as an infrastructure error, not a spec problem |

When more than one applies, the highest code wins.

---

## `apiward explain acme/error-format`

```console
$ apiward explain acme/error-format
acme/error-format                                    design · from acme/api-standards@2.1.0
Severity: warn (dev) · error (ci)                    Tier: declarative (YAML)

All 4xx and 5xx responses must offer `application/problem+json` using the shared
`Problem` schema (RFC 9457).

Why
  Consumers handle errors the same way across every Acme API. Mixed error shapes
  force each client to special-case each endpoint.

✗ Bad                                   ✓ Good
  '422':                                  '422':
    content:                                content:
      application/json:                       application/problem+json:
        schema: { $ref: '#/Error' }             schema: { $ref: '#/Problem' }

Fix      `apiward fix --rule acme/error-format` adds a problem+json response using
         specs/common/problem.yaml
Docs     https://wiki.acme.example/api/errors
Matches  $.paths[*][*].responses[?(@property >= '400')] → content has key application/problem+json
In this project: 1 occurrence (orders-v2), 0 waived
```

---

## `apiward rules test`

```console
$ apiward rules test
Testing 4 project rules + 31 rules from acme/api-standards@2.1.0 (pack tests skipped: --include-packs to run)

  checkout/money-shared-schema   (TS)
    ✓ fixtures/money/identical.yaml          expects 0  got 0
    ✓ fixtures/money/drifted-currency.yaml   expects 1  got 1
  checkout/order-id-format       (expression)
    ✓ fixtures/order-id/uuid.yaml            expects 0  got 0
    ✗ fixtures/order-id/legacy-int.yaml      expects 1  got 0
        rule `when:` clause never matched. Did you mean `schema.type == 'integer'`?
        at .apiward/rules/order-id.yaml:7
  checkout/tags-required         (YAML)
    ✓ fixtures/tags/ok.yaml                  expects 0  got 0
    ✓ fixtures/tags/missing.yaml             expects 3  got 3
  checkout/x-owner-present       (YAML)
    ✓ fixtures/owner/ok.yaml                 expects 0  got 0

✖ 6 passed · 1 failed · 0.09 s
```

---

## GitHub PR comment (posted from `apiward.md`)

The block below is the literal Markdown Apiward writes; it renders as a PR comment.

````markdown
### 🛡️ Apiward: `orders-v2` ❌ 1 breaking · 2 new errors

| | |
|---|---|
| **Base → head** | `main` 4e1c9a2 → `feat/order-items` b77d013 |
| **Affected APIs** | `orders-v2` (orders-v1, payments-v1 unchanged) |
| **Baseline** | 41 → 39 existing violations (↓2) 🎉 |

#### 🔺 Breaking changes
| | Change | Where |
|---|---|---|
| **breaking** | Response property `total` removed | `GET /orders/{orderId}` 200 |
| risky | Enum `OrderStatus` gained `on_hold` | response |
| risky | `limit` maximum lowered 500 → 100 | `GET /orders` |

> Breaking changes inside major version **v2** are not allowed. Restore `total` (and deprecate it), move the change to v3,
> or request a waiver in `.apiward/waivers.yaml` (needs `@acme/api-reviewers`).

#### ❌ New errors
- **`oas3.1/path-params-declared`**: `POST /orders/{orderId}/items`: `orderId` not declared ([§4.8.9](https://spec.openapis.org/oas/v3.1.0)) · [`openapi.yaml#L34`](#)
- **`acme/error-format`**: `PATCH /orders/{orderId}` 422 missing `application/problem+json` · [`openapi.yaml#L31`](#)

<details><summary>⚠️ 3 warnings · ℹ️ 1 info (not blocking)</summary>

- `acme/operation-id-camel`: `add_order_item` → `addOrderItem` · `openapi.yaml#L36`
- `acme/paginated-lists`: `GET /orders` has no `cursor` parameter · `paths/orders.yaml#L6`
- `apiward/no-apikey-in-query`: `partnerKey` (waived, expires in 9 days) · `openapi.yaml#L51`
- `acme/id-readonly`: `Order.id` should be readOnly · `schemas/order.yaml#L12`
</details>

<details><summary>📝 Generated changelog</summary>

- **Breaking**: `GET /orders/{orderId}`: `total` removed; use `totals.grandTotal`.
- **Added**: `POST /orders/{orderId}/items`; optional `giftMessage` on `PATCH /orders/{orderId}`.
- **Changed**: `GET /orders` `limit` max is now 100; `OrderStatus` may be `on_hold`.
</details>

<sub>apiward 0.1.0 · ruleset acme/api-standards@2.1.0 · context ci · 0.9 s · `apiward check --base origin/main` to reproduce locally</sub>
````

## `apiward mock orders-v1 orders-v2` (after v1.2, ADR 0008)

```text
$ apiward mock orders-v1 orders-v2 --seed 42
apiward mock 0.1.0 · listening on http://127.0.0.1:4010
  /v1  orders-v1  deprecated · Sunset: 2027-06-30   14 operations
  /v2  orders-v2  active                              17 operations
  examples first, then generated (seed 42) · requests validated · watching specs

15:02:11  GET   /v2/orders/ord_123            200  example "default"            4 ms
15:02:14  POST  /v2/orders                    422  1 contract violation         2 ms
          ✖ oas3.1/request-body-schema  /items/0/quantity must be ≥ 1 (got 0)
            why: the contract says quantity is at least 1; a real server will reject this too
15:02:20  GET   /v2/orders/ord_9  Prefer: code=404  404  example "notFound"     3 ms
15:02:31  GET   /v1/orders/ord_123            200  + Deprecation, Sunset headers 3 ms
```

Response to the invalid request:

```http
HTTP/1.1 422 Unprocessable Content
Content-Type: application/problem+json

{
  "type": "https://cdn.jsdelivr.net/npm/apiward@1/problems/contract-violation.md",
  "title": "Request does not match the orders-v2 contract",
  "status": 422,
  "issues": [{
    "ruleId": "oas3.1/request-body-schema",
    "pointer": "/items/0/quantity",
    "message": "must be ≥ 1 (got 0)",
    "location": "specs/orders/v2/schemas/order.yaml:41"
  }]
}
```

## `apiward mock orders-v2 --proxy https://staging.acme.example`

```text
$ apiward mock orders-v2 --proxy https://staging.acme.example
apiward proxy · http://127.0.0.1:4010 → https://staging.acme.example · traffic is not modified

15:10:02  GET   /orders/ord_123     200  ✔ matches contract
15:10:05  GET   /orders?limit=50    200  ✖ response /items/3/status = "ON_HOLD" not in enum OrderStatus
15:10:09  PATCH /orders/ord_123     422  ✖ response Content-Type application/json; contract requires application/problem+json

^C
Summary: 41 requests · 2 operations with contract drift · report written to apiward-proxy.json
```
