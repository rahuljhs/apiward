/** `--docs`. scripts/docs-smoke.ts uses the page in a browser. */
import assert from "node:assert/strict";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const at = (path: string) => fileURLToPath(new URL(path, import.meta.url));
const temp = realpathSync(mkdtempSync(join(tmpdir(), "apiward-docs-page-")));
const running: ChildProcess[] = [];
before(() => {
  if (!existsSync(at("../../../build/docs/apiward-docs.js"))) execFileSync(process.execPath, [at("../../../scripts/build-docs.ts")]);
});
after(async () => {
  await Promise.all(running.filter((p) => p.exitCode === null && p.signalCode === null).map((p) => new Promise((done) => (p.on("exit", done), p.kill("SIGKILL")))));
  rmSync(temp, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
});

let n = 0;
async function start(args: string[], files: Record<string, string> = {}, env: Record<string, string> = {}) {
  const cwd = join(temp, String(n++));
  mkdirSync(cwd);
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(cwd, name)), { recursive: true });
    writeFileSync(join(cwd, name), text);
  }
  const proc = spawn(process.execPath, [at("../src/main.ts"), ...args, "--port", "0"], { cwd, env: { ...process.env, ...env } });
  running.push(proc);
  let out = "";
  for (const s of [proc.stdout, proc.stderr]) s.on("data", (d) => (out += d));
  const ready = args[0] === "serve" ? /Rules: / : /upload with|operations?\)/;
  for (let i = 0; i < 1000 && !ready.test(out) && proc.exitCode === null; i++) await new Promise((r) => setTimeout(r, 20));
  await new Promise((r) => setTimeout(r, 50));
  const url = /(?:mocks on|listening on) (http:\S+)/.exec(out)?.[1];
  assert.ok(url !== undefined, out);
  const get = (path: string, init: RequestInit = {}) => fetch(url + path, { redirect: "manual", ...init });
  const apis = async (headers = {}) => ((await (await get("/docs/apis.json", { headers })).json()) as { apis: unknown }).apis;
  return { get, apis, output: () => out };
}
const spec = (title: string, server: string, path = '"200": { description: OK }') => `openapi: 3.1.0\ninfo: { title: ${title}, version: 1.0.0 }\nservers: [{ url: "https://a.test${server}" }]\npaths: { /n: { get: { responses: { ${path} } } } }\n`;

describe("--docs", { concurrency: 3 }, () => {
  it("is off unless it is asked for", async () => {
    const services = await Promise.all([start(["mock", "a.yaml"], { "a.yaml": spec("A", "/v1") }), start(["mock", "--uploads", "up"]), start(["serve"])]);
    for (const s of services) {
      assert.deepEqual([(await s.get("/docs")).status, (await s.get("/docs/")).status, (await s.get("/docs/apis.json")).status], [404, 404, 404]);
      assert.doesNotMatch(s.output(), /Documentation/);
    }
  });

  it("shows the APIs of files, with the files they refer to and no others", async () => {
    const m = await start(["mock", "--docs"], {
      ".apiward.yaml": "extends: []\napis:\n  one: { entry: specs/one/api.yaml }\n  two: { entry: specs/two.yaml }\n",
      "specs/one/api.yaml": spec("One", "/v1", '"200": { $ref: "../shared/ok%20it.yaml" }'),
      "specs/shared/ok it.yaml": "description: OK\n",
      "specs/two.yaml": spec("Two", "/v1"),
      "specs/secret.yaml": "secret: 1\n",
    });
    assert.match(m.output(), /Documentation: http:\S+\/docs\/\n/);
    const page = await m.get("/docs/");
    assert.deepEqual([page.status, page.headers.get("content-type")], [200, "text/html; charset=utf-8"]);
    assert.match(page.headers.get("content-security-policy") ?? "", /default-src 'none'; script-src 'self';.*frame-ancestors 'none'/);
    assert.equal((await m.get("/docs")).headers.get("location"), "docs/");
    for (const file of ["page.js", "page.css", "apiward-docs.js"]) assert.equal((await m.get(`/docs/${file}`)).status, 200, file);
    const list = (await m.apis()) as { name: string; src: string; mock: string }[];
    assert.deepEqual(list.map(({ name, mock }) => [name, mock]), [["one", "../one/v1"], ["two", "../two/v1"]]);
    // Nobody has to know where they are on this computer
    assert.match(list[0]!.src, /^api\/one\/(?:_\/)+one\/api\.yaml$/);
    assert.match(list[1]!.src, /^api\/two\/(?:_\/)+two\.yaml$/);
    const from = (src: string, ref = "") => new URL(ref, new URL(src, "http://a/docs/")).pathname;
    const text = await m.get(from(list[0]!.src));
    assert.deepEqual([text.headers.get("content-type"), text.headers.get("x-content-type-options")], ["text/plain; charset=utf-8", "nosniff"]);
    assert.match(await text.text(), /title: One/);
    assert.equal(await (await m.get(from(list[0]!.src, "../shared/ok%20it.yaml"))).text(), "description: OK\n");
    for (const ref of ["../secret.yaml", "..%2fsecret.yaml", "../two.yaml", "../../.apiward.yaml", "%zz"]) assert.equal((await m.get(from(list[0]!.src, ref))).status, 404, ref);
    for (const path of ["three/x", "__proto__/x", "one/x"]) assert.equal((await m.get(`/docs/api/${path}`)).status, 404, path);
    assert.equal((await m.get("/docs/", { method: "POST" })).status, 405);
    assert.equal((await m.get("/one/v1/n")).status, 200);
  });

  it("has the files of references that leave the folder and come back, without the names of other folders", async () => {
    for (const ref of ["../specs/ok.json", "..\\/specs\\/ok.json", "../../work/specs/ok.json", "../sp\\u0065cs/ok.json"]) {
      const m = await start(["mock", "work/specs/api.json", "--docs"], {
        "work/specs/api.json": `{"openapi":"3.1.0","info":{"title":"One","version":"1","description":"See ../../../../README.md and /work/specs/ and ${pathToFileURL(temp).pathname}/"},"paths":{"/n":{"get":{"responses":{"200":{"$ref":"${ref}"}}}}}}`,
        "work/specs/ok.json": '{"description":"OK"}',
      });
      const [{ src }] = (await m.apis()) as [{ src: string }];
      assert.match(src, /^api\/work-specs-api\/(?:_\/)+api\.json$/);
      const entry = new URL(src, "http://a/docs/");
      // The names of other folders can't be found out by asking for them
      const parts = entry.pathname.split("/");
      for (const [i, name] of pathToFileURL(temp).pathname.split("/").slice(1).entries()) assert.equal((await m.get([...parts.slice(0, 4 + i), name, ...parts.slice(5 + i)].join("/"))).status, 404, name);
      const { $ref } = (JSON.parse(await (await m.get(entry.pathname)).text()) as { paths: { "/n": { get: { responses: { "200": { $ref: string } } } } } }).paths["/n"].get.responses["200"];
      assert.equal(await (await m.get(new URL($ref, entry).pathname)).text(), '{"description":"OK"}', ref);
    }
  });

  it("shows uploaded APIs to those who can use the mocks", async () => {
    const m = await start(["mock", "--uploads", "up", "--docs"], {}, { APIWARD_TOKEN: "up", APIWARD_MOCK_TOKEN: "use" });
    const headers = { "x-mock-token": "use" };
    assert.equal((await m.get("/mocks/a", { method: "PUT", body: spec("A", "/v1"), headers: { authorization: "Bearer up" } })).status, 201);
    assert.deepEqual([(await m.get("/docs/")).status, (await m.get("/docs/apis.json")).status, (await m.get("/docs/api/a")).status, (await m.get("/docs/api/a", { headers: { "x-mock-token": "up" } })).status], [200, 401, 401, 401]);
    assert.deepEqual(await m.apis(headers), [
      { name: "a", src: "api/a", mock: "../m/a/v1" },
      { name: "This service", src: "../openapi.json", server: ".." },
    ]);
    assert.match(await (await m.get("/docs/api/a", { headers })).text(), /title: A/);
    assert.deepEqual([(await m.get("/docs/api/b", { headers })).status, (await m.get("/docs/api/..%2fa", { headers })).status], [404, 404]);
  });

  it("counts a file that it doesn't have in the metrics of serve", async () => {
    const s = await start(["serve", "--docs", "--metrics"], {});
    const res = await s.get("/docs/nothing.js");
    assert.deepEqual([res.status, res.headers.get("content-type"), ((await res.json()) as { code: string }).code], [404, "application/problem+json", "NOT_FOUND"]);
    const metrics = await (await s.get("/metrics")).text();
    assert.match(metrics, /^apiward_http_request_duration_seconds_count\{operation="docs",status="404"\} 1$/m);
    assert.match(metrics, /^apiward_problems_total\{code="NOT_FOUND"\} 1$/m);
  });

  it("shows the service of the checks, which still asks for its token", async () => {
    const s = await start(["serve", "--docs"], {}, { APIWARD_TOKEN: "secret" });
    assert.match(s.output(), /Documentation: http:\S+\/docs\/\n/);
    assert.deepEqual([(await s.get("/docs/")).status, (await s.get("/docs/apiward-docs.js")).status, (await s.get("/docs/nothing")).status, (await s.get("/v1/rules")).status, (await s.get("/docs/", { method: "POST" })).status], [200, 200, 404, 401, 405]);
    assert.deepEqual(await s.apis(), [{ name: "Apiward", src: "../openapi.json", server: ".." }]);
  });
});
