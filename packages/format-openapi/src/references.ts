import { get, isArray, isObject, isString, keysTo, MOST_HOPS, type ApiGraph, type ApiReferences, type ApiUse, type Node, type PointerSegment, type Reference, type Step, type Target, type TraceHopSource } from "@apiward/engine";
import { hasAnchors } from "./assemble.ts";
import { operationsOf, typesFor, type Family } from "./types.ts";

/** Uses that are listed: thousands of paths can share a path item with thousands of operations. */
const MOST_OPERATIONS = 100_000;

/**
 * Every reference of the parts that the rules look at, and the operations that they start from.
 * What is in extensions and examples is data, and security requirements name their scheme without a reference.
 */
export function referencesOf(graph: ApiGraph, family: Family, version: string): ApiReferences {
  const references: Reference[] = [];
  if (graph.entry === undefined) return { uses: [], references };
  const { types, root } = typesFor(family);
  /** The first place of each node, by its type. */
  const seen = new Map<Node, Map<string, { readonly start: Target; readonly step: Step }>>();
  const schemas = get(get(graph.entry.root, "components"), "schemas");
  const entry = graph.entry;

  const named = (from: Target["doc"], value: string): Target | undefined => {
    const node = isObject(schemas) ? get(schemas, value) : undefined;
    if (node !== undefined) return { doc: entry, node, pointer: ["components", "schemas", value] };
    return /[#/.]/.test(value) ? graph.resolve(from, value) : undefined;
  };

  const starts: { readonly start: Target; readonly type: string }[] = [{ start: { doc: entry, node: entry.root, pointer: [] }, type: root }];
  // The list grows: what a reference leads to comes after the document that has it
  for (const { start, type: first } of starts) {
    const stack: { readonly step: Step; readonly type: string }[] = [{ step: { node: start.node, key: "" }, type: first }];
    for (let next = stack.pop(); next !== undefined; next = stack.pop()) {
      const { step, type } = next;
      const { node } = step;
      let places = seen.get(node);
      if (places === undefined) seen.set(node, (places = new Map()));
      const known = places.get(type);
      if (known !== undefined) {
        // Here again, but not through a reference: an alias
        if (step.up !== undefined) references.push({ start, at: step.up, path: undefined, to: { doc: known.start.doc, node, pointer: [...known.start.pointer, ...keysTo(known.step)] } });
        continue;
      }
      places.set(type, { start, step });
      const refer = (path: readonly PointerSegment[], to: Target | undefined) => {
        if (to === undefined) return;
        references.push({ start, at: step, path, to });
        starts.push({ start: to, type });
      };
      const def = types[type];
      if (def === undefined) continue;
      if (node.kind === "object") {
        const ref = get(node, "$ref");
        if (isString(ref)) {
          refer(["$ref"], graph.resolve(start.doc, ref.value, node));
          // Beside a reference, only these can have more
          if (type !== "PathItem" && (type !== "Schema" || !hasAnchors(version))) continue;
        }
        if (type === "Schema") {
          const dynamic = hasAnchors(version) ? get(node, "$dynamicRef") : undefined;
          if (isString(dynamic)) refer(["$dynamicRef"], graph.resolve(start.doc, dynamic.value, node));
          const discriminator = get(node, "discriminator");
          const mapping = get(discriminator, "mapping");
          if (isObject(mapping)) for (const e of mapping.entries) if (isString(e.value)) refer(["discriminator", "mapping", e.key], named(start.doc, e.value.value));
          const fallback = family === "3.2" ? get(discriminator, "defaultMapping") : undefined;
          if (isString(fallback)) refer(["discriminator", "defaultMapping"], named(start.doc, fallback.value));
        }
        for (let i = node.entries.length - 1; i >= 0; i--) {
          const e = node.entries[i] as (typeof node.entries)[number];
          // The rules don't look into it, but `diff` compares it
          const content = type === "Schema" && e.key === "contentSchema" && hasAnchors(version) ? type : undefined;
          const child = content ?? def.properties?.[e.key] ?? (def.keyPattern === undefined || def.keyPattern.test(e.key) ? def.additionalProperties : undefined);
          if (child !== undefined) stack.push({ step: { node: e.value, key: e.key, up: step }, type: child });
        }
      } else if (isArray(node) && def.items !== undefined) {
        for (let i = node.items.length - 1; i >= 0; i--) stack.push({ step: { node: node.items[i] as Node, key: i, up: step }, type: def.items });
      }
    }
  }
  return { ...usesOf(graph, entry, family), references };
}

function usesOf(graph: ApiGraph, entry: Target["doc"], family: Family): Pick<ApiReferences, "uses" | "incomplete"> {
  const uses: ApiUse[] = [];
  for (const section of ["paths", "webhooks"] as const) {
    const all = get(entry.root, section);
    if (!isObject(all)) continue;
    // A webhook is a request that the API sends
    const [request, response] = section === "paths" ? (["input", "output"] as const) : (["output", "input"] as const);
    for (const e of all.entries) {
      if (section === "paths" ? !e.key.startsWith("/") : e.key.startsWith("x-")) continue;
      const through: TraceHopSource[] = [];
      const methods = new Set<string>();
      const passed = new Set<Node>();
      let item: Target | undefined = { doc: entry, node: e.value, pointer: [section, e.key] };
      while (item !== undefined && !passed.has(item.node)) {
        const { doc, node, pointer }: Target = item;
        passed.add(node);
        const part = (at: readonly PointerSegment[], value: Node | undefined, flows: ApiUse["parts"][number]["flows"]) => (value === undefined ? [] : [{ target: { doc, node: value, pointer: [...pointer, ...at] }, flows }]);
        const shared = [...part(["parameters"], get(node, "parameters"), [undefined, request]), ...part(["servers"], get(node, "servers"), [undefined])];
        const here = through.length === 0 ? undefined : { doc: entry, pointer: [section, e.key] };
        uses.push({ name: e.key, doc: entry, pointer: [section, e.key], through: [...through], parts: part([], node, [undefined]), alone: true });
        for (const { method, path, node: operation } of operationsOf(node, family)) {
          if (methods.has(method)) continue; // one beside the reference
          methods.add(method);
          if (uses.length >= MOST_OPERATIONS) return { uses, incomplete: true };
          const inside = (key: string, flows: ApiUse["parts"][number]["flows"]) => part([...path, key], get(operation, key), flows);
          uses.push({
            name: `${method} ${e.key}`,
            ...(here ?? { doc, pointer: [...pointer, ...path] }),
            through: [...through],
            parts: [...part(path, operation, [undefined]), ...shared, ...inside("parameters", [request]), ...inside("requestBody", [request]), ...inside("responses", [response]), ...inside("callbacks", ["input", "output"])],
          });
        }
        const ref = get(node, "$ref");
        const to: Target | undefined = isString(ref) && through.length < MOST_HOPS ? graph.resolve(doc, ref.value, node) : undefined;
        if (to !== undefined) through.push({ doc, pointer: [...pointer, "$ref"], to });
        item = to;
      }
    }
  }
  return { uses };
}
