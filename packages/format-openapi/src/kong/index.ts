import { at as nodeAt, closest, decodePointer, get, getEntry, isArray, isClearTypo, isObject, isString, type Fix, type Node, type Rule, type RuleContext } from "@apiward/engine";
import type { Family } from "../types.ts";
import { child, entries, follow, label, nearest, loginOf, plural, routeName, routeSource, rule, say, scopes, text, type Api, type Operation, type Place } from "./api.ts";
import { endlessCircles, type Circles } from "./circular.ts";
import { DEFAULTS, FILE_PLUGIN_FIELDS, PLUGIN_FIELDS, PLUGINS, slug } from "./names.ts";
import { deployed, fileLogins, fileRules, isFilledIn } from "./plugin-file.ts";

/**
 * `apiward:kong`: what `deck file openapi2kong` and Kong refuse ("error"), and what they accept but
 * that does something else than the description says ("warn"). Every rule is proven with the real
 * tools: see test/fixtures/kong and scripts/kong-cases.ts.
 */

const swagger2 = rule(
  "openapi-3",
  "compliance",
  "error",
  "decK converts OpenAPI 3 only, and stops at a Swagger 2.0 description.",
  "Convert it once with `apiward upgrade --to 3.0`, or as a step before decK.",
  ({ ctx, root }) => {
    const version = child(root, "swagger");
    if (version !== undefined) say(ctx, version, "Kong can't import Swagger 2.0; `apiward upgrade --to 3.0` converts it");
  },
);

const circles = new WeakMap<Node, Circles>();
function circlesOf(root: Node): Circles {
  let found = circles.get(root);
  if (found === undefined) circles.set(root, (found = endlessCircles(root)));
  return found;
}

const pathsRequired = rule(
  "paths-required",
  "compliance",
  "error",
  "Since OpenAPI 3.1 `paths` may be left out, such as for webhooks only, but decK stops without it.",
  "Add `paths`, or leave this API out of Kong.",
  ({ ctx, root }) => {
    if (child(root, "paths") === undefined) say(ctx, child(root, "info") ?? root, "There are no `paths`, so there is nothing that Kong can import", "info");
  },
);

/** Names that are up to the author, so a "$ref" among them isn't a reference. */
const NAMED = new Set(["properties", "patternProperties", "dependentSchemas", "$defs", "definitions", "schemas"]);

const bundled = rule(
  "one-file",
  "compliance",
  "error",
  "decK reads one file, and stops at a reference to another one. It looks at every `$ref`, also in extensions and examples, where the specification gives it no meaning.",
  "Bundle the files into one before decK, such as with `npx @redocly/cli bundle`. Remove a `$ref` in an extension or example, or write the content there.",
  ({ ctx, root }) => {
    const seen = new Set<string>();
    const scan = (p: Place, inData: boolean, parent: string) => {
      if (isArray(p.node)) return parent === "example" ? undefined : p.node.items.forEach((node, i) => scan({ doc: p.doc, pointer: [...p.pointer, i], node }, inData, ""));
      if (!isObject(p.node)) return;
      for (const e of p.node.entries) {
        const at = { doc: p.doc, pointer: [...p.pointer, e.key], node: e.value };
        if (NAMED.has(parent) && !inData) scan(at, false, "");
        else if (e.key === "$ref" && isString(e.value)) judge(at, e.value.value, inData);
        else if (parent !== "example" && (e.key !== "value" || parent !== "example name")) scan(at, inData || e.key.startsWith("x-") || DATA.has(e.key), parent === "examples" ? "example name" : e.key);
      }
    };
    const judge = (at: Place, ref: string, inData: boolean) => {
      const [file = "", pointer] = ref.split("#") as [string, string?];
      if (file !== "") {
        if (!seen.has(file)) say(ctx, at, inData ? `decK follows this reference to ${file} too, and can't read it` : `decK can't follow the reference to ${file}; bundle the files into one first`);
        seen.add(file);
      } else if (inData && pointer?.startsWith("/") && nodeAt(root.node, decodePointer(pointer) ?? []) === undefined) {
        say(ctx, at, `decK follows this reference too, and there is nothing at ${ref}`);
      }
    };
    scan(root, false, "");
  },
);

const circular = rule(
  "circular-schemas",
  "compliance",
  "error",
  "decK stops when schemas need each other in a circle. An array counts as well, although it could be empty.",
  "Take one of the properties in the circle out of `required`, at least in the copy for Kong.",
  ({ ctx, root }) => {
    for (const { refs, partly } of circlesOf(root.node).circles) {
      const path = decodePointer((refs[0] as string).slice(1)) ?? [];
      const node = nodeAt(root.node, path);
      const all = refs.map((r) => decodePointer(r.slice(1))?.at(-1) ?? r);
      const names = all.length > 10 ? [...all.slice(0, 9), "…"] : all;
      const what = partly ? `${names[0]} is in a circle of schemas that need each other` : all.length === 1 ? `${names[0]} needs itself` : `${names.join(" needs ")} needs ${names[0]}`;
      if (node !== undefined) say(ctx, { doc: root.doc, pointer: path, node }, `decK stops here: ${what}`, String(path.at(-1)));
    }
  },
);

const circularUnchecked = rule(
  "circular-schemas-unchecked",
  "governance",
  "warn",
  "decK refuses schemas that need each other in a circle, and Apiward couldn't look at all of them: the references lead to parts of each other in too many ways.",
  "Convert the description with `deck file openapi2kong`, which says whether there is a circle. If there is none, waive this.",
  ({ ctx, root }) => {
    if (circlesOf(root.node).tangled) say(ctx, root, "The references in this description are too tangled to look for every circle of schemas", "components");
  },
);

const PROTOCOLS = new Set(["http:", "https:"]);

/** As decK (Go) reads an address, and Kong a host. */
function readable(address: string): boolean {
  const authority = (/^[^:]+:\/\/([^/?#]*)/.exec(address)?.[1] ?? "").replace(/^.*@/, "");
  const [, host = "", port = ""] = /^(\[[\da-f:.]+\]|[^:]*)(?::(.*))?$/i.exec(authority) ?? [];
  return (/^\[[\da-f:.]+\]$/i.test(host) || /^[\w.~!$&'()*+,;=-]+$/.test(host)) && /^\d*$/.test(port) && Number(port) <= 65535;
}

/** Whether decK can read the address of a server. The first one is also where Kong sends the requests. */
function judge(ctx: RuleContext, at: Place, first: boolean): void {
  const url = child(at, "url");
  const written = text(url?.node);
  if (url === undefined || written === undefined) return;
  const variables = get(at.node, "variables");
  const missing = [...written.matchAll(/\{([^{}]+)\}/g)].map((m) => m[1] as string).find((name) => get(variables, name) === undefined);
  if (missing !== undefined) return say(ctx, url, `The server has no variable "${missing}", so decK can't read its address`);
  const address = written.replace(/\{([^{}]+)\}/g, (_, name: string) => text(get(get(variables, name), "default")) ?? "x");
  if (address.startsWith("/")) return first ? say(ctx, url, `"${written}" has no host, so Kong sends the requests to localhost`) : undefined;
  const scheme = /^([a-z][a-z0-9+.-]*:)\/\/[^/]/i.exec(address)?.[1]?.toLowerCase();
  if (scheme === undefined) say(ctx, url, `"${written}" isn't an address that decK can read; start it with https://`);
  else if (first && !PROTOCOLS.has(scheme)) say(ctx, url, `Kong can't send requests to a ${scheme}// address that has paths; use http:// or https://`);
  else if (!readable(address)) say(ctx, url, `decK can't read the host or port in "${address}"`);
}

const server = rule(
  "server",
  "design",
  "error",
  "The first server is where Kong sends the requests. Without an address with a host, it sends them to `localhost`, which is Kong itself.",
  "Name the backend's address in `servers`, or its `host` in `x-kong-service-defaults`.",
  (api) => {
    const seen = new Set<Node>();
    for (const o of api.operations) {
      const defaults = nearest(api, o, "x-kong-service-defaults");
      const d = defaults === undefined ? undefined : follow(api.ctx, defaults).node;
      if (get(d, "host") !== undefined || get(d, "url") !== undefined) continue;
      const upstream = nearest(api, o, "x-kong-upstream-defaults");
      if (upstream !== undefined && get(follow(api.ctx, upstream).node, "targets") !== undefined) continue;
      const servers = nearest(api, o, "servers");
      const first = servers === undefined ? undefined : child(servers, 0);
      const at = first ?? api.root;
      if (seen.has(at.node)) continue;
      seen.add(at.node);
      if (first === undefined) {
        const place = child(api.root, "info") ?? api.root;
        say(api.ctx, place, `There is no server for ${label(o)}, so Kong sends its requests to localhost`, "info");
        continue;
      }
      judge(api.ctx, first, true);
      // decK puts the others into the load balancer, so it reads them as well
      for (let n = 1; ; n++) {
        const other = child(servers as Place, n);
        if (other === undefined) break;
        judge(api.ctx, other, false);
      }
    }
  },
);

const oneServer = rule(
  "servers-balanced",
  "design",
  "warn",
  "Kong makes a load balancer of all the servers in a list. If one of them is for testing, it gets a part of the real requests.",
  "Keep only the server that this Kong should send requests to. Several are fine if each of them is a copy of the same backend.",
  (api) => {
    const seen = new Set<Node>();
    for (const o of api.operations) {
      const servers = nearest(api, o, "servers");
      if (servers === undefined || seen.has(servers.node) || !isArray(servers.node)) continue;
      seen.add(servers.node);
      const second = child(servers, 1);
      if (second === undefined) continue;
      say(api.ctx, child(second, "url") ?? second, `Kong spreads the requests over all ${servers.node.items.length} servers, with the path and protocol of the first; keep one, unless they are copies`);
    }
  },
);

const security = rule(
  "security-enforced",
  "security",
  "warn",
  "Kong ignores `security`. An operation that asks for an API key in the description is open to everyone in Kong, unless a plugin checks it.",
  "Add the plugin that checks it, such as `x-kong-plugin-key-auth` or `x-kong-plugin-openid-connect`, or name the decK file that has it under `kong` in the config. If the backend checks it itself, turn the rule off or waive it.",
  (api) => {
    const inFiles = fileLogins(api);
    const open = new Map<Node, { at: Place; schemes: string[]; operations: Operation[] }>();
    const closed = new Map<Node, { at: Place; name: string; operations: Operation[] }>();
    for (const o of api.operations) {
      const at = child(o, "security") ?? child(api.root, "security");
      const login = loginOf(api, o) ?? inFiles(o);
      const options = isArray(at?.node) ? at.node.items.map((n) => entries(n).map((e) => e.key)) : [];
      const needed = options.length > 0 && options.every((names) => names.length > 0);
      if (needed && login === undefined) {
        if (options.length === 1 && options[0]?.length === 1 && generated(api, options[0][0] as string)) continue;
        const place = at as Place;
        const group = open.get(place.node) ?? { at: place, schemes: [...new Set(options.flat())], operations: [] };
        group.operations.push(o);
        open.set(place.node, group);
      } else if (options.length === 0 && login !== undefined) {
        const group = closed.get(login[1].node) ?? { at: login[1], name: login[0], operations: [] };
        group.operations.push(o);
        closed.set(login[1].node, group);
      }
    }
    const which = (list: readonly Operation[]) => (list.length === 1 ? label(list[0] as Operation) : plural(list.length, "operation"));
    for (const g of open.values()) say(api.ctx, g.at, `No Kong plugin checks ${g.schemes.map((s) => `"${s}"`).join(" or ")}, so Kong lets everyone use ${which(g.operations)}`);
    for (const g of closed.values()) say(api.ctx, g.at, `Kong asks for a login here (${g.name}), but the description doesn't say so for ${which(g.operations)}`);
  },
);

/** `deck file openapi2kong --generate-security` makes a plugin of this one. */
function generated(api: Api, name: string): boolean {
  const scheme = child(api.root, "components", "securitySchemes", name);
  const node = scheme === undefined ? undefined : follow(api.ctx, scheme).node;
  return text(get(node, "type")) === "openIdConnect" && get(node, "x-kong-security-openid-connect") !== undefined;
}

const EXTENSIONS = ["x-kong-name", "x-kong-tags", ...Object.keys(DEFAULTS)];
const WHERE = "Kong reads it only in the document itself, in a path and in an operation";
/** Where the names are up to the author, such as a header "X-Kong-Request-Id". */
const FREE_NAMES = new Set(["headers", "properties", "patternProperties", "dependentRequired", "dependentSchemas", "$defs", "definitions", "variables", "scopes", "mapping", "encoding", "links", "callbacks", "webhooks", "schemas", "responses", "parameters", "examples", "requestBodies", "securitySchemes", "pathItems", "mediaTypes"]);
const DATA = new Set(["example", "examples", "default", "enum", "const", "value"]);

const extensions = rule(
  "extension-ignored",
  "design",
  "warn",
  "Kong ignores an extension with a misspelled name, or in a place where it doesn't look, without a message: the rate limit or login that it should add is just missing.",
  "Correct the name, or move it to the document itself, a path or an operation.",
  (api) => {
    const { ctx, root } = api;
    const read = new Set(scopes(api).map((p) => p.node));
    const scan = (p: Place, parent: string) => {
      if (isArray(p.node)) return p.node.items.forEach((node, i) => scan({ doc: p.doc, pointer: [...p.pointer, i], node }, ""));
      if (!isObject(p.node)) return;
      for (const e of p.node.entries) {
        const at = { doc: p.doc, pointer: [...p.pointer, e.key], node: e.value };
        const lower = e.key.toLowerCase();
        if (FREE_NAMES.has(parent)) scan(at, "");
        else if (/^x-kong($|[-_])/.test(lower)) judge(at, e.key, lower, p);
        else if (!lower.startsWith("x-") && !DATA.has(e.key)) scan(at, e.key);
      }
    };
    const judge = (at: Place, key: string, lower: string, p: Place) => {
      const place = p.pointer.join("/");
      if (key === "x-kong") {
        if (place !== "components") say(ctx, at, "`x-kong` has the parts that others refer to, and Kong looks for it only in `components`", key);
        return;
      }
      if (key === "x-kong-security-openid-connect" && p.pointer[1] === "securitySchemes") return;
      const name = known(lower);
      if (name === undefined) return say(ctx, at, `Kong doesn't know \`${key}\` and ignores it; a plugin is added with \`x-kong-plugin-<name>\``, key);
      if (name !== key) {
        const fixes = (): Fix[] => [{ title: `Rename to "${name}"`, doc: at.doc, change: { rename: name, at: at.pointer }, safe: true }];
        return say(ctx, at, `Kong doesn't know \`${key}\` and ignores it; did you mean \`${name}\`?`, key, get(p.node, name) === undefined ? fixes : undefined);
      }
      if (key === "x-kong-tags" && place !== "") return say(ctx, at, "Kong reads `x-kong-tags` only in the document itself, and ignores it here", key);
      if (!read.has(p.node)) say(ctx, at, `\`${key}\` is ignored here: ${WHERE}`, key);
    };
    scan(root, "");
  },
);

/** The extension that is meant, or the same one if it is right. */
function known(key: string): string | undefined {
  if (EXTENSIONS.includes(key) || /^x-kong-plugin-./.test(key)) return key;
  const rest = key.replace(/^x-kong[-_]/, "").replaceAll("_", "-");
  if (PLUGINS.has(rest)) return `x-kong-plugin-${rest}`;
  const plugin = /^x[-_]kong[-_]([a-z]+)[-_](.+)$/.exec(key);
  if (plugin !== null && (plugin[1] === "plugins" || isClearTypo(plugin[1] as string, "plugin") || plugin[1] === "plugin")) return `x-kong-plugin-${(plugin[2] as string).replaceAll("_", "-")}`;
  const [near = "", ...more] = closest(`x-kong-${rest}`, EXTENSIONS);
  return more.length === 0 && (near === `x-kong-${rest}` || isClearTypo(`x-kong-${rest}`, near)) ? near : undefined;
}

function unknownFields(ctx: RuleContext, target: Place, fields: ReadonlySet<string>, what: string, plugin: boolean): void {
  for (const f of entries(target.node)) {
    if (fields.has(f.key) || f.key === "$ref") continue;
    const field = { doc: target.doc, pointer: [...target.pointer, f.key], node: f.value };
    const [near = ""] = closest(f.key, fields);
    const typo = isClearTypo(f.key, near, fields);
    const hint = typo ? `; did you mean "${near}"?` : plugin ? "; a plugin's own settings go inside `config`" : "";
    const fixes = (): Fix[] => [{ title: `Rename to "${near}"`, doc: field.doc, change: { rename: near, at: field.pointer }, safe: true }];
    say(ctx, field, `${what} has no field "${f.key}", and Kong refuses it${hint}`, f.key, typo && get(target.node, near) === undefined ? fixes : undefined);
  }
}

const settings = rule(
  "settings",
  "design",
  "error",
  "Kong refuses the whole configuration when a plugin, or the defaults of a service, route or upstream, has a field that it doesn't know.",
  "Correct the field. A plugin's own settings go inside `config`. What is in `config` is checked by `deck gateway validate`, which asks your Kong.",
  (api) => {
    const { ctx } = api;
    for (const p of scopes(api)) {
      for (const e of entries(p.node)) {
        const plugin = e.key.startsWith("x-kong-plugin-") ? e.key.slice(14) : undefined;
        const fields = plugin !== undefined ? PLUGIN_FIELDS : Object.hasOwn(DEFAULTS, e.key) ? DEFAULTS[e.key] : undefined;
        if (fields === undefined) continue;
        const at = { doc: p.doc, pointer: [...p.pointer, e.key], node: e.value };
        if (!isObject(at.node)) {
          say(ctx, at, `\`${e.key}\` must be an object`, e.key);
          continue;
        }
        const ref = child(at, "$ref");
        if (ref !== undefined && !text(ref.node)?.startsWith("#/components/x-kong/")) {
          say(ctx, ref, "Kong follows references only to `#/components/x-kong/…`");
          continue;
        }
        const target = follow(ctx, at);
        if (get(target.node, "$ref") !== undefined) {
          say(ctx, ref ?? at, `There is nothing at ${text(get(target.node, "$ref")) ?? "this reference"}`);
          continue;
        }
        unknownFields(ctx, target, fields, `\`${e.key}\``, plugin !== undefined);
      }
    }
    for (const p of deployed(api)?.plugins ?? []) unknownFields(ctx, p, FILE_PLUGIN_FIELDS, `The plugin ${p.name}`, true);
  },
);

/** Kong's plugin that a misspelled name stands for. */
function meantPlugin(name: string): string | undefined {
  if (PLUGINS.has(name)) return undefined;
  const plain = name.replaceAll("_", "-");
  const [near = "", ...more] = PLUGINS.has(plain) ? [plain] : closest(name, PLUGINS);
  return more.length === 0 && (near === plain || isClearTypo(name, near, PLUGINS)) ? near : undefined;
}

const pluginName = rule(
  "plugin-name",
  "design",
  "error",
  "Kong refuses the whole configuration when it has no plugin with this name.",
  "Correct the name. If it is a plugin of your own, turn the rule off or waive it.",
  (api) => {
    for (const p of scopes(api)) {
      for (const e of entries(p.node)) {
        if (!e.key.startsWith("x-kong-plugin-")) continue;
        const name = e.key.slice(14);
        const near = meantPlugin(name);
        if (near === undefined) continue;
        const at = { doc: p.doc, pointer: [...p.pointer, e.key], node: e.value };
        const full = `x-kong-plugin-${near}`;
        const fixes = (): Fix[] => [{ title: `Rename to "${full}"`, doc: at.doc, change: { rename: full, at: at.pointer }, safe: true }];
        say(api.ctx, at, `Kong has no plugin "${name}"; did you mean "${near}"?`, e.key, get(p.node, full) === undefined ? fixes : undefined);
      }
    }
    for (const p of deployed(api)?.plugins ?? []) {
      const near = isFilledIn(p.name) ? undefined : meantPlugin(p.name);
      const at = child(p, "name");
      if (near === undefined || at === undefined) continue;
      const fixes = (): Fix[] => [{ title: `Change to "${near}"`, doc: at.doc, change: { set: near, at: at.pointer }, safe: true }];
      say(api.ctx, at, `Kong has no plugin "${p.name}"; did you mean "${near}"?`, undefined, fixes);
    }
  },
);

const tags = rule(
  "tags",
  "design",
  "error",
  "The tags say which parts of Kong belong to this API: `deck gateway sync --select-tag` goes by them. decK skips a single text without a message, and Kong refuses a tag with a comma or a slash.",
  "Write a list of texts, such as `x-kong-tags: [orders]`.",
  ({ ctx, root }) => {
    const at = child(root, "x-kong-tags");
    if (at === undefined) return;
    if (!isArray(at.node)) return say(ctx, at, "`x-kong-tags` must be a list, such as [orders]; decK doesn't read this as one");
    at.node.items.forEach((node, i) => {
      const tag = { doc: at.doc, pointer: [...at.pointer, i], node };
      if (!isString(node)) say(ctx, tag, "A tag must be a text; put it in quotes");
      else if (/[,/]/.test(node.value)) say(ctx, tag, `Kong refuses the tag "${node.value}": it can't have a comma or a slash`);
    });
  },
);

const stripPath = rule(
  "strip-path",
  "design",
  "warn",
  "decK's routes have the whole path, so with `strip_path` Kong removes all of it: every request arrives at the base path of the server.",
  "Remove `strip_path`. If the backend has another base path, put that in the URL of `servers`.",
  (api) => {
    for (const p of scopes(api)) {
      const defaults = child(p, "x-kong-route-defaults");
      const strip = defaults === undefined ? undefined : child(follow(api.ctx, defaults), "strip_path");
      if (strip?.node.kind === "scalar" && strip.node.value === true) say(api.ctx, strip, "Kong removes the whole path with `strip_path`, so every request arrives at the base path of the server");
    }
  },
);

const routeNames = rule(
  "route-names-unique",
  "compliance",
  "error",
  "decK names a route after the `operationId`, or else the path, with small letters and hyphens only. Kong refuses two routes with the same name, also when they differ in the description: `getOrders` and `getorders`, `/a-b` and `/a/b`.",
  "Give one of them another `operationId`, or an `x-kong-name`.",
  (api) => {
    const seen = new Map<string, Operation>();
    for (const o of api.operations) {
      const own = text(get(o.node, "x-kong-name")) || undefined;
      const name = routeName(o);
      if (name === undefined) continue;
      const first = seen.get(name);
      if (first === undefined) {
        seen.set(name, o);
        continue;
      }
      const at = (own !== undefined ? child(o, "x-kong-name") : undefined) ?? child(o, "operationId") ?? o;
      say(api.ctx, at, `${label(first)} and ${label(o)} get the same route name in Kong ("…_${name}"), which refuses that`, undefined, undefined, `. decK makes it from ${[...new Set([routeSource(first), routeSource(o)])].join(", and from ")}`);
    }
  },
);

const parameterNames = rule(
  "path-parameter-names",
  "compliance",
  "error",
  "Kong finds path parameters with a regular expression, where a name has small letters, digits and underscores, and can't start with a digit. `{order-id}` and `{order_id}` become the same name.",
  "Rename the parameter.",
  (api) => {
    const seen = new Set<string>();
    for (const o of api.operations) {
      if (seen.has(o.path)) continue;
      seen.add(o.path);
      const names = new Map<string, string>();
      for (const [, written = ""] of o.path.matchAll(/\{([^{}]+)\}/g)) {
        const name = slug(written, "_");
        const twin = names.get(name);
        const at = { doc: api.root.doc, pointer: ["paths", o.path], node: getEntry(get(api.root.node, "paths"), o.path)?.value ?? o.item.node };
        if (twin !== undefined && twin !== written) say(api.ctx, at, `{${twin}} and {${written}} get the same name in Kong ("${name}"), which refuses that`, o.path);
        else if (/^\d/.test(name)) say(api.ctx, at, `Kong refuses {${written}}: a path parameter can't start with a digit`, o.path);
        else if (name.length >= 128) say(api.ctx, at, `decK refuses a path parameter with 128 characters or more`, o.path);
        names.set(name, written);
      }
    }
  },
);

const withFiles = (rules: readonly Rule[]) => rules.map((r): Rule => ({ ...r, readsCompanions: true }));

const RULES: readonly Rule[] = [pathsRequired, bundled, circular, circularUnchecked, server, oneServer, ...withFiles([security]), extensions, ...withFiles([settings, pluginName]), tags, stripPath, routeNames, parameterNames, ...withFiles(fileRules)];
// It doesn't read them, but it says why no other rule does
const SWAGGER_2 = withFiles([swagger2]);

/** The `apiward:kong` rules. Nothing else matters as long as decK can't read the description. */
export function kongRules(family: Family): readonly Rule[] {
  return family === "2.0" ? SWAGGER_2 : RULES;
}
