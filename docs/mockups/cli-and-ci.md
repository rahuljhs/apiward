# CLI & CI output: mockups

> **Design mockups, non-functional.** All output below is sample data for a fictional `orders` API.
> Exact wording, colors and layout will change. The *information* shown is what we're agreeing on.

---

## `specward init`: auto-discovery

```console
$ specward init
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
? Extend an org ruleset? (blank for none)              › github:acme/api-standards@v2

Wrote .specward.yaml
Wrote .specward.lock                       (acme/api-standards 2.1.0, sha256:9f3c…)
Wrote .specward/baselines/orders-v1.json  (41 entries)
Wrote .specward/baselines/payments-v1.json (3 entries)

Next: specward check
```

---

## `specward check` (dev context, default)

```console
$ specward check
specward 0.1.0 · .specward.yaml · context dev · 112 rules

orders-v2  specs/orders/v2/openapi.yaml  (OpenAPI 3.1.0, 6 files)

  specs/orders/v2/openapi.yaml
    34:3   error  `orderId` in path template is not declared on POST          oas3.1/path-params-declared
                  OpenAPI 3.1.0 §4.8.9 · fix available
    31:13  warn   422 response should offer application/problem+json          acme/error-format
                  fix available
    36:20  warn   operationId `add_order_item` should be camelCase            acme/operation-id-camel
                  fix available
    51:11  warn   API key sent in query string                                specward/no-apikey-in-query

  specs/orders/v2/paths/orders.yaml
     6:5   warn   GET /orders returns a list but has no `cursor` parameter    acme/paginated-lists

  specs/orders/v2/schemas/order.yaml
    41:18  error  example "yesterday" does not match format: date-time        oas3.1/example-matches-schema
    12:7   info   property `id` should be readOnly                            acme/id-readonly

orders-v1  [deprecated]  ✓ no new issues  (41 in baseline)
payments-v1              ✓ no issues     (3 in baseline)

✖ 2 errors · 5 warnings · 1 info   (3 fixable: run `specward fix`)
  0.41 s · parse 0.12 s · rules 0.21 s
```

### Watch mode

```console
$ specward check --watch
👀 watching 13 files across 3 APIs. Ctrl-C to stop
[14:02:11] specs/common/money.yaml changed → re-checking orders-v1, orders-v2, payments-v1
[14:02:11] ✓ 0 new issues · 0.08 s (2 files re-parsed)
```

---

## `specward check --context ci --base origin/main`

```console
$ specward check --context ci --base origin/main --format pretty,sarif=specward.sarif,markdown=specward.md
specward 0.1.0 · context ci · base origin/main (4e1c9a2) · head b77d013

Changed files: specs/orders/v2/openapi.yaml, specs/orders/v2/schemas/order.yaml
Affected APIs: orders-v2   (orders-v1, payments-v1 unaffected: skipped)

orders-v2
  BREAKING  GET /orders/{orderId} 200: response property `total` removed       diff/openapi/response-property-removed
            within major version v2: not allowed (orders-v2 supersedes orders-v1; use v3 or a waiver)
  risky     OrderStatus enum gained `on_hold` (response)                       diff/openapi/response-enum-added
  risky     GET /orders query `limit` maximum lowered 500 → 100                diff/openapi/param-range-narrowed

  NEW  error  openapi.yaml:34:3   `orderId` not declared on POST               oas3.1/path-params-declared
  NEW  error  openapi.yaml:31:13  422 missing application/problem+json         acme/error-format   (warn in dev → error in ci)

Baseline: 41 → 39 existing violations (↓2, run `specward baseline update` to record)
Waivers:  2 active · 1 expires in 9 days (specward/no-apikey-in-query)

✖ FAILED: 1 breaking change, 2 new errors
  wrote specward.sarif (2 results) · specward.md (PR comment)
  exit code 2
```

### Exit codes

| Code | Meaning | Typical CI action |
|---:|---|---|
| `0` | No new errors, no disallowed breaking changes | Pass |
| `1` | Rule violations at `error` severity (new since baseline in `ci` context) | Fail the check |
| `2` | Disallowed breaking changes (may also include violations) | Fail; require a version bump or approved waiver |
| `3` | Tool or config error: invalid `.specward.yaml`, unreadable file, unresolvable `$ref`, lockfile mismatch | Fail as an infrastructure error, not a spec problem |

When more than one applies, the highest code wins.

---

## `specward explain acme/error-format`

```console
$ specward explain acme/error-format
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

Fix      `specward fix --rule acme/error-format` adds a problem+json response using
         specs/common/problem.yaml
Docs     https://wiki.acme.example/api/errors
Matches  $.paths[*][*].responses[?(@property >= '400')] → content has key application/problem+json
In this project: 1 occurrence (orders-v2), 0 waived
```

---

## `specward rules test`

```console
$ specward rules test
Testing 4 project rules + 31 rules from acme/api-standards@2.1.0 (pack tests skipped: --include-packs to run)

  checkout/money-shared-schema   (TS)
    ✓ fixtures/money/identical.yaml          expects 0  got 0
    ✓ fixtures/money/drifted-currency.yaml   expects 1  got 1
  checkout/order-id-format       (expression)
    ✓ fixtures/order-id/uuid.yaml            expects 0  got 0
    ✗ fixtures/order-id/legacy-int.yaml      expects 1  got 0
        rule `when:` clause never matched. Did you mean `schema.type == 'integer'`?
        at .specward/rules/order-id.yaml:7
  checkout/tags-required         (YAML)
    ✓ fixtures/tags/ok.yaml                  expects 0  got 0
    ✓ fixtures/tags/missing.yaml             expects 3  got 3
  checkout/x-owner-present       (YAML)
    ✓ fixtures/owner/ok.yaml                 expects 0  got 0

✖ 6 passed · 1 failed · 0.09 s
```

---

## GitHub PR comment (posted from `specward.md`)

The block below is the literal Markdown Specward writes; it renders as a PR comment.

````markdown
### 🛡️ Specward: `orders-v2` ❌ 1 breaking · 2 new errors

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
> or request a waiver in `.specward/waivers.yaml` (needs `@acme/api-reviewers`).

#### ❌ New errors
- **`oas3.1/path-params-declared`**: `POST /orders/{orderId}/items`: `orderId` not declared ([§4.8.9](https://spec.openapis.org/oas/v3.1.0)) · [`openapi.yaml#L34`](#)
- **`acme/error-format`**: `PATCH /orders/{orderId}` 422 missing `application/problem+json` · [`openapi.yaml#L31`](#)

<details><summary>⚠️ 3 warnings · ℹ️ 1 info (not blocking)</summary>

- `acme/operation-id-camel`: `add_order_item` → `addOrderItem` · `openapi.yaml#L36`
- `acme/paginated-lists`: `GET /orders` has no `cursor` parameter · `paths/orders.yaml#L6`
- `specward/no-apikey-in-query`: `partnerKey` (waived, expires in 9 days) · `openapi.yaml#L51`
- `acme/id-readonly`: `Order.id` should be readOnly · `schemas/order.yaml#L12`
</details>

<details><summary>📝 Generated changelog</summary>

- **Breaking**: `GET /orders/{orderId}`: `total` removed; use `totals.grandTotal`.
- **Added**: `POST /orders/{orderId}/items`; optional `giftMessage` on `PATCH /orders/{orderId}`.
- **Changed**: `GET /orders` `limit` max is now 100; `OrderStatus` may be `on_hold`.
</details>

<sub>specward 0.1.0 · ruleset acme/api-standards@2.1.0 · context ci · 0.9 s · `specward check --base origin/main` to reproduce locally</sub>
````
