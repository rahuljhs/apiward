import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

/**
 * The first minutes with Apiward: `init`, `check` and `diff` as separate processes, in projects laid out
 * like real ones. `scripts/projects.ts` does the same with the real projects.
 */

const main = fileURLToPath(new URL("../src/main.ts", import.meta.url));
const temp = mkdtempSync(join(tmpdir(), "apiward-new-user-"));
after(() => rmSync(temp, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }));

function project(name: string, files: Readonly<Record<string, string>>) {
  const dir = join(temp, name);
  const write = (more: Readonly<Record<string, string>>) => {
    for (const [path, text] of Object.entries(more)) {
      mkdirSync(dirname(join(dir, path)), { recursive: true });
      writeFileSync(join(dir, path), text);
    }
  };
  write(files);
  const run = (...args: string[]) => {
    const r = spawnSync(process.execPath, [main, ...args], { cwd: dir, encoding: "utf8", env: { ...process.env, NO_COLOR: "1" } });
    return { status: r.status, out: r.stdout, err: r.stderr };
  };
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd: dir, stdio: "pipe" });
  /** What `init` lists: name → file. */
  const init = () => {
    const r = run("init");
    assert.equal(r.status, 0, r.err);
    const apis = Object.fromEntries([...r.out.matchAll(/^ {2}(\S+) +(\S.*?)(?: {2}\(.*\))?$/gm)].map((m) => [m[1], m[2]]));
    return { apis, out: r.out };
  };
  return { dir, write, run, git, init };
}

function api(title = "Orders", extra = ""): string {
  return `openapi: 3.0.3
info: { title: ${title}, version: "1.0" }
paths:
  /orders:
    get:
      operationId: listOrders
      responses:
        "200": { description: OK }
${extra}`;
}

describe("new user: init finds the APIs", () => {
  it("takes the project's name when the path says nothing", () => {
    for (const [i, path] of ["docs/openapi.json", "contrib/swagger.yaml", "web/public/generated/api/openapi.yml", "schema.yml"].entries()) {
      assert.deepEqual(project(`${i}/tracker`, { [path]: api() }).init().apis, { tracker: path });
    }
    assert.deepEqual(project("photos", { "open-api/photos-openapi-specs.json": api() }).init().apis, { photos: "open-api/photos-openapi-specs.json" });
    assert.deepEqual(project("registry", { "api/v2.0/swagger.yaml": api() }).init().apis, { "registry-v2.0": "api/v2.0/swagger.yaml" });
  });

  it("doesn't take schema files for APIs, whether or not something refers to them", () => {
    const p = project("split", {
      "specs/openapi.yaml": api("Orders", "components:\n  schemas:\n    Order: { $ref: ./schemas/Order.yaml }\n"),
      "specs/schemas/Order.yaml": "type: object\nproperties:\n  id: { type: string }\n",
      "specs/schemas/Forgotten.yaml": "type: object\ndescription: Nothing refers to this\nproperties:\n  id: { type: string }\n",
      "specs/schemas/Kind.yaml": "enum: [a, b]\ntype: string\n",
    });
    assert.deepEqual(p.init().apis, { split: "specs/openapi.yaml" });
  });

  it("leaves out copies of old releases and says so", () => {
    const old = Object.fromEntries(["v0.9.0", "v0.10.0", "v1.0.x", "v1.1.x"].map((v) => [`docs/${v}/openapi.json`, api()]));
    const p = project("search", { ...old, "docs/master/openapi.json": api() }).init();
    assert.deepEqual(p.apis, { search: "docs/master/openapi.json" });
    assert.match(p.out, /^Left out 4 older versions: docs\/v0\.10\.0\/openapi\.json, .* and 1 more$/m);

    const numbered = project("engine", Object.fromEntries(["1.9", "1.24", "1.51"].map((v) => [`docs/v${v}.yaml`, api()])));
    assert.deepEqual(numbered.init().apis, { "engine-v1.51": "docs/v1.51.yaml" });
  });

  it("keeps every major version", () => {
    const p = project("pay", { "specs/v1/openapi.yaml": api(), "specs/v2/openapi.yaml": api(), "specs/v3/openapi.yaml": api() });
    assert.deepEqual(Object.keys(p.init().apis), ["pay-v1", "pay-v2", "pay-v3"]);
  });

  it("leaves out test data and templates, unless there is nothing else", () => {
    const p = project("deploy", { "api/swagger.yaml": api(), "pkg/testdata/rollout.yaml": api(), "api/openapi.tmpl.yaml": api() }).init();
    assert.deepEqual(p.apis, { deploy: "api/swagger.yaml" });
    assert.match(p.out, /Left out 1 test file: pkg\/testdata\/rollout\.yaml\nLeft out 1 template: api\/openapi\.tmpl\.yaml/);
    assert.deepEqual(project("only-tests", { "fixtures/pets.yaml": api() }).init().apis, { "fixtures-pets": "fixtures/pets.yaml" });
  });

  it("finds GraphQL schemas, not the queries of clients", () => {
    const shop = project("shop", {
      "shop/graphql/schema.graphql": "type Query { order: Order }\ntype Order { id: ID! }\n",
      "web/queries.graphql": "query Orders { order { id } }\n",
      "web/parts.graphql": "# shared\nfragment Part on Order { id }\n",
    });
    assert.deepEqual(shop.init().apis, { shop: "shop/graphql/schema.graphql" });
    assert.equal(shop.run("check").status, 0);
  });

  it("puts the files of a GraphQL schema together, also ones added later", () => {
    const p = project("catalog", {
      "schema/query.graphql": "type Query { book: Book }\n",
      "schema/book.graphql": "type Book { author: Author }\n",
      "schema/people/author.graphql": "type Author { name: String, address: Address }\n",
      "schema/people/address.graphql": "type Address { city: City }\n",
    });
    p.init();
    assert.match(readFileSync(join(p.dir, ".apiward.yaml"), "utf8"), /^ {2}catalog:\n {4}format: graphql\n {4}files:\n {6}- "schema\/\*\*\/\*\.graphql"$/m);
    assert.match(p.run("check").out, /Unknown type "City"/);
    p.write({ "schema/city.graphql": "type City { name: String }\n" });
    assert.equal(p.run("check").status, 0);
  });

  it("keeps GraphQL services apart", () => {
    const p = project("services", {
      "users/schema.graphql": "type Query { user: User }\n",
      "users/user.graphql": "type User { id: ID! }\n",
      "orders/schema.graphql": "type Query { order: Order }\ntype Order { id: ID! }\n",
    });
    assert.deepEqual(Object.keys(p.init().apis).sort(), ["orders", "users"]);
    assert.equal(p.run("check").status, 0);
  });
});

describe("new user: check is readable", () => {
  it("lists a few issues of each rule, all errors, and how many more there are", () => {
    const params = Array.from({ length: 40 }, (_, i) => `        - { name: p${i}, in: query, schema: { type: string } }`).join("\n");
    const spec = api().replace("      responses:", `      parameters:\n${params}\n      responses:`).replace('{ description: OK }\n', '{ descripton: OK }\n');
    const p = project("long", { "openapi.yaml": spec });
    p.init();
    const short = p.run("check");
    assert.equal(short.status, 1);
    assert.equal(short.out.match(/has no description {2}apiward\/parameter-description/g)?.length, 5);
    assert.equal(short.out.match(/A parameter name alone/g)?.length, 1, "the reason once");
    assert.match(short.out, / error /);
    assert.match(short.out, /Not listed \(--all lists everything\):\n {6}35 more {2}apiward\/parameter-description/);
    assert.match(short.out, /\b4\d info in 1 API/, "the total counts all of them");

    const all = p.run("check", "--all").out;
    assert.equal(all.match(/has no description {2}apiward\/parameter-description/g)?.length, 40);
    assert.doesNotMatch(all, /Not listed/);
    p.run("check", "--output", "report.txt");
    assert.doesNotMatch(readFileSync(join(p.dir, "report.txt"), "utf8"), /Not listed/);
  });

  it("reads YAML that isn't indented strictly, with a warning", () => {
    const p = project("loose", { "openapi.yaml": api("Orders", 'tags: [\n  { name: a },\n]\nexternalDocs:\n  url: https://example.com\n  description: "first\n  second"\n') });
    p.init();
    const r = p.run("check");
    assert.equal(r.status, 0, r.out);
    assert.match(r.out, /openapi\.yaml:\d+:\d+ {2}warn {3}.*must be indented more.* yaml\/under-indented/);
  });

  it("doesn't read the code samples that extensions include", () => {
    const p = project("samples", {
      "openapi.yaml": api().replace("      responses:", "      x-codeSamples:\n        - lang: Shell\n          source: { $ref: samples/list.sh }\n      responses:"),
      "samples/list.sh": "curl https://example.com/orders\n",
    });
    p.init();
    const r = p.run("check");
    assert.equal(r.status, 0, r.out);
    assert.doesNotMatch(r.out, /syntax|list\.sh/);
  });

  it("accepts a slash at the end of paths as a convention, not as a slip", () => {
    const paths = (...keys: string[]) => `openapi: 3.0.3\ninfo: { title: A, version: "1" }\npaths:\n${keys.map((k) => `  ${k}:\n    get: { responses: { "200": { description: OK } } }\n`).join("")}`;
    const django = project("django", { "openapi.yaml": paths("/a/", "/b/", "/c/", "/health") });
    django.init();
    assert.doesNotMatch(django.run("check").out, /path-trailing-slash/);
    const slip = project("slip", { "openapi.yaml": paths("/a", "/b", "/c/") });
    slip.init();
    assert.match(slip.run("check").out, /Path "\/c\/" ends with a slash/);
  });
});

describe("new user: diff says what matters", () => {
  const spec = (id: string, ids: string, more = "") => `openapi: 3.0.3
info: { title: A, version: "1" }
paths:
  /orders/{id}:
    get:
      parameters:
        - { name: id, in: path, required: true, schema: ${id} }
        - { name: ids, in: query, schema: { type: array, items: ${ids} } }
      responses:
        "200": { description: OK }
${more}`;

  it("compares with git history and leaves notes about the size of integers alone", () => {
    const p = project("history", { "openapi.yaml": spec("{ type: integer }", "{ type: integer, format: int32 }") });
    p.init();
    p.git("init", "-q");
    p.git("add", ".");
    p.git("commit", "-qm", "first");
    p.write({ "openapi.yaml": spec("{ type: integer, format: int64, maximum: 9223372036854775807 }", "{ type: integer, format: int64 }") });
    const same = p.run("diff", "--base", "HEAD");
    assert.equal(same.status, 0, same.out);

    p.write({ "openapi.yaml": spec("{ type: integer, format: int32 }", "{ type: string }") });
    const breaks = p.run("diff", "--base", "HEAD");
    assert.equal(breaks.status, 2);
    assert.match(breaks.out, /The path parameter "id" of GET \/orders\/\{id\} now has format "int32"/);
    assert.match(breaks.out, /Each item of the query parameter "ids" in GET \/orders\/\{id\} changed type from integer to string/);
  });

  it("reads an old revision whose YAML isn't indented strictly", () => {
    const p = project("loose-history", { "openapi.yaml": spec("{ type: integer }", "{ type: integer }", 'externalDocs:\n  url: https://example.com\n  description: "first\n  second"\n') });
    p.init();
    p.git("init", "-q");
    p.git("add", ".");
    p.git("commit", "-qm", "first");
    p.write({ "openapi.yaml": spec("{ type: integer }", "{ type: string }") });
    assert.equal(p.run("diff", "--base", "HEAD").status, 2);
  });
});
