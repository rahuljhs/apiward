import { get, isArray, isObject, isString, type Fix, type Node, type Rule, type RuleContext } from "@apiward/engine";
import { complianceMeta } from "./meta.ts";
import { deref, here, str, type Located } from "./util.ts";

/** Rules for what only Swagger 2.0 has. */

interface Listed {
  /** The entry in the list, which can be a `$ref`. */
  readonly use: Located;
  readonly target: Located;
}

/** The parameters of an operation: its own, and those of its path that it doesn't replace. */
function parametersOf(ctx: RuleContext, operation: Located, pathItem: Node | undefined): { readonly own: Listed[]; readonly all: Listed[] } {
  const list = (owner: Located): Listed[] => {
    const items = get(owner.node, "parameters");
    if (!isArray(items)) return [];
    return items.items.flatMap((node, i) => {
      const use = { doc: owner.doc, node, pointer: [...owner.pointer, "parameters", i] };
      const target = deref(ctx, use);
      return target === undefined ? [] : [{ use, target }];
    });
  };
  const own = list(operation);
  const key = (p: Listed) => `${str(p.target.node, "in")} ${str(p.target.node, "name")}`;
  const replaced = new Set(own.map(key));
  const inherited = pathItem === undefined ? [] : list({ doc: operation.doc, node: pathItem, pointer: operation.pointer.slice(0, -1) });
  return { own, all: [...inherited.filter((p) => !replaced.has(key(p))), ...own] };
}

const isIn = (p: Listed, where: string) => str(p.target.node, "in") === where;

/** "There can be only one body parameter", and it can't be used with form parameters. */
export const bodyParameterUnique: Rule = {
  meta: complianceMeta(
    "2.0",
    "body-parameter-unique",
    "parameter-object",
    "A request has one body, so it is described by one body parameter or by form parameters. With more, tools keep one of them and drop the rest.",
  ),
  create: (ctx) => ({
    visit: {
      Operation: (_op, visit) => {
        const { all } = parametersOf(ctx, here(visit), visit.ancestors.at(-1)?.node);
        const bodies = all.filter((p) => isIn(p, "body"));
        const name = (p: Listed) => `"${str(p.target.node, "name") ?? "?"}"`;
        for (const extra of bodies.slice(1)) {
          ctx.reportAt(extra.use.doc, extra.use.pointer, extra.use.node, `Only one body parameter is allowed: ${name(extra)} comes after ${name(bodies[0] as Listed)}`);
        }
        const form = all.find((p) => isIn(p, "formData"));
        const body = bodies[0];
        if (form === undefined || body === undefined) return;
        ctx.reportAt(body.use.doc, body.use.pointer, body.use.node, `Body parameter ${name(body)} can't be used together with form parameters such as ${name(form)}`);
      },
    },
  }),
};

const FORM = /^application\/x-www-form-urlencoded\s*(;|$)/i;
const MULTIPART = /^multipart\/form-data\s*(;|$)/i;

/** A `file` parameter is sent as form data, and needs `consumes` to say so. */
export const fileParameterConsumes: Rule = {
  meta: complianceMeta(
    "2.0",
    "file-parameter-consumes",
    "parameter-object",
    "A file can only be sent in a form. Without the right `in` and `consumes`, clients send it in a way that the server doesn't expect, or not at all.",
  ),
  create: (ctx) => {
    const entry = ctx.graph.entry;
    const shared = get(entry?.root, "consumes");
    return {
      visit: {
        Operation: (op, visit) => {
          const { all } = parametersOf(ctx, here(visit), visit.ancestors.at(-1)?.node);
          const files = all.filter((p) => isIn(p, "formData") && str(p.target.node, "type") === "file");
          const first = files[0];
          if (first === undefined) return;
          const own = get(op, "consumes");
          const list = own ?? shared;
          const types = isArray(list) ? list.items.filter(isString).map((n) => n.value) : [];
          if (types.some((t) => MULTIPART.test(t) || FORM.test(t))) return;
          const label = `File parameter "${str(first.target.node, "name") ?? "?"}" needs "consumes" with "multipart/form-data"`;
          const fixes = (): Fix[] => [
            own === undefined
              ? { title: 'Add "consumes" with "multipart/form-data"', doc: visit.doc, change: { add: "consumes", value: ["multipart/form-data"], at: visit.pointer, after: ["operationId", "description", "summary", "tags"] } }
              : { title: 'Add "multipart/form-data" to "consumes"', doc: visit.doc, change: { append: "multipart/form-data", at: [...visit.pointer, "consumes"] } },
          ];
          if (isArray(own)) ctx.report(visit, { message: `${label} (it has ${types.map((t) => `"${t}"`).join(", ") || "none"})`, onKey: "consumes", fixes });
          else ctx.reportAt(first.use.doc, first.use.pointer, first.use.node, label, undefined, fixes);
        },
      },
    };
  },
};

/** `discriminator` names a property that MUST be defined in this schema and MUST be required. */
export function discriminatorMessage(schema: Node, name: string, defined: boolean): string {
  return defined || !isObject(schema) ? `Discriminator property "${name}" must be listed in "required"` : `Discriminator property "${name}" must be defined in "properties" and listed in "required"`;
}
