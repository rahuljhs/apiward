import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const MAIN = fileURLToPath(new URL("../src/main.ts", import.meta.url));
const dir = mkdtempSync(join(tmpdir(), "apiward-verify-graphql-"));
after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }));
const cli = (...args: string[]) => {
  const r = spawnSync(process.execPath, [MAIN, ...args], { cwd: dir, encoding: "utf8", env: { ...process.env, NO_COLOR: "1" } });
  return { status: r.status, out: r.stdout, err: r.stderr };
};
const run = (...args: string[]) => cli("verify", ...args);
const put = (name: string, content: unknown) => (writeFileSync(join(dir, name), typeof content === "string" ? content : JSON.stringify(content)), name);

mkdirSync(join(dir, "schema"));
put("schema/query.graphql", 'type Query {\n  "Newest first"\n  orders(first: Int): [Order!]!\n  me: User\n}\n');
put("schema/types.graphql", "type Order {\n  id: ID!\n  total: Float\n  by: User!\n}\ntype User { name: String! }\n");
put("one.graphql", `${readFileSync(join(dir, "schema/query.graphql"), "utf8")}${readFileSync(join(dir, "schema/types.graphql"), "utf8")}`);
put("rest.json", { openapi: "3.1.0", info: { title: "R", version: "1" }, paths: { "/health": { get: { responses: { 200: { description: "", content: { "application/json": { schema: { type: "object" } } } } } } } } });

interface Sent { url?: string; query: string; variables?: object; data?: unknown; errors?: unknown; status?: number }
const entry = ({ url = "https://api.example.com/graphql", query, variables, data, errors, status = 200 }: Sent) => ({
  request: { method: "POST", url, headers: [{ name: "Content-Type", value: "application/json" }], bodySize: 9, postData: { mimeType: "application/json", text: JSON.stringify({ query, variables }) } },
  response: { status, headers: [{ name: "content-type", value: "application/json" }], content: { size: 9, mimeType: "application/json", text: JSON.stringify({ data, errors }) } },
});
const other = (url: string, text: string, method = "GET", type = "application/json") => ({ request: { method, url, headers: [], bodySize: 0 }, response: { status: 200, headers: [{ name: "content-type", value: type }], content: { size: 9, mimeType: type, text } } });
const har = (...entries: object[]) => put("t.har", { log: { version: "1.2", entries } });
const GOOD: Sent = { query: "{ orders { id } }", data: { orders: [{ id: "1" }] } };
const BAD: Sent = { query: 'query($n: Int) { orders(first: $n) { ...L } } fragment L on Order { id sum: total by { name } }', variables: { n: "s3cret" }, data: { orders: [{ id: "s3cret", sum: "s3cret", by: null }] } };
interface Found { ruleId: string; message: string; api: string; suppressed?: { kind: string }; location: { uri: string; pointer: string; range: { start: { line: number; column: number } } } }
const issuesOf = (out: string) => (JSON.parse(out).issues as Found[]).filter((i) => i.ruleId !== "traffic/not-covered");

describe("apiward verify: recorded GraphQL traffic", () => {
  it("compares a HAR file with a schema, as text", () => {
    har(entry(GOOD), entry(BAD), entry({ query: "{ me { name } }", data: { me: null }, errors: [{ message: "no", path: ["me"] }] }), other("https://api.example.com/graphql", "<html>", "GET", "text/html"));
    const { status, out, err } = run("t.har", "--spec", "one.graphql");
    assert.equal(status, 1);
    assert.match(out, /one\.graphql:9:7 {2}error {2}Order\.by must be User!, and an answer has null without an error that explains it \(entry 2 of t\.har\) {2}traffic\/body-valid/);
    assert.match(out, /one\.graphql:8:10 {2}error {2}Order\.total must be Float, and an answer has a text \(entry 2 of t\.har\)/);
    assert.match(out, /The API accepts a wrong request: the variable "\$n" takes Int, and it got a text; it answered 200 \(entry 2 of t\.har\)/);
    assert.match(out, /\none\.graphql: 3 requests for 2 of 2 operations\n {2}1 answer has errors\n$/);
    assert.equal(err, "apiward: 1 request isn't for this API, so nothing is said about it\n");
  });
  it("has no values in any report", () => {
    har(entry(BAD), entry({ ...BAD, query: '{ orders(first: "s3cret") { id' }));
    for (const format of ["text", "json", "sarif", "junit"]) {
      const { status, out, err } = run("t.har", "--spec", "one.graphql", "--format", format, "--all");
      assert.equal(status, 1, format);
      assert.match(out, /Order\.total/, format);
      assert.doesNotMatch(out + err, /s3cret/, format);
    }
  });
  it("compares a project with OpenAPI and GraphQL, as JSON", () => {
    put(".apiward.yaml", "extends: []\napis:\n  rest: { entry: rest.json }\n  shop: { files: [schema/*.graphql] }\n");
    har(other("https://api.example.com/health", "{}"), entry(GOOD), entry(BAD), entry({ query: "{ viewer { login } }", data: { viewer: { login: "x" } }, url: "https://api.other.example/graphql" }));
    const { status, out, err } = run("t.har", "--format", "json");
    assert.equal(status, 1);
    assert.deepEqual(issuesOf(out).map((i) => [i.api, i.location.uri.split("/").at(-1), i.location.pointer]).sort(), [["shop", "query.graphql", "/types/Query"], ["shop", "types.graphql", "/types/Order/fields/by/type"], ["shop", "types.graphql", "/types/Order/fields/total/type"]]);
    assert.deepEqual(JSON.parse(out).traffic.map((t: { api: string; summary: { requests: number; operations: object } }) => [t.api, t.summary.requests, t.summary.operations]), [["rest", 1, { covered: 1, all: 1 }], ["shop", 2, { covered: 1, all: 2 }]]);
    assert.match(err, /1 request isn't for this API or the others/);
  });
  it("accepts what is wrong now with a baseline, a waiver or a severity", () => {
    har(entry(BAD));
    assert.match(run("t.har", "--api", "shop", "--write-baseline").out, /✔ shop: 3 issues recorded in \.apiward\/baselines\/shop\.traffic\.json/);
    const again = run("t.har", "--api", "shop", "--format", "json");
    assert.deepEqual([again.status, issuesOf(again.out).map((i) => i.suppressed?.kind)], [0, ["baseline", "baseline", "baseline"]]);
    rmSync(join(dir, ".apiward"), { recursive: true });
    mkdirSync(join(dir, ".apiward"));
    put(".apiward/waivers.yaml", '- { rule: traffic/wrong-request-refused, api: shop, pointer: /types/Query, reason: Old clients }\n');
    put(".apiward.yaml", "extends: []\napis:\n  shop: { files: [schema/*.graphql], rules: { traffic/body-valid: warn } }\n");
    assert.equal(run("t.har").status, 0);
    rmSync(join(dir, ".apiward"), { recursive: true });
  });
  it("needs an endpoint to tell two GraphQL APIs apart", () => {
    put("b.graphql", "type Query { other: Int }\n");
    har(other("https://api.example.com/health", "{}"), entry({ ...BAD, url: "http://localhost:4000/shop/graphql" }), entry({ query: "{ other }", data: { other: 1 }, url: "http://localhost:4000/b" }));
    const config = (shop: string, b: string) => put(".apiward.yaml", `extends: []\napis:\n  rest: { entry: rest.json }\n  shop: { files: [schema/*.graphql]${shop} }\n  b: { files: [b.graphql]${b} }\n`);
    config("", "");
    const unclear = run("t.har");
    assert.equal(unclear.status, 0);
    assert.match(unclear.err, /nothing says which GraphQL requests are for which of shop, b, so they are left out; give each an "endpoint" in \.apiward\.yaml/);
    assert.deepEqual([run("t.har", "--api", "shop", "--api", "b").status, run("t.har", "--spec", "one.graphql", "--spec", "b.graphql").status], [3, 3]);
    config(", endpoint: /shop/graphql", ", endpoint: 'http://localhost:4000/b'");
    const { status, out } = run("t.har", "--format", "json");
    assert.equal(status, 1);
    assert.deepEqual(JSON.parse(out).traffic.map((t: { api: string; summary: { requests: number } }) => [t.api, t.summary.requests]), [["rest", 1], ["shop", 1], ["b", 1]]);
    config(", endpoint: graphql", "");
    assert.match(run("t.har").err, /apis\.shop\.endpoint: must match/);
    put(".apiward.yaml", "extends: []\napis: { rest: { entry: rest.json, endpoint: /graphql } }\n");
    assert.match(run("t.har").err, /apis\.rest\.endpoint: only for GraphQL; an OpenAPI description has servers/);
    rmSync(join(dir, ".apiward.yaml"));
  });
  it("finds the API at another address, and doesn't pass if nothing was compared", () => {
    har(entry({ ...GOOD, url: "http://localhost:4000/query" }));
    const none = run("t.har", "--spec", "one.graphql");
    assert.equal(none.status, 3);
    assert.match(none.err, /none of the 1 requests fits an operation; GraphQL requests are expected at \/graphql\. If the API was called at another path, name it: --server http:\/\/localhost:4000\/query\n/);
    assert.equal(run("t.har", "--spec", "one.graphql", "--server", "http://localhost:4000/query").status, 0);
    put("t.jsonl", '{"request": {"method": "POST", "url": "/graphql", "body": [{"query": "{ me { name } }"}]}, "response": {"status": 200, "body": []}}\n');
    const batch = run("t.jsonl", "--spec", "one.graphql");
    assert.deepEqual([batch.status, /nothing was compared: the requests that fit are 1 batch of several queries/.test(batch.err)], [3, true], batch.err);
    put(".apiward.yaml", "extends: []\napis: { rest: { entry: rest.json }, shop: { entry: one.graphql, gate: { mandatory: [traffic/*] } } }\n");
    put("t.jsonl", `${readFileSync(join(dir, "t.jsonl"), "utf8")}{"request": {"method": "GET", "url": "/health"}, "response": {"status": 200, "body": {}}}\n`);
    const gated = run("t.jsonl");
    assert.deepEqual([gated.status, /nothing of the requests for it could be compared, so its mandatory rules for traffic weren't checked/.test(gated.out + gated.err)], [3, true], gated.out + gated.err);
    rmSync(join(dir, ".apiward.yaml"));
  });
  it("says that a proxy can't compare GraphQL yet, and that a schema can't be read", () => {
    const proxy = run("--proxy", "http://localhost:4000", "--spec", "one.graphql");
    assert.deepEqual([proxy.status, /one\.graphql is a GraphQL schema, and --proxy can't compare those yet; record the requests instead/.test(proxy.err)], [3, true]);
    har(entry(GOOD));
    put("wrong.graphql", "type Query { a Int }");
    const wrong = run("t.har", "--spec", "wrong.graphql");
    assert.deepEqual([wrong.status, /Expected ":", found "Int"; apiward check shows where/.test(wrong.out + wrong.err)], [3, true]);
    put("part.graphql", "type Order { id: ID! }");
    assert.match(run("t.har", "--spec", "part.graphql").err, /none of the 1 requests fits[^]*the schema has no type for queries/);
  });
});
