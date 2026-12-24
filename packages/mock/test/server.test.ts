import assert from "node:assert/strict";
import { request } from "node:http";
import type { AddressInfo } from "node:net";
import { after, describe, it } from "node:test";
import type { ApiMock, MockAnswer, MockRequest } from "@apiward/engine";
import { createMockServer, isLocal, mountsOf, type MockApi } from "../src/index.ts";

const answer = (over: Partial<MockAnswer> = {}): MockAnswer => ({ status: 200, headers: { "content-type": "text/plain" }, body: "hé", ...over });
/** An API with GET and POST at one path. */
const api = (id: string, bases: string[], path = "/a", reply: (r: MockRequest) => MockAnswer = () => answer({ body: id }), more: Partial<MockApi> = {}): MockApi => {
  const mock: ApiMock = { operations: [], bases, problems: [], find: (method, p) => (p !== path ? undefined : ["GET", "HEAD", "POST"].includes(method) ? { label: `${method} ${p}`, answer: reply } : { allow: ["GET", "HEAD", "POST"] }) };
  return { id, mock, deprecated: false, ...more };
};
const servers: { close(): void; closeAllConnections(): void }[] = [];
after(() => servers.forEach((s) => (s.close(), s.closeAllConnections())));

async function start(apis: MockApi[], options: { localOnly?: boolean; maxBody?: number; keys?: boolean } = {}) {
  const log: string[] = [];
  const errors: string[] = [];
  const mock = createMockServer({ localOnly: true, maxBody: 1000, log: (l) => log.push(l), error: (e) => errors.push(e), ...options });
  servers.push(mock.server);
  mock.use(apis);
  await new Promise<void>((done) => mock.server.listen(0, "127.0.0.1", done));
  const { port } = mock.server.address() as AddressInfo;
  // Not fetch: it doesn't let a test choose the Host header
  const call = (method: string, path: string, headers: Record<string, string> = {}, body?: string) =>
    new Promise<{ status: number; headers: Record<string, unknown>; body: string }>((done, fail) => {
      const req = request({ port, host: "127.0.0.1", method, path, headers }, (res) => {
        let text = "";
        res.setEncoding("utf8").on("data", (d) => (text += d)).on("end", () => done({ status: res.statusCode ?? 0, headers: res.headers, body: text }));
      });
      req.on("error", fail).end(body);
    });
  return { mock, call, log, errors };
}

describe("mock server", () => {
  it("puts APIs at the paths of their servers, and those at the same path under their names", async () => {
    const at = (apis: MockApi[]) => mountsOf(apis).map((m) => `${m.api.id} ${m.base}`);
    assert.deepEqual(at([api("a", ["/v1"]), api("b", ["/v2", ""])]), ["a /v1", "b /v2", "b "]);
    assert.deepEqual(at([api("a", ["/v1", "/x"]), api("b", ["/v1"]), api("c", [""])]), ["a /a/v1", "a /a/x", "b /b/v1", "c "]);
    const { call } = await start([api("root", [""], "/v1/b"), api("one", ["/v1"]), api("two", ["/v2"])]);
    assert.deepEqual([(await call("GET", "/v1/a")).body, (await call("GET", "/v2/a")).body, (await call("GET", "/v1/b")).body], ["one", "two", "root"]);
    assert.equal((await call("GET", "/v10/a")).status, 404);
  });

  it("closes the connection when there is no answer, and logs keys if it should", async () => {
    let dropped = true;
    const { mock, call, log } = await start([api("a", [""], "/a", () => answer({ dropped }))], { keys: true });
    await assert.rejects(call("POST", "/a", { "idempotency-key": "k\u00e91" }, "x"), /hang up|ECONNRESET/);
    dropped = false;
    assert.equal((await call("POST", "/a", { "idempotency-key": "k1" })).status, 200);
    assert.match(log.join("\n"), /^POST \/a no answer \d+ ms, Idempotency-Key: k\S+\nPOST \/a 200 \d+ ms, Idempotency-Key: k1$/);
    assert.ok(mock.server.listening);
    const quiet = await start([api("a", [""])]);
    await quiet.call("GET", "/a", { "idempotency-key": "k1" });
    assert.ok(!quiet.log.join().includes("k1"));
  });

  it("passes the request on, and sends the answer", async () => {
    let seen: MockRequest | undefined;
    const { call } = await start([api("a", ["/v1"], "/a", (r) => ((seen = r), answer({ status: 201, headers: { "x-n": "1" } })))]);
    const res = await call("POST", "/v1/a?q=%20", { "X-One": "1" }, "hé");
    assert.deepEqual([res.status, res.headers["x-n"], res.headers["content-length"], res.body], [201, "1", "3", "hé"]);
    assert.deepEqual([seen?.query, seen?.headers["x-one"], seen?.body], ["q=%20", "1", "hé"]);
    const head = await call("HEAD", "/v1/a");
    assert.deepEqual([head.status, head.headers["content-length"], head.body], [201, "3", ""]);
  });

  it("explains 404 and 405", async () => {
    const { call } = await start([api("a", ["/v1"])]);
    assert.match((await call("GET", "/x")).body, /start with \/v1\//);
    assert.match((await call("GET", "/v1/x")).body, /no such path/);
    const wrong = await call("DELETE", "/v1/a");
    assert.deepEqual([wrong.status, wrong.headers["allow"]], [405, "GET, HEAD, POST"]);
    assert.equal((await call("OPTIONS", "/v1/a")).status, 204);
  });

  it("answers only to names of this computer, and to pages from it", async () => {
    for (const good of ["localhost", "localhost:80", "127.0.0.1:4010", "[::1]:1", "app.localhost:3000"]) assert.ok(isLocal(good), good);
    for (const bad of [undefined, "", "evil.com", "localhost.evil.com", "127.0.0.1.evil.com", "evil.com/localhost"]) assert.ok(!isLocal(bad), bad);
    const { call } = await start([api("a", [""])]);
    assert.equal((await call("GET", "/a", { host: "evil.com" })).status, 403);
    assert.equal((await call("GET", "/a", { origin: "http://localhost:3000" })).headers["access-control-allow-origin"], "http://localhost:3000");
    for (const origin of ["https://evil.com", "http://localhost.evil.com", "null"]) assert.equal((await call("GET", "/a", { origin })).headers["access-control-allow-origin"], undefined, origin);
    const asks = await call("OPTIONS", "/a", { origin: "http://localhost:3000", "access-control-request-method": "POST", "access-control-request-headers": "x-key" });
    assert.deepEqual([asks.status, asks.headers["access-control-allow-methods"], asks.headers["access-control-allow-headers"]], [204, "POST", "x-key"]);
    const everywhere = await start([api("a", [""])], { localOnly: false });
    assert.equal((await everywhere.call("GET", "/a", { host: "mocks.internal" })).status, 200);
  });

  it("says that an API is deprecated, and until when it is there", async () => {
    const { call } = await start([api("old", ["/v1"], "/a", undefined, { deprecated: true, sunset: "2027-06-30" }), api("new", ["/v2"])]);
    const old = await call("GET", "/v1/a");
    assert.deepEqual([old.headers["deprecation"], old.headers["sunset"]], ["@0", "Wed, 30 Jun 2027 23:59:59 GMT"]);
    assert.equal((await call("GET", "/v2/a")).headers["deprecation"], undefined);
  });

  it("refuses requests that are too large or compressed", async () => {
    const { call } = await start([api("a", [""])]);
    assert.equal((await call("POST", "/a", {}, "x".repeat(1000))).status, 200);
    assert.equal((await call("POST", "/a", {}, "x".repeat(1001))).status, 413);
    assert.equal((await call("POST", "/a", { "transfer-encoding": "chunked" }, "x".repeat(1001))).status, 413);
    assert.equal((await call("POST", "/a", { "content-encoding": "gzip" }, "x")).status, 415);
  });

  it("logs requests without their query, and nothing that can write to the terminal", async () => {
    const issue = { ruleId: "mock/body-valid", severity: "error", message: "bad \u001b[31m\nname", in: "body" } as const;
    const { call, log } = await start([api("a", [""], "/a", () => answer({ status: 422, reason: "1 problem", issues: [issue] }))]);
    await call("GET", "/a?key=s3cret", { authorization: "Bearer s3cret" });
    assert.match(log[0] ?? "", /^GET \/a 422 \d+ ms: 1 problem$/);
    assert.equal(log[1], "  ✖ bad \\u001b[31m\\u000aname  mock/body-valid");
    assert.ok(!log.join().includes("s3cret"));
  });

  it("stays up when something goes wrong", async () => {
    const { call, errors } = await start([api("a", [""], "/a", () => { throw new Error("oops"); })]);
    const res = await call("GET", "/a");
    assert.equal(res.status, 500);
    assert.ok(!res.body.includes("oops") && errors[0]?.includes("oops"));
    assert.equal((await call("GET", "/a")).status, 500);
  });

  it("answers a browser's question before a request itself, not with the API's OPTIONS", async () => {
    const asks = { origin: "http://localhost:3000", "access-control-request-method": "POST" };
    const mock: ApiMock = { operations: [], bases: [""], problems: [], find: () => ({ label: "OPTIONS /a", answer: () => answer({ status: 401 }) }) };
    const { call } = await start([{ id: "a", mock, deprecated: false }]);
    assert.equal((await call("OPTIONS", "/a", asks)).status, 204);
    assert.equal((await call("OPTIONS", "/a", { ...asks, origin: "https://evil.com" })).status, 401);
    assert.equal((await call("OPTIONS", "/a")).status, 401);
  });

  it("doesn't let the contract open the mock to every website", async () => {
    const { call } = await start([api("a", [""], "/a", () => answer({ headers: { "access-control-allow-origin": "*", "Access-Control-Allow-Credentials": "true" } }))]);
    const res = await call("GET", "/a", { origin: "https://evil.com" });
    assert.deepEqual([res.status, res.headers["access-control-allow-origin"], res.headers["access-control-allow-credentials"]], [200, undefined, undefined]);
  });

  it("stays up when an answer has a header that can't be sent", async () => {
    const { call, errors } = await start([api("a", [""], "/a", () => answer({ headers: { "x-a": "\u2192" } }))]);
    assert.equal((await call("GET", "/a")).status, 500);
    assert.equal(errors.length, 1);
    assert.equal((await call("GET", "/a")).status, 500);
  });
});
