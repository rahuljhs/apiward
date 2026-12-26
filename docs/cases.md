# Test cases from a contract

`apiward cases` makes requests that test the limits of an OpenAPI description: the largest value that is allowed and the one just above it, a required field that is missing, a request without credentials. You don't have to write them, and they change when the contract does.

```bash
npx apiward cases openapi.yaml --output cases.jsonl                 # all operations of a file
npx apiward cases --api orders --operation placeOrder              # one operation of an API in .apiward.yaml
```

It sends nothing. Your own tests send the requests, to a system that may be changed: valid requests create and delete things.

## What is in a case

Each line is a JSON object:

```json
{
  "case": "placeOrder/body/items/too-many",
  "api": "orders",
  "operation": "placeOrder",
  "about": "The body at /items: one item more than 20",
  "expect": "refused",
  "statuses": ["422"],
  "request": { "method": "POST", "url": "/v1/orders", "headers": { "content-type": "application/json" }, "body": "{…}" }
}
```

| `expect` | |
|---|---|
| `accepted` | The contract allows the request. `statuses` has the documented `2xx` and `3xx` |
| `refused` | The contract forbids it. `statuses` has the documented ones that fit best, such as `401` without credentials. If it is empty, the contract doesn't say how the API refuses a wrong request |
| `undefined` | The contract allows it, but doesn't say what it does |

`needs` says what the contract can't know: for `GET /orders/{id}`, that the order must exist, or must not. For an upload, that the file must be one that the API takes. The IDs are examples, so replace them with real ones, or expect a `404`. For the same reason, an API can refuse an `accepted` request, for example an order of a drink that isn't on the menu.

`headers` has made-up credentials, such as `Bearer mock-token`. Replace them with those of a test account. In the case `no-credentials`, there are none.

## What they test

| | Cases |
|---|---|
| Numbers | The minimum and maximum, and just outside. Not whole, or not a multiple |
| Texts | The least and greatest length, and one character less and more. A wrong format or pattern |
| Lists | The least and greatest number of items, and one less and more. The same item twice, if that isn't allowed |
| Fixed values | Each of the first 20, and one that isn't allowed |
| Fields and parameters | Each required one missing, only the required ones, `null`, a wrong type, and a name that the contract doesn't have |
| The whole request | No credentials, no body, a body that isn't JSON, another media type, and an ID that doesn't exist |

Each case changes one thing in a valid request, and is checked with the contract before it is written. When something else in the contract contradicts it, there is no case. The command lists these with the reason, `--all` lists all of them.

**Unknown names** are worth a look. OpenAPI can't say whether a misspelled query parameter is refused, so these cases are `undefined`. But a search with `?stauts=open` that returns everything looks as if it worked, to people and to AI agents. Decide it once, so that all operations of your API do the same.

The same description and `--seed` always give the same cases. An operation has at most 200.

## Send them

Any test framework can read the file. This script for Node sends each request, and adds the answer to the line:

```js
// send.mjs: node send.mjs http://localhost:3000 < cases.jsonl > traffic.jsonl
import { createInterface } from "node:readline";

for await (const line of createInterface({ input: process.stdin })) {
  const test = JSON.parse(line);
  const { method, url, headers, body } = test.request;
  let answer;
  try {
    answer = await fetch(process.argv[2] + url, { method, headers, body, redirect: "manual" });
  } catch (err) {
    // Also for what fetch can't send, such as a GET with a body
    console.error(`${test.case}: not sent, ${err.cause?.message ?? err.message}`);
    continue;
  }
  const { status } = answer;
  const right = test.expect === "refused" ? status >= 400 && status < 500 : test.expect === "undefined" || status < 400;
  if (!right) console.error(`${test.case}: ${status}, expected ${test.statuses.join(" or ") || test.expect}`);
  console.log(JSON.stringify({ ...test, response: { status, headers: Object.fromEntries(answer.headers), body: await answer.text() } }));
}
```

[`apiward verify`](verify.md) then compares the answers with the contract too: their bodies, headers and statuses, and wrong requests that were accepted.

```bash
npx apiward verify traffic.jsonl --spec openapi.yaml --server http://localhost:3000/v1
```

To try all of this without an API, start [a mock](mock.md): `npx apiward mock openapi.yaml`. It has whatever it is asked for, so only the cases with an ID that doesn't exist get another status.

## What it can't do

- In bodies, only the values of JSON and `application/x-www-form-urlencoded` are changed. Uploads have the cases for the whole request, with a small text as the file. For operations that only take XML or a binary body, there are just the cases without the body, without credentials or with another media type.
- Some values in queries and forms can be written in several ways, and OpenAPI doesn't say which, such as a list with `style: deepObject`. They have no cases.
- Read-only fields aren't sent. Long bodies only have what is required and the field that is tested.
- Limits that belong together aren't tried together, such as the largest number of the largest items.
- In `oneOf` and `anyOf`, only one variant is used.
- GraphQL has no such cases.
