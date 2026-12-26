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
    const typo = run("cases", "orders.json", "--operation", "createOrdr");
    assert.deepEqual([typo.status, typo.out], [3, ""]);
    assert.match(typo.err, /there is no operation "createOrdr"; did you mean createOrder\?/);
    assert.match(run("cases", "orders.json", "--operation", "nothing-like-it").err, /use its operationId, or method and path/);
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
