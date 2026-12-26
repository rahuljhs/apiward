import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { MemoryHost, type ApiCases, type ContractCase } from "@apiward/engine";
import { openapiPack } from "@apiward/format-openapi";
import { readRecording } from "../src/verify/recorded.ts";

const MAIN = fileURLToPath(new URL("../src/main.ts", import.meta.url));
const SAMPLES = fileURLToPath(new URL("../../web/samples/", import.meta.url));
const dir = mkdtempSync(join(tmpdir(), "apiward-cases-"));
after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }));
const run = (...args: string[]) => {
  const r = spawnSync(process.execPath, [MAIN, ...args], { cwd: dir, encoding: "utf8", env: { ...process.env, NO_COLOR: "1" } });
  return { status: r.status, out: r.stdout, err: r.stderr };
};

const load = async (text: string) => {
  const graph = await openapiPack.assemble("mem:///a.yaml", new MemoryHost({ "mem:///a.yaml": text }));
  return { graph, version: openapiPack.version(graph) as string };
};
const casesOf = async (api: object | string, seed = 1): Promise<ApiCases> => {
  const { graph, version } = await load(typeof api === "string" ? api : JSON.stringify(api));
  return openapiPack.cases!(graph, version, seed);
};
/** One operation with this body or these parameters. */
const post = (schema: object, more: object = {}, openapi = "3.1.0") => ({ openapi, info: { title: "A", version: "1" }, paths: { "/a": { post: { requestBody: { required: true, content: { "application/json": { schema } } }, responses: { 201: { description: "OK" }, 400: { description: "Wrong" } }, ...more } } } });
const only = async (api: object | string) => {
  const { cases, skipped } = (await casesOf(api)).operations[0]!.make();
  return { cases: new Map(cases.map((c) => [c.name, c])), skipped };
};
const bodies = (cases: ReadonlyMap<string, ContractCase>, expect: string) => Object.fromEntries([...cases].filter(([n, c]) => n.startsWith("body/") && c.expect === expect && n !== "body/not-json" && c.request.body.startsWith("{")).map(([n, c]) => [n.slice(5), JSON.parse(c.request.body)]));

describe("cases of a contract", () => {
  it("are at the limits of numbers, texts and lists, and just outside", async () => {
    const { cases } = await only(post({ type: "object", required: ["n", "x", "t", "l"], properties: { n: { type: "integer", minimum: 1, maximum: 10 }, x: { type: "number", exclusiveMinimum: 0, multipleOf: 0.1 }, t: { type: "string", minLength: 2, maxLength: 4 }, l: { type: "array", minItems: 1, maxItems: 2, uniqueItems: true, items: { type: "integer" } } } }));
    const [good, wrong] = [bodies(cases, "accepted"), bodies(cases, "refused")];
    assert.deepEqual([good["n/at-minimum"].n, good["n/at-maximum"].n, wrong["n/below-minimum"].n, wrong["n/above-maximum"].n], [1, 10, 0, 11]);
    assert.deepEqual([good["x/at-minimum"].x, wrong["x/below-minimum"].x], [0.1, 0], "the limit itself isn't allowed");
    assert.deepEqual([good["t/shortest"].t, good["t/longest"].t, wrong["t/too-short"].t, wrong["t/too-long"].t].map((t) => t.length), [2, 4, 1, 5]);
    assert.deepEqual([good["l/fewest"].l, good["l/most"].l, wrong["l/too-few"].l, wrong["l/too-many"].l, wrong["l/repeated"].l].map((l) => l.length), [1, 2, 0, 3, 2]);
    assert.ok(["n/wrong-type", "n/not-whole", "n/null", "missing-n", "x/not-a-multiple"].every((k) => k in wrong), Object.keys(wrong).join());
  });

  it("know the limits of 3.0, and null in each version", async () => {
    const three = await only(post({ type: "object", required: ["n"], properties: { n: { type: "integer", minimum: 5, exclusiveMinimum: true, nullable: true } } }, {}, "3.0.3"));
    const good = bodies(three.cases, "accepted");
    assert.deepEqual([good["n/at-minimum"].n, good["n/null"].n, bodies(three.cases, "refused")["n/below-minimum"].n], [6, null, 5]);
    const one = await only(post({ type: "object", required: ["n"], properties: { n: { type: ["integer", "null"] } } }));
    assert.equal(bodies(one.cases, "accepted")["n/null"].n, null);
  });

  it("have each value of a list, and what isn't in it, also through references", async () => {
    const { cases } = await only({ ...post({ $ref: "#/components/schemas/Order" }), components: { schemas: { Order: { allOf: [{ type: "object", required: ["size"], properties: { size: { $ref: "#/components/schemas/Size" }, note: { type: "string" } } }] }, Size: { type: "string", enum: ["S", "L"] } } } });
    const good = bodies(cases, "accepted");
    assert.deepEqual([good["size/value-1"].size, good["size/value-2"].size, "note" in good["only-required"]], ["S", "L", false]);
    assert.ok(!["S", "L"].includes(bodies(cases, "refused")["size/not-allowed"].size));
  });

  it("say what the contract doesn't define: unknown names", async () => {
    const schema = { type: "object", required: ["n"], properties: { n: { type: "integer" } } };
    const open = await only(post(schema));
    assert.deepEqual([open.cases.get("query/unknown")!.expect, open.cases.get("body/unknown")!.expect, open.cases.get("body/unknown")!.statuses], ["undefined", "undefined", []]);
    const closed = await only(post({ ...schema, additionalProperties: false }));
    assert.deepEqual([closed.cases.get("body/unknown")!.expect, closed.cases.get("body/unknown")!.statuses], ["refused", ["400"]]);
    const any = await only(post({ ...schema, additionalProperties: { type: "integer" } }));
    assert.equal(any.cases.has("body/unknown"), false);
    assert.match(any.skipped.find((s) => s.name === "body/unknown")!.reason, /allows any name/);
  });

  it("ask for credentials, and for something that doesn't exist, with the status that fits", async () => {
    const api = { openapi: "3.1.0", info: { title: "A", version: "1" }, components: { securitySchemes: { key: { type: "apiKey", in: "header", name: "X-Key" } } }, paths: { "/a/{id}": { get: { security: [{ key: [] }], parameters: [{ name: "id", in: "path", required: true, schema: { type: "integer" } }], responses: Object.fromEntries([200, 400, 401, 404].map((s) => [s, { description: "" }])) } } } };
    const { cases } = await only(api);
    const [valid, none, missing] = ["valid", "no-credentials", "path/not-found"].map((n) => cases.get(n)!) as [ContractCase, ContractCase, ContractCase];
    assert.deepEqual([valid.request.headers["x-key"] !== undefined, none.request.headers["x-key"], none.statuses], [true, undefined, ["401"]]);
    assert.deepEqual([missing.expect, missing.statuses, missing.needs], ["refused", ["404"], ['"id" in the path must not exist']]);
    assert.notEqual(missing.request.path, valid.request.path);
    assert.deepEqual(valid.needs, ['"id" in the path must exist']);
    assert.deepEqual(cases.get("path/id/wrong-type")!.statuses, ["400"]);
    // Without a 404, the contract doesn't say what happens
    delete (api.paths["/a/{id}"].get.responses as Record<string, unknown>)["404"];
    assert.equal((await only(api)).cases.get("path/not-found")!.expect, "undefined");
  });

  it("don't claim what the contract contradicts, and say why", async () => {
    const { cases, skipped } = await only(post({ type: "object", required: ["code"], properties: { code: { type: "string", pattern: "^[A-Z]{3}$", minLength: 1, maxLength: 20 } } }));
    assert.equal(cases.has("body/code/longest"), false);
    assert.match(skipped.find((s) => s.name === "body/code/longest")!.reason, /something else in the contract forbids it: .*pattern/);
    const never = await only(post({ type: "object", required: ["a"], properties: { a: false } }));
    assert.deepEqual([never.cases.size, /can't make a valid request/.test(never.skipped[0]!.reason)], [0, true]);
  });

  const api = (paths: object, more: object = {}) => ({ openapi: "3.1.0", info: { title: "A", version: "1" }, paths, ...more });
  const ok = { 200: { description: "" }, 400: { description: "" } };
  const query = (schema: object, more: object = {}) => api({ "/a": { get: { parameters: [{ name: "q", in: "query", schema, ...more }], responses: ok } } });

  it("send real forms with files, and no made-up XML", async () => {
    const upload = await only(api({ "/a": { post: { requestBody: { required: true, content: { "multipart/form-data": { schema: { type: "object", required: ["file"], properties: { file: { type: "string", format: "binary" }, title: { type: "string", enum: ["Cat"] } } } } } }, responses: ok } } }));
    const { request, needs } = upload.cases.get("valid")!;
    assert.match(request.headers["content-type"]!, /^multipart\/form-data; boundary=/);
    const form = await new Response(request.body, { headers: { "content-type": request.headers["content-type"]! } }).formData();
    assert.deepEqual([form.get("title"), typeof form.get("file")], ["Cat", "object"]);
    assert.deepEqual(needs, ['"file" must be a file that the API takes']);
    const old = await only({ swagger: "2.0", info: { title: "A", version: "1" }, paths: { "/a": { post: { consumes: ["multipart/form-data"], parameters: [{ name: "title", in: "formData", type: "string", required: true, enum: ["Cat"] }], responses: ok } } } });
    const sent = old.cases.get("valid")!.request;
    assert.equal((await new Response(sent.body, { headers: { "content-type": sent.headers["content-type"]! } }).formData()).get("title"), "Cat");
    const xml = await only(api({ "/a": { post: { requestBody: { required: true, content: { "application/xml": { schema: { type: "object", properties: { a: { type: "string" } } } } } }, responses: ok } } }));
    assert.equal([...xml.cases.values()].some((c) => c.expect === "accepted"), false);
    assert.match(xml.skipped.find((s) => s.name === "valid")!.reason, /can't make a body of application\/xml/);
  });

  it("change the fields of forms too", async () => {
    const { cases } = await only(api({ "/a": { post: { requestBody: { required: true, content: { "application/x-www-form-urlencoded": { schema: { type: "object", required: ["n"], properties: { n: { type: "integer", maximum: 5 }, note: { type: "string" } } } } } }, responses: ok } } }));
    assert.match(cases.get("body/n/at-maximum")!.request.body, /(?:^|&)n=5(?:&|$)/);
    assert.match(cases.get("body/n/above-maximum")!.request.body, /(?:^|&)n=6(?:&|$)/);
    assert.deepEqual([cases.get("body/missing-n")!.expect, cases.get("body/unknown")!.expect], ["refused", "undefined"]);
  });

  it("don't let a field that nobody can read stand for the whole form", async () => {
    const schema = { type: "object", required: ["n", "m"], properties: { m: { type: "integer" }, n: { type: "integer", maximum: 5 }, expand: { type: "array", items: { type: "string", maxLength: 3 } }, note: { type: "string", maxLength: 3 } } };
    const { cases, skipped } = await only(api({ "/a": { post: { requestBody: { required: true, content: { "application/x-www-form-urlencoded": { schema, encoding: { expand: { style: "deepObject", explode: true } } } } }, responses: ok } } }));
    assert.deepEqual(["body/n/above-maximum", "body/note/too-long", "body/missing-n"].map((k) => cases.get(k)?.expect), ["refused", "refused", "refused"]);
    assert.match(skipped.find((s) => s.name === "body/expand")!.reason, /nobody can check/);
    const list = await only(query({ type: "array", items: { type: "string", maxLength: 3 } }, { style: "deepObject", explode: true }));
    assert.match(list.skipped.find((s) => s.name === "query/q")!.reason, /nobody can check/);
  });

  it("don't round integers, and leave out those that aren't exact", async () => {
    const safe = await only(query({ type: "integer", maximum: Number.MAX_SAFE_INTEGER }));
    assert.deepEqual(["at", "above"].map((k) => safe.cases.get(`query/q/${k}-maximum`)!.request.query), ["q=9007199254740991", "q=9007199254740992"]);
    const large = await only(JSON.stringify(query({ type: "integer", maximum: 12345 })).replace("12345", "9223372036854775807"));
    assert.equal([...large.cases.keys()].some((k) => k.endsWith("-maximum")), false);
    assert.match(large.skipped.find((s) => s.name === "query/q/maximum")!.reason, /too large/);
  });

  it("tell what the description refers to and doesn't have", async () => {
    const { problems } = await casesOf(api({ "/a": { get: { security: [{ kye: [] }], parameters: [{ $ref: "#/components/parameters/gone" }], responses: ok } } }));
    assert.match(problems.map((p) => p.message).join("\n"), /gone" leads nowhere, so the cases leave out .*\n.*no security scheme "kye"/);
  });

  it("have the limits of lists and objects in parameters, and of what is in them", async () => {
    const list = await only(query({ type: "array", maxItems: 3, uniqueItems: true, items: { type: "integer", maximum: 9 } }));
    for (const k of ["most", "too-many", "repeated", "0/at-maximum", "0/above-maximum"]) assert.ok(list.cases.has(`query/q/${k}`), `${k}: ${[...list.cases.keys()].join()}`);
    assert.equal(list.cases.get("query/q/too-many")!.request.query.split("&").length, 4);
    const filter = await only(query({ type: "object", required: ["from"], properties: { from: { type: "string" }, limit: { type: "integer", maximum: 100 } } }, { style: "deepObject", explode: true, required: true }));
    assert.match(filter.cases.get("query/q/limit/above-maximum")!.request.query, /limit(?:%5D|\])=101/);
    assert.equal(filter.cases.get("query/q/missing-from")!.expect, "refused");
  });

  it("also have fields that the example leaves out", async () => {
    const schema = { type: "object", properties: { item: { type: "string" }, quantity: { type: "integer", maximum: 20 }, tags: { type: "array", items: { enum: ["a"] } }, id: { type: "integer", readOnly: true } } };
    const { cases } = await only(api({ "/a": { post: { requestBody: { content: { "application/json": { schema, example: { item: "latte", tags: [] } } } }, responses: ok } } }));
    assert.deepEqual(JSON.parse(cases.get("body/quantity/above-maximum")!.request.body), { item: "latte", tags: [], quantity: 21 });
    assert.equal(cases.get("body/tags/0/not-allowed")!.expect, "refused");
    assert.equal([...cases.keys()].some((k) => k.startsWith("body/id/")), false);
  });

  it("are at the server of the operation", async () => {
    const { operations } = await casesOf(api({ "/a": { get: { responses: ok } }, "/up": { servers: [{ url: "https://files.example.com/upload/v2" }], post: { responses: ok } } }, { servers: [{ url: "https://api.example.com/v1" }] }));
    assert.deepEqual(operations.map((o) => o.base), ["/v1", "/upload/v2"]);
    assert.deepEqual(operations.map((o) => o.make().cases[0]!.needs), [undefined, ["it goes to https://files.example.com"]]);
  });

  it("aren't for another operation with a more specific path", async () => {
    const { operations } = await casesOf(api({ "/reports/{period}": { get: { parameters: [{ name: "period", in: "path", required: true, schema: { enum: ["weekly", "daily"] } }], responses: ok } }, "/reports/daily": { get: { responses: ok } } }));
    const { cases, skipped } = operations[0]!.make();
    assert.equal(cases.some((c) => c.request.path === "/reports/daily"), false);
    assert.match(skipped.map((s) => s.reason).join(), /another operation, \/reports\/daily/);
    assert.equal(operations[1]!.make().cases[0]!.request.path, "/reports/daily");
  });

  it("also say for wrong requests what must exist", async () => {
    const { cases } = await only(api({ "/a/{id}/b/{n}": { put: { parameters: ["id", "n"].map((name) => ({ name, in: "path", required: true, schema: { type: "integer" } })), requestBody: { required: true, content: { "application/json": { schema: { type: "object" } } } }, responses: { ...ok, 404: { description: "" } } } } }));
    assert.deepEqual(cases.get("body/missing")!.needs, ['"id" and "n" in the path must exist']);
    assert.deepEqual(cases.get("path/n/wrong-type")!.needs, ['"id" in the path must exist']);
    assert.deepEqual(cases.get("path/not-found")!.needs, ['"id" in the path must exist', '"n" in the path must not exist']);
  });

  it("have every media type", async () => {
    const { cases } = await only(api({ "/a": { post: { requestBody: { required: true, content: { "application/json": { schema: { type: "object", properties: { a: { type: "integer" } } } }, "application/vnd.shop.v2+json": { schema: { type: "object", properties: { quantity: { type: "integer", maximum: 20 } } } } } }, responses: ok } } }));
    const c = cases.get("body(application/vnd.shop.v2+json)/quantity/above-maximum")!;
    assert.deepEqual([c.expect, c.request.headers["content-type"], JSON.parse(c.request.body).quantity], ["refused", "application/vnd.shop.v2+json", 21]);
    assert.ok(cases.has("valid(application/vnd.shop.v2+json)"));
  });

  it("take a parameter with the read-only schema of a property", async () => {
    const { cases } = await only(api({ "/a/{n}": { get: { parameters: [{ name: "n", in: "path", required: true, schema: { type: "integer", readOnly: true } }], responses: ok } } }));
    assert.ok(cases.has("valid") && cases.has("path/not-found"));
  });

  it("count characters, not halves of an emoji", async () => {
    const face = "\u{1f600}";
    const { cases } = await only(query({ type: "string", maxLength: 5, example: face }));
    assert.deepEqual(["longest", "too-long"].map((k) => decodeURIComponent(cases.get(`query/q/${k}`)!.request.query)), [`q=${face.repeat(5)}`, `q=${face.repeat(6)}`]);
    const half = await only(query({ type: "string", example: "\ud83d" }));
    assert.ok(half.cases.has("valid"));
    assert.match(half.skipped.at(-1)!.reason, /isn't valid Unicode/);
  });

  it("send no made-up file, except without credentials", async () => {
    const parameters = [{ name: "limit", in: "query", type: "integer", maximum: 5 }];
    const old = (consumes: string[] | undefined) => ({ swagger: "2.0", info: { title: "A", version: "1" }, securityDefinitions: { key: { type: "apiKey", in: "header", name: "X-Key" } }, paths: { "/a": { post: { security: [{ key: [] }], ...(consumes ? { consumes } : {}), parameters: [...parameters, { name: "b", in: "body", required: true, schema: { type: "object", properties: { a: { type: "string" } } } }], responses: ok } } } });
    const xml = await only(old(["application/xml"]));
    assert.deepEqual([...xml.cases.keys()].sort(), ["body/media-type", "body/missing", "no-credentials"]);
    const both = await only(old(["application/json", "application/xml"]));
    assert.equal(both.cases.has("valid(application/xml)"), false);
    assert.ok(both.cases.has("query/limit/above-maximum"));
    const none = await only(old(undefined));
    assert.equal(none.cases.has("body/media-type"), false, "the contract doesn't name any");
    const image = await only(api({ "/a": { put: { requestBody: { required: true, content: { "image/png": { schema: { type: "string", format: "binary" } } } }, responses: ok } } }));
    assert.deepEqual([...image.cases.keys()].sort(), ["body/media-type", "body/missing"]);
  });

  it("keep the query that is part of a path", async () => {
    const bucket = { name: "Bucket", in: "path", required: true, schema: { type: "string" } };
    const mark = { name: "tags", in: "query", required: true, schema: { type: "boolean" } };
    const { operations } = await casesOf(api({ "/{Bucket}": { get: { parameters: [bucket], responses: ok } }, "/{Bucket}?acl": { get: { parameters: [bucket, { name: "n", in: "query", schema: { type: "integer" } }], responses: ok } }, "/{Bucket}?tags": { get: { parameters: [bucket, mark], responses: ok } } }));
    const [plain, acl, tags] = operations.map((o) => o.make().cases) as [ContractCase[], ContractCase[], ContractCase[]];
    assert.equal(plain[0]!.request.query, "");
    assert.ok(acl.length > 3 && acl.every((c) => /^acl(?:&|$)/.test(c.request.query)));
    assert.ok(tags.every((c) => /^tags=/.test(c.request.query)), "without it, it is another operation");
  });

  it("are the same for the same seed", async () => {
    const text = readFileSync(join(SAMPLES, "coffee-3.1.yaml"), "utf8");
    const all = async (seed: number) => JSON.stringify((await casesOf(text, seed)).operations.map((o) => o.make()));
    assert.equal(await all(7), await all(7));
  });

  for (const sample of ["coffee-3.1.yaml", "trains-3.0.yaml", "cinema-3.2.yaml", "parcels-2.0.yaml", "petstore-3.0.yaml"]) {
    it(`get the expected answers from the mock: ${sample}`, async () => {
      const { graph, version } = await load(readFileSync(join(SAMPLES, sample), "utf8"));
      const mock = openapiPack.mock!(graph, version, { seed: 1, invalidStatus: 422 });
      const { operations } = openapiPack.cases!(graph, version, 1);
      let n = 0;
      for (const o of operations) for (const c of o.make().cases) {
        const found = mock.find(o.method, c.request.path);
        assert.ok(found !== undefined && "answer" in found, c.name);
        const { status: answered, issues = [], warnings = [], unchecked = [] } = found.answer(c.request);
        // The samples have mistakes in some answers, which come after the request was accepted
        const status = answered === 500 && issues.every((i) => i.in === "response") ? 200 : answered;
        const what = `${o.method} ${o.path} ${c.name}: ${status} ${JSON.stringify([...issues, ...warnings])}`;
        assert.deepEqual(unchecked, [], what);
        // The mock has whatever it is asked for
        if (c.name === "path/not-found") assert.ok(status < 400, what);
        else if (c.expect === "refused") assert.ok(status >= 400 && status < 500, what);
        else assert.ok(status < 400 && (warnings.length > 0) === (c.expect === "undefined"), what);
        n++;
      }
      assert.ok(n > 5);
    });
  }
});

describe("apiward cases", () => {
  writeFileSync(join(dir, "orders.json"), JSON.stringify({ ...post({ type: "object", required: ["count"], properties: { count: { type: "integer", minimum: 1 } } }, { operationId: "createOrder", security: [] }), servers: [{ url: "https://api.example.com/v1" }] }));
  type Line = { case: string; expect: string; request: { method: string; url: string; headers: object; body?: string }; response?: object };
  const lines = (text: string) => text.trimEnd().split("\n").map((l) => JSON.parse(l) as Line);

  it("writes a line for each, which verify reads once there is an answer", () => {
    const r = run("cases", "orders.json", "--operation", "createOrder");
    assert.equal(r.status, 0, r.err);
    const all = lines(r.out);
    assert.match(r.err, new RegExp(`^${all.length} cases: \\d+ valid, \\d+ that break the contract, \\d+ that it doesn't define\n`));
    assert.deepEqual([all[0]!.case, all[0]!.request.method, all[0]!.request.url], ["createOrder/valid", "POST", "/v1/a"]);
    assert.equal(readRecording(new TextEncoder().encode(r.out), "cases.jsonl").unanswered, all.length);
    // An API that takes everything
    writeFileSync(join(dir, "answers.jsonl"), all.map((l) => JSON.stringify({ ...l, response: { status: 201, headers: {} } })).join("\n"));
    const v = run("verify", "answers.jsonl", "--spec", "orders.json", "--format", "json");
    const issues = (JSON.parse(v.out) as { issues: { ruleId: string }[] }).issues.filter((i) => i.ruleId === "traffic/wrong-request-refused");
    assert.equal(v.status, 1, v.err);
    assert.ok(issues.length > 0);
    // One that does what the contract says
    writeFileSync(join(dir, "answers.jsonl"), all.map((l) => JSON.stringify({ ...l, response: { status: l.expect === "refused" ? 400 : 201, headers: {} } })).join("\n"));
    assert.equal(run("verify", "answers.jsonl", "--spec", "orders.json").status, 0);
  });

  it("finds an operation by method and path too, and suggests one after a typo", () => {
    assert.equal(run("cases", "orders.json", "--operation", "POST /a").status, 0);
    const both = run("cases", "orders.json", "--operation", "createOrder", "--operation", "POST /a");
    assert.deepEqual([both.status, both.out], [0, run("cases", "orders.json").out], "two names of one operation");
    const typo = run("cases", "orders.json", "--operation", "createOrdr");
    assert.deepEqual([typo.status, typo.out], [3, ""]);
    assert.match(typo.err, /there is no operation "createOrdr"; did you mean createOrder\?/);
    assert.match(run("cases", "orders.json", "--operation", "nothing-like-it").err, /use its operationId, or method and path/);
  });

  it("doesn't pass on control characters of a description", () => {
    writeFileSync(join(dir, "control.json"), JSON.stringify({ openapi: "3.1.0", info: { title: "A", version: "1" }, paths: { "/a": { get: { operationId: "x\u001b[2J", parameters: [{ name: "a", in: "query", schema: { type: "string", maxLength: 99999 } }], responses: {} } } } }));
    const r = run("cases", "control.json");
    assert.match(r.err, /left out/);
    assert.doesNotMatch(r.err + r.out, /\u001b/);
  });

  it("writes to a file, and says what it can't read", () => {
    const r = run("cases", "orders.json", "--output", "out.jsonl");
    assert.deepEqual([r.status, r.out, lines(readFileSync(join(dir, "out.jsonl"), "utf8")).length > 5], [0, "", true]);
    writeFileSync(join(dir, "s.graphql"), "type Query { a: Int }");
    assert.match(run("cases", "s.graphql").err, /only cases for OpenAPI descriptions/);
    const gone = run("cases", "nothing.yaml");
    assert.deepEqual([gone.status, gone.out], [3, ""]);
  });
});
