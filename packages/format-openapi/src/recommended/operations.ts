import { closest, get, getEntry, isArray, isObject, isString, type Fix, type Node, type Rule, type RuleContext, type Visit } from "@apiward/engine";
import { hasText, operationInfo, recommendedMeta } from "./meta.ts";

/** Report on the method key (`get:`) rather than the whole operation body. */
function reportOperation(ctx: RuleContext, visit: Visit, message: string, fixes?: () => readonly Fix[]): void {
  const parent = visit.ancestors[visit.ancestors.length - 1];
  if (parent !== undefined && typeof parent.key === "string") {
    ctx.reportAt(visit.doc, visit.pointer.slice(0, -1), parent.node, message, parent.key, fixes);
  } else {
    ctx.report(visit, { message, ...(fixes && { fixes }) });
  }
}

/** Operations a client calls (paths, 3.1 path items), as opposed to webhooks and callbacks the API sends. */
function isInbound(container: string): boolean {
  return container === "Paths" || container === "PathItemMap";
}

export const operationDescription: Rule = {
  meta: recommendedMeta(
    "operation-description",
    "docs",
    "warn",
    "Without a summary or description, readers of the docs and generated SDKs only see a method and a path; they have to guess what the operation does.",
  ),
  create: (ctx) => ({
    visit: {
      Operation: (op, visit) => {
        if (hasText(get(op, "summary")) || hasText(get(op, "description"))) return;
        reportOperation(ctx, visit, `${operationInfo(visit).label} has no summary or description`);
      },
    },
  }),
};

export const operationId: Rule = {
  meta: recommendedMeta(
    "operation-id",
    "design",
    "warn",
    "SDK generators, mocks and docs use operationId to name methods and links; without one they invent unstable names from the path.",
  ),
  create: (ctx) => {
    const used = new Set<string>();
    return {
      visit: {
        Operation: (op, visit) => {
          const info = operationInfo(visit);
          const id = get(op, "operationId");
          if (isString(id)) used.add(id.value);
          if (info.container === "Callback" || hasText(id)) return;
          reportOperation(ctx, visit, `${info.label} has no operationId`, () => {
            if (id !== undefined) return [];
            const name = suggestOperationId(info.method, info.path, used);
            return [{ title: `Add operationId "${name}"`, doc: visit.doc, change: { add: "operationId", value: name, at: visit.pointer, after: ["tags", "summary"] } }];
          });
        },
      },
    };
  },
};

/** GET /pets/{petId}/toys → getPetsByPetIdToys, with a number if that is taken. */
export function suggestOperationId(method: string, path: string, used: ReadonlySet<string>): string {
  const words = path.split("/").flatMap((s) => s.split(/(?=\{)|(?<=\})/)).flatMap((s) => (/^\{.*\}$/.test(s) ? ["by", ...s.split(/[^A-Za-z0-9]+/)] : s.split(/[^A-Za-z0-9]+/))).filter((w) => w !== "");
  const base = method.toLowerCase().replace(/[^a-z0-9]/g, "") + words.map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join("");
  let id = base;
  for (let n = 2; used.has(id); n++) id = `${base}${n}`;
  return id;
}

const ERROR_4XX = /^4(?:\d\d|XX)$/i;
const SUCCESS = /^(?:[23](?:\d\d|XX)|101)$/i;

export const errorResponses: Rule = {
  meta: recommendedMeta(
    "error-responses",
    "design",
    "warn",
    "Clients need to know what a failed request looks like (validation errors, not found, unauthorized) to handle it; `default` alone doesn't say which client errors can happen.",
  ),
  create: (ctx) => ({
    visit: {
      Operation: (op, visit) => {
        const info = operationInfo(visit);
        if (!isInbound(info.container)) return;
        const responses = get(op, "responses");
        if (!isObject(responses)) return; // missing responses: a compliance rule reports it
        if (responses.entries.some((e) => ERROR_4XX.test(e.key))) return;
        const hasDefault = getEntry(responses, "default") !== undefined;
        reportOperation(
          ctx,
          visit,
          hasDefault
            ? `${info.label} documents no 4xx (client error) responses, only "default"`
            : `${info.label} documents no error responses (4xx)`,
        );
      },
    },
  }),
};

export const successResponse: Rule = {
  meta: recommendedMeta(
    "success-response",
    "design",
    "warn",
    "Every operation should say what success looks like (a 2xx or 3xx response); otherwise clients can't tell which responses to expect when things work.",
  ),
  create: (ctx) => ({
    visit: {
      Operation: (op, visit) => {
        const info = operationInfo(visit);
        if (info.container === "Callback") return;
        const responses = get(op, "responses");
        if (!isObject(responses) || responses.entries.length === 0) return;
        if (responses.entries.some((e) => SUCCESS.test(e.key))) return;
        reportOperation(ctx, visit, `${info.label} documents no success response (2xx or 3xx)`);
      },
    },
  }),
};

export const operationTags: Rule = {
  meta: recommendedMeta(
    "operation-tags",
    "docs",
    "info",
    "Tags group operations in docs and SDKs; untagged operations end up in a catch-all section.",
  ),
  create: (ctx) => ({
    visit: {
      Operation: (op, visit) => {
        const info = operationInfo(visit);
        if (!isInbound(info.container) && info.container !== "Webhooks") return;
        const tags = get(op, "tags");
        if (isArray(tags) && tags.items.length > 0) return;
        reportOperation(ctx, visit, `${info.label} has no tags`);
      },
    },
  }),
};

/** Tags used by operations must be declared in the top-level `tags` list (once per API when there is no list). */
export const tagsDefined: Rule = {
  meta: recommendedMeta(
    "tags-defined",
    "docs",
    "warn",
    "The top-level tags list gives each group its description and order in the docs; a tag missing from it is usually a typo or a forgotten entry.",
  ),
  create: (ctx) => {
    const root = ctx.graph.entry?.root;
    const declaredNode = get(root, "tags");
    const declared = new Set<string>();
    if (isArray(declaredNode)) for (const t of declaredNode.items) { const n = get(t, "name"); if (isString(n)) declared.add(n.value); }
    const undeclared = new Set<string>();
    const tagFixes = (tag: string, at: Visit["pointer"], visit: Visit): Fix[] => {
      const entry = ctx.graph.entry;
      return [
        ...closest(tag, declared).map((k): Fix => ({ title: `Change to "${k}"`, doc: visit.doc, change: { set: k, at } })),
        ...(entry !== undefined ? [{ title: `Declare the tag "${tag}"`, doc: entry, change: { append: { name: tag }, at: ["tags"] } }] : []),
      ];
    };
    return {
      visit: {
        Operation: (op, visit) => {
          const tags = get(op, "tags");
          if (!isArray(tags)) return;
          tags.items.forEach((t, i) => {
            if (!isString(t) || declared.has(t.value)) return;
            if (!isArray(declaredNode)) {
              undeclared.add(t.value);
              return;
            }
            ctx.report(visit, { message: `Tag "${t.value}" is not declared in the top-level tags list`, node: t, path: ["tags", i], fixes: () => tagFixes(t.value, [...visit.pointer, "tags", i], visit) });
          });
        },
      },
      end: () => {
        const entry = ctx.graph.entry;
        if (entry === undefined || undeclared.size === 0) return;
        const names = [...undeclared].sort();
        const shown = names.slice(0, 5).map((n) => `"${n}"`).join(", ") + (names.length > 5 ? ` and ${names.length - 5} more` : "");
        ctx.reportAt(entry, [], entry.root, `Operations use tags (${shown}) but there is no top-level tags list to describe them`);
      },
    };
  },
};

export const tagUnused: Rule = {
  meta: recommendedMeta(
    "tag-unused",
    "docs",
    "info",
    "A declared tag that no operation uses shows up as an empty section in the docs; it is usually left over from a removed endpoint.",
  ),
  create: (ctx) => {
    const used = new Set<string>();
    return {
      visit: {
        Operation: (op) => {
          const tags = get(op, "tags");
          if (isArray(tags)) for (const t of tags.items) if (isString(t)) used.add(t.value);
        },
      },
      end: () => {
        const entry = ctx.graph.entry;
        const tags = get(entry?.root, "tags");
        if (entry === undefined || !isArray(tags)) return;
        // 3.2: a tag that groups used tags is used too
        const parents = new Map(tags.items.flatMap((t) => { const n = get(t, "name"); const p = get(t, "parent"); return isString(n) && isString(p) ? [[n.value, p.value]] : []; }));
        for (const name of [...used]) for (let p = parents.get(name); p !== undefined && !used.has(p); p = parents.get(p)) used.add(p);
        tags.items.forEach((t, i) => {
          const name = get(t, "name");
          if (isString(name) && !used.has(name.value)) {
            ctx.reportAt(entry, ["tags", i, "name"], name, `Tag "${name.value}" is declared but no operation uses it`);
          }
        });
      },
    };
  },
};

export const securityDefined: Rule = {
  meta: recommendedMeta(
    "security-defined",
    "security",
    "warn",
    "An operation without a security requirement is public. If that's intended, say so with `security: []`; otherwise clients and gateways don't know how to authenticate.",
  ),
  create: (ctx) => {
    const rootSecurity = get(ctx.graph.entry?.root, "security");
    const globallySecured = isArray(rootSecurity) && rootSecurity.items.length > 0;
    const unsecured: { visit: Visit; label: string }[] = [];
    let anySecured = globallySecured;
    return {
      visit: {
        Operation: (op, visit) => {
          const info = operationInfo(visit);
          if (!isInbound(info.container)) return;
          const security = get(op, "security");
          if (security !== undefined) {
            if (isArray(security) && security.items.length > 0) anySecured = true;
            return; // explicit, including `security: []` (intentionally public)
          }
          if (!globallySecured) unsecured.push({ visit, label: info.label });
        },
      },
      end: () => {
        const entry = ctx.graph.entry;
        if (entry === undefined || unsecured.length === 0) return;
        if (!anySecured) {
          ctx.reportAt(
            entry,
            [],
            entry.root,
            "No operation declares security; add a top-level `security` requirement, or `security: []` on operations that are meant to be public",
          );
          return;
        }
        for (const u of unsecured) {
          reportOperation(ctx, u.visit, `${u.label} has no security requirement (add one, or \`security: []\` if it is meant to be public)`, () => [
            { title: "Mark as public (security: [])", doc: u.visit.doc, change: { add: "security", value: [], at: u.visit.pointer, after: ["parameters", "description", "summary", "operationId"] }, decision: true },
          ]);
        }
      },
    };
  },
};

function hasSunsetHeader(op: Node, ctx: RuleContext, visit: Visit): boolean {
  const responses = get(op, "responses");
  if (!isObject(responses)) return false;
  for (const { value } of responses.entries) {
    const response = ctx.resolve(visit.doc, value)?.node ?? value;
    const headers = get(response, "headers");
    if (isObject(headers) && headers.entries.some((h) => h.key.toLowerCase() === "sunset")) return true;
  }
  return false;
}

export const deprecatedOperationExplained: Rule = {
  meta: recommendedMeta(
    "deprecated-operation-explained",
    "lifecycle",
    "warn",
    "Deprecating an operation only helps if clients learn what to use instead and until when it works: say so in the description, or announce a Sunset date.",
  ),
  create: (ctx) => ({
    visit: {
      Operation: (op, visit) => {
        const deprecated = get(op, "deprecated");
        if (deprecated?.kind !== "scalar" || deprecated.value !== true) return;
        if (hasText(get(op, "description")) || get(op, "x-sunset") !== undefined || hasSunsetHeader(op, ctx, visit)) return;
        reportOperation(
          ctx,
          visit,
          `${operationInfo(visit).label} is deprecated without saying why or what replaces it (add a description, an x-sunset date or a Sunset response header)`,
        );
      },
    },
  }),
};
