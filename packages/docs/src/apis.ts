/** Several descriptions in one place, such as the versions of an API. */
import type { DocsEntry } from "@apiward/engine";

/** What tells addresses apart: "v1" and "v2" for "v1/openapi.yaml" and "v2/openapi.yaml". */
export function namesOf(addresses: readonly string[]): string[] {
  if (addresses.length === 0) return [];
  const parts = addresses.map((address) => {
    const path = (address.split(/[?#]/, 1)[0] ?? "").split("/").filter((s) => s !== "" && s !== ".");
    const file = (path.pop() ?? "").replace(/\.(?:json|ya?ml)$/i, "");
    return [...path, file];
  });
  const [first = []] = parts;
  const most = Math.min(...parts.map((p) => p.length)) - 1;
  const shared = (at: (p: readonly string[], i: number) => string | undefined, limit: number) => {
    let n = 0;
    while (n < limit && parts.every((p) => at(p, n) === at(first, n))) n++;
    return n;
  };
  // One part is always left, also of a single address
  const end = addresses.length < 2 ? 0 : shared((p, i) => p[p.length - 1 - i], most);
  const start = shared((p, i) => p[i], most - end);
  const names = parts.map((p) => p.slice(start, p.length - end).join("/"));
  return unique(new Set(names).size === names.length && !names.includes("") ? names : addresses);
}

/** The name of each entry: its own, or what tells its address from the others that have none. */
export function namesFor(entries: readonly { readonly name?: string; readonly src?: string | null }[]): string[] {
  const named = namesOf(entries.flatMap((e) => (e.name === undefined ? [e.src ?? ""] : [])));
  let next = 0;
  return unique(entries.map((e) => e.name ?? named[next++] ?? ""));
}

/** "v1" and "v1 (2)" when both have the same name. */
export function unique(names: readonly string[]): string[] {
  const taken = new Set<string>();
  const last = new Map<string, number>();
  return names.map((name) => {
    let out = name;
    let n = last.get(name) ?? 1;
    while (taken.has(out)) out = `${name} (${++n})`;
    last.set(name, n);
    taken.add(out);
    return out;
  });
}

const VERSION = /^v\d+(?:[.-]\w+|[a-z_]\w*)?$/i;

/** The same operation in another version: "GET /v2/pets/{petId}" for "GET /v1/pets/{id}". */
export function sameOperation(operations: readonly Pick<DocsEntry, "method" | "path">[], name: string): string | undefined {
  const names = operations.map((o) => `${o.method} ${o.path}`);
  if (names.includes(name)) return name;
  const plain = (operation: string) => operation.split("/").filter((s) => !VERSION.test(s)).map((s) => (s.startsWith("{") && s.endsWith("}") ? "{}" : s)).join("/");
  const wanted = plain(name);
  return names.find((n) => plain(n) === wanted);
}
