/** What the Kong rules share: the description as decK reads it, and what decK makes of it. */
import { get, isArray, isObject, isString, type ApiGraph, type Category, type Document, type Fix, type Node, type PointerSegment, type Rule, type RuleContext, type Severity } from "@apiward/engine";
import { operationsOf } from "../types.ts";
import { isLogin, slug } from "./names.ts";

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

export function follow(ctx: RuleContext, p: Place): Place {
  for (let i = 0; i < 20 && get(p.node, "$ref") !== undefined; i++) {
    const t = ctx.resolve(p.doc, p.node);
    if (t === undefined) break;
    p = { doc: t.doc, pointer: t.pointer, node: t.node };
  }
  return p;
}

export function child(p: Place, ...keys: PointerSegment[]): Place | undefined {
  let node: Node | undefined = p.node;
  for (const k of keys) node = isArray(node) ? node.items[Number(k)] : get(node, String(k));
  return node === undefined ? undefined : { doc: p.doc, pointer: [...p.pointer, ...keys], node };
}

function operations(ctx: RuleContext, root: Place): Operation[] {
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
export const say = (ctx: RuleContext, p: Place, message: string, keyOf?: string, fixes?: () => readonly Fix[]) => ctx.reportAt(p.doc, p.pointer, p.node, message, keyOf, fixes);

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
  /** Names of the route and its service. Undefined without a title: decK then makes one up. */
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

/** The part of a route's name after the API's. */
export function routeName(o: Operation): string {
  const own = text(get(o.node, "x-kong-name")) || undefined;
  const id = text(get(o.node, "operationId")) || undefined;
  return own === undefined && id !== undefined ? slug(id) : [pathName(o), slug(own ?? o.method)].filter(Boolean).join("_");
}

function pathName(o: Operation): string {
  const own = text(get(o.item.node, "x-kong-name")) || undefined;
  return own !== undefined ? slug(own) : slug(o.path) + (o.path.endsWith("/") ? "~" : "");
}

/** The name of the API's service, which all other names begin with. */
export const apiName = (api: Api): string | undefined => once(api, "name", api.root.node, () => nameOf(api));

function nameOf(api: Api): string | undefined {
  const own = get(api.root.node, "x-kong-name");
  const name = (own?.kind === "scalar" && typeof own.value === "number" ? String(own.value) : text(own)) || text(get(get(api.root.node, "info"), "title")) || undefined;
  return name === undefined ? undefined : slug(name);
}

/** A path or an operation gets a service of its own when it says something about it. */
const hasService = (api: Api, p: Place): boolean => once(api, "service", p.node, () => saysService(p));

function saysService(p: Place): boolean {
  const servers = get(p.node, "servers");
  return (isArray(servers) && servers.items.length > 0) || get(p.node, "x-kong-service-defaults") !== undefined || get(p.node, "x-kong-upstream-defaults") !== undefined;
}

/** The service that a path with one of its own gets. */
export function pathService(api: Api, o: Operation): string | undefined {
  const base = apiName(api);
  return base === undefined || !hasService(api, o.item) ? undefined : `${base}_${pathName(o)}`;
}

/** The required headers with an `enum` among the parameters of a path or an operation; 0 for the other headers. */
function headersOf(api: Api, level: Place): { readonly sizes: ReadonlyMap<string, number>; readonly product: number; readonly any: boolean } {
  return once(api, "headers", level.node, () => {
    const sizes = new Map<string, number>();
    const list = child(level, "parameters");
    if (list !== undefined && isArray(list.node)) {
      list.node.items.forEach((node, i) => {
        const p = follow(api.ctx, { doc: list.doc, pointer: [...list.pointer, i], node });
        const name = text(get(p.node, "name"));
        if (name === undefined || text(get(p.node, "in")) !== "header") return;
        const required = get(p.node, "required");
        const schema = child(p, "schema");
        const values = schema === undefined ? undefined : get(follow(api.ctx, schema).node, "enum");
        sizes.set(name, required?.kind === "scalar" && required.value === true && isArray(values) ? values.items.length : 0);
      });
    }
    return { sizes, product: multiply(sizes.values()), any: [...sizes.values()].some((n) => n > 0) };
  });
}

const multiply = (sizes: Iterable<number>): number => {
  let product = 1;
  for (const n of sizes) if (n > 0) product *= n;
  return product;
};

/** How many more routes an operation has, `<route>_0` and so on: one for each value of a required header with an `enum`. */
export function variantsOf(api: Api, o: Operation): number {
  const path = headersOf(api, o.item);
  const own = headersOf(api, o);
  const replaced = [...own.sizes.keys()].some((name) => (path.sizes.get(name) ?? 0) > 0);
  if (!replaced) return path.any || own.any ? path.product * own.product : 0;
  const all = new Map([...path.sizes, ...own.sizes]);
  return [...all.values()].some((n) => n > 0) ? multiply(all.values()) : 0;
}

export function placeOf(api: Api, o: Operation): Placed {
  const base = apiName(api);
  const named = (name: string) => (base === undefined ? undefined : `${base}_${name}`);
  const route = named(routeName(o));
  if (hasService(api, o)) return { route, service: route, onService: [], onRoute: [api.root, o.item, o] };
  if (hasService(api, o.item)) return { route, service: named(pathName(o)), onService: [api.root, o.item], onRoute: [o] };
  return { route, service: base, onService: [api.root], onRoute: [o.item, o] };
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
      const enabled = get(follow(api.ctx, at).node, "enabled");
      if (enabled?.kind === "scalar" && enabled.value === false) off.add(name);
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
