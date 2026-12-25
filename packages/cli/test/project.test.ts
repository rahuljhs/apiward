import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { apiIdFor } from "@apiward/engine";
import { expandGlobs } from "../src/project.ts";
import { sandboxUnsupported } from "../src/sandbox/index.ts";

const main = fileURLToPath(new URL("../src/main.ts", import.meta.url));

function spec(version: string, extra: Record<string, unknown> = {}): string {
  return JSON.stringify(
    {
      openapi: "3.1.0",
      info: { title: "Orders", version },
      paths: {
        "/orders": {
          get: {
            operationId: `list${version.replaceAll(".", "")}`,
            responses: { "200": { description: "OK", content: { "application/json": { schema: { $ref: "../common/order.json" } } } } },
          },
        },
      },
      ...extra,
    },
    null,
    2,
  );
}

let dir = "";
const run = (...args: string[]) =>
  spawnSync(process.execPath, [main, ...args], {
    cwd: dir,
    encoding: "utf8",
    env: { ...process.env, NO_COLOR: "1", APIWARD_TODAY: "2026-12-17" },
  });

describe("apiward project workflow (init → check → baseline → waivers)", () => {
  before(() => {
    dir = join(mkdtempSync(join(tmpdir(), "apiward-project-")), "shop");
    for (const d of ["specs/v1", "specs/v2", "specs/common", "node_modules/x"]) mkdirSync(join(dir, d), { recursive: true });
    writeFileSync(join(dir, "specs/v1/openapi.json"), spec("1.0"));
    writeFileSync(join(dir, "specs/v2/openapi.json"), spec("2.0"));
    writeFileSync(join(dir, "specs/common/order.json"), JSON.stringify({ type: "object", properties: { id: { type: "string" } } }));
    writeFileSync(join(dir, "node_modules/x/openapi.json"), spec("9.0")); // never discovered
  });
  after(() => rmSync(join(dir, ".."), { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }));

  it("init discovers root specs only and writes a config", () => {
    const r = run("init");
    assert.equal(r.status, 0, r.stderr);
    const cfg = readFileSync(join(dir, ".apiward.yaml"), "utf8");
    assert.match(cfg, /^ {2}shop-v1:\n {4}entry: specs\/v1\/openapi.json/m);
    assert.match(cfg, /^ {2}shop-v2:\n {4}entry: specs\/v2\/openapi.json/m);
    assert.doesNotMatch(cfg, /node_modules|common/);
    assert.equal(run("init").status, 3, "refuses to overwrite");
  });

  it("check runs every configured API; --api selects", () => {
    const all = run("check", "--format", "json");
    assert.deepEqual(JSON.parse(all.stdout).apis.map((a: { api: string }) => a.api), ["shop-v1", "shop-v2"]);
    const one = run("check", "--api", "shop-v2", "--format", "json");
    assert.deepEqual(JSON.parse(one.stdout).apis.map((a: { api: string }) => a.api), ["shop-v2"]);
    assert.equal(run("check", "--api", "nope").status, 3);
  });

  it("baseline accepts existing issues; only new ones fail", () => {
    writeFileSync(join(dir, "specs/v2/openapi.json"), spec("2.0", { "x-ok": true, tags: "not-a-list" }));
    assert.equal(run("check").status, 1);
    const b = run("baseline");
    assert.equal(b.status, 0, b.stderr);
    assert.ok(existsSync(join(dir, ".apiward/baselines/shop-v2.json")));
    const after = run("check");
    assert.equal(after.status, 0, after.stdout);
    assert.match(after.stdout, /baselined\)/);

    // a new error fails even with a baseline
    writeFileSync(join(dir, "specs/v2/openapi.json"), spec("2.0", { tags: "not-a-list", servers: "nope" }));
    const fresh = run("check");
    assert.equal(fresh.status, 1);
    assert.match(fresh.stdout, /servers/);
    assert.doesNotMatch(fresh.stdout, /tags: must be array/, "baselined issue not listed");
  });

  it("baselines and waivers stay when an API moves to a newer OpenAPI version", () => {
    const at = mkdtempSync(join(tmpdir(), "apiward-versions-"));
    const go = (...args: string[]) => spawnSync(process.execPath, [main, ...args], { cwd: at, encoding: "utf8", env: { ...process.env, NO_COLOR: "1" } });
    const api = (version: string, more = "") => `openapi: ${version}\ninfo: { title: A, version: "1" }\npaths:\n  /a/{id}: { get: { responses: { "200": { description: OK } } } }\n  /b/{id}: { get: { responses: { "200": { description: OK } } } }\n${more}`;
    try {
      writeFileSync(join(at, ".apiward.yaml"), "extends: []\napis: { a: { entry: api.yaml } }\n");
      mkdirSync(join(at, ".apiward"));
      writeFileSync(join(at, ".apiward/waivers.yaml"), "- { rule: oas3.0/path-params-declared, pointer: '/paths/~1a~1{id}', reason: Known }\n");
      writeFileSync(join(at, "api.yaml"), api("3.0.3"));
      assert.equal(go("baseline").status, 0);
      for (const version of ["3.0.3", "3.1.0", "3.2.0"]) {
        writeFileSync(join(at, "api.yaml"), api(version));
        const r = go("check");
        assert.equal(r.status, 0, version + r.stdout);
        assert.match(r.stdout, /\(1 baselined, 1 waived\)/);
        assert.doesNotMatch(r.stdout, /fixed/);
      }
      writeFileSync(join(at, "api.yaml"), api("3.2.0", '  /c/{id}: { get: { responses: { "200": { description: OK } } } }\n'));
      assert.equal(go("check").status, 1, "a new one still fails");
    } finally {
      rmSync(at, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
    }
  });

  it("waivers (file) suppress with reason; expired ones are reported", () => {
    mkdirSync(join(dir, ".apiward"), { recursive: true });
    writeFileSync(
      join(dir, ".apiward/waivers.yaml"),
      `- rule: oas3.1/schema-valid
  api: shop-v2
  pointer: /servers
  reason: Being migrated
  owner: "@team"
  expires: 2027-01-31
`,
    );
    const r = run("check");
    assert.equal(r.status, 0, r.stdout);
    assert.match(r.stdout, /1 waived/);

    writeFileSync(join(dir, ".apiward/waivers.yaml"), readFileSync(join(dir, ".apiward/waivers.yaml"), "utf8").replace("2027-01-31", "2026-12-01"));
    const expired = run("check");
    assert.equal(expired.status, 1);
    assert.match(expired.stdout, /expired on 2026-12-01 \(\.apiward\/waivers\.yaml \[0\]\)/);
  });

  it("config errors exit 3 with a position", () => {
    writeFileSync(join(dir, "bad.yaml"), "apis:\n  a:\n    entry: a.json\n    status: gone\n");
    const r = run("check", "--config", "bad.yaml");
    assert.equal(r.status, 3);
    assert.match(r.stderr, /bad\.yaml:4:13: apis\.a\.status: must be one of/);
  });
});

describe("GraphQL file-set APIs", () => {
  it("skips folders such as vendor, unless the config names them", async () => {
    const g = mkdtempSync(join(tmpdir(), "apiward-globs-"));
    try {
      for (const dir of ["vendor/shop/dist", "src", "dist"]) mkdirSync(join(g, dir), { recursive: true });
      for (const file of ["vendor/shop/a.graphql", "vendor/shop/dist/b.graphql", "src/c.graphql", "dist/d.graphql"]) writeFileSync(join(g, file), "type Query { a: Int }\n");
      const root = pathToFileURL(`${g}/`).href;
      const found = async (...patterns: string[]) => (await expandGlobs(root, patterns)).map((uri) => uri.slice(root.length));
      assert.deepEqual(await found("**/*.graphql"), ["src/c.graphql"]);
      assert.deepEqual(await found("vendor/shop/a.graphql"), ["vendor/shop/a.graphql"]);
      assert.deepEqual(await found("vendor/**/*.graphql"), ["vendor/shop/a.graphql"]);
      // Only where it starts: a package's own packages, and names that merely fit, are skipped
      mkdirSync(join(g, "vendor/shop/vendor"));
      writeFileSync(join(g, "vendor/shop/vendor/e.graphql"), "type Query { a: Int }\n");
      assert.deepEqual(await found("vendor/shop/**/*.graphql"), ["vendor/shop/a.graphql"]);
      for (const pattern of ["!(node_modules)/*.graphql", "[!_]*/**/*.graphql", "?*/*.graphql", "**/{c,dist}.graphql"]) assert.deepEqual(await found(pattern), ["src/c.graphql"], pattern);
      // The project itself can be in such a folder
      const inside = async (pattern: string) => (await expandGlobs(`${root}dist/`, [pattern])).map((uri) => uri.slice(root.length));
      assert.deepEqual([await inside("*.graphql"), await inside("../src/**/*.graphql"), await inside("../**/*.graphql")], [["dist/d.graphql"], ["src/c.graphql"], ["src/c.graphql"]]);
      // One pattern doesn't open a folder for the others
      assert.deepEqual(await found("dist/*.graphql", "**/*.graphql"), ["dist/d.graphql", "src/c.graphql"]);
      assert.deepEqual(await found(`${g.split(sep).join("/")}/vendor/shop/a.graphql`), ["vendor/shop/a.graphql"]);
    } finally {
      rmSync(g, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
    }
  });
  it("checks a schema split across files with extend type, at the right file and line", () => {
    const g = mkdtempSync(join(tmpdir(), "apiward-gql-"));
    try {
      mkdirSync(join(g, "schema"));
      writeFileSync(join(g, "schema/query.graphql"), "type Query {\n  order(id: ID!): Order\n}\n");
      writeFileSync(join(g, "schema/order.graphql"), "type Order {\n  id: ID!\n  total: Money\n}\nextend type Query { me: Order }\n");
      writeFileSync(join(g, ".apiward.yaml"), "apis:\n  orders-graph:\n    files: [schema/**/*.graphql]\n");
      const r = spawnSync(process.execPath, [main, "check"], { cwd: g, encoding: "utf8", env: { ...process.env, NO_COLOR: "1" } });
      assert.equal(r.status, 1, r.stdout + r.stderr);
      assert.match(r.stdout, /schema\/order\.graphql:3:\d+ +error +Unknown type "Money"/);
      assert.match(r.stdout, /schema\/order\.graphql:5:\d+ +warn +Query\.me has no description/);
      assert.match(r.stdout, /schema\/query\.graphql:2:\d+ +warn +Query\.order has no description/);
      assert.match(r.stdout, /1 error, 2 warnings in 1 API/);
    } finally {
      rmSync(g, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
    }
  });
});

describe("custom rules from .apiward.yaml", () => {
  it("runs Tier 1 rules, Tier 3 modules in the sandbox, overrides and rule tests", () => {
    const c = mkdtempSync(join(tmpdir(), "apiward-rules-"));
    try {
      mkdirSync(join(c, "rules"));
      mkdirSync(join(c, "fixtures"));
      // npm's default for new projects: rule modules must still load as ES modules
      writeFileSync(join(c, "package.json"), '{ "name": "x", "type": "commonjs" }\n');
      const api = (path: string, id: boolean) =>
        JSON.stringify({
          openapi: "3.1.0",
          info: { title: "t", version: "1" },
          paths: { [path]: { get: { responses: { "200": { description: "ok" } } } } },
          components: { schemas: { Pet: { type: "object", properties: id ? { id: { type: "string" } } : {} } } },
        });
      writeFileSync(join(c, "openapi.json"), api("/petOwners", true));
      writeFileSync(join(c, "fixtures/ok.json"), api("/pet-owners", false));
      writeFileSync(join(c, "fixtures/bad.json"), api("/petOwners", false));
      writeFileSync(
        join(c, "rules/id-readonly.ts"),
        `export default { id: "acme/id-readonly", given: { type: "Schema" }, check(s: any, ctx: any) {
          if (s?.properties?.id && !s.properties.id.readOnly) ctx.report({ message: "id must be readOnly", at: ctx.pointer("properties", "id") });
        } };\n`,
      );
      writeFileSync(
        join(c, ".apiward.yaml"),
        `apis:
  pets: { entry: openapi.json }
rules:
  acme/kebab-paths:
    severity: { dev: warn, ci: error }
    message: "Path {{property}} should be kebab-case"
    given: $.paths[*]
    then: { field: "@key", function: pattern, match: "^(/[a-z0-9-]+)+$" }
    tests:
      pass: [fixtures/ok.json]
      fail: [{ file: fixtures/bad.json, expect: [{ pointer: "/paths/~1petOwners" }] }]
  acme/id-readonly: { module: rules/id-readonly.ts }
`,
      );
      const run = (...args: string[]) =>
        spawnSync(process.execPath, [main, ...args], { cwd: c, encoding: "utf8", env: { ...process.env, NO_COLOR: "1" } });

      const dev = run("check");
      if (sandboxUnsupported() !== undefined) {
        // Node 24: TypeScript rules are refused rather than run with network access
        assert.equal(dev.status, 3, dev.stdout + dev.stderr);
        assert.match(dev.stderr, /can't block network access/);
        return;
      }
      assert.equal(dev.status, 0, dev.stdout + dev.stderr);
      assert.match(dev.stdout, /warn +Path \/petOwners should be kebab-case +acme\/kebab-paths/);
      assert.match(dev.stdout, /warn +id must be readOnly +acme\/id-readonly/);
      assert.equal(run("check", "--context", "ci").status, 1, "ci severity applies");

      const tests = run("rules", "test");
      assert.equal(tests.status, 0, tests.stdout);
      assert.match(tests.stdout, /All rule tests passed/);
    } finally {
      rmSync(c, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
    }
  });
});

describe("init API IDs", () => {
  it("derives readable IDs from paths", () => {
    assert.equal(apiIdFor("specs/orders/v2/openapi.yaml"), "orders-v2");
    assert.equal(apiIdFor("api/petstore.json"), "petstore");
    assert.equal(apiIdFor("openapi.yaml"), "openapi");
    assert.equal(apiIdFor("services/billing/openapi.json"), "billing");
  });
});
