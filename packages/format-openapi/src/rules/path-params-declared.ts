import {
  get,
  getEntry,
  isArray,
  isObject,
  isString,
  type Document,
  type Node,
  type PointerSegment,
  type Rule,
  type RuleContext,
} from "@apiward/engine";
import { HTTP_METHODS, type Family } from "../types.ts";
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

function pathParams(ctx: RuleContext, owner: Located): PathParam[] {
  const list = get(owner.node, "parameters");
  if (!isArray(list)) return [];
  const out: PathParam[] = [];
  list.items.forEach((item, i) => {
    const p = deref(ctx, { doc: owner.doc, node: item, pointer: [...owner.pointer, "parameters", i] });
    if (p === undefined) return; // unresolved $ref: reported by ref-resolvable
    const name = get(p.node, "name");
    const where = get(p.node, "in");
    if (isString(name) && isString(where) && where.value === "path") out.push({ ...p, name: name.value });
  });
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
    create: (ctx) => ({
      visit: {
        Paths: (paths, visit) => {
          if (!isObject(paths)) return;
          for (const entry of paths.entries) {
            if (!entry.key.startsWith("/")) continue;
            const template = entry.key;
            const inTemplate = new Set([...template.matchAll(/\{([^{}]+)\}/g)].map((m) => m[1] as string));
            const item = deref(ctx, { doc: visit.doc, node: entry.value, pointer: [...visit.pointer, template] });
            if (item === undefined || !isObject(item.node)) continue;

            const shared = pathParams(ctx, item);
            const checked = new Set<Node>();
            const checkDeclared = (p: PathParam) => {
              if (checked.has(p.node)) return;
              checked.add(p.node);
              if (!inTemplate.has(p.name)) {
                ctx.reportAt(p.doc, p.pointer, p.node, `Path parameter "${p.name}" does not appear in the path template "${template}"`);
              }
              const required = get(p.node, "required");
              if (!(required?.kind === "scalar" && required.value === true)) {
                ctx.reportAt(p.doc, p.pointer, p.node, `Path parameter "${p.name}" must be marked "required: true"`);
              }
            };
            shared.forEach(checkDeclared);

            for (const method of HTTP_METHODS) {
              const op = getEntry(item.node, method);
              if (op === undefined || !isObject(op.value)) continue;
              const own = pathParams(ctx, { doc: item.doc, node: op.value, pointer: [...item.pointer, method] });
              own.forEach(checkDeclared);
              const declared = new Set([...shared, ...own].map((p) => p.name));
              for (const name of inTemplate) {
                if (declared.has(name)) continue;
                ctx.reportAt(
                  item.doc,
                  item.pointer,
                  item.node,
                  `${method.toUpperCase()} ${template} uses {${name}} but declares no "in: path" parameter named "${name}"`,
                  method,
                );
              }
            }
          }
        },
      },
    }),
  };
}
