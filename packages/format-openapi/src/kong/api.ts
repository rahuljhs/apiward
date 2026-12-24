/** What the Kong rules share: the description as decK reads it, and what decK makes of it. */
import { get, isArray, isObject, isString, type ApiGraph, type Category, type Document, type Fix, type Node, type PointerSegment, type Rule, type RuleContext, type Severity } from "@apiward/engine";
import { operationsOf } from "../types.ts";
import { isExact, isLogin, slug } from "./names.ts";

const DOCS = "https://github.com/rahuljhs/apiward/blob/main/docs/kong.md";

export interface Place {
  readonly doc: Document;
  readonly pointer: readonly PointerSegment[];
  readonly node: Node;
}

export interface Operation extends Place {
  readonly method: string;
  readonly path: string;
  readonly item: Place;
}

export interface Api {
  readonly ctx: RuleContext;
  readonly root: Place;
  readonly operations: readonly Operation[];
}

type Run = (api: Api) => void;

export function rule(name: string, category: Category, severity: Severity, why: string, howToFix: string, run: Run): Rule {
  return {
    meta: { id: `kong/${name}`, category, severity, formats: ["openapi"], why, howToFix, docs: `${DOCS}#kong${name}` },
    create: (ctx) => ({
      visit: {},
      end: () => {
        const doc = ctx.graph.entry;
        if (doc === undefined) return;
        const root = { doc, pointer: [], node: doc.root };
        run({ ctx, root, operations: operations(ctx, root) });
      },
    }),
  };
}

const followed = new WeakMap<ApiGraph, Map<Node, Place>>();

/** What the `$ref`s of a place lead to; the last one that can be followed if that is nothing, or a circle. */
export function follow(ctx: RuleContext, p: Place): Place {
  let known = followed.get(ctx.graph);
  if (known === undefined) followed.set(ctx.graph, (known = new Map()));
  const passed = new Set<Node>();
  while (get(p.node, "$ref") !== undefined && !passed.has(p.node)) {
    const end = known.get(p.node);
    if (end !== undefined) {
      p = end;
      break;
    }
    const t = ctx.resolve(p.doc, p.node);
    if (t === undefined) break;
    passed.add(p.node);
    p = { doc: t.doc, pointer: t.pointer, node: t.node };
  }
  for (const node of passed) known.set(node, p);
  return p;
}

export function child(p: Place, ...keys: PointerSegment[]): Place | undefined {
  let node: Node | undefined = p.node;
  for (const k of keys) node = isArray(node) ? node.items[Number(k)] : get(node, String(k));
  return node === undefined ? undefined : { doc: p.doc, pointer: [...p.pointer, ...keys], node };
}

/** What `paths` leads to. A path item that is used twice comes twice. */
export function operations(ctx: RuleContext, root: Place): Operation[] {
  const paths = get(root.node, "paths");
  if (!isObject(paths)) return [];
  return paths.entries
    .filter((e) => e.key.startsWith("/"))
    .flatMap((e) => {
      const item = follow(ctx, { doc: root.doc, pointer: ["paths", e.key], node: e.value });
      return operationsOf(item.node)
        .filter((o) => isObject(o.node))
        .map((o) => ({ doc: item.doc, pointer: [...item.pointer, ...o.path], node: o.node, method: o.method, path: e.key, item }));
    });
}

export const label = (o: Operation) => `${o.method} ${o.path}`;
export const text = (n: Node | undefined) => (isString(n) ? n.value : undefined);
export const entries = (n: Node | undefined) => (isObject(n) ? n.entries : []);
export const say = (ctx: RuleContext, p: Place, message: string, keyOf?: string, fixes?: () => readonly Fix[], detail?: string) => ctx.reportAt(p.doc, p.pointer, p.node, message, keyOf, fixes, detail);

/** Every place where Kong reads its extensions. A path item that is used twice comes once. */
export function scopes(api: Api): Place[] {
  const items = new Map<Node, Place>();
  const paths = get(api.root.node, "paths");
  for (const e of entries(paths)) {
    if (!e.key.startsWith("/")) continue;
    const item = follow(api.ctx, { doc: api.root.doc, pointer: ["paths", e.key], node: e.value });
    items.set(item.node, item);
  }
  for (const o of api.operations) items.set(o.node, o);
  return [api.root, ...items.values()];
}

/** The nearest of operation, path and document that has the key with something in it. */
export function nearest(api: Api, o: Operation, key: string): Place | undefined {
  for (const p of [o, o.item, api.root]) {
    const found = child(p, key);
    if (found !== undefined && !(isArray(found.node) && found.node.items.length === 0)) return found;
  }
  return undefined;
}

export const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

/** What `deck file openapi2kong` makes of an operation. Proven with test/fixtures/kong/names.json. */
export interface Placed {
  /** Names of the route and its service. Undefined when they aren't known for certain. */
  readonly route: string | undefined;
  readonly service: string | undefined;
  /** The levels whose plugins end up on the service, and on the route. */
  readonly onService: readonly Place[];
  readonly onRoute: readonly Place[];
}

const memo = new WeakMap<ApiGraph, Map<string, WeakMap<Node, unknown>>>();

/** What depends on one node only, such as a path that thousands of others refer to, is worked out once. */
function once<T>(api: Api, what: string, node: Node, make: () => T): T {
  let all = memo.get(api.ctx.graph);
  if (all === undefined) memo.set(api.ctx.graph, (all = new Map()));
  let of = all.get(what);
  if (of === undefined) all.set(what, (of = new WeakMap()));
  if (!of.has(node)) of.set(node, make());
  return of.get(node) as T;
}

/** Whether the name that `slug` makes is the one that decK makes. */
const isKnown = (name: string) => name.length <= MAX_NAME && isExact(name);
const kongName = (n: Node) => text(get(n, "x-kong-name")) || undefined;
const pathText = (o: Operation) => kongName(o.item.node) ?? o.path;

/**
 * Nobody has names this long. One can count for thousands of operations, and together with them it would
 * become gigabytes of names, so they count as unknown.
 */
const MAX_NAME = 1000;
const slugOf = (name: string) => (name.length > MAX_NAME ? undefined : slug(name));

/** The part of a route's name after the API's. Undefined when it is too long to compare. */
export function routeName(o: Operation): string | undefined {
  const own = kongName(o.node);
  const id = text(get(o.node, "operationId")) || undefined;
  if (own === undefined && id !== undefined) return slugOf(id);
  const parts = [pathName(o), slugOf(own ?? o.method)];
  return parts.includes(undefined) ? undefined : parts.filter(Boolean).join("_");
}

function pathName(o: Operation): string | undefined {
  const name = slugOf(pathText(o));
  return name === undefined ? undefined : name + (kongName(o.item.node) === undefined && o.path.endsWith("/") ? "~" : "");
}

/** The name of the API's service, which all other names begin with. Undefined when it isn't known for certain. */
export const apiName = (api: Api): string | undefined => once(api, "name", api.root.node, () => nameOf(api));

function nameOf(api: Api): string | undefined {
  const name = nameText(api);
  return name === undefined || !isKnown(name) ? undefined : slug(name);
}

export function nameText(api: Api): string | undefined {
  const own = get(api.root.node, "x-kong-name");
  return (own?.kind === "scalar" && typeof own.value === "number" ? String(own.value) : text(own)) || text(get(get(api.root.node, "info"), "title")) || undefined;
}

/** Where decK takes the API's name from. */
export const apiSource = (api: Api): string => {
  const own = get(api.root.node, "x-kong-name");
  return text(own) || (own?.kind === "scalar" && typeof own.value === "number") ? "the API's `x-kong-name`" : "`info.title`";
};

const ofPath = (o: Operation) => (kongName(o.item.node) === undefined ? "the path" : "the path's `x-kong-name`");

/** Where decK takes the part of a route's name after the API's from. As in `routeName`. */
export function routeSource(o: Operation): string {
  if (kongName(o.node) !== undefined) return `${ofPath(o)} and the operation's \`x-kong-name\``;
  return text(get(o.node, "operationId")) ? "the `operationId`" : `${ofPath(o)} and the method`;
}

export const pathSource = (api: Api, o: Operation): string => `${apiSource(api)} and ${ofPath(o)}`;
export const fullRouteSource = (api: Api, o: Operation): string => `${apiSource(api)} and ${routeSource(o)}`.replace(/ and (?=.* and )/, ", ");

/** A path or an operation gets a service of its own when it says something about it. */
const hasService = (api: Api, p: Place): boolean => once(api, "service", p.node, () => saysService(p));

function saysService(p: Place): boolean {
  const servers = get(p.node, "servers");
  return (isArray(servers) && servers.items.length > 0) || get(p.node, "x-kong-service-defaults") !== undefined || get(p.node, "x-kong-upstream-defaults") !== undefined;
}

function knownRoute(o: Operation): string | undefined {
  const own = kongName(o.node);
  const id = text(get(o.node, "operationId")) || undefined;
  const known = own === undefined && id !== undefined ? isKnown(id) : isKnown(pathText(o)) && isKnown(own ?? o.method);
  return known ? routeName(o) : undefined;
}

const knownPath = (o: Operation) => (isKnown(pathText(o)) ? pathName(o) : undefined);

const named = (api: Api, name: string | undefined) => (apiName(api) === undefined || name === undefined ? undefined : `${apiName(api)}_${name}`);

/** The service that a path with one of its own gets: null without one, undefined when its name isn't known. */
export const pathService = (api: Api, o: Operation): string | null | undefined => (hasService(api, o.item) ? named(api, knownPath(o)) : null);

interface Headers {
  /** The number of values of each required header with an `enum`; 0 for the other headers. */
  readonly sizes: ReadonlyMap<string, number>;
  readonly product: number;
  /** How many have a size. */
  readonly used: number;
}

const NO_HEADERS: Headers = { sizes: new Map(), product: 1, used: 0 };

/** The headers among the parameters of a path or an operation. */
function headersOf(api: Api, level: Place): Headers {
  const list = child(level, "parameters");
  if (list === undefined || !isArray(list.node)) return NO_HEADERS;
  const { items } = list.node;
  return once(api, "headers", list.node, () => {
    const sizes = new Map<string, number>();
    items.forEach((node, i) => {
      const p = follow(api.ctx, { doc: list.doc, pointer: [...list.pointer, i], node });
      const name = text(get(p.node, "name"));
      if (name === undefined || text(get(p.node, "in")) !== "header") return;
      const required = get(p.node, "required");
      const schema = child(p, "schema");
      const values = schema === undefined ? undefined : get(follow(api.ctx, schema).node, "enum");
      sizes.set(name, required?.kind === "scalar" && required.value === true && isArray(values) ? values.items.length : 0);
    });
    const used = [...sizes.values()].filter((n) => n > 0);
    return { sizes, product: used.reduce((a, b) => a * b, 1), used: used.length };
  });
}

const pairs = new WeakMap<Headers, WeakMap<Headers, number>>();

/** How many more routes an operation has, `<route>_0` and so on: one for each value of a required header with an `enum`. */
export function variantsOf(api: Api, o: Operation): number {
  const path = headersOf(api, o.item);
  const own = headersOf(api, o);
  let of = pairs.get(path);
  if (of === undefined) pairs.set(path, (of = new WeakMap()));
  let n = of.get(own);
  if (n === undefined) of.set(own, (n = combined(path, own)));
  return n;
}

/** The operation's header replaces the one of the path with the same name. */
function combined(path: Headers, own: Headers): number {
  let { product, used } = path;
  const [few, many] = path.sizes.size < own.sizes.size ? [path, own] : [own, path];
  for (const name of few.sizes.keys()) {
    const size = many.sizes.has(name) ? (path.sizes.get(name) ?? 0) : 0;
    if (size === 0) continue;
    product /= size;
    used--;
  }
  return used + own.used > 0 ? product * own.product : 0;
}

export function placeOf(api: Api, o: Operation): Placed {
  const route = named(api, knownRoute(o));
  if (hasService(api, o)) return { route, service: route, onService: [], onRoute: [api.root, o.item, o] };
  if (hasService(api, o.item)) return { route, service: named(api, knownPath(o)), onService: [api.root, o.item], onRoute: [o] };
  return { route, service: apiName(api), onService: [api.root], onRoute: [o.item, o] };
}

interface Logins {
  readonly on: readonly (readonly [string, Place])[];
  readonly off: ReadonlySet<string>;
}

/** The plugins on one level that ask for a login. */
function loginsAt(api: Api, level: Place): Logins {
  return once(api, "logins", level.node, () => {
    const on: [string, Place][] = [];
    const off = new Set<string>();
    for (const e of entries(level.node)) {
      const name = e.key.slice(14);
      if (!e.key.startsWith("x-kong-plugin-") || !isLogin(name)) continue;
      const at = { doc: level.doc, pointer: [...level.pointer, e.key], node: e.value };
      const plugin = follow(api.ctx, at).node;
      const enabled = get(plugin, "enabled");
      // decK takes `no` for a text here, and one for some consumers lets everyone else in
      const counts = (enabled === undefined || (enabled.kind === "scalar" && enabled.value === true)) && get(plugin, "consumer") === undefined && get(plugin, "consumer_group") === undefined;
      if (!counts) off.add(name);
      else on.push([name, at]);
    }
    return { on, off };
  });
}

/** The first login in these levels. A later level replaces the same plugin of an earlier one, also to turn it off. */
function loginIn(api: Api, levels: readonly Place[]): readonly [string, Place] | undefined {
  const later: ReadonlySet<string>[] = [];
  for (const level of levels.toReversed()) {
    const { on, off } = loginsAt(api, level);
    const found = on.find(([name]) => !later.some((names) => names.has(name)));
    if (found !== undefined) return found;
    later.push(off);
  }
  return undefined;
}

/**
 * The plugin that asks for a login before an operation. One that is off on the route doesn't turn off
 * the same one on the service: Kong then uses that.
 */
export function loginOf(api: Api, o: Operation): readonly [string, Place] | undefined {
  const { onService, onRoute } = placeOf(api, o);
  return loginIn(api, onService) ?? loginIn(api, onRoute);
}
