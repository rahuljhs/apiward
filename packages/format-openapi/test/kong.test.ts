import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { check, editFor, fingerprint, fixesFor, MemoryHost, parseWaivers } from "@apiward/engine";
import { openapiPack } from "../src/index.ts";
import { isExact, slug } from "../src/kong/names.ts";

/** apiward:kong against what decK and Kong really did (scripts/kong-cases.ts records it, CI repeats it). */

const read = (name: string) => JSON.parse(readFileSync(new URL(`./fixtures/kong/${name}.json`, import.meta.url), "utf8"));
const specs: Record<string, unknown> = read("specs");
const recorded: Record<string, string> = read("recorded");
const files: { api: object; cases: Record<string, { api?: object; file?: unknown; yaml?: string }> } = read("plugin-files");
const filesRecorded: Record<string, string> = read("plugin-files-recorded");
const names: Record<string, Record<string, string[]>> = read("names");

async function run(spec: unknown, file?: unknown) {
  const text = typeof spec === "string" ? spec : JSON.stringify(spec);
  const plugins = file === undefined ? undefined : typeof file === "string" ? file : JSON.stringify(file);
  const result = await check([{ id: "a", entry: "mem:///a.yaml", ...(plugins !== undefined ? { companions: ["mem:///kong.yaml"] } : {}) }], {
    host: new MemoryHost({ "mem:///a.yaml": text, ...(plugins !== undefined ? { "mem:///kong.yaml": plugins } : {}) }),
    packs: [openapiPack],
    optional: ["kong"],
  });
  return result.issues.filter((i) => i.ruleId.startsWith("kong/"));
}

/** Refused, but not found by these rules, with who does say it. */
const LEFT_TO_OTHERS: Record<string, string> = {
  pluginBadConfig: "deck gateway validate: each plugin has its own settings",
  pluginNoLimit: "deck gateway validate",
  svcBadType: "deck file validate",
  serverVarNoDefault: "the specification's own rules",
  secondServerNoUrl: "the specification's own rules",
};
/** Accepted by Kong, but it can't work: no address for the requests, or no tags. */
const ACCEPTED_BUT_BROKEN = new Set(["noServers", "emptyServers", "relServer", "slashServer", "tagsString", "tagStr", "tagMap"]);

describe("apiward:kong", () => {
  it("has an error for exactly what decK or Kong refuses", async () => {
    assert.deepEqual(Object.keys(recorded), Object.keys(specs));
    const wrong: string[] = [];
    for (const [name, spec] of Object.entries(specs)) {
      const found = (await run(spec)).some((i) => i.severity === "error");
      const expected = (recorded[name] !== "ok" && LEFT_TO_OTHERS[name] === undefined) || ACCEPTED_BUT_BROKEN.has(name);
      if (found !== expected) wrong.push(`${name}: ${recorded[name]}, but ${found ? "an" : "no"} error`);
    }
    assert.deepEqual(wrong, []);
  });

  it("warns about what Kong accepts and ignores", async () => {
    const warned: Record<string, string[]> = {};
    for (const [name, spec] of Object.entries(specs)) {
      const rules = (await run(spec)).filter((i) => i.severity === "warn").map((i) => i.ruleId.slice(5));
      if (rules.length > 0) warned[name] = rules;
    }
    const ignored = ["extension-ignored"];
    assert.deepEqual(warned, {
      multiProtocol: ["servers-balanced"],
      ...Object.fromEntries(Object.keys(specs).filter((n) => n.startsWith("secondServer")).map((n) => [n, ["servers-balanced"]])),
      apiKey: ["security-enforced"],
      oidc: ["security-enforced"],
      tagsOnOp: ignored,
      extTypo: ignored,
      pluginUpper: ignored,
      stripPath: ["strip-path"],
      pluginOnResponse: ignored,
      pluginInInfo: ignored,
      pluginInTag: ignored,
      pluginOnWebhook: ignored,
      kongKey: ignored,
    });
  });

  const api = (root: string, operation = "", path = "") => `openapi: 3.0.3
info: { title: A, version: "1" }
servers: [{ url: "https://a.internal" }]
components: { securitySchemes: { key: { type: apiKey, in: header, name: k }, basic: { type: http, scheme: basic } } }
${root}
paths:
  /a:
    get:
      operationId: one
      ${operation}
      responses: { "200": { description: OK, headers: { X-Kong-Request-Id: { schema: { type: string } } }, content: { application/json: { schema: { type: object, properties: { x-kong-foo: { type: string } } }, example: { x-kong-bar: 1 } } } } }
    ${path}
  /b:
    get:
      operationId: two
      responses: { "200": { description: OK } }
`;
  const messages = async (...args: Parameters<typeof api>) => (await run(api(...args))).map((i) => i.message);

  it("has an error for exactly the plugin files that decK or Kong refuses", async () => {
    assert.deepEqual(Object.keys(filesRecorded), Object.keys(files.cases));
    const wrong: string[] = [];
    for (const [name, c] of Object.entries(files.cases)) {
      const found = (await run({ ...files.api, ...c.api }, c.yaml ?? c.file)).filter((i) => i.severity === "error");
      if (found.length > 0 !== (filesRecorded[name] !== "ok")) wrong.push(`${name}: ${filesRecorded[name]}, but ${found.length} errors`);
      if (found.some((i) => i.location.uri !== "mem:///kong.yaml")) wrong.push(`${name}: reported in the description`);
    }
    assert.deepEqual(wrong, []);
  });

  it("names every circle", async () => {
    const circle = async (schemas: object) => (await run({ openapi: "3.0.3", info: { title: "A", version: "1" }, servers: [{ url: "https://a.internal" }], paths: { "/a": {} }, components: { schemas } })).filter((i) => i.ruleId === "kong/circular-schemas").map((i) => i.message);
    const ring = (n: number) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`S${i}`, { required: ["n"], properties: { n: { $ref: `#/components/schemas/S${(i + 1) % n}` } } }]));
    assert.deepEqual((await circle(ring(2))).map((m) => m.replace(/S\d/g, "S")), ["decK stops here: S needs S needs S"]);
    assert.match((await circle(ring(12)))[0] ?? "", /^decK stops here: (?:S\d+ needs ){9}… needs S\d+$/);
    const needsItself = (n: number) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`S${i}`, { required: ["n"], properties: { n: { $ref: `#/components/schemas/S${i}` } } }]));
    const thirty = await circle(needsItself(30));
    assert.equal(thirty.length, 30);
    assert.deepEqual((await circle(needsItself(31))).slice(0, 30), thirty, "the same messages, for the baseline");
  });

  it("warns when the references are too tangled to look for circles", async () => {
    const refs = (n: number, to: (i: number) => string) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`p${i}`, { $ref: `#/components/schemas/${to(i)}` }]));
    const A = Array.from({ length: 400 }).reduce<object>((o) => ({ not: o }), { properties: refs(20_000, () => "B") });
    const issues = await run({ openapi: "3.0.3", info: { title: "A", version: "1" }, servers: [{ url: "https://a.internal" }], paths: { "/a": {} }, components: { schemas: { A, B: { properties: refs(400, (i) => `A${"/not".repeat(i)}`) } } } });
    assert.deepEqual(issues.map((i) => [i.ruleId, i.severity]), [["kong/circular-schemas-unchecked", "warn"]]);
  });

  it("knows the names that decK gives to services and routes", async () => {
    const wrong: string[] = [];
    for (const [name, services] of Object.entries(names)) {
      const all = Object.entries(services);
      if (["titleEmoji", "titleSymbols", "characters"].includes(name) || "<any>" in services) continue; // decK writes it in Latin letters, or makes a name up
      // A plugin for each route with its service: a wrong name, or a route of another service, is an error
      const plugins = all.flatMap(([service, routes]) => [{ name: "cors", service }, ...routes.map((route) => ({ name: "cors", service, route }))]);
      const issues = (await run(specs[name], { plugins })).filter((i) => i.ruleId === "kong/plugin-scope");
      if (issues.length > 0) wrong.push(`${name}: ${issues[0]?.message}`);
      const others = (await run(specs[name], { plugins: [{ name: "cors", service: "no-such" }] })).filter((i) => i.ruleId === "kong/plugin-scope");
      if (others.length !== 1) wrong.push(`${name}: the names aren't checked`);
    }
    assert.deepEqual(wrong, []);
  });

  it("knows on which level a login is checked", async () => {
    assert.deepEqual(await messages(""), []);
    assert.deepEqual(await messages("security: [{ key: [] }]"), ['No Kong plugin checks "key", so Kong lets everyone use 2 operations']);
    assert.deepEqual(await messages("security: [{ key: [] }]\nx-kong-plugin-key-auth: {}"), []);
    assert.deepEqual(await messages("security: [{ key: [] }]\nx-kong-plugin-acme-jwt: {}"), [], "a plugin of one's own");
    assert.deepEqual(await messages("security: [{ key: [] }]", "x-kong-plugin-key-auth: {}"), ['No Kong plugin checks "key", so Kong lets everyone use GET /b']);
    assert.deepEqual(await messages("security: [{ key: [] }]", "", "x-kong-plugin-key-auth: {}"), ['No Kong plugin checks "key", so Kong lets everyone use GET /b']);
    assert.deepEqual(await messages("security: [{ key: [] }]\nx-kong-plugin-key-auth: {}", "x-kong-plugin-key-auth: { enabled: false }"), [], "Kong then uses the one of the service");
    const op = "servers: [{ url: 'https://b.internal' }]\n      x-kong-plugin-key-auth: { enabled: false }";
    assert.deepEqual(await messages("security: [{ key: [] }]\nx-kong-plugin-key-auth: {}", op), ['No Kong plugin checks "key", so Kong lets everyone use GET /a'], "with a service of its own, both are for the route");
    assert.deepEqual(await messages("", "security: [{ key: [] }, { basic: [] }]"), ['No Kong plugin checks "key" or "basic", so Kong lets everyone use GET /a']);
    assert.deepEqual(await messages("security: [{ key: [] }, {}]"), [], "optional");
    for (const off of ["enabled: no", "consumer_group: gold"]) assert.equal((await messages(`security: [{ key: [] }]\nx-kong-plugin-key-auth: { ${off} }`)).length, 1, off);
    assert.deepEqual(await messages("security: [{ key: [] }]\nx-kong-plugin-key-auth: {}", "security: []"), ["Kong asks for a login here (key-auth), but the description doesn't say so for GET /a"]);
  });

  it("finds logins in a plugin file", async () => {
    const secured = api("security: [{ key: [] }]");
    const found = async (plugins: string, spec = secured) => (await run(spec, `_format_version: "3.0"\nplugins:\n${plugins}`)).map((i) => i.message);
    const open = (which: string) => [`No Kong plugin checks "key", so Kong lets everyone use ${which}`];
    assert.deepEqual(await found("  - name: key-auth\n"), []);
    assert.deepEqual(await found("  - { name: key-auth, service: a }\n"), []);
    assert.deepEqual(await found("  - { name: key-auth, route: a_one }\n"), open("GET /b"));
    assert.deepEqual(await found("  - { name: key-auth, service: a, route: a_two }\n"), open("GET /a"));
    assert.deepEqual(await found("  - { name: key-auth, enabled: false }\n"), open("2 operations"));
    assert.deepEqual(await found("  - { name: key-auth, consumer_group: gold }\n"), open("2 operations"), "only for some");
    const header = "security: [{ key: [] }]\n      parameters: [{ name: X-V, in: header, required: true, schema: { type: string, enum: [a, b] } }]";
    const routes = (...of: string[]) => of.map((route) => `  - { name: key-auth, route: ${route} }\n`).join("");
    assert.deepEqual(await found(routes("a_one"), api("", header)), open("GET /a"), "decK makes a route for each value of the header");
    assert.deepEqual(await found(routes("a_one", "a_one_0", "a_one_1"), api("", header)), []);
    assert.deepEqual(await found("  - name: rate-limiting\n    config: { minute: 5 }\n"), open("2 operations"));
    assert.deepEqual(await found("  - name: key-auth\n", api("security: [{ key: [] }]", "x-kong-plugin-key-auth: { enabled: false }")), [], "the one for everything still counts");
    const [issue, ...more] = await run(api("", "security: [{ key: [] }]"), "plugins:\n  - name: cors\n  - name: key-auth\n");
    assert.deepEqual([issue?.message, issue?.location.uri, issue?.location.range.start.line, more], ["Kong asks for a login here (key-auth), but the description doesn't say so for GET /b", "mem:///kong.yaml", 3, []]);
  });

  it("says what is wrong in a plugin file, and where", async () => {
    const found = async (file: string, spec = api("")) => (await run(spec, file)).map((i) => `${i.location.range.start.line} ${i.ruleId.slice(5)}: ${i.message}`);
    assert.deepEqual(await found("plugins:\n  - name: rate-limitng\n    minute: 5\n    service: b\n  - name: cors\n    route: a_on\n"), [
      '2 plugin-name: Kong has no plugin "rate-limitng"; did you mean "rate-limiting"?',
      '3 settings: The plugin rate-limitng has no field "minute", and Kong refuses it; a plugin\'s own settings go inside `config`',
      '4 plugin-scope: This API has no service "b" in Kong; it is called "a", from `info.title`',
      '6 plugin-scope: This API has no route "a_on" in Kong; did you mean "a_one"? decK makes that name from `info.title` and the `operationId`',
    ]);
    assert.deepEqual(await found("plugin:\n  - name: cors\n"), ['2 plugin-file: decK doesn\'t know "plugin", and refuses the file; did you mean "plugins"?']);
    assert.match((await found("apiVersion: configuration.konghq.com/v1\nkind: KongPlugin\nplugin: cors\n"))[0] ?? "", /^2 plugin-file: This is a manifest for Kubernetes/);
    assert.deepEqual(await found("services:\n  - { name: other, host: b.internal }\n"), ["2 plugin-file-unchecked: `services` in this file isn't checked, only `plugins`"]);
  });

  it("says what decK makes the names from", async () => {
    const spec = (top: string, item: string, operation: string) => `openapi: 3.0.3\ninfo: { title: Orders, version: "1" }\n${top}\nservers: [{ url: "https://a.internal" }]\npaths:\n  /items:\n    ${item}\n    get: { ${operation} responses: { "200": { description: OK } } }\n`;
    const found = async (plugin: string, ...of: [string, string, string]) => (await run(spec(...of), `plugins:\n  - { name: cors, ${plugin} }\n`)).map((i) => i.message);
    const own = 'servers: [{ url: "https://b.internal" }]';
    assert.deepEqual(await found("service: shops", "x-kong-name: Shop", "", ""), ['This API has no service "shops" in Kong; did you mean "shop"? decK makes that name from the API\'s `x-kong-name`']);
    assert.deepEqual(await found("service: orders_item", "", own, ""), ['This API has no service "orders_item" in Kong; did you mean "orders_items"? decK makes that name from `info.title` and the path']);
    assert.deepEqual(await found("service: orders_thing", "", `${own}\n    x-kong-name: things`, ""), ['This API has no service "orders_thing" in Kong; did you mean "orders_things"? decK makes that name from `info.title` and the path\'s `x-kong-name`']);
    assert.deepEqual(await found("service: billing", "", own, ""), ['This API has no service "billing" in Kong; decK makes the names from the description, such as "orders" from `info.title`']);
    assert.deepEqual(await found("route: orders_items_gett", "", "", ""), ['This API has no route "orders_items_gett" in Kong; did you mean "orders_items_get"? decK makes that name from `info.title`, the path and the method']);
    assert.deepEqual(await found("route: orders_items_al", "", "", "x-kong-name: all,"), ['This API has no route "orders_items_al" in Kong; did you mean "orders_items_all"? decK makes that name from `info.title`, the path and the operation\'s `x-kong-name`']);
    assert.deepEqual(await found("route: billing", "", "", "operationId: list,"), ['This API has no route "billing" in Kong; decK makes the names from the description, such as "orders_list" from `info.title` and the `operationId`']);
    assert.deepEqual(await found("route: orders_list, service: orders", "", own, "operationId: list,"), ['The route "orders_list" belongs to the service "orders_items", so this plugin never runs. decK makes the service\'s name from `info.title` and the path']);
    assert.deepEqual(await found("service: orders", "x-kong-plugin-cors: {}", "", ""), ['The description has `x-kong-plugin-cors` for the service "orders" already, and decK refuses a second one. decK makes the service\'s name from `info.title`']);
    assert.deepEqual(await found("service: 6", "x-kong-name: 5", "", ""), ["`service` must be a name, such as `service: my-service`"]);
    assert.deepEqual(await found("service: shop", "x-kong-name: 5", "", ""), ['This API has no service "shop" in Kong; it is called "5", from the API\'s `x-kong-name`']);
    assert.deepEqual(await found("service: orders_lis", "", "", `operationId: list, ${own},`), ['This API has no service "orders_lis" in Kong; did you mean "orders_list"? decK makes that name from `info.title` and the `operationId`']);
    const untitled = await run(spec("", "", "").replace("title: Orders, ", ""), "plugins:\n  - { name: cors, service: b }\n");
    assert.deepEqual(untitled.filter((i) => i.ruleId === "kong/plugin-file-unchecked").map((i) => i.message), ['Apiward can\'t tell which service "b" is, so it isn\'t checked: decK makes the names up when there is no title or `x-kong-name`']);
    const twins = (first: string, second: string) => `openapi: 3.0.3\ninfo: { title: A, version: "1" }\nservers: [{ url: "https://a.internal" }]\npaths:\n  /a-b:\n    get: { ${first} responses: { "200": { description: OK } } }\n  /a/b:\n    get: { ${second} responses: { "200": { description: OK } } }\n`;
    const same = async (first: string, second: string) => (await run(twins(first, second))).filter((i) => i.ruleId === "kong/route-names-unique").map((i) => i.message);
    assert.deepEqual(await same("", ""), ['GET /a-b and GET /a/b get the same route name in Kong ("…_a-b_get"), which refuses that. decK makes it from the path and the method']);
    assert.deepEqual(await same("x-kong-name: get,", ""), ['GET /a-b and GET /a/b get the same route name in Kong ("…_a-b_get"), which refuses that. decK makes it from the path and the operation\'s `x-kong-name`, and from the path and the method']);
    const listed = (await run(spec("", "", ""), "services:\n  - { name: orders, host: b.internal }\n")).map((i) => i.message);
    assert.ok(listed.includes('decK already makes the service "orders" from the description, and refuses it twice; move its plugins to `plugins`, with `service: orders`. decK makes that name from `info.title`'), listed.join("\n"));
  });

  it("keeps a problem in the baseline when only the example of a name changes", async () => {
    const print = async (first: string) => (await run(`openapi: 3.0.3\ninfo: { title: A, version: "1" }\nservers: [{ url: "https://a.internal" }]\npaths:\n${first}  /b:\n    get: { operationId: list, responses: { "200": { description: OK } } }\n`, "plugins:\n  - { name: cors, route: billing }\n")).filter((i) => i.ruleId === "kong/plugin-scope");
    const [before] = await print("");
    const [after] = await print('  /a:\n    get: { operationId: health, responses: { "200": { description: OK } } }\n');
    assert.match(before?.message ?? "", /such as "a_list"/);
    assert.match(after?.message ?? "", /such as "a_health"/);
    assert.equal(before?.fingerprint, after?.fingerprint);
    // As in 0.30.1, so that nothing accepted then comes back
    assert.equal(before?.fingerprint, fingerprint(["kong/plugin-scope", before?.api ?? "", before?.location.uri ?? "", before?.location.pointer ?? "", 'This API has no route "billing" in Kong']));
  });

  it("says what it can't compare, and doesn't count it as a login", async () => {
    const found = async (file: string, spec: string) => (await run(spec, file)).map((i) => `${i.ruleId.slice(5)}: ${i.message}`);
    const secured = api("security: [{ key: [] }]");
    const latin = (what: string) => `decK writes some characters in the names of this API as other letters, or they are too long to compare. This is about ${what}`;
    assert.deepEqual(await found("plugins:\n  - { name: key-auth, service: zhu-wen }\n", secured.replace("title: A", "title: 注文")), [
      'security-enforced: No Kong plugin checks "key", so Kong lets everyone use 2 operations',
      `plugin-file-unchecked: Apiward can't tell which service "zhu-wen" is, so it isn't checked, and this login doesn't count as one: ${latin("`info.title`")}`,
    ]);
    const one = secured.replace("operationId: two", "operationId: 注文");
    assert.deepEqual(await found("plugins:\n  - { name: cors, service: b }\n  - { name: cors, route: a_zhu-wen }\n  - { name: cors, route: a_one }\n", one), [
      'security-enforced: No Kong plugin checks "key", so Kong lets everyone use 2 operations',
      'plugin-scope: This API has no service "b" in Kong; it is called "a", from `info.title`',
      `plugin-file-unchecked: Apiward can't tell which route "a_zhu-wen" is, so it isn't checked: ${latin("a path or an operation")}`,
    ]);
    assert.deepEqual(await found('plugins:\n  - name: key-auth\n    enabled: ${{ env "DECK_ON" | toBool }}\n', secured), [
      'security-enforced: No Kong plugin checks "key", so Kong lets everyone use 2 operations',
      "plugin-file-unchecked: decK fills in `enabled` later, so it isn't checked, and this login doesn't count as one",
    ]);
    const symbol = await found("plugins:\n  - { name: key-auth, service: orders }\n", secured.replace("title: A", "title: Orders™"));
    assert.deepEqual(symbol.map((m) => m.split(":")[0]), ["security-enforced", "plugin-file-unchecked"]);
    const path = 'openapi: 3.0.3\ninfo: { title: A, version: "1" }\nservers: [{ url: "https://a.internal" }]\npaths:\n  /注文:\n    servers: [{ url: "https://b.internal" }]\n    get: { operationId: one, servers: [{ url: "https://c.internal" }], responses: { "200": { description: OK } } }\n';
    assert.deepEqual((await found("plugins:\n  - { name: cors, service: a_zhu-wen }\n", path)).filter((m) => m.startsWith("plugin-")).map((m) => m.split(":")[0]), ["plugin-file-unchecked"]);
    assert.deepEqual(await found("plugins:\n  - &k { name: cors }\n  - <<: *k\n    name: key-auth\n", secured), [
      'security-enforced: No Kong plugin checks "key", so Kong lets everyone use 2 operations',
      "plugin-file-unchecked: This plugin takes fields from another one with `<<`, so it isn't checked, and a login doesn't count as one",
    ]);
    assert.deepEqual(await found("consumers: [{ username: u }]\nconsumer_groups: [{ name: g, plugins: [{ name: corss }] }]\n_plugin_configs: { k: {} }\n", api("")), [
      "plugin-file-unchecked: The plugins in `consumer_groups` aren't checked, only those in `plugins`",
      "plugin-file-unchecked: `_plugin_configs` in this file isn't checked, only `plugins`",
    ]);
    assert.equal((await found("plugins:\n  - { name: key-auth, enabled: off }\n", secured)).length, 1);
    assert.deepEqual(await found("plugins:\n  - { name: key-auth, enabled: yes }\n", secured), []);
  });

  it("only waives a problem in a plugin file by the name of the file", async () => {
    const text = `x-apiward-waive: [{ rule: kong/plugin-name, reason: our own }]\n${api("x-kong-plugin-corss: {}")}`;
    const host = new MemoryHost({ "mem:///p/a.yaml": text, "mem:///p/one.yaml": "plugins: [{ name: corss }]\n", "mem:///p/two.yaml": "plugins: [{ name: corss, service: a }]\n" });
    const open = async (waivers: string) => {
      const r = await check([{ id: "a", entry: "mem:///p/a.yaml", companions: ["mem:///p/one.yaml", "mem:///p/two.yaml"] }], { host, packs: [openapiPack], optional: ["kong"], root: "mem:///p/", waivers: parseWaivers(waivers, "mem:///p/.apiward/waivers.yaml").waivers });
      return r.issues.filter((i) => i.ruleId === "kong/plugin-name" && i.suppressed === undefined).map((i) => i.location.uri.slice(9));
    };
    assert.deepEqual(await open("[]"), ["one.yaml", "two.yaml"]);
    assert.deepEqual(await open('- { rule: kong/plugin-name, pointer: "", reason: R }\n'), ["one.yaml", "two.yaml"]);
    assert.deepEqual(await open('- { rule: kong/plugin-name, pointer: "", file: one.yaml, reason: R }\n'), ["two.yaml"]);
  });

  it("stops at a file that can't be read, and never passes it over", async () => {
    const host = new MemoryHost({ "mem:///a.yaml": api("security: [{ key: [] }]"), "mem:///broken.yaml": "plugins: [\n" });
    const checked = async (file: string) => (await check([{ id: "a", entry: "mem:///a.yaml", companions: [file] }], { host, packs: [openapiPack], optional: ["kong"] })).apis[0];
    const broken = await checked("mem:///broken.yaml");
    assert.ok(broken?.issues.length === 1 && broken.issues[0]?.ruleId === "yaml/syntax" && broken.issues[0].location.uri === "mem:///broken.yaml");
    assert.deepEqual((await checked("mem:///gone.yaml"))?.toolErrors, ["file not found: mem:///gone.yaml"]);
  });

  it("corrects misspelled names", async () => {
    let text = api("x-kong-rate-limiting: { config: { minute: 5 } }\nx-kong-service-default: { retries: 3 }", "x-kong-plugin-corss: {}");
    for (let round = 0; round < 3; round++) {
      const result = await check([{ id: "a", entry: "mem:///a.yaml" }], { host: new MemoryHost({ "mem:///a.yaml": text }), packs: [openapiPack], optional: ["kong"] });
      const fix = result.issues.filter((i) => i.ruleId.startsWith("kong/")).flatMap(fixesFor)[0];
      assert.ok(fix !== undefined, "there is another fix");
      const edit = editFor(fix.doc, fix.change);
      assert.ok(edit !== undefined);
      text = text.slice(0, edit.start) + edit.text + text.slice(edit.end);
    }
    assert.deepEqual(await run(text), []);
    assert.match(text, /^x-kong-plugin-rate-limiting: \{ config/m);
    assert.match(text, /^x-kong-service-defaults: /m);
    assert.match(text, /x-kong-plugin-cors: \{\}/);
  });

  it("names things as decK does", () => {
    assert.deepEqual(["List Orders!", "/a/{order_id}/", "größe", "A__B--c_", "v1.list", "/"].map((s) => slug(s)), ["list-orders", "a-order-id", "grosse", "a-b-c", "v1-list", ""]);
    const wrong: string[] = [];
    let exact = 0;
    for (const route of names["characters"]?.["orders"] ?? []) {
      const [, code = "", rest] = /^orders_([0-9a-f]+)-(.*)$/s.exec(route) ?? [];
      const id = `x${String.fromCodePoint(Number.parseInt(code, 16))}y`;
      if (!isExact(id)) continue;
      exact++;
      if (slug(id) !== rest) wrong.push(`${id}: ${rest}`);
    }
    assert.deepEqual(wrong, []);
    assert.ok(exact > 400, `${exact} characters`);
    assert.ok(["Größe – v2", "Crème brûlée"].every(isExact) && !["Orders™", "5 €", "注文", "ı"].some(isExact));
    assert.notEqual(slug("注文"), slug("書籍"), "what can't be compared isn't called the same");
  });

  it("stays out of the way unless it is asked for", async () => {
    const result = await check([{ id: "a", entry: "mem:///a.yaml" }], { host: new MemoryHost({ "mem:///a.yaml": api("security: [{ key: [] }]") }), packs: [openapiPack], recommended: true });
    assert.ok(!result.issues.some((i) => i.ruleId.startsWith("kong/")));
  });
});
