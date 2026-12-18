import { get, isArray, isObject, isString, type Node, type Rule, type Visit } from "@apiward/engine";
import { complianceMeta } from "./meta.ts";
import { definesOptional } from "./structure.ts";
import { here, listItems, str, type Located } from "./util.ts";

/** Rules for things that only exist in OpenAPI 3.2. */

/** `in: querystring` describes the whole query string: with `content`, at most once, and not together with `in: query`. */
export const querystringParameterValid: Rule = {
  meta: complianceMeta(
    "3.2",
    "querystring-parameter-valid",
    "parameter-locations",
    "A querystring parameter describes the whole query string, so a second one, or single query parameters next to it, describe the same part of the URL twice.",
  ),
  create: (ctx) => {
    /** Parameters by name and location, so an operation's parameter replaces the path's. */
    const params = (owner: Located) => new Map(listItems(ctx, owner, "parameters").map((p) => [`${str(p.node, "in")}:${str(p.node, "name")}`, str(p.node, "in")]));
    const problem = (all: ReadonlyMap<string, string | undefined>): string | undefined => {
      const count = (where: string) => [...all.values()].filter((w) => w === where).length;
      if (count("querystring") > 1) return 'Only one "in: querystring" parameter is allowed: it describes the whole query string';
      if (count("querystring") === 1 && count("query") > 0) return 'An "in: querystring" parameter describes the whole query string, so it can\'t be combined with "in: query" parameters';
      return undefined;
    };
    const report = (visit: Visit, message: string | undefined) => {
      if (message !== undefined) ctx.report(visit, { message, onKey: "parameters" });
    };
    return {
      visit: {
        PathItem: (_n, visit) => report(visit, problem(params(here(visit)))),
        Operation: (op, visit) => {
          if (get(op, "parameters") === undefined) return;
          let depth = 1;
          while (depth <= visit.ancestors.length && visit.ancestors[visit.ancestors.length - depth]?.type !== "PathItem") depth++;
          const item = visit.ancestors[visit.ancestors.length - depth]?.node;
          const shared = item === undefined ? new Map<string, string | undefined>() : params({ doc: visit.doc, node: item, pointer: visit.pointer.slice(0, -depth) });
          if (problem(shared) !== undefined) return; // already reported on the path
          report(visit, problem(new Map([...shared, ...params(here(visit))])));
        },
        Parameter: (p, visit) => {
          if (str(p, "in") !== "querystring" || get(p, "schema") === undefined) return;
          ctx.report(visit, { message: `Parameter "${str(p, "name") ?? "?"}" is "in: querystring", so it must use "content", not "schema"`, onKey: "schema" });
        },
      },
    };
  },
};

/** A tag's `parent` is a declared tag, and parents don't form a circle. */
export const tagParentValid: Rule = {
  meta: complianceMeta(
    "3.2",
    "tag-parent-valid",
    "tag-parent",
    "Docs build their menu from tag parents; a parent that doesn't exist, or a circle of parents, leaves tags without a place in it.",
  ),
  create: (ctx) => ({
    visit: {
      Root: (root, visit) => {
        const tags = get(root, "tags");
        if (!isArray(tags)) return;
        const parents = new Map<string, string | undefined>();
        for (const t of tags.items) {
          const name = str(t, "name");
          if (name !== undefined) parents.set(name, str(t, "parent"));
        }
        const inCircle = new Set<string>();
        tags.items.forEach((t, i) => {
          const name = str(t, "name");
          const parent = get(t, "parent");
          if (name === undefined || !isString(parent)) return;
          const report = (message: string) => ctx.report(visit, { node: parent, path: ["tags", i, "parent"], message });
          if (!parents.has(parent.value)) {
            report(`Tag "${name}" has the parent "${parent.value}", which is not in the tags list`);
            return;
          }
          if (inCircle.has(name)) return;
          const chain = [name];
          for (let p: string | undefined = parent.value; p !== undefined && chain.length <= parents.size; p = parents.get(p)) {
            chain.push(p);
            if (p !== name) continue;
            for (const c of chain) inCircle.add(c);
            report(`Tag parents form a circle: ${chain.map((c) => `"${c}"`).join(" → ")}`);
            return;
          }
        });
      },
    },
  }),
};

/** An optional discriminating property needs a `defaultMapping`. */
export const discriminatorDefaultMapping: Rule = {
  meta: complianceMeta(
    "3.2",
    "discriminator-default-mapping",
    "discriminator-default-mapping",
    "When the discriminating property may be missing, defaultMapping says which schema applies then; without it, clients can't tell how to read such a payload.",
  ),
  create: (ctx) => ({
    visit: {
      Schema: (schema: Node, visit) => {
        const disc = get(schema, "discriminator");
        const name = str(disc, "propertyName");
        if (!isObject(disc) || name === undefined || get(disc, "defaultMapping") !== undefined) return;
        if (!definesOptional(ctx, visit.doc, schema, name)) return;
        ctx.report(visit, { node: disc, path: ["discriminator"], message: `Discriminator property "${name}" is optional, so the discriminator needs a "defaultMapping" (or list "${name}" in "required")` });
      },
    },
  }),
};
