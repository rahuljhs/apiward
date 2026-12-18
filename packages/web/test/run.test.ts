import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { graphqlPack } from "@apiward/format-graphql";
import { openapiPack } from "@apiward/format-openapi";
import { globRegex, idFor, run, type RunInput } from "../src/run.ts";

const SAMPLES = fileURLToPath(new URL("../samples/", import.meta.url));
const packs = [openapiPack, graphqlPack];
const folder = (dir: string): Record<string, string> => {
  const out: Record<string, string> = {};
  const walk = (d: string) => {
    for (const n of readdirSync(d)) {
      const p = join(d, n);
      if (statSync(p).isDirectory()) walk(p);
      else out[relative(dir, p).split(sep).join("/")] = readFileSync(p, "utf8");
    }
  };
  walk(dir);
  return out;
};
const check = (files: Record<string, string>, extra: Partial<RunInput> = {}) =>
  run({ files, recommended: true, useConfig: true, today: "2026-12-18", ...extra }, packs, "test");
const rules = (out: Awaited<ReturnType<typeof run>>) => out.issues.map((i) => i.ruleId);

const pets = readFileSync(join(SAMPLES, "petstore-3.0.yaml"), "utf8");

describe("playground samples", () => {
  const html = readFileSync(new URL("../index.html", import.meta.url), "utf8");
  const build = readFileSync(new URL("../../../scripts/build-web.ts", import.meta.url), "utf8");
  const sets = new Map([.../sampleSets[^{]*\{([^}]*)\}/.exec(build)![1]!.matchAll(/(\w+): "([^"]+)"/g)].map((m) => [m[1] as string, m[2] as string]));
  const files = (source: string) => (source.endsWith(".yaml") ? { [source]: readFileSync(join(SAMPLES, source), "utf8") } : folder(join(SAMPLES, source)));

  it("every button has a sample, and every sample a button", () => {
    assert.deepEqual([...html.matchAll(/data-sample="(\w+)"/g)].map((m) => m[1]).sort(), [...sets.keys()].sort());
  });

  it("there is one for every supported format and version, and each shows something", async () => {
    const shown = new Set<string>();
    for (const source of sets.values()) for (const r of rules(await check(files(source)))) shown.add(r.split("/")[0] as string);
    const versions = Array.from({ length: 10 }, (_, i) => `3.${i}`).filter((v) => openapiPack.supports(`${v}.0`));
    for (const prefix of [...versions.map((v) => `oas${v}`), "graphql"]) assert.ok(shown.has(prefix), `no playground sample shows ${prefix}`);
  });
});

describe("playground check (packages/web/src/run.ts)", () => {
  it("checks a single pasted spec with and without apiward:recommended", async () => {
    const all = await check({ "openapi.yaml": pets });
    assert.equal(all.apis[0]?.id, "openapi");
    assert.ok(rules(all).includes("oas3.0/operation-id-unique"));
    assert.ok(rules(all).some((r) => r.startsWith("apiward/")));
    assert.equal(all.issues[0]?.path, "openapi.yaml");
    assert.ok((all.issues[0]?.line ?? 0) >= 1);
    assert.match(all.sarif, /"version": "2\.1\.0"/);

    const compliance = await check({ "openapi.yaml": pets }, { recommended: false });
    assert.ok(rules(compliance).every((r) => r.startsWith("oas3.0/")));
  });

  it("uses a dropped .apiward.yaml: APIs, custom rules, multi-file $refs", async () => {
    const out = await check(folder(join(SAMPLES, "orders")));
    assert.equal(out.configUsed, true);
    assert.deepEqual(out.configErrors, []);
    assert.deepEqual(out.apis.map((a) => a.id), ["orders-v2"]);
    assert.ok(rules(out).includes("acme/operation-tags"));
    assert.ok(out.issues.some((i) => i.path === "specs/orders/v2/paths/orders.yaml"), "issues in referenced files");
  });

  it("finds API roots in loose files and groups GraphQL files into one API", async () => {
    const files = { ...folder(join(SAMPLES, "orders")), "schema.graphql": "type Query { a: Int }\n", "more.graphql": "extend type Query { b: Int }\n" };
    const out = await check(files, { useConfig: false });
    assert.deepEqual(out.apis.map((a) => `${a.id}:${a.format}`).sort(), ["graphql:graphql", "orders-v2:openapi"]);
  });

  it("reports config and rule errors with positions instead of checking", async () => {
    const out = await check({ ".apiward.yaml": "apis:\n  x: { entry: a.yaml, extra: 1 }\n", "a.yaml": pets });
    assert.equal(out.issues.length, 0);
    assert.equal(out.configErrors[0]?.path, ".apiward.yaml");
    assert.equal(out.configErrors[0]?.line, 2);

    const bad = await check({ "a.yaml": pets }, { rules: "rules:\n  my/r:\n    given: $.paths[\n    then: { function: truthy }\n" });
    assert.equal(bad.ruleErrors[0]?.line, 3);
    assert.match(bad.ruleErrors[0]?.message ?? "", /JSONPath/);
    assert.ok(bad.issues.length > 0, "the spec is still checked");
  });

  it("runs rules typed into the rules box, with or without a top-level rules key", async () => {
    const def = "  my/desc:\n    message: needs a description\n    given: $.info\n    then: { field: description, function: truthy }\n";
    for (const text of [`rules:\n${def}`, def.replace(/^ {2}/gm, "")]) {
      const out = await check({ "a.yaml": pets }, { rules: text });
      assert.deepEqual(out.ruleErrors, []);
      assert.ok(rules(out).includes("my/desc"), text);
    }
  });

  it("explains what the browser skips: TypeScript rules and rule packs", async () => {
    const out = await check({
      ".apiward.yaml": "extends: [apiward:recommended, ./standards, 'npm:@acme/rules']\napis:\n  pets: { entry: a.yaml }\nrules:\n  acme/x: { module: rules/x.ts }\n",
      "a.yaml": pets,
    });
    assert.equal(out.notes.length, 3, out.notes.join("\n"));
    assert.match(out.notes.join("\n"), /TypeScript rules run in the CLI/);
    assert.ok(rules(out).length > 0);
  });

  it("applies a dropped waivers file", async () => {
    const waivers = "- rule: oas3.0/operation-id-unique\n  pointer: /paths\n  reason: known, fixed in v2\n";
    const out = await check({ ".apiward.yaml": "apis:\n  pets: { entry: a.yaml }\n", "a.yaml": pets, ".apiward/waivers.yaml": waivers });
    const waived = out.issues.filter((i) => i.ruleId === "oas3.0/operation-id-unique");
    assert.ok(waived.length > 0 && waived.every((i) => i.suppressed?.kind === "waiver"));
  });

  it("checks a spec by URL, fetching its relative $refs", async () => {
    const remote: Record<string, string> = {
      "https://example.com/api/openapi.yaml": "openapi: 3.1.0\ninfo: { title: t, version: '1' }\npaths:\n  /a:\n    $ref: paths/a.yaml\n",
      "https://example.com/api/paths/a.yaml": "get:\n  responses:\n    '200': { $ref: '../missing.yaml' }\n    '404': { $ref: 'https://other.example.org/errors.yaml' }\n",
    };
    const fetched: string[] = [];
    const out = await check(
      {},
      {
        url: "https://example.com/api/openapi.yaml",
        fetch: async (url) => {
          fetched.push(url);
          const text = remote[url];
          return { ok: text !== undefined, status: text === undefined ? 404 : 200, text: async () => text ?? "" };
        },
      },
    );
    assert.equal(out.apis[0]?.id, "openapi");
    assert.deepEqual(Object.keys(out.fetched).sort(), Object.keys(remote).sort());
    assert.ok(fetched.includes("https://example.com/api/missing.yaml"));
    assert.ok(out.issues.some((i) => i.path === "https://example.com/api/paths/a.yaml"));
    assert.ok(!fetched.some((u) => u.includes("other.example.org")), "other hosts are not fetched");
    assert.ok(rules(out).includes("apiward/remote-ref-unchecked"));
  });

  it("names URL-mode APIs without branch names", async () => {
    const out = await check({}, { url: "https://raw.githubusercontent.com/acme/orders/main/openapi.yaml", fetch: async () => ({ ok: true, status: 200, text: async () => pets }) });
    assert.equal(out.apis[0]?.id, "orders");
  });

  it("names APIs like apiward init and matches globs", () => {
    assert.equal(idFor("specs/orders/v2/openapi.yaml"), "orders-v2");
    assert.equal(idFor("petstore-3.0.yaml"), "petstore-3.0");
    assert.equal(idFor("schema.graphql"), "schema");
    assert.ok(globRegex("schema/**/*.graphql").test("schema/a/b.graphql"));
    assert.ok(globRegex("schema/**/*.graphql").test("schema/b.graphql"));
    assert.ok(!globRegex("schema/*.graphql").test("schema/a/b.graphql"));
  });
});
