import { diffApis, get, type ApiGraph, type Change, type Document, type Node } from "@apiward/engine";
import { gatewayChangeCatalog } from "./diff/catalog.ts";
import { derefPure } from "./diff/schema.ts";
import { openapiPack } from "./pack.ts";
import { operationsOf } from "./types.ts";

/**
 * Compares what a gateway publishes with the backend behind it. Unlike two versions of one API, they differ
 * on purpose: the gateway has its own addresses, paths below a prefix and security, and doesn't publish everything.
 * What matters is whether the backend does what the gateway promises to clients.
 */
export interface PlacedOperation {
  /** As its file has it, such as "GET /shop/orders". */
  readonly operation: string;
  readonly place: NonNullable<Change["before"]>;
}

export interface GatewayComparison {
  readonly gatewayPrefix: string;
  readonly backendPrefix: string;
  /** Operations that both have. */
  readonly shared: number;
  /** The gateway publishes them, but the backend doesn't have them. */
  readonly withoutBackend: readonly PlacedOperation[];
  /** The backend has them, but the gateway doesn't publish them. */
  readonly notPublished: readonly PlacedOperation[];
  /** Differences in operations that both have: from what the gateway says to what the backend does. */
  readonly differences: readonly Change[];
  /** Differences in how clients log in. Usually intended. */
  readonly security: readonly Change[];
  /** Paths of the gateway that aren't below the given prefix, such as those of other backends. */
  readonly outside: readonly string[];
  readonly problems: readonly string[];
}

/** They matter between two versions, but not between a gateway and a backend. */
const IRRELEVANT = new Set(["operation-id-changed", "path-parameter-renamed", "server-removed", "server-added"]);

export function compareWithGateway(backend: ApiGraph, gateway: ApiGraph, given: { readonly gatewayPrefix?: string; readonly backendPrefix?: string; readonly root?: string } = {}): GatewayComparison {
  const found = given.gatewayPrefix === undefined && given.backendPrefix === undefined ? findPrefixes(pathsOf(gateway), pathsOf(backend)) : {};
  const gatewayPrefix = given.gatewayPrefix ?? found.gatewayPrefix ?? "";
  const backendPrefix = given.backendPrefix ?? found.backendPrefix ?? "";
  const g = withoutPrefix(gateway, gatewayPrefix, given.gatewayPrefix !== undefined);
  const b = withoutPrefix(backend, backendPrefix, false);
  const result = diffApis(g.graph, b.graph, { ...openapiPack, diff: gatewayChangeCatalog }, given.root !== undefined ? { root: given.root } : {});
  const { toolErrors } = result;
  const changes = result.changes.map((c) => ({ ...c, ...(c.before !== undefined ? { before: g.place(c.before) } : {}), ...(c.after !== undefined ? { after: b.place(c.after) } : {}) }));
  const of = (...kinds: string[]) => changes.filter((c) => kinds.includes(c.kind));
  const removed = of("operation-removed", "deprecated-operation-removed");
  const added = of("operation-added");
  const placed = (list: readonly Change[], side: "before" | "after", of: Stripped) =>
    list.flatMap((c) => {
      const place = c[side];
      // The subject has no names of parameters, the message does
      const [method = "", path = ""] = c.message.replace(/ was (?:added|removed(?: \(it was deprecated\))?)$/, "").split(/ (.*)/s);
      return place === undefined ? [] : [{ operation: `${method} ${of.written(path)}`, place }];
    });
  const security = changes.filter((c) => c.kind.startsWith("security-"));
  const apart = new Set([...removed, ...added, ...security]);
  const read = toolErrors.length === 0;
  return {
    gatewayPrefix,
    backendPrefix,
    shared: read ? operations(g.graph) - removed.length : 0,
    withoutBackend: placed(removed, "before", g),
    notPublished: placed(added, "after", b),
    differences: changes.filter((c) => !apart.has(c) && !IRRELEVANT.has(c.kind)),
    security,
    outside: g.outside,
    problems: toolErrors.map((e) => e.replace("the base revision", "the gateway's description").replace("the new revision", "the backend's description")),
  };
}

function pathsOf(graph: ApiGraph): string[] {
  const paths = get(graph.entry?.root, "paths");
  return paths?.kind === "object" ? paths.entries.map((e) => e.key).filter((k) => k.startsWith("/")) : [];
}

function operations(graph: ApiGraph): number {
  const doc = graph.entry;
  const paths = get(doc?.root, "paths");
  if (doc === undefined || paths?.kind !== "object") return 0;
  let n = 0;
  for (const e of paths.entries) {
    if (!e.key.startsWith("/")) continue;
    n += operationsOf(derefPure(graph, { doc, pointer: ["paths", e.key], node: e.value }).node).filter((o) => o.node.kind === "object").length;
  }
  return n;
}

/** The prefix that makes the most paths equal. */
export function findPrefixes(gateway: readonly string[], backend: readonly string[]): { gatewayPrefix?: string; backendPrefix?: string } {
  const plain = (paths: readonly string[]) => [...new Set(paths.map((p) => p.replace(/\{[^{}]*\}/g, "{}")))];
  const votes = new Map<string, number>();
  const backends = plain(backend).filter((p) => p !== "/");
  for (const g of plain(gateway)) {
    if (g === "/") continue;
    const seen = new Set<string>();
    for (const b of backends) {
      if (g.endsWith(b)) seen.add(`g${g.slice(0, g.length - b.length)}`);
      else if (b.endsWith(g)) seen.add(`b${b.slice(0, b.length - g.length)}`);
    }
    for (const s of seen) votes.set(s === "b" ? "g" : s, (votes.get(s === "b" ? "g" : s) ?? 0) + 1);
  }
  const best = [...votes].sort((x, y) => y[1] - x[1] || x[0].length - y[0].length || (x[0] < y[0] ? -1 : 1))[0]?.[0] ?? "g";
  // A parameter in the prefix (/{tenant}/orders) has another name in each file, so it can only be given
  if (best.includes("{}")) return {};
  return best.startsWith("g") ? { gatewayPrefix: best.slice(1) } : { backendPrefix: best.slice(1) };
}

interface Stripped {
  readonly graph: ApiGraph;
  readonly outside: readonly string[];
  /** A path as the file has it. */
  written(path: string): string;
  /** A place with the pointer that the file has. */
  place(p: NonNullable<Change["before"]>): NonNullable<Change["before"]>;
}

/** The same API with the prefix taken off its paths. Positions in the file stay. */
function withoutPrefix(graph: ApiGraph, prefix: string, only: boolean): Stripped {
  const outside: string[] = [];
  const original = new Map<string, string>();
  const written = (path: string) => original.get(path) ?? path;
  const doc = graph.entry;
  const paths = get(doc?.root, "paths");
  if (prefix === "" || doc === undefined || doc.root.kind !== "object" || paths?.kind !== "object") return { graph, outside, written, place: (p) => p };
  const entries = paths.entries.flatMap((e) => {
    if (e.key === prefix || e.key.startsWith(`${prefix}/`)) {
      const key = e.key.slice(prefix.length) || "/";
      original.set(key, e.key);
      return [{ ...e, key }];
    }
    if (!only || !e.key.startsWith("/")) return [e];
    outside.push(e.key);
    return [];
  });
  const changed: Node = { ...paths, entries };
  const entry: Document = { ...doc, root: { ...doc.root, entries: doc.root.entries.map((e) => (e.key === "paths" ? { ...e, value: changed } : e)) } };
  const documents = new Map([...graph.documents].map(([uri, d]) => [uri, d === doc ? entry : d]));
  return {
    graph: {
      ...graph,
      entry,
      documents,
      resolve(from, ref, node) {
        const target = graph.resolve(from === entry ? doc : from, ref, node);
        return target?.doc === doc ? { ...target, doc: entry } : target;
      },
    },
    outside,
    written,
    place(p) {
      const [, section, path, ...rest] = p.pointer.split("/");
      if (p.uri !== doc.uri || section !== "paths" || path === undefined) return p;
      const key = written(path.replaceAll("~1", "/").replaceAll("~0", "~"));
      return { ...p, pointer: ["", section, key.replaceAll("~", "~0").replaceAll("/", "~1"), ...rest].join("/") };
    },
  };
}
