import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import type { RetirementReport } from "../src/verify/retirement.ts";

const MAIN = fileURLToPath(new URL("../src/main.ts", import.meta.url));
const dir = mkdtempSync(join(tmpdir(), "apiward-retirement-"));
after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }));
const put = (name: string, content: unknown) => (writeFileSync(join(dir, name), typeof content === "string" ? content : JSON.stringify(content)), name);
const run = (...args: string[]) => {
  const r = spawnSync(process.execPath, [MAIN, "retirement", ...args], { cwd: dir, encoding: "utf8", env: { ...process.env, NO_COLOR: "1", APIWARD_TODAY: "2026-12-26" } });
  return { status: r.status, out: r.stdout, err: r.stderr };
};

const api = (server: string, ...operations: string[]) => {
  const paths: Record<string, Record<string, object>> = {};
  for (const o of operations) {
    const [method, path] = o.split(" ") as [string, string];
    const parameters = [...path.matchAll(/\{(\w+)\}/g)].map((m) => ({ name: m[1], in: "path", required: true, schema: { type: "string" } }));
    (paths[path] ??= {})[method.toLowerCase()] = { parameters, responses: { 200: { description: "" }, 404: { description: "" } } };
  }
  return { openapi: "3.1.0", info: { title: "Orders", version: "1" }, servers: [{ url: server }], paths };
};
const line = (method: string, url: string, day?: string, status = 200) => JSON.stringify({ ...(day !== undefined ? { startedDateTime: `${day}T10:00:00Z` } : {}), request: { method, url }, response: { status, body: "" } });

function project(more = "") {
  put("v1.json", api("https://api.example.com/v1", "GET /orders", "GET /orders/{id}", "DELETE /orders/{id}"));
  put("v2.json", api("https://api.example.com/v2", "GET /orders", "GET /orders/{id}"));
  put(".apiward.yaml", `apis:\n  orders-v1: { entry: v1.json, status: deprecated, sunset: 2027-01-05 }\n  orders-v2: { entry: v2.json, supersedes: orders-v1 }\n${more}`);
}
function report(recording: readonly string[], ...args: string[]): RetirementReport {
  const r = run(put("t.jsonl", recording.join("\n")), "--format", "json", ...args);
  assert.equal(r.status, 0, r.err);
  return JSON.parse(r.out) as RetirementReport;
}

describe("apiward retirement", () => {
  it("counts the calls of a deprecated API by operation and answer, and those of the one that replaces it", () => {
    project();
    const recording = [line("GET", "/v1/orders", "2026-11-01"), line("GET", "/v1/orders", "2026-12-20"), line("GET", "/v1/orders/4711", "2026-12-03", 404), line("GET", "/v2/orders", "2026-12-24"), line("GET", "/health", "2026-12-24")];
    const { apis, recording: about, notes } = report(recording);
    assert.deepEqual(about, { requests: 5, from: "2026-11-01T10:00:00.000Z", to: "2026-12-24T10:00:00.000Z", days: 4, undated: 0 });
    assert.equal(apis.length, 1);
    const [v1] = apis;
    assert.deepEqual({ ...v1, next: v1?.next.length }, {
      api: "orders-v1", status: "deprecated", sunset: "2027-01-05", daysLeft: 10,
      requests: 3, last: "2026-12-20T10:00:00.000Z",
      operations: [
        { operation: "GET /orders", requests: 2, answers: { 200: 2 }, last: "2026-12-20T10:00:00.000Z" },
        { operation: "GET /orders/{id}", requests: 1, answers: { 404: 1 }, last: "2026-12-03T10:00:00.000Z" },
      ],
      notSeen: ["DELETE /orders/{id}"], other: 0, unclear: 0, evidence: "used",
      replacements: [{ api: "orders-v2", requests: 1, last: "2026-12-24T10:00:00.000Z", operations: [{ operation: "GET /orders", requests: 1, answers: { 200: 1 }, last: "2026-12-24T10:00:00.000Z" }], notSeen: ["GET /orders/{id}"], other: 0, unclear: 0 }],
      next: 1,
    });
    assert.deepEqual(notes, ["The recording has requests on 4 days. Clients that call less often, such as once a month, can be missing", "1 request fits no API of the project, so nothing is said about it"]);
    const { out } = run("t.jsonl");
    assert.match(out, /^orders-v1 {2}deprecated, sunset 2027-01-05, in 10 days\n {2}Still used: 3 requests for 2 of 3 operations, last on 2026-12-20\n {4}GET \/orders {2}2 requests \(200: 2\), last on 2026-12-20\n/);
    assert.match(out, /Not called in this recording:\n {4}DELETE \/orders\/\{id\}\n {2}orders-v2 replaces it: 1 request for 1 of 2 operations, last on 2026-12-24\n/);
  });

  it("never says that an API can go because nothing was recorded", () => {
    project();
    const unused = report([line("GET", "/v2/orders", "2026-12-01")]);
    assert.equal(unused.apis[0]?.evidence, "not-seen");
    assert.deepEqual(unused.notes, ["The recording has requests on 1 day. Clients that call less often, such as once a month, can be missing", "The last request in it is 25 days old. Clients can have come since then"]);
    const { out } = run("t.jsonl");
    assert.match(out, /No request in this recording\. That doesn't show that no clients are left/);
    assert.doesNotMatch(out, /\bsafe\b|ready/i);
    // Without a request for the new version, nothing shows that it was recorded at the right place
    project("  other: { entry: other.json }\n");
    put("other.json", api("https://api.example.com/other", "GET /things"));
    assert.equal(report([line("GET", "/other/things")]).apis[0]?.evidence, "unknown");
    assert.match(run("t.jsonl").out, /Unknown: no request was for it.*\n[^]*doesn't say when requests were sent/);
  });

  it("doesn't count what could be for either version", () => {
    project();
    put("v1.json", api("https://old.example.com", "GET /orders", "GET /old"));
    put("v2.json", api("https://new.example.com", "GET /orders"));
    // At a host that no description has
    const either = report([line("GET", "http://localhost:3000/orders"), line("GET", "http://localhost:3000/orders")]);
    assert.deepEqual([either.apis[0]?.evidence, either.apis[0]?.requests, either.apis[0]?.unclear, either.apis[0]?.replacements[0]?.unclear], ["unknown", 0, 2, 2]);
    assert.match(run("t.jsonl").out, /2 requests could be for it or for something else, and aren't counted/);
    const some = report([line("GET", "http://localhost:3000/orders"), line("GET", "http://localhost:3000/old")]);
    assert.deepEqual([some.apis[0]?.evidence, some.apis[0]?.requests, some.apis[0]?.unclear], ["used", 1, 1]);
    // The hosts say it
    const clear = report([line("GET", "https://old.example.com/orders"), line("GET", "https://new.example.com/orders")]);
    assert.deepEqual([clear.apis[0]?.requests, clear.apis[0]?.unclear, clear.apis[0]?.replacements[0]?.requests], [1, 0, 1]);
  });

  it("says what to do next, and changes no file", () => {
    put("v1.json", api("https://api.example.com/v1", "GET /orders"));
    const config = "apis:\n  a: { entry: v1.json, status: deprecated }\n";
    put(".apiward.yaml", config);
    const { apis } = report([line("GET", "/v1/orders", "2026-12-25")]);
    assert.match(apis[0]?.next.join("\n") ?? "", /Keep it for now.*\nSet a `sunset` date.*\nIf another API replaces it, give that one `supersedes: a`/);
    put(".apiward.yaml", "apis:\n  a: { entry: v1.json, status: deprecated, sunset: 2026-12-01 }\n");
    assert.match(run("t.jsonl").out, /sunset 2026-12-01, 25 days ago[^]*Its sunset date has passed, and it is still called/);
  });

  it("shows nothing that was sent", () => {
    project();
    const secret = ["tok", "en", "4711"].join("");
    const recording = put("t.jsonl", JSON.stringify({ request: { method: "GET", url: `/v1/orders/${secret}?key=${secret}`, headers: { authorization: secret } }, response: { status: 200, headers: { "x-a": secret }, body: secret } }));
    for (const format of ["text", "json"]) {
      const r = run(recording, "--format", format);
      assert.match(r.out, /GET \/orders\/\{id\}/);
      assert.ok(!`${r.out}${r.err}`.includes(secret), format);
    }
  });

  it("counts GraphQL by field, also what only got errors", () => {
    put("old.graphql", "type Query { a: Int, b: Int }\n");
    put("new.graphql", "type Query { a: Int }\n");
    put(".apiward.yaml", "apis:\n  old: { files: [\"ol*.graphql\"], endpoint: /old/graphql, status: deprecated }\n  new: { entry: new.graphql, endpoint: /new/graphql, supersedes: old }\n");
    const query = (path: string, text: string, answer: object) => JSON.stringify({ request: { method: "POST", url: path, headers: { "content-type": "application/json" }, body: { query: text } }, response: { status: 200, headers: { "content-type": "application/json" }, body: answer } });
    const [old] = report([query("/old/graphql", "{ a }", { data: { a: 1 } }), query("/old/graphql", "{ b }", { errors: [{ message: "no" }] }), query("/new/graphql", "{ a }", { data: { a: 1 } })]).apis;
    assert.deepEqual([old?.evidence, old?.requests, old?.operations?.map((o) => o.operation), old?.replacements[0]?.requests], ["used", 2, ["Query.a"], 1]);
    assert.equal(old?.other, 1);
  });

  it("has a clear message when there is nothing to report", () => {
    project();
    put("t.jsonl", line("GET", "/elsewhere"));
    const fails = (pattern: RegExp, ...args: string[]) => {
      const r = run(...args);
      assert.equal(r.status, 3);
      assert.match(r.err, pattern);
    };
    fails(/none of the 1 request fits an API/, "t.jsonl");
    fails(/needs recorded traffic/);
    fails(/no API "x"/, "t.jsonl", "--api", "x");
    fails(/unknown format/, "t.jsonl", "--format", "sarif");
    put(".apiward.yaml", "apis:\n  a: { entry: v1.json }\n");
    fails(/no API in \.apiward\.yaml has "status: deprecated"/, "t.jsonl");
    // One that can't be read is in the report
    put(".apiward.yaml", "apis:\n  a: { entry: missing.json, status: deprecated }\n  b: { entry: v2.json, supersedes: a }\n");
    put("t.jsonl", line("GET", "/v2/orders"));
    const r = run("t.jsonl");
    assert.equal(r.status, 3, r.err);
    assert.match(r.out, /can't be compared: file not found/);
  });

  const evidence = (r: RetirementReport) => { const [a] = r.apis; return [a?.evidence, a?.requests, a?.other, a?.unclear]; };
  const HOST = "https://api.example.com";

  it("sees calls at other hosts, with errors, and without an answer", () => {
    project();
    const v2 = line("GET", `${HOST}/v2/orders`, "2026-12-20");
    assert.deepEqual(evidence(report([v2])), ["not-seen", 0, 0, 0]);
    assert.deepEqual(evidence(report([v2, line("GET", "http://api.example.com/v1/orders")])), ["unknown", 0, 0, 1]);
    for (const status of [301, 401, 405, 410, 500]) assert.deepEqual(evidence(report([v2, line("POST", `${HOST}/v1/orders`, "2026-12-24", status)])), ["used", 1, 1, 0], String(status));
    const { apis } = report([v2, JSON.stringify({ startedDateTime: "2026-12-24T10:00:00Z", request: { method: "GET", url: `${HOST}/v1/orders` } })]);
    assert.deepEqual(apis[0]?.operations, [{ operation: "GET /orders", requests: 1, answers: { "no answer": 1 }, last: "2026-12-24T10:00:00.000Z" }]);
    // Also for the date
    const late = report([line("GET", `${HOST}/v1/orders`, "2026-11-01"), line("GET", `${HOST}/v1/export`, "2026-12-24")]).apis[0];
    assert.deepEqual([late?.requests, late?.last], [2, "2026-12-24T10:00:00.000Z"]);
    assert.match(run("t.jsonl").out, /1 request at its address[^]*No request that can be told for:/);
  });

  it("only says not seen if the recording was made at the right place", () => {
    project();
    put("v1.json", api("https://old.example.com", "GET /orders"));
    put("v2.json", api("https://new.example.com", "GET /orders"));
    assert.equal(evidence(report([line("GET", "https://new.example.com/orders")]))[0], "unknown");
    // One at a host that nobody has can be for either, whatever else there is
    assert.deepEqual(evidence(report([line("GET", "https://new.example.com/orders"), line("GET", "http://localhost:3000/orders")])), ["unknown", 0, 0, 1]);
  });

  it("doesn't guess for versions at one address, and leaves out retired ones", () => {
    project();
    put("v1.json", api(HOST, "GET /orders"));
    put("v2.json", api(HOST, "GET /orders", "GET /new"));
    assert.deepEqual(evidence(report([line("GET", `${HOST}/orders`), line("GET", `${HOST}/health`), line("GET", `${HOST}/new`)])), ["unknown", 0, 0, 2]);
    put("v0.json", api(`${HOST}/v1`, "GET /orders"));
    put("v1.json", api(`${HOST}/v1`, "GET /orders"));
    put(".apiward.yaml", "apis:\n  v0: { entry: v0.json, status: retired }\n  v1: { entry: v1.json, status: deprecated, supersedes: v0 }\n");
    assert.deepEqual(evidence(report([line("GET", `${HOST}/v1/orders`)])), ["used", 1, 0, 0]);
  });

  it("says what can't be read, and counts requests for it", () => {
    project();
    const v1 = api(`${HOST}/v1`, "GET /things") as { paths: Record<string, unknown> };
    v1.paths["/orders"] = { $ref: "./missing.json" };
    put("v1.json", v1);
    const r = report([line("GET", `${HOST}/v1/orders`, undefined, 404), line("GET", `${HOST}/v2/orders`)]);
    assert.deepEqual(evidence(r), ["used", 1, 1, 0]);
    // A replacement that can't be read isn't a complete report
    put(".apiward.yaml", "apis:\n  a: { entry: v2.json, status: deprecated }\n  b: { entry: missing.json, supersedes: a }\n");
    const failed = run("t.jsonl");
    assert.equal(failed.status, 3);
    assert.match(failed.out, /b replaces it, and can't be compared[^]*/);
  });

  it("isn't stopped by GraphQL requests that are for something else", () => {
    const persisted = (url: string) => JSON.stringify({ request: { method: "POST", url, headers: { "content-type": "application/json" }, body: { extensions: { persistedQuery: { version: 1, sha256Hash: "a" } } } }, response: { status: 200, headers: { "content-type": "application/json" }, body: { data: {} } } });
    put("old.graphql", "type Query { a: Int }\n");
    put(".apiward.yaml", "apis:\n  old: { entry: old.graphql, status: deprecated }\n");
    assert.deepEqual(evidence(report([persisted("https://thirdparty.example.net/graphql")])), ["unknown", 0, 0, 1]);
    project("  shop: { entry: old.graphql }\n  admin: { entry: other.graphql }\n");
    put("other.graphql", "type Query { b: Int }\n");
    assert.deepEqual(evidence(report([persisted("/graphql"), line("GET", "/v1/orders")])), ["used", 1, 0, 0]);
  });

  it("knows that two short recordings aren't a long one", () => {
    project();
    const files = ["2026-11-01", "2026-12-20"].map((day) => put(`${day}.jsonl`, line("GET", "/v2/orders", day)));
    assert.match(run(...files).out, /The recording has requests on 2 days/);
  });

  const graphql = (url: string, body: object | undefined, more: object = { status: 200, headers: { "content-type": "application/json" }, body: { data: {} } }) => JSON.stringify({ request: { method: body === undefined ? "GET" : "POST", url, headers: {}, ...(body !== undefined ? { body } : {}) }, response: more });
  const PERSISTED = { extensions: { persistedQuery: { version: 1, sha256Hash: "a" } } };

  it("doesn't count requests to other sites, or local tests, as evidence", () => {
    put("old.graphql", "type Query { a: Int }\n");
    put(".apiward.yaml", "apis:\n  old: { entry: old.graphql, status: deprecated }\n");
    assert.deepEqual(evidence(report([graphql("https://api.elsewhere.example/graphql", { query: "{ viewer { login } }" })])), ["unknown", 0, 0, 1]);
    put("v1.json", api("/v1", "GET /orders"));
    put(".apiward.yaml", "apis:\n  a: { entry: v1.json, status: deprecated }\n");
    assert.deepEqual(evidence(report([line("POST", "https://elsewhere.example/v1/track")])), ["unknown", 0, 0, 1]);
    project();
    assert.deepEqual(evidence(report([line("GET", "http://localhost:3000/v2/orders")])), ["unknown", 0, 0, 0]);
    assert.deepEqual(evidence(report([line("GET", "/v2/orders")])), ["not-seen", 0, 0, 0]);
  });

  it("counts all that is sent to the endpoint of a GraphQL API", () => {
    put("old.graphql", "type Query { a: Int }\n");
    put("new.graphql", "type Query { a: Int }\n");
    put(".apiward.yaml", `apis:\n  old: { entry: old.graphql, endpoint: "${HOST}/old/graphql", status: deprecated, sunset: 2027-01-01 }\n  new: { entry: new.graphql, endpoint: "${HOST}/new/graphql", supersedes: old }\n`);
    const other = graphql(`${HOST}/new/graphql`, { query: "{ a }" }, { status: 200, headers: { "content-type": "application/json" }, body: { data: { a: 1 } } });
    assert.equal(evidence(report([other]))[0], "not-seen");
    for (const [what, sent] of [
      ["a persisted query", graphql(`${HOST}/old/graphql`, PERSISTED)],
      ["a WebSocket", graphql(`${HOST}/old/graphql`, undefined, { status: 101 })],
      ["a WebSocket with its own scheme", graphql("wss://api.example.com/old/graphql", undefined, { status: 101 })],
      ["one without an answer", JSON.stringify({ request: { method: "POST", url: `${HOST}/old/graphql`, body: { query: "{ a }" } } })],
    ] as const) assert.deepEqual(evidence(report([other, sent])), ["used", 1, 1, 0], what);
    assert.equal(evidence(report([other, graphql(`${HOST}/old/graphql`, undefined, { status: 200, headers: { "content-type": "text/html" } })]))[0], "not-seen");
  });

  it("tells operations apart by the body, and paths from a health check", () => {
    const kind = (name: string) => ({ post: { requestBody: { content: { "application/json": { schema: { type: "object", required: [name], properties: { [name]: { type: "string" } }, additionalProperties: false } } } }, responses: { 200: { description: "" } } } });
    put("v1.json", { ...api(HOST), paths: { "/messages#create": kind("text"), "/messages#cancel": kind("id") } });
    put(".apiward.yaml", "apis:\n  a: { entry: v1.json, status: deprecated }\n");
    const sent = JSON.stringify({ request: { method: "POST", url: `${HOST}/messages`, body: { id: "1" } }, response: { status: 200 } });
    assert.deepEqual(report([sent]).apis[0]?.notSeen, ["POST /messages#create"]);
    assert.deepEqual(evidence(report([line("DELETE", `${HOST}/messages`, undefined, 405)])), ["used", 1, 1, 0]);
    assert.deepEqual(evidence(report([line("GET", `${HOST}/health`)])), ["unknown", 0, 0, 1]);
  });

  it("knows whose host it is if the other version has none", () => {
    project();
    put("v1.json", api("https://old.example.com", "GET /orders"));
    const { servers: _none, ...v2 } = api("", "GET /orders");
    put("v2.json", v2);
    assert.deepEqual(evidence(report([line("GET", "https://old.example.com/orders")])), ["used", 1, 0, 0]);
  });

  it("leaves out replacements that are retired, and says which parts of others can't be read", () => {
    put("v1.json", api(`${HOST}/v1`, "GET /orders"));
    const v2 = api(`${HOST}/v2`, "GET /things") as { paths: Record<string, unknown> };
    v2.paths["/orders"] = { $ref: "./missing.json" };
    put("v2.json", v2);
    put(".apiward.yaml", "apis:\n  v1: { entry: v1.json, status: deprecated }\n  v2: { entry: v2.json, status: retired, supersedes: v1 }\n  v3: { entry: v2.json, supersedes: v2 }\n");
    const r = report([line("GET", "/v1/orders")]);
    assert.deepEqual(r.apis[0]?.replacements, []);
    assert.ok(r.notes.some((n) => /^v3 has 1 part that can't be read.*requests for it can be counted for another API$/.test(n)), r.notes.join("\n"));
  });

  it("doesn't take the question of a browser for a request", () => {
    project();
    const asks = JSON.stringify({ request: { method: "OPTIONS", url: `${HOST}/v1/orders`, headers: { "access-control-request-method": "GET" } }, response: { status: 204 } });
    const r = run(put("t.jsonl", [asks, line("GET", "https://elsewhere.example/x")].join("\n")));
    assert.equal(r.status, 3);
    assert.match(r.err, /none of the 1 request fits an API/);
  });
});
