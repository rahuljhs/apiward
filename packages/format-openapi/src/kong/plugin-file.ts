/**
 * The plugins that are not in the description but in decK files next to it (`kong:` in the config). They
 * are read as they are after `deck file openapi2kong` and `deck file merge`.
 */
import { closest, get, isArray, isClearTypo, isObject, type Document, type Fix, type Node, type Rule } from "@apiward/engine";
import { apiName, apiSource, child, entries, follow, fullRouteSource, label, nameText, pathService, pathSource, placeOf, rule, say, text, variantsOf, type Api, type Operation, type Place } from "./api.ts";
import { DECK_FIELDS, isLogin } from "./names.ts";

export interface FilePlugin extends Place {
  readonly name: string;
  readonly service: string | undefined;
  readonly route: string | undefined;
  /** Only for some consumers, whom Kong knows after a login. */
  readonly forSome: boolean;
}

interface Route {
  readonly operation: Operation;
  /** Undefined when its name isn't known. */
  readonly service: string | undefined;
  readonly variants: number;
  readonly levels: readonly Place[];
}

interface Service {
  /** The levels whose plugins end up on it. */
  readonly levels: readonly Place[];
  /** What its name is made from. */
  readonly source: () => string;
}

/** Only the names that are known for certain. */
interface Names {
  readonly services: ReadonlyMap<string, Service>;
  readonly routes: ReadonlyMap<string, Route>;
  /** False when there are more, because some of decK's names can't be known: no title, or characters that it writes in Latin letters. */
  readonly certain: { readonly service: boolean; readonly route: boolean };
}

interface Deployed {
  readonly roots: readonly Place[];
  /** Those with a name, in every file. */
  readonly plugins: readonly FilePlugin[];
  readonly names: Names;
  /** Services and routes that the files have themselves. */
  readonly own: { readonly service: ReadonlySet<string>; readonly route: ReadonlySet<string> };
}

const cache = new WeakMap<readonly Document[], WeakMap<Node, Deployed>>();

/** What the files add to the API, read once for all rules. */
export function deployed(api: Api): Deployed | undefined {
  const files = api.ctx.graph.companions;
  if (files === undefined) return undefined;
  let of = cache.get(files);
  if (of === undefined) cache.set(files, (of = new WeakMap()));
  let found = of.get(api.root.node);
  if (found === undefined) {
    const roots = files.map((doc) => ({ doc, pointer: [], node: doc.root }));
    const read = roots.filter((r) => otherKind(r) === undefined);
    found = { roots, plugins: read.flatMap(pluginsIn), names: namesOf(api), own: ownNames(read) };
    of.set(api.root.node, found);
  }
  return found;
}

function ownNames(roots: readonly Place[]): Deployed["own"] {
  const items = (n: Node | undefined) => (isArray(n) ? n.items : []);
  const names = (nodes: readonly Node[]) => new Set(nodes.flatMap((n) => text(get(n, "name")) ?? []));
  const services = roots.flatMap((r) => items(get(r.node, "services")));
  return { service: names(services), route: names([...roots.flatMap((r) => items(get(r.node, "routes"))), ...services.flatMap((s) => items(get(s, "routes")))]) };
}

/** decK puts an environment variable here later: `${{ env "DECK_…" }}`. */
export const isFilledIn = (value: string): boolean => value.includes("${{");

/** decK reads these words in a YAML file as true and false, unless they are in quotes. */
const WORDS = new Map([...["y", "yes", "on"].map((w) => [w, true] as const), ...["n", "no", "off"].map((w) => [w, false] as const)]);

function booleanOf(doc: Document, n: Node | undefined): boolean | undefined {
  if (n?.kind !== "scalar") return undefined;
  if (typeof n.value === "boolean") return n.value;
  if (typeof n.value !== "string" || !/^(?:[a-z]+|[A-Z][a-z]*|[A-Z]+)$/.test(n.value)) return undefined;
  return doc.text.slice(n.range.start, n.range.start + n.value.length) === n.value ? WORDS.get(n.value.toLowerCase()) : undefined;
}

/** `<<: *other` takes the fields of another plugin. */
const isMerged = (plugin: Node): boolean => get(plugin, "<<") !== undefined;

function pluginsIn(root: Place): FilePlugin[] {
  const list = child(root, "plugins");
  if (list === undefined || !isArray(list.node)) return [];
  return list.node.items.flatMap((node, i) => {
    const name = text(get(node, "name"));
    if (name === undefined || name === "" || isMerged(node)) return [];
    return [{ doc: root.doc, pointer: ["plugins", i], node, name, service: text(get(node, "service")), route: text(get(node, "route")), forSome: get(node, "consumer") !== undefined || get(node, "consumer_group") !== undefined }];
  });
}

function namesOf(api: Api): Names {
  const base = apiName(api);
  const services = new Map<string, Service>(base === undefined ? [] : [[base, { levels: [api.root], source: () => apiSource(api) }]]);
  const routes = new Map<string, Route>();
  const certain = { service: base !== undefined, route: base !== undefined };
  for (const o of api.operations) {
    const p = placeOf(api, o);
    // It is there also when each of the operations has its own
    const path = pathService(api, o);
    if (p.route === undefined) certain.route = false;
    if (p.service === undefined || path === undefined) certain.service = false;
    if (typeof path === "string" && !services.has(path)) services.set(path, { levels: [api.root, o.item], source: () => pathSource(api, o) });
    if (p.service !== undefined && !services.has(p.service)) services.set(p.service, { levels: p.onService, source: () => fullRouteSource(api, o) });
    if (p.route !== undefined && !routes.has(p.route)) routes.set(p.route, { operation: o, service: p.service, variants: variantsOf(api, o), levels: p.onRoute });
  }
  return { services, routes, certain };
}

/** Also one of those for the values of a header, such as `orders_list_0`. */
function findRoute({ routes }: Names, name: string): Route | undefined {
  const found = routes.get(name);
  if (found !== undefined) return found;
  const [, route, n] = /^([^]*)_(0|[1-9]\d{0,14})$/.exec(name) ?? [];
  const of = route === undefined ? undefined : routes.get(route);
  return of !== undefined && Number(n) < of.variants ? of : undefined;
}

/** What decK makes the name of a service or route from. */
function sourceOf(api: Api, names: Names, kind: "service" | "route", name: string): string {
  const route = kind === "route" ? findRoute(names, name) : undefined;
  return route !== undefined ? fullRouteSource(api, route.operation) : (names.services.get(name)?.source() ?? "the description");
}

/** A value that decK fills in later could turn it off, so it doesn't count. */
function isOn(p: FilePlugin): boolean {
  const enabled = get(p.node, "enabled");
  return enabled === undefined || booleanOf(p.doc, enabled) === true;
}

/** The login that the files add to each operation: the one for its route, its service, or everything. */
export function fileLogins(api: Api): (o: Operation) => readonly [string, Place] | undefined {
  const files = deployed(api);
  if (files === undefined) return () => undefined;
  const { names } = files;
  const logins = files.plugins.filter((p) => isLogin(p.name) && !isFilledIn(p.name) && !p.forSome && isOn(p));
  const first = (key: (p: FilePlugin) => string | undefined) => {
    const by = new Map<string, FilePlugin>();
    for (const p of logins) {
      const k = key(p);
      if (k !== undefined && !by.has(k)) by.set(k, p);
    }
    return by;
  };
  // With a service as well, it counts only if that is the one of the route
  const routes = first((p) => (p.route !== undefined && (p.service === undefined || findRoute(names, p.route)?.service === p.service) ? p.route : undefined));
  const services = first((p) => (p.route === undefined ? p.service : undefined));
  const everywhere = logins.find((p) => p.route === undefined && p.service === undefined);
  // How many of `<route>_0`, `_1`, … have a login, counted once for each route
  const counted = new Map<string, number>();
  const covered = (route: string) => {
    let n = counted.get(route);
    if (n === undefined) {
      n = 0;
      while (routes.has(`${route}_${n}`)) n++;
      counted.set(route, n);
    }
    return n;
  };
  return (o) => {
    const { route, service } = placeOf(api, o);
    const onRoute = route === undefined ? undefined : routes.get(route);
    const p = (route !== undefined && onRoute !== undefined && variantsOf(api, o) <= covered(route) ? onRoute : undefined) ?? (service === undefined ? undefined : services.get(service)) ?? everywhere;
    return p === undefined ? undefined : [p.name, p];
  };
}

/** Files that look alike and are for something else. */
function otherKind(root: Place): string | undefined {
  if (!isObject(root.node)) return "This isn't a decK file: it has no `plugins`";
  if (get(root.node, "apiVersion") !== undefined && get(root.node, "kind") !== undefined) return "This is a manifest for Kubernetes, and Apiward reads decK files: a list of `plugins`, each with `name` and `config`";
  if (get(root.node, "add-plugins") !== undefined) return "This file is for `deck file add-plugins`, which puts the plugins into Kong's configuration; write them as `plugins`, with `service` or `route`";
  if (get(root.node, "patches") !== undefined) return "This file is for `deck file patch`; apply it to the description, and check the result";
  if (get(root.node, "openapi") !== undefined || get(root.node, "swagger") !== undefined) return "This is an API description, not a decK file";
  return undefined;
}

const TYPES: Readonly<Record<string, readonly [(n: Node, doc: Document) => boolean, string]>> = {
  ...Object.fromEntries(["service", "route", "consumer", "consumer_group"].map((f) => [f, [(n: Node) => text(n) !== undefined, `must be a name, such as \`${f}: my-${f.replace("_", "-")}\``] as const])),
  enabled: [(n, doc) => booleanOf(doc, n) !== undefined, "must be true or false"],
  config: [isObject, "must be an object"],
  ...Object.fromEntries(["tags", "protocols"].map((f) => [f, [(n: Node) => isArray(n) && n.items.every((i) => text(i) !== undefined), "must be a list of texts"] as const])),
  ...Object.fromEntries(["instance_name", "id", "condition", "run_on", "_config"].map((f) => [f, [(n: Node) => text(n) !== undefined, "must be a text"] as const])),
  partials: [(n) => isArray(n) && n.items.every(isObject), "must be a list of objects"],
  ordering: [(n) => isObject(n) && n.entries.every((e) => isObject(e.value) && e.value.entries.every((p) => isArray(p.value))), "must be written as `before: { access: [other-plugin] }`"],
};

/** Suggestions compare with every name, so not for thousands of mistakes. */
const MAX_HINTS = 20;

const file = rule(
  "plugin-file",
  "compliance",
  "error",
  "decK refuses a file that isn't written as it expects, and then nothing is deployed.",
  "Write a list of `plugins`, each with a `name`, and optionally `config`, `service`, `route` and `enabled`.",
  (api) => {
    const { ctx } = api;
    const files = deployed(api);
    for (const root of files?.roots ?? []) {
      const other = otherKind(root);
      if (other !== undefined) {
        say(ctx, root, other, ["kind", "add-plugins", "patches", "openapi", "swagger"].find((k) => get(root.node, k) !== undefined));
        continue;
      }
      const version = child(root, "_format_version");
      if (version !== undefined && !/^3\.\d+$/.test(text(version.node) ?? "")) say(ctx, version, 'decK can\'t put this file together with the API: `_format_version` must be "3.0", in quotes');
      for (const e of entries(root.node)) {
        if (DECK_FIELDS.has(e.key)) continue;
        const [near = ""] = closest(e.key, DECK_FIELDS);
        const typo = isClearTypo(e.key, near, DECK_FIELDS);
        const fixes = (): Fix[] => [{ title: `Rename to "${near}"`, doc: root.doc, change: { rename: near, at: [e.key] }, safe: true }];
        say(ctx, { ...root, pointer: [e.key], node: e.value }, `decK doesn't know "${e.key}", and refuses the file${typo ? `; did you mean "${near}"?` : ""}`, undefined, typo && get(root.node, near) === undefined ? fixes : undefined);
      }
      const services = child(root, "services");
      if (services !== undefined && isArray(services.node)) {
        services.node.items.forEach((node, i) => {
          const name = text(get(node, "name"));
          if (name !== undefined && files?.names.services.has(name)) say(ctx, { doc: root.doc, pointer: ["services", i, "name"], node: get(node, "name") as Node }, `decK already makes the service "${name}" from the description, and refuses it twice; move its plugins to \`plugins\`, with \`service: ${name}\``, undefined, undefined, `. decK makes that name from ${files.names.services.get(name)?.source()}`);
        });
      }
      const list = child(root, "plugins");
      if (list === undefined) continue;
      if (!isArray(list.node)) {
        say(ctx, list, "`plugins` must be a list, with a `-` before each plugin");
        continue;
      }
      list.node.items.forEach((node, i) => {
        if (isMerged(node)) return;
        const at: Place = { doc: root.doc, pointer: ["plugins", i], node };
        if (!text(get(node, "name"))) say(ctx, at, "A plugin needs a `name`, such as `name: rate-limiting`");
        for (const [field, [fits, what]] of Object.entries(TYPES)) {
          const value = child(at, field);
          if (value !== undefined && !fits(value.node, value.doc) && !isFilledIn(text(value.node) ?? "")) say(ctx, value, `\`${field}\` ${what}`);
        }
      });
    }
  },
);

function isUnknown({ names, own }: Deployed, kind: "service" | "route", name: string): boolean {
  return !isFilledIn(name) && !own[kind].has(name) && (kind === "service" ? !names.services.has(name) : findRoute(names, name) === undefined);
}

const scope = rule(
  "plugin-scope",
  "design",
  "error",
  "decK refuses a plugin for a service or route that it doesn't find. It makes their names from the description, with small letters and hyphens.",
  "Use the name that decK makes: `deck file openapi2kong` shows it. Put the plugins of other APIs into a file of their own.",
  (api) => {
    const files = deployed(api);
    if (files === undefined) return;
    let hints = 0;
    for (const p of files.plugins) {
      for (const [kind, name, known] of [["service", p.service, files.names.services], ["route", p.route, files.names.routes]] as const) {
        if (name === undefined || !isUnknown(files, kind, name) || !files.names.certain[kind]) continue;
        const [near = "", ...more] = hints++ < MAX_HINTS ? closest(name, known.keys()) : [];
        const at = child(p, kind) as Place;
        const clear = near !== "" && more.length === 0;
        const fixes = (): Fix[] => [{ title: `Change to "${near}"`, doc: at.doc, change: { set: near, at: at.pointer } }];
        const [first] = known.keys();
        const from = (n: string) => sourceOf(api, files.names, kind, n);
        const only = kind === "service" && known.size === 1 ? `; it is called "${first}"` : "";
        const detail = clear ? ` decK makes that name from ${from(near)}` : first === undefined ? undefined : only !== "" ? `, from ${from(first)}` : `; decK makes the names from the description, such as "${first}" from ${from(first)}`;
        say(api.ctx, at, `This API has no ${kind} "${name}" in Kong${clear ? `; did you mean "${near}"?` : only}`, undefined, clear ? fixes : undefined, detail);
      }
      const service = p.route === undefined ? undefined : findRoute(files.names, p.route)?.service;
      if (p.service !== undefined && service !== undefined && p.service !== service && files.names.services.has(p.service)) {
        say(api.ctx, child(p, "service") as Place, `The route "${p.route}" belongs to the service "${service}", so this plugin never runs`, undefined, undefined, `. decK makes the service's name from ${sourceOf(api, files.names, "service", service)}`);
      }
    }
  },
);

const twice = rule(
  "plugin-twice",
  "design",
  "error",
  "A service, a route or all of Kong can have a plugin only once. decK refuses the second one.",
  "Keep it in one place: in the description, or in the file.",
  (api) => {
    const files = deployed(api);
    if (files === undefined) return;
    const seen = new Set<string>();
    for (const p of files.plugins) {
      const key = JSON.stringify([p.name, p.service, p.route, text(get(p.node, "consumer")), text(get(p.node, "consumer_group"))]);
      const at = child(p, "name") as Place;
      if (seen.has(key)) {
        say(api.ctx, at, `${p.name} is there twice for ${p.route !== undefined ? `the route "${p.route}"` : p.service !== undefined ? `the service "${p.service}"` : "everything"}, and decK refuses that`);
        continue;
      }
      seen.add(key);
      if ((p.service === undefined) === (p.route === undefined)) continue;
      const route = p.route === undefined ? undefined : findRoute(files.names, p.route);
      const levels = p.route === undefined ? files.names.services.get(p.service as string)?.levels : route?.levels;
      // The last level that has it counts, and the same plugin for another consumer is another one
      const there = levels?.toReversed().flatMap((l) => child(l, `x-kong-plugin-${p.name}`) ?? [])[0];
      const described = there === undefined ? undefined : follow(api.ctx, there).node;
      if (described !== undefined && ["consumer", "consumer_group"].every((k) => text(get(described, k)) === text(get(p.node, k)))) {
        say(api.ctx, at, `The description has \`x-kong-plugin-${p.name}\` for ${route !== undefined ? label(route.operation) : `the service "${p.service}"`} already, and decK refuses a second one`, undefined, undefined, route !== undefined ? undefined : `. decK makes the service's name from ${sourceOf(api, files.names, "service", p.service as string)}`);
      }
    }
  },
);

const unchecked = rule(
  "plugin-file-unchecked",
  "governance",
  "warn",
  "Apiward reads the list `plugins` of the file, and compares names with those that decK makes from the description. What it can't read or compare can change what happens in Kong.",
  "Move plugins to `plugins`, with `service` or `route`, and write values out. If it is right as it is, waive this.",
  (api) => {
    for (const root of deployed(api)?.roots ?? []) {
      if (otherKind(root) !== undefined) continue;
      for (const key of ["services", "routes"]) {
        const at = child(root, key);
        if (at !== undefined && isArray(at.node) && at.node.items.length > 0) say(api.ctx, at, `\`${key}\` in this file isn't checked, only \`plugins\``);
      }
      for (const key of ["consumers", "consumer_groups"]) {
        const at = child(root, key);
        if (at !== undefined && isArray(at.node) && at.node.items.some((n) => get(n, "plugins") !== undefined || get(n, "<<") !== undefined)) say(api.ctx, at, `The plugins in \`${key}\` aren't checked, only those in \`plugins\``);
      }
      const shared = child(root, "_plugin_configs");
      if (shared !== undefined) say(api.ctx, shared, "`_plugin_configs` in this file isn't checked, only `plugins`");
      const list = get(root.node, "plugins");
      if (isArray(list)) {
        list.items.forEach((node, i) => {
          if (isMerged(node)) say(api.ctx, { doc: root.doc, pointer: ["plugins", i], node }, "This plugin takes fields from another one with `<<`, so it isn't checked, and a login doesn't count as one", "<<");
        });
      }
    }
    const files = deployed(api);
    for (const p of files?.plugins ?? []) {
      for (const e of entries(p.node)) {
        const value = text(e.value);
        const at: Place = { doc: p.doc, pointer: [...p.pointer, e.key], node: e.value };
        if (value === undefined) continue;
        if (isFilledIn(value)) say(api.ctx, at, `decK fills in \`${e.key}\` later, so it isn't checked${["enabled", "service", "route"].includes(e.key) && isLogin(p.name) ? ", and this login doesn't count as one" : ""}`);
        else if ((e.key === "service" || e.key === "route") && files !== undefined && !files.names.certain[e.key] && isUnknown(files, e.key, value)) {
          const untitled = nameText(api) === undefined;
          const detail = untitled ? " or `x-kong-name`" : `. This is about ${apiName(api) === undefined ? apiSource(api) : "a path or an operation"}`;
          say(api.ctx, at, `Apiward can't tell which ${e.key} "${value}" is, so it isn't checked${isLogin(p.name) ? ", and this login doesn't count as one" : ""}: decK ${untitled ? "makes the names up when there is no title" : "writes some characters in the names of this API as other letters, or they are too long to compare"}`, undefined, undefined, detail);
        }
      }
    }
  },
);

export const fileRules: readonly Rule[] = [file, scope, twice, unchecked];
