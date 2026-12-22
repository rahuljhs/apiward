import {
  get,
  isArray,
  isObject,
  isString,
  type Document,
  type Node,
  type PointerSegment,
  type Rule,
  type RuleContext,
} from "@apiward/engine";
import { operationsOf, type Family } from "../types.ts";
import { complianceMeta } from "./meta.ts";

interface Located {
  readonly doc: Document;
  readonly node: Node;
  readonly pointer: readonly PointerSegment[];
}

interface PathParam extends Located {
  readonly name: string;
}

/** Follow a `$ref` if the node is one; undefined if it can't be resolved. */
function deref(ctx: RuleContext, item: Located): Located | undefined {
  if (!isString(get(item.node, "$ref"))) return item;
  return ctx.resolve(item.doc, item.node);
}

/** `known` has the lists that were read: thousands of paths can refer to one path item. */
function pathParams(ctx: RuleContext, owner: Located, known: Map<Node, readonly PathParam[]>): readonly PathParam[] {
  const list = get(owner.node, "parameters");
  if (!isArray(list)) return [];
  const before = known.get(list);
  if (before !== undefined) return before;
  const out: PathParam[] = [];
  list.items.forEach((item, i) => {
    const p = deref(ctx, { doc: owner.doc, node: item, pointer: [...owner.pointer, "parameters", i] });
    if (p === undefined) return; // unresolved $ref: reported by ref-resolvable
    const name = get(p.node, "name");
    const where = get(p.node, "in");
    if (isString(name) && isString(where) && where.value === "path") out.push({ ...p, name: name.value });
  });
  known.set(list, out);
  return out;
}

export function pathParamsDeclared(family: Family): Rule {
  return {
    meta: complianceMeta(
      family,
      "path-params-declared",
      "path-templating",
      "Every {variable} in a path must be declared as a required path parameter, and every path parameter must appear in the path; otherwise generated clients and servers can't bind the URL.",
    ),
    create: (ctx) => {
      const reported = new Set<Node>();
      const shared: PathParam[] = [];
      const known = new Map<Node, readonly PathParam[]>();
      const checkRequired = (p: PathParam) => {
        const required = get(p.node, "required");
        if ((required?.kind === "scalar" && required.value === true) || reported.has(p.node)) return;
        reported.add(p.node);
        ctx.reportAt(p.doc, p.pointer, p.node, `Path parameter "${p.name}" must be marked "required: true"`, undefined, () => [
          { title: "Mark it as required", doc: p.doc, change: required === undefined ? { add: "required", value: true, at: p.pointer, after: ["in", "name"] } : { set: true, at: [...p.pointer, "required"] }, safe: true },
        ]);
      };
      return {
      visit: {
        // Shared parameters that no path may use. The official 3.2 schema misses an unused shared parameter that has "content"
        Parameter: (p, visit) => {
          const name = get(p, "name");
          const where = get(p, "in");
          const unseen = family === "2.0" ? visit.pointer[0] === "parameters" : family === "3.2" && visit.pointer[0] === "components" && get(p, "schema") === undefined;
          if (unseen && isString(name) && isString(where) && where.value === "path") {
            shared.push({ doc: visit.doc, node: p, pointer: visit.pointer, name: name.value });
          }
        },
        Paths: (paths, visit) => {
          if (!isObject(paths)) return;
          for (const entry of paths.entries) {
            if (!entry.key.startsWith("/")) continue;
            const template = entry.key;
            const names = [...template.matchAll(/\{([^{}]+)\}/g)].map((m) => m[1] as string);
            const inTemplate = new Set(names);
            if (family === "3.2" && inTemplate.size < names.length) {
              const twice = names.find((n, i) => names.indexOf(n) !== i);
              ctx.report(visit, { message: `Path "${template}" uses {${twice}} more than once`, onKey: template });
            }
            const item = deref(ctx, { doc: visit.doc, node: entry.value, pointer: [...visit.pointer, template] });
            if (item === undefined || !isObject(item.node)) continue;

            const shared = pathParams(ctx, item, known);
            const checked = new Set<Node>();
            const checkDeclared = (p: PathParam) => {
              if (checked.has(p.node)) return;
              checked.add(p.node);
              if (!inTemplate.has(p.name)) {
                ctx.reportAt(p.doc, p.pointer, p.node, `Path parameter "${p.name}" does not appear in the path template "${template}"`);
              }
              checkRequired(p);
            };
            shared.forEach(checkDeclared);

            for (const op of operationsOf(item.node, family)) {
              if (!isObject(op.node)) continue;
              const own = pathParams(ctx, { doc: item.doc, node: op.node, pointer: [...item.pointer, ...op.path] }, known);
              own.forEach(checkDeclared);
              const declared = new Set([...shared, ...own].map((p) => p.name));
              for (const name of inTemplate) {
                if (declared.has(name)) continue;
                ctx.reportAt(
                  item.doc,
                  [...item.pointer, ...op.path.slice(0, -1)],
                  op.path.length > 1 ? (get(item.node, "additionalOperations") as Node) : item.node,
                  `${op.method} ${template} uses {${name}} but declares no "in: path" parameter named "${name}"`,
                  op.path[op.path.length - 1] as string,
                  () => {
                    const parameter = { name, in: "path", required: true, ...(family === "2.0" ? { type: "string" } : { schema: { type: "string" } }) };
                    const at = [...item.pointer, ...op.path];
                    // One that can't be read may be this one
                    const unclear = [item.node, op.node].some((owner) => hasUnclear(ctx, item.doc, owner));
                    const decision = unclear ? { decision: true } : {};
                    const title = `Declare the path parameter "${name}"`;
                    return [
                      get(op.node, "parameters") === undefined
                        ? { title, doc: item.doc, change: { add: "parameters", value: [parameter], at, after: ["description", "summary", "operationId", "tags"] }, ...decision }
                        : { title, doc: item.doc, change: { append: parameter, at: [...at, "parameters"] }, ...decision },
                    ];
                  },
                );
              }
            }
          }
        },
      },
      end: () => shared.forEach(checkRequired),
      };
    },
  };
}

/** Whether a list of parameters has one without a usable name and place: misspelled, or a `$ref` that leads nowhere. */
function hasUnclear(ctx: RuleContext, doc: Document, owner: Node): boolean {
  const list = get(owner, "parameters");
  if (!isArray(list)) return false;
  return list.items.some((item) => {
    const p = isString(get(item, "$ref")) ? ctx.resolve(doc, item)?.node : item;
    const where = get(p, "in");
    return !isString(get(p, "name")) || !isString(where) || !["path", "query", "header", "cookie", "querystring", "body", "formData"].includes(where.value);
  });
}
