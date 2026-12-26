import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { apiIdFor } from "@apiward/engine";
import { graphqlPack } from "@apiward/format-graphql";
import { openapiPack } from "@apiward/format-openapi";
import { prepareMocks } from "../src/mock.ts";
import { fixEdit, fixEverything, globRegex, prepareOld, run, upgradeEverything, type OldVersion, type RunInput } from "../src/run.ts";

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

  it("every button names the version of its sample", async () => {
    const buttons = [...html.matchAll(/class="sample" data-sample="(\w+)">.*<span class="ver">([^<]+)<\/span>/g)];
    assert.equal(buttons.length, sets.size - 1, "all but the one for comparing");
    for (const [, name, version] of buttons) {
      const texts = Object.values(files(sets.get(name as string)!));
      const written = texts.map((t) => /^(?:openapi|swagger): *["']?(\d+\.\d+)/m.exec(t)?.[1]).find((v) => v !== undefined);
      assert.equal(version, written ?? "SDL", name);
    }
  });

  it("the well-made ones have no problem at all", async () => {
    const group = /aria-labelledby="samples-ideal">([\s\S]*?)<\/div>/.exec(html)![1]!;
    const names = [...group.matchAll(/data-sample="(\w+)"/g)].map((m) => m[1] as string);
    assert.ok(names.length >= 2);
    for (const name of names) assert.deepEqual((await check(files(sets.get(name)!))).issues.map((i) => `${i.ruleId} ${i.line}`), [], name);
  });

  it("there is one for every supported format, version and rule pack, and each shows something", async () => {
    const shown = new Set<string>();
    for (const source of sets.values()) for (const r of rules(await check(files(source)))) shown.add(r.split("/")[0] as string);
    const versions = Array.from({ length: 10 }, (_, i) => `3.${i}`).filter((v) => openapiPack.supports(`${v}.0`));
    for (const prefix of [...versions.map((v) => `oas${v}`), ...(openapiPack.supports("2.0") ? ["swagger2"] : []), "graphql", ...Object.keys(openapiPack.optional ?? {})]) assert.ok(shown.has(prefix), `no playground sample shows ${prefix}`);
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

  it("reports an API that is larger than its limit for agents", async () => {
    const limited = (n: number) => check({ "p.yaml": pets, ".apiward.yaml": `extends: []\napis: { p: { entry: p.yaml, tools: { maxCharacters: ${n} } } }\n` });
    const found = async (n: number) => (await limited(n)).issues.filter((i) => i.ruleId === "apiward/tools-limit").length;
    assert.deepEqual([await found(10), await found(1_000_000)], [1, 0]);
  });
  it("uses a dropped .apiward.yaml: APIs, custom rules, multi-file $refs", async () => {
    const out = await check(folder(join(SAMPLES, "orders")));
    assert.equal(out.configUsed, true);
    assert.deepEqual(out.configErrors, []);
    assert.deepEqual(out.apis.map((a) => a.id), ["orders-v2"]);
    assert.ok(rules(out).includes("acme/operation-tags"));
    assert.ok(out.issues.some((i) => i.path === "specs/orders/v2/paths/orders.yaml"), "issues in referenced files");
  });

  it("shows where a credential is, and not what it is", async () => {
    const out = await check(folder(join(SAMPLES, "secrets")));
    assert.deepEqual(out.issues.map((i) => `${i.path} ${i.ruleId}`), ["openapi.yaml secrets/url-credentials", "schemas/delivery.yaml shop/courier-token"]);
    for (const part of ["q7Rk2ZpX", "k3v9x2m7"]) assert.ok(!JSON.stringify(out).includes(part));
  });

  it("tells you about a pattern in a rule that can't work", async () => {
    const rule = (pattern: string) => `rules:\n  acme/a: { message: M, given: "$..properties[?search(key(@), '${pattern}')]", then: { function: truthy } }\n`;
    const typed = await check({ "p.yaml": pets }, { rules: rule("^am") });
    assert.deepEqual([typed.ruleErrors, typed.notes.filter((n) => /ordinary character/.test(n)).length], [[], 1]);
    const config = await check({ "p.yaml": pets, ".apiward.yaml": `apis: { p: { entry: p.yaml } }\n${rule("^am")}` });
    assert.deepEqual([config.configErrors, config.notes.filter((n) => /ordinary character/.test(n)).length], [[], 1]);
    assert.match((await check({ "p.yaml": pets }, { rules: rule("\\\\\\\\w") })).ruleErrors[0]!.message, /can never match/);
  });

  it("gives an API the rules of its rule set", async () => {
    const config = `extends: []
rules: { acme/all: { severity: warn, message: M, given: $, then: { field: x-a, function: truthy } } }
rulesets: { gw: { extends: [apiward:kong] } }
apis: { gateway: { entry: g.yaml, ruleset: gw }, pets: { entry: p.yaml } }
`;
    const out = await check({ ".apiward.yaml": config, "p.yaml": pets, "g.yaml": pets.replace(/^servers:\n(?: .*\n)+/m, "") });
    assert.deepEqual([out.configErrors, out.apis.map((a) => a.id)], [[], ["gateway", "pets"]]);
    const of = (api: string) => new Set(out.issues.filter((i) => i.api === api).map((i) => i.ruleId.split("/")[0]));
    assert.ok(of("gateway").has("kong") && !of("gateway").has("acme"));
    assert.ok(of("pets").has("acme") && !of("pets").has("kong"));
  });

  it("checks the plugin files that an API names", async () => {
    const files = folder(join(SAMPLES, "kong"));
    const out = await check(files);
    assert.deepEqual([out.configErrors, out.notes], [[], []]);
    assert.ok(out.issues.some((i) => i.path === "kong/plugins.yaml" && i.ruleId === "kong/plugin-scope" && i.message.includes('did you mean "orders"?')));
    const config = files[".apiward.yaml"] as string;
    assert.deepEqual((await check({ ...files, ".apiward.yaml": config.replace("extends: [apiward:kong]", "extends: []") })).notes, ["apis.orders-gateway.kong does nothing without apiward:kong in extends"]);
    for (const other of ["extends: [apiward:secrets]", 'extends: []\nrules: { acme/token: { secret: "acme_[a-z0-9]{8}" } }']) {
      const found = await check({ ...files, ".apiward.yaml": config.replace("extends: [apiward:kong]", other) });
      assert.deepEqual([found.configErrors, found.notes.filter((n) => n.includes(".kong does nothing"))], [[], []], other);
    }
    const { "kong/plugins.yaml": _plugins, ...without } = files;
    assert.match((await check(without)).apis[0]?.toolErrors.join() ?? "", /file not found: .*kong\/plugins\.yaml/);
  });

  it("says when a severity is for a rule that isn't there", async () => {
    const files = (extend: string) => ({ "a.yaml": "openapi: 3.1.0\ninfo: { title: A, version: '1' }\npaths: {}\n", ".apiward.yaml": `extends: [${extend}]\nrules: { apiward/pattern-portabel: error, kong/tags: error }\napis: { a: { entry: a.yaml } }\n` });
    assert.deepEqual((await check(files("apiward:recommended"))).notes, [
      'rules in .apiward.yaml: there is no rule "apiward/pattern-portabel", so this does nothing; did you mean apiward/pattern-portable?',
      'rules in .apiward.yaml: "kong/tags" does nothing without apiward:kong in extends',
    ]);
    assert.ok(!(await check(files("./pack"))).notes.some((n) => n.includes("there is no rule")), "a pack that is skipped can have it");
  });

  const OWNER = "rules:\n  must-have-owner: { given: $.info, severity: error, then: { field: x-owner, function: truthy } }\n";

  it("uses the Spectral ruleset next to the specs", async () => {
    const out = await check(folder(join(SAMPLES, "spectral")), { recommended: false });
    assert.deepEqual([out.configErrors, out.apis.map((a) => a.id)], [[], ["library"]]);
    const found = rules(out);
    assert.ok(found.includes("spectral/paths-kebab-case") && found.includes("spectral/must-have-owner"));
    assert.ok(found.includes("apiward/operation-id"), "spectral:oas");
    assert.ok(!found.includes("apiward/info-contact") && !found.includes("apiward/error-responses"), found.join());
    assert.match(out.notes[0]!, /^The rules of \.spectral\.yaml are used\.$/);
    const both = await check(folder(join(SAMPLES, "spectral")));
    assert.ok(rules(both).includes("apiward/error-responses"), "with the recommended rules");
    const [, choice] = /, and Apiward's recommended ones too\. To use only yours, choose "([^"]+)" at the top\.$/.exec(both.notes[0]!) ?? [];
    assert.ok(readFileSync(new URL("../index.html", import.meta.url), "utf8").includes(`<option value="compliance">${choice}</option>`), both.notes[0]);
    const broken = await check({ "a.yaml": pets, ".spectral.yaml": "extends: ./gone.yaml\n" });
    assert.deepEqual(broken.configErrors, [{ path: ".spectral.yaml", message: "ruleset not found: gone.yaml" }]);
  });

  it("uses Spectral rulesets as named rule sets", async () => {
    const config = "extends: []\nrulesets: { pay: { extends: [./rules/pay.spectral.yaml] } }\napis: { a: { entry: p.yaml }, b: { entry: p.yaml, ruleset: pay } }\n";
    const files = { ".apiward.yaml": config, "p.yaml": pets, "rules/pay.spectral.yaml": `extends: ./base.yaml\n${OWNER}`, "rules/base.yaml": "functions: [own]\nrules:\n  mine: { given: $, then: { function: own } }\n" };
    const out = await check(files);
    assert.deepEqual(out.configErrors, []);
    assert.deepEqual(out.issues.filter((i) => i.ruleId.startsWith("pay/")).map((i) => `${i.api} ${i.ruleId}`), ["b pay/must-have-owner"]);
    assert.ok(out.notes.some((n) => n.startsWith("rules/pay.spectral.yaml: mine is not checked")), out.notes.join());
    const { "rules/base.yaml": _base, ...without } = files;
    const [error] = (await check(without)).configErrors;
    assert.deepEqual([error?.path, error?.line, error?.message], [".apiward.yaml", 2, "ruleset not found: rules/base.yaml"]);
  });

  it("takes a Spectral ruleset in the rules box", async () => {
    const out = await check({ "a.yaml": pets }, { rules: OWNER });
    assert.deepEqual(out.ruleErrors, []);
    assert.ok(rules(out).includes("spectral/must-have-owner"));
    const oas = await check({ "a.yaml": pets }, { rules: "extends: [[spectral:oas, all]]\n", recommended: false });
    assert.ok(oas.ruleErrors.length === 0 && oas.issues.some((i) => i.ruleId.startsWith("apiward/")));
    assert.match((await check({ "a.yaml": pets }, { rules: "extends: ./x.yaml\n" })).ruleErrors[0]!.message, /ruleset not found: x\.yaml/);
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
    assert.ok(!fetched.some((u) => new URL(u).hostname === "other.example.org"), "other hosts are not fetched");
    assert.ok(rules(out).includes("apiward/remote-ref-unchecked"));
  });

  it("names URL-mode APIs without branch names", async () => {
    const out = await check({}, { url: "https://raw.githubusercontent.com/acme/orders/main/openapi.yaml", fetch: async () => ({ ok: true, status: 200, text: async () => pets }) });
    assert.equal(out.apis[0]?.id, "orders");
  });

  it("names APIs like apiward init and matches globs", () => {
    assert.equal(apiIdFor("specs/orders/v2/openapi.yaml"), "orders-v2");
    assert.equal(apiIdFor("petstore-3.0.yaml"), "petstore-3.0");
    assert.equal(apiIdFor("schema.graphql"), "schema");
    assert.ok(globRegex("schema/**/*.graphql").test("schema/a/b.graphql"));
    assert.ok(globRegex("schema/**/*.graphql").test("schema/b.graphql"));
    assert.ok(!globRegex("schema/*.graphql").test("schema/a/b.graphql"));
  });
});

describe("playground: breaking changes", () => {
  const compare = async (old: OldVersion, files: Record<string, string>, extra: Partial<RunInput> = {}) =>
    run({ files, recommended: false, useConfig: true, today: "2026-12-18", ...extra }, packs, "test", await prepareOld(old, packs));
  const sample = folder(join(SAMPLES, "changes"));
  const [before, after] = [sample["old/bookshop-1.4.yaml"] as string, sample["new/bookshop-1.5.yaml"] as string];
  const shown = (out: Awaited<ReturnType<typeof run>>) => out.changes?.map((c) => `${c.class} ${c.kind} ${c.path}:${c.line}`);

  it("the sample has every class of change, at its place in the new file, and no other errors", async () => {
    const out = await compare({ files: { "openapi.yaml": before } }, { "openapi.yaml": after });
    const line = (text: string, from = after) => from.slice(0, from.indexOf(text)).split("\n").length;
    assert.deepEqual(out.changes?.map((c) => [c.class, c.kind]), [["breaking", "constraint-tightened"], ["breaking", "operation-removed"], ["breaking", "property-became-required"], ["breaking", "type-changed"], ["risky", "enum-value-added"], ["safe", "optional-property-added"]]);
    const removed = out.changes?.find((c) => c.kind === "operation-removed");
    assert.equal(removed?.line, line("paths:"));
    assert.deepEqual(removed?.old, { path: "openapi.yaml", line: line("get:\n      operationId: listReviews", before) });
    assert.equal(out.changes?.find((c) => c.kind === "type-changed")?.line, line("price: { type: string }"));
    assert.ok(out.issues.every((i) => i.severity === "info"));
  });

  it("lists changed descriptions for a project that extends apiward:agents", async () => {
    const changed = before.replace(/summary: .*/, "summary: Something else");
    const kinds = async (config: string) => (await compare({ files: { "openapi.yaml": before } }, { "openapi.yaml": changed, ".apiward.yaml": `${config}apis:\n  a: { entry: openapi.yaml }\n` })).changes?.map((c) => c.kind);
    assert.deepEqual(await kinds(""), []);
    assert.deepEqual(await kinds("extends: [apiward:agents]\n"), ["description-changed"]);
  });

  it("compares files with other names, GraphQL, and an old version by URL", async () => {
    const renamed = await compare({ files: { "bookshop-v1.yaml": before } }, { "bookshop-v2.yaml": after });
    assert.ok(shown(renamed)?.some((c) => c.startsWith("breaking type-changed bookshop-v2.yaml:")));
    assert.ok(renamed.changes?.every((c) => c.path === "bookshop-v2.yaml"));
    const sdl = await compare({ files: { "old.graphql": "type Query { a: Int b: Int }" } }, { "a.graphql": "type Query { a: Int }" });
    assert.deepEqual(shown(sdl)?.map((c) => c.split(" ")[0]), ["breaking"]);
    const url = await compare({ files: {}, url: "https://example.com/old.yaml", fetch: async () => ({ ok: true, status: 200, text: async () => before }) }, { "openapi.yaml": after });
    assert.equal(url.changes?.length, 6);
    await assert.rejects(prepareOld({ files: {}, url: "https://example.com/old.yaml", fetch: async () => ({ ok: false, status: 404, text: async () => "" }) }, packs), /HTTP 404/);
  });

  it("several APIs: each with its own old self; new ones and removed ones are named", async () => {
    const other = before.replace("title: Bookshop", "title: Other");
    const out = await compare({ files: { "a.yaml": before, "gone.yaml": other } }, { "a.yaml": after, "new.yaml": other, });
    assert.ok(out.changes?.some((c) => c.kind === "api-removed" && c.api === "gone"));
    assert.match(out.changeNotes.join(), /new is not in the old version/);
    assert.ok(out.changes?.filter((c) => c.kind !== "api-removed").every((c) => c.api === "a"));
  });

  it("accepts changes from a loaded waivers file, and waits while the text is broken", async () => {
    const config = { ".apiward.yaml": "apis:\n  shop: { entry: openapi.yaml }\n", ".apiward/waivers.yaml": '- { change: operation-removed, subject: "GET /books/{}/reviews", reason: Unused }\n' };
    const out = await compare({ files: { "openapi.yaml": before } }, { ...config, "openapi.yaml": after });
    assert.deepEqual(out.changes?.filter((c) => c.accepted !== undefined).map((c) => c.accepted), ["Unused"]);
    const broken = await compare({ files: { "openapi.yaml": before } }, { "openapi.yaml": after.replace("paths:", "paths: [") });
    assert.deepEqual(broken.changes, []);
    assert.match(broken.changeNotes.join(), /compared again once/);
    assert.equal((await check({ "openapi.yaml": after })).changes, undefined, "nothing without an old version");
    assert.match((await compare({ files: { "a.txt": "x" } }, { "openapi.yaml": after })).changeNotes.join(), /No OpenAPI document/);
  });
});

describe("playground: fixes", () => {
  it("gives the edit of a fix for the text that was checked", async () => {
    const text = 'openapi: 3.1.0\ninfo: { title: T, version: "1" }\npaths:\n  /a:\n    get: { responses: { "200": { descripton: OK } } } # kept\n';
    const out = await check({ "specs/a b.yaml": text }, { recommended: false });
    const i = out.issues.findIndex((x) => x.fixes?.includes('Rename to "description"'));
    const edit = fixEdit(out, i, 0);
    assert.ok(edit);
    assert.equal(edit.path, "specs/a b.yaml");
    assert.equal(text.slice(0, edit.start) + edit.text + text.slice(edit.end), text.replace("descripton", "description"));
    assert.equal(fixEdit(out, 99, 0), undefined);
    assert.deepEqual(JSON.parse(JSON.stringify(out.issues[i]?.fixes)), ['Rename to "description"']);
  });

  it("offers none for files from a URL, which can't be edited", async () => {
    const out = await check({}, { url: "https://example.com/a.yaml", fetch: async () => ({ ok: true, status: 200, text: async () => pets }) });
    assert.ok(out.issues.length > 0 && out.issues.every((i) => i.fixes === undefined));
  });
});

describe("playground: fix all", () => {
  it("fixes what is most likely right in every file, leaves decisions, and makes nothing worse", async () => {
    for (const files of [{ "petstore-3.0.yaml": pets }, folder(join(SAMPLES, "orders")), { "c.yaml": readFileSync(join(SAMPLES, "cinema-3.2.yaml"), "utf8") }]) {
      const before = await check(files);
      const { files: changed, fixed } = await fixEverything({ files, recommended: true, useConfig: true, today: "2026-12-18" }, packs);
      const after = await check({ ...files, ...changed });
      assert.ok(fixed.length >= before.fixable && before.fixable > 0);
      assert.equal(after.fixable, 0);
      const key = (i: { ruleId: string; message: string }) => `${i.ruleId} ${i.message}`;
      const known = new Set(before.issues.map(key));
      assert.deepEqual(after.issues.filter((i) => i.severity === "error" && !known.has(key(i))), []);
      // Not fewer in all: a parameter that is now declared can lack a description
      const errors = (o: typeof before) => o.issues.filter((i) => i.severity === "error").length;
      assert.ok(errors(after) < errors(before));
    }
  });

  it("never answers a question for someone", async () => {
    const text = `openapi: 3.0.3
info: { title: T, version: 1.10 }
servers: [{ url: http://api.acme.io }]
paths:
  /a:
    get: { operationId: a, responses: { "200": { description: OK, content: { a/b: { schema: { $ref: "#/components/schemas/UserV2" } } } } } }
components: { schemas: { UserV1: { type: string } } }
`;
    const { fixed } = await fixEverything({ files: { "a.yaml": text }, recommended: true, useConfig: true, today: "2026-12-18" }, packs);
    assert.deepEqual(fixed, []);
  });
});

it("playground: a mistake in a duplicate GraphQL field is shown and can be fixed", async () => {
  const text = readFileSync(join(SAMPLES, "graphql/schema.graphql"), "utf8").replace("status: String", "status: tring");
  const out = await check({ "schema.graphql": text });
  const line = text.split("\n").findIndex((l) => l.includes("tring") && !l.includes("Strng")) + 1;
  assert.ok(out.issues.some((i) => i.line === line && /Unknown type "tring"/.test(i.message) && i.fixes?.includes('Change to "String"')));
  assert.equal(out.fixable, 2);
});

describe("playground upgrade", () => {
  const input = (files: Record<string, string>, extra: Partial<RunInput> = {}): RunInput => ({ files, recommended: false, useConfig: true, today: "2026-12-18", ...extra });
  const parcels = readFileSync(join(SAMPLES, "parcels-2.0.yaml"), "utf8");
  const upgrade = async (i: RunInput, to: string) => upgradeEverything(i, (await run(i, packs, "test")).apis, to);

  it("offers the versions that come after the one of the file", async () => {
    const offered = async (files: Record<string, string>) => (await check(files)).apis.map((a) => a.upgrades);
    assert.deepEqual(await offered({ "a.yaml": parcels }), [["3.0", "3.1", "3.2"]]);
    assert.deepEqual(await offered({ "a.yaml": pets }), [["3.1", "3.2"]]);
    assert.deepEqual(await offered({ "a.graphql": "type Query { a: Int }" }), [undefined]);
  });

  it("upgrades the samples, and says what to look at", async () => {
    for (const [name, text] of [["parcels-2.0.yaml", parcels], ["petstore-3.0.yaml", pets]] as const) {
      const r = await upgrade(input({ [name]: text }), "3.1");
      assert.deepEqual([r.same, r.entry, r.done.length], [true, name, 1]);
      const now = await check(r.files);
      assert.equal(now.apis[0]?.version, "3.1.0");
      for (const n of r.notes) for (const p of n.places) assert.ok(p.path === name && p.line >= 1 && p.line <= (r.files[name] as string).split("\n").length);
    }
  });

  it("says when the new version can't be compared with the old one", async () => {
    const schemas = { S: { allOf: Array.from({ length: 2100 }, () => ({ type: "object" })) } };
    const json = JSON.stringify({ openapi: "3.0.3", info: { title: "T", version: "1" }, paths: { "/a": { get: { responses: { 200: { description: "OK", content: { "application/json": { schema: { $ref: "#/components/schemas/S" } } } } } } } }, components: { schemas } });
    const r = await upgrade(input({ "a.json": json }), "3.1");
    assert.equal(r.same, false);
    assert.ok(r.notes.some((n) => /could not be compared with the old one: .* more than 2000 parts/.test(n.text)));
  });

  it("keeps pasted JSON as JSON, whatever the tab is called", async () => {
    const json = JSON.stringify({ swagger: "2.0", info: { title: "T", version: "1" }, host: "a.test", schemes: ["https"], paths: {}, definitions: { A: { type: "string", "x-nullable": true } } }, null, 2);
    const r = await upgrade(input({ "openapi.yaml": json }), "3.1");
    assert.deepEqual(JSON.parse(r.files["openapi.yaml"] as string), { openapi: "3.1.0", info: { title: "T", version: "1" }, servers: [{ url: "https://a.test" }], paths: {}, components: { schemas: { A: { type: ["string", "null"] } } } });
  });

  it("upgrades every API of a project once, and keeps the other files", async () => {
    const api = (v: string) => `openapi: ${v}\ninfo: { title: T, version: "1" }\npaths: {}\ncomponents: { schemas: { A: { $ref: "shared.yaml#/S" } } }\n`;
    const files = { ".apiward.yaml": "apis:\n  a: { entry: a.yaml }\n  b: { entry: b.yaml }\nrules:\n  oas3.0/examples-valid: warn\n", "a.yaml": api("3.0.0"), "b.yaml": api("3.1.0"), "shared.yaml": "S: { type: string, nullable: true }\n" };
    const r = await upgrade(input(files), "3.1");
    assert.deepEqual(r.files, { ...files, "a.yaml": api("3.1.0"), "shared.yaml": 'S: { type: [string, "null"] }\n' });
    assert.deepEqual(r.notes.map((n) => [n.text.slice(0, 8), n.places]), [["Rule IDs", [{ path: ".apiward.yaml", line: 5 }]]]);
  });

  it("makes files of what was fetched from a URL", async () => {
    const site: Record<string, string> = {
      "https://x.test/api/v1/openapi.yaml?raw=1": 'openapi: 3.0.0\ninfo: { title: T, version: "1" }\npaths: {}\ncomponents: { schemas: { A: { $ref: "../common/s.yaml#/S" } } }\n',
      "https://x.test/api/common/s.yaml": "S: { type: string, nullable: true }\n",
    };
    const url = Object.keys(site)[0] as string;
    const r = await upgrade(input({}, { url, fetch: async (u) => ({ ok: site[u] !== undefined, status: site[u] === undefined ? 404 : 200, text: async () => site[u] ?? "" }) }), "3.1");
    assert.deepEqual([Object.keys(r.files).sort(), r.entry], [["common/s.yaml", "v1/openapi.yaml"], "v1/openapi.yaml"]);
    assert.deepEqual((await check(r.files)).issues.filter((i) => i.severity === "error"), []);
  });

  it("says why a file can't be upgraded", async () => {
    const i = input({ "a.yaml": 'openapi: 3.0.0\ninfo: { title: T, version: "1" }\npaths: {}\nx: [1\n' });
    await assert.rejects(upgradeEverything(i, [{ id: "a", entry: "a.yaml", upgrades: ["3.1"], toolErrors: [] }], "3.1"), /^Error: a can't be read/);
  });

  it("answers requests to every operation of every OpenAPI sample", async () => {
    let answered = 0;
    for (const sample of ["coffee-3.1.yaml", "trains-3.0.yaml", "petstore-3.0.yaml", "cinema-3.2.yaml", "parcels-2.0.yaml", "orders", "versions", "kong", "agents", "spectral"]) {
      const path = join(SAMPLES, sample);
      const files = statSync(path).isDirectory() ? folder(path) : { [sample]: readFileSync(path, "utf8") };
      const input: RunInput = { files, recommended: true, useConfig: true, today: "2026-12-22" };
      const { apis } = await run(input, packs, "test");
      const mocks = await prepareMocks(input, apis, packs);
      for (const api of mocks.apis) {
        assert.equal(api.problem, undefined);
        for (const [operation, o] of api.operations.entries()) {
          const form = mocks.form(api.id, operation);
          const send = (prefer: { made?: number }) => mocks.send({ api: api.id, operation, fields: form?.fields ?? [], ...(form?.bodies[0] ? { body: form.bodies[0] } : {}), prefer });
          let sent = send({ made: 2 });
          // It has a lookahead, for which no data can be made. The page then shows the example, too
          if (sample === "agents" && sent?.answer.status === 500) sent = send({});
          // The pet store has mistakes for people to find
          if (sample.startsWith("petstore") && /reference that leads nowhere/.test(sent?.answer.reason ?? "")) continue;
          assert.ok(sent !== undefined && sent.answer.status < 400, `${sample} ${o.method} ${o.path}: ${sent?.answer.status} ${sent?.answer.reason} ${sent?.answer.issues?.[0]?.message}`);
          answered++;
        }
      }
    }
    assert.ok(answered > 10, String(answered));
  });

  it("can ask for an example whose name has a comma", async () => {
    const spec = { openapi: "3.1.0", info: { title: "A", version: "1" }, paths: { "/a": { get: { responses: { 200: { description: "OK", content: { "application/json": { examples: { one: { value: 1 }, "none, empty; &": { value: 2 } } } } } } } } } };
    const input: RunInput = { files: { "a.json": JSON.stringify(spec) }, recommended: true, useConfig: true, today: "2026-12-22" };
    const mocks = await prepareMocks(input, (await run(input, packs, "test")).apis, packs);
    const sent = mocks.send({ api: "a", operation: 0, fields: [], prefer: { code: 200, example: "none, empty; &" } });
    assert.deepEqual([sent?.answer.status, sent?.answer.body.trim(), sent?.url], [200, "2", "/a"]);
  });

  it("makes up other data each time, and says where data is from", async () => {
    const files = { "petstore-3.0.yaml": readFileSync(join(SAMPLES, "petstore-3.0.yaml"), "utf8") };
    const input: RunInput = { files, recommended: true, useConfig: true, today: "2026-12-22" };
    const { apis, issues } = await run(input, packs, "test");
    const mocks = await prepareMocks(input, apis, packs);
    const list = (made?: number) => mocks.send({ api: "petstore-3.0", operation: 0, fields: [], prefer: made === undefined ? {} : { made } });
    const answers = [list(), list(2), list(3), list(4)];
    assert.ok(answers.every((a) => a?.answer.status === 200 && a.answer.source === "generated"));
    assert.equal(new Set(answers.map((a) => a?.answer.body)).size, 4);
    assert.equal(list(3)?.answer.body, list(3)?.answer.body);
    // The mistake is where the check finds it
    const wrong = mocks.send({ api: "petstore-3.0", operation: 1, fields: [{ in: "path", name: "petId", value: "1" }], prefer: {} });
    const issue = issues.find((i) => i.ruleId === "oas3.0/ref-resolvable");
    assert.deepEqual([wrong?.answer.status, wrong?.mistake?.line, wrong?.mistake?.pointer], [500, 36, issue?.pointer]);
    assert.ok((issue?.fixes?.length ?? 0) > 0);
  });

  it("offers other data only where there is some, and the way back to an example", async () => {
    const get = (code: string, content: object) => ({ get: { responses: { 200: { description: "OK" }, [code]: { description: "OK", content: { "application/json": content } } } } });
    const text = { type: "object", required: ["a"], properties: { a: { type: "string" } } };
    const hard = { type: "string", pattern: "^(?=.*[0-9])(?=.*[a-z]).{8}$" };
    const paths = {
      "/error": get("500", { schema: text }),
      "/inside": get("200", { schema: { ...text, example: { a: "Rex" } } }),
      "/example": get("200", { schema: text, example: { a: "Rex" } }),
      "/one": get("200", { schema: { const: 1 } }),
      "/hard": get("200", { schema: hard }),
      "/hard-example": get("200", { schema: hard, example: "abcdefg1" }),
    };
    const input: RunInput = { files: { "a.json": JSON.stringify({ openapi: "3.1.0", info: { title: "A", version: "1" }, paths }) }, recommended: true, useConfig: true, today: "2026-12-22" };
    const mocks = await prepareMocks(input, (await run(input, packs, "test")).apis, packs);
    const ask = (path: string, prefer: { code?: number; made?: number } = {}) => {
      const sent = mocks.send({ api: "a", operation: Object.keys(paths).indexOf(path), fields: [], prefer });
      return [sent?.answer.status, sent?.answer.source, sent?.next !== undefined, sent?.given, sent?.mistake !== undefined];
    };
    assert.deepEqual(ask("/error", { code: 500 }), [500, "generated", true, false, false]);
    assert.deepEqual(ask("/inside"), [200, "schema-examples", true, false, false]);
    assert.deepEqual(ask("/inside", { made: 2 }), [200, "generated", true, true, false]);
    assert.deepEqual(ask("/example"), [200, "example", true, false, false]);
    assert.deepEqual(ask("/example", { made: 2 }), [200, "generated", true, true, false]);
    assert.deepEqual(ask("/one"), [200, "generated", false, false, false]);
    assert.deepEqual(ask("/hard"), [500, "generated", false, false, false]);
    assert.deepEqual(ask("/hard-example", { made: 2 }), [500, "generated", false, true, false]);
  });

  it("mocks Swagger 2.0 and every version of OpenAPI alike", async () => {
    const pet = { type: "object", required: ["id", "name"], properties: { id: { type: "integer" }, name: { type: "string" } } };
    const rex = { id: 7, name: "Rex" };
    const info = { title: "A", version: "1" };
    const three = (openapi: string) => ({
      openapi,
      info,
      servers: [{ url: "https://api.example.com/v1" }],
      paths: {
        "/pets/{id}": {
          get: { parameters: [{ name: "id", in: "path", required: true, schema: { type: "integer" } }], responses: { 200: { description: "OK", content: { "application/json": { schema: { $ref: "#/components/schemas/Pet" }, example: rex } } } } },
          put: { parameters: [{ name: "id", in: "path", required: true, schema: { type: "integer" } }], requestBody: { required: true, content: { "application/json": { schema: { $ref: "#/components/schemas/Pet" } } } }, responses: { 200: { description: "OK", content: { "application/json": { schema: { $ref: "#/components/schemas/Pet" } } } } } },
        },
      },
      components: { schemas: { Pet: pet } },
    });
    const id = { name: "id", in: "path", required: true, type: "integer" };
    const two = {
      swagger: "2.0",
      info,
      basePath: "/v1",
      paths: {
        "/pets/{id}": {
          get: { parameters: [id], responses: { 200: { description: "OK", schema: { $ref: "#/definitions/Pet" }, examples: { "application/json": rex } } } },
          put: { parameters: [id, { name: "pet", in: "body", required: true, schema: { $ref: "#/definitions/Pet" } }], responses: { 200: { description: "OK", schema: { $ref: "#/definitions/Pet" } } } },
        },
      },
      definitions: { Pet: pet },
    };
    for (const spec of [two, ...["3.0.0", "3.0.1", "3.0.2", "3.0.3", "3.0.4", "3.1.0", "3.1.1", "3.1.2", "3.2.0"].map(three)]) {
      const version = "swagger" in spec ? spec.swagger : spec.openapi;
      const input: RunInput = { files: { "a.json": JSON.stringify(spec) }, recommended: true, useConfig: true, today: "2026-12-22" };
      const mocks = await prepareMocks(input, (await run(input, packs, "test")).apis, packs);
      const send = (operation: number, change: (value: string) => string = (v) => v, made?: number) => {
        const form = mocks.form("a", operation);
        return mocks.send({ api: "a", operation, fields: (form?.fields ?? []).map((f) => ({ ...f, value: change(f.value) })), ...(form?.bodies[0] ? { body: form.bodies[0] } : {}), prefer: made === undefined ? {} : { made } });
      };
      const [given, other, wrong, put, again] = [send(0), send(0, undefined, 2), send(0, () => "x"), send(1), send(1, undefined, 2)];
      assert.deepEqual([given?.answer.status, given?.answer.source, JSON.parse(given?.answer.body ?? "")], [200, "example", rex], version);
      assert.match(given?.url ?? "", /^\/v1\/pets\/\d+$/, version);
      assert.deepEqual([other?.answer.status, other?.answer.source, other?.given], [200, "generated", true], version);
      assert.deepEqual([wrong?.answer.status, wrong?.answer.issues?.[0]?.name], [422, "id"], version);
      assert.deepEqual([put?.answer.status, again?.answer.status], [200, 200], version);
      // The answer has the pet that was sent, and the id of the path, also with another seed
      const id = Number(put?.url.split("/").at(-1));
      for (const { answer, request } of [put, again].flatMap((s) => s ?? [])) assert.deepEqual(JSON.parse(answer.body), { ...JSON.parse(request.body), id }, version);
    }
  });

  it("says why there is no mock", async () => {
    const of = async (text: string) => {
      const input: RunInput = { files: { "a.yaml": text }, recommended: true, useConfig: true, today: "2026-12-22" };
      return (await prepareMocks(input, (await run(input, packs, "test")).apis, packs)).apis;
    };
    assert.match((await of("openapi: 3.0\ninfo: { title: A, version: '1' }\npaths: {}\n"))[0]?.problem ?? "", /three numbers/);
    assert.match((await of("openapi: 3.0.4\ninfo: [\n"))[0]?.problem ?? "", /can't be read/);
  });
});
