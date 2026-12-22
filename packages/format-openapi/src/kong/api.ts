/** What the Kong rules share: the description as decK reads it, and what decK makes of it. */
import { get, isArray, isObject, isString, type Category, type Document, type Fix, type Node, type PointerSegment, type Rule, type RuleContext, type Severity } from "@apiward/engine";
import { operationsOf } from "../types.ts";
import { slug } from "./names.ts";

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
  /** How many more routes there are, `<route>_0` and so on: one for each value of a required header with an `enum`. */
  readonly variants: number;
  /** The levels whose plugins end up on the service, and on the route. */
  readonly onService: readonly Place[];
  readonly onRoute: readonly Place[];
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
export function apiName(api: Api): string | undefined {
  const own = get(api.root.node, "x-kong-name");
  const name = (own?.kind === "scalar" && typeof own.value === "number" ? String(own.value) : text(own)) || text(get(get(api.root.node, "info"), "title")) || undefined;
  return name === undefined ? undefined : slug(name);
}

/** A path or an operation gets a service of its own when it says something about it. */
export function hasService(p: Place): boolean {
  const servers = get(p.node, "servers");
  return (isArray(servers) && servers.items.length > 0) || get(p.node, "x-kong-service-defaults") !== undefined || get(p.node, "x-kong-upstream-defaults") !== undefined;
}

/** The service that a path with one of its own gets. */
export function pathService(api: Api, o: Operation): string | undefined {
  const base = apiName(api);
  return base === undefined || !hasService(o.item) ? undefined : `${base}_${pathName(o)}`;
}

function variantsOf(api: Api, o: Operation): number {
  const sizes = new Map<string, number>();
  for (const level of [o.item, o]) {
    const list = child(level, "parameters");
    if (list === undefined || !isArray(list.node)) continue;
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
  const used = [...sizes.values()].filter((n) => n > 0);
  return used.length === 0 ? 0 : used.reduce((a, b) => a * b, 1);
}

export function placeOf(api: Api, o: Operation): Placed {
  const base = apiName(api);
  const named = (name: string) => (base === undefined ? undefined : `${base}_${name}`);
  const route = named(routeName(o));
  const variants = variantsOf(api, o);
  if (hasService(o)) return { route, variants, service: route, onService: [], onRoute: [api.root, o.item, o] };
  if (hasService(o.item)) return { route, variants, service: named(pathName(o)), onService: [api.root, o.item], onRoute: [o] };
  return { route, variants, service: base, onService: [api.root], onRoute: [o.item, o] };
}

/** The plugins in the given levels that are on. The same one on a later level replaces it. */
function enabledIn(api: Api, levels: readonly Place[]): Map<string, Place> {
  const found = new Map<string, Place>();
  for (const p of levels) {
    for (const e of entries(p.node)) {
      if (e.key.startsWith("x-kong-plugin-")) found.set(e.key.slice(14), { doc: p.doc, pointer: [...p.pointer, e.key], node: e.value });
    }
  }
  for (const [name, p] of found) if (isOff(follow(api.ctx, p).node)) found.delete(name);
  return found;
}

export function isOff(plugin: Node): boolean {
  const enabled = get(plugin, "enabled");
  return enabled?.kind === "scalar" && enabled.value === false;
}

/**
 * The plugins that apply to an operation. One that is off on the route doesn't turn off the same one on
 * the service: Kong then uses that.
 */
export function pluginsOf(api: Api, o: Operation): Map<string, Place> {
  const { onService, onRoute } = placeOf(api, o);
  return new Map([...enabledIn(api, onService), ...enabledIn(api, onRoute)]);
}
