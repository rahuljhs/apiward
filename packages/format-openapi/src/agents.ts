/** `apiward:agents`: rules for APIs whose operations become the tools of AI agents. */
import { get, isArray, isObject, isString, type Category, type Node, type Rule, type RuleContext, type Severity } from "@apiward/engine";
import { child, entries, follow, text, type Place } from "./kong/api.ts";
import { operationsOf, type Family } from "./types.ts";

const DOCS = "https://github.com/rahuljhs/apiward/blob/main/docs/agents.md";
const LONGEST = 64;
/** A schema with more parts than this isn't judged. */
const MOST_PARTS = 200;

interface Operation extends Place {
  readonly method: string;
  readonly item: Place;
}

interface Api {
  readonly ctx: RuleContext;
  readonly family: Family;
  /** Each once: thousands of paths can lead to one path item with thousands of operations. */
  readonly operations: readonly Operation[];
}

/** `undefined`: a part of it isn't known, such as a file that wasn't loaded. */
type Answer = boolean | undefined;

function rule(name: string, category: Category, severity: Severity, why: string, howToFix: string, run: (api: Api) => void): (family: Family) => Rule {
  return (family) => ({
    meta: { id: `agents/${name}`, category, severity, formats: ["openapi"], why, howToFix, docs: `${DOCS}#agents${name}` },
    create: (ctx) => ({ visit: {}, end: () => run({ ctx, family, operations: operations(ctx, family) }) }),
  });
}

/** Only what `paths` leads to: webhooks and callbacks are calls that the API makes, and can share a path item with it. */
function operations(ctx: RuleContext, family: Family): Operation[] {
  const doc = ctx.graph.entry;
  const start = doc === undefined ? undefined : get(doc.root, "paths");
  if (doc === undefined || start === undefined) return [];
  const paths = follow(ctx, { doc, pointer: ["paths"], node: start });
  const isNew = unseen();
  return entries(paths.node)
    .filter((e) => e.key.startsWith("/"))
    .map((e) => follow(ctx, { doc: paths.doc, pointer: [...paths.pointer, e.key], node: e.value }))
    .filter(isNew)
    .flatMap((item) => operationsOf(item.node, family).map((o) => ({ ...follow(ctx, { doc: item.doc, pointer: [...item.pointer, ...o.path], node: o.node }), method: o.method, item })))
    .filter(isNew);
}

function unseen(): (p: Place) => boolean {
  const seen = new Set<Node>();
  return ({ node }) => !seen.has(node) && seen.add(node) !== undefined;
}

/** Marks the key of a place, and not all that is in it. */
function report({ ctx }: Api, p: Place, message: string): void {
  const key = p.pointer.at(-1);
  const owner = child({ doc: p.doc, pointer: [], node: p.doc.root }, ...p.pointer.slice(0, -1));
  if (owner !== undefined && isObject(owner.node) && key !== undefined) ctx.reportAt(p.doc, owner.pointer, owner.node, message, String(key));
  else ctx.reportAt(p.doc, p.pointer, p.node, message);
}

/** Remembers what was found out about a node: many schemas can share a large part. */
function remember<T>(find: (p: Place) => T): (p: Place) => T {
  const known = new Map<Node, T>();
  return (p) => {
    if (!known.has(p.node)) known.set(p.node, find(p));
    return known.get(p.node) as T;
  };
}

// ---------------------------------------------------------------------------
// Schemas

interface Budget {
  left: number;
}

/** Whether a schema is what `own` looks for, by itself, by what it refers to or its `allOf`, or in each `oneOf` or `anyOf` variant. */
function holds(api: Api, p: Place, own: (p: Place) => Answer, budget: Budget): Answer {
  if (--budget.left < 0) return undefined;
  const ref = isString(get(p.node, "$ref"));
  // Before OpenAPI 3.1, nothing next to a `$ref` counts
  const alone = ref && (api.family === "2.0" || api.family === "3.0");
  const answers: Answer[] = [alone ? false : own(p)];
  if (answers[0] === true) return true;
  const inside = (q: Place) => holds(api, q, own, budget);
  if (ref) {
    const target = api.ctx.resolve(p.doc, p.node);
    answers.push(target === undefined ? undefined : inside({ doc: target.doc, pointer: target.pointer, node: target.node }));
  }
  if (!alone) {
    if (get(p.node, "$dynamicRef") !== undefined) answers.push(undefined);
    for (const part of list(p, "allOf")) {
      if (answers.includes(true) || budget.left < 0) break;
      answers.push(inside(part));
    }
    for (const key of ["oneOf", "anyOf"]) {
      const variants: Answer[] = [];
      for (const v of list(p, key)) {
        if (budget.left < 0) return undefined;
        if (text(get(v.node, "type")) === "null") continue;
        variants.push(inside(v));
        if (variants.at(-1) === false) break;
      }
      if (variants.length > 0) answers.push(variants.includes(false) ? false : variants.includes(undefined) ? undefined : true);
    }
  }
  return answers.includes(true) ? true : answers.includes(undefined) ? undefined : false;
}
const ask = (api: Api, p: Place, own: (p: Place) => Answer) => holds(api, p, own, { left: MOST_PARTS });

function list(p: Place, key: string): Place[] {
  const node = get(p.node, key);
  return isArray(node) ? node.items.map((item, i) => ({ doc: p.doc, pointer: [...p.pointer, key, i], node: item })) : [];
}

const isJson = (type: string) => /^[^/;]+\/(?:[^/;]+\+)?json\s*(?:;|$)/i.test(type);

/** The JSON schemas of a response or a request body. */
function schemas(api: Api, p: Place): Place[] {
  if (api.family === "2.0") return [child(p, "schema")].filter((x) => x !== undefined);
  return entries(get(p.node, "content")).flatMap((e) => (isJson(e.key) ? [child(follow(api.ctx, { doc: p.doc, pointer: [...p.pointer, "content", e.key], node: e.value }), "schema")] : [])).filter((x) => x !== undefined);
}

function responses(api: Api, o: Operation, status: RegExp): Place[] {
  return entries(get(o.node, "responses")).flatMap((e) => (status.test(e.key) ? [follow(api.ctx, { doc: o.doc, pointer: [...o.pointer, "responses", e.key], node: e.value })] : []));
}

/** "page[limit]", "page_limit" and "pageLimit" are the same name. */
const simple = (name: string) => name.slice(0, 100).toLowerCase().replace(/[^a-z\d]/g, "");
const isTrue = (n: Node | undefined) => n?.kind === "scalar" && n.value === true;
const isFalse = (n: Node | undefined) => n?.kind === "scalar" && n.value === false;

/** The first parameter that `is` accepts, of the operation or else of its path. */
function parameterFinder(api: Api, is: (p: Node) => boolean): (o: Operation) => Place | undefined {
  const inList = remember((owner) => list(owner, "parameters").map((p) => follow(api.ctx, p)).find((p) => is(p.node)));
  return (o) => inList(o) ?? inList(o.item);
}

// ---------------------------------------------------------------------------
// Rules

const operationIdIsToolName = rule(
  "operation-id-is-tool-name",
  "naming",
  "error",
  "Tools for AI agents take the operationId as the name of the tool. Most allow 1 to 64 letters, digits, '_' and '-', and refuse a tool with another name, or all tools of the API.",
  "Use only letters, digits, '_' and '-', at most 64 of them, such as `addThing`. If generated clients already use the old name, their method is renamed too.",
  ({ ctx, operations }) => {
    for (const { doc, pointer, node } of operations) {
      const id = get(node, "operationId");
      if (!isString(id) || id.value === "") continue; // there is another rule for that
      const problem = id.value.length > LONGEST ? `it has ${id.value.length} characters, and ${LONGEST} is a common limit` : /^[A-Za-z0-9_-]+$/.test(id.value) ? undefined : "it has other characters than letters, digits, '_' and '-'";
      if (problem !== undefined) ctx.reportAt(doc, [...pointer, "operationId"], id, `operationId "${id.value}" can't be the name of a tool: ${problem}`);
    }
  },
);

/** Names of a key that makes a request safe to repeat: `Idempotency-Key`, `Repeatability-Request-ID`, `clientToken`. */
const isRepeatKey = (name: string) => /idempoten|repeatabilityrequestid|^client(?:request)?token$/.test(simple(name));

const createIsRepeatable = rule(
  "create-is-repeatable",
  "design",
  "warn",
  "When an answer gets lost, an agent sends the request again. Without a key by which the API recognizes the second one, that makes two orders, or two payments.",
  "Add a required header parameter `Idempotency-Key`, and answer a second request with the same key like the first one. Waive this where a second request does no harm.",
  (api) => {
    const find = parameterFinder(api, (p) => /^(?:header|query)$/.test(text(get(p, "in")) ?? "") && isRepeatKey(text(get(p, "name")) ?? ""));
    /** A key in the body: whether it is there, or has to be. */
    const keyed = (required: boolean) =>
      remember(({ node }): Answer => {
        const needed = new Set(isArray(get(node, "required")) ? (get(node, "required") as { items: readonly Node[] }).items.map(text) : []);
        return required ? [...needed].some((k) => k !== undefined && isRepeatKey(k)) : entries(get(node, "properties")).some((e) => isRepeatKey(e.key));
      });
    const bodiesOf = bodyFinder(api);
    const [has, needs] = [keyed(false), keyed(true)];
    for (const o of api.operations) {
      // One that only searches or calculates answers with 200
      if (o.method !== "POST" || get(get(o.node, "responses"), "201") === undefined) continue;
      const key = find(o);
      if (key !== undefined) {
        if (!isTrue(get(key.node, "required"))) report(api, o, `"${text(get(key.node, "name"))}" makes this request safe to repeat, but it isn't required, so an agent can leave it out`);
        continue;
      }
      const bodies = bodiesOf(o);
      const answers = bodies.map((b) => (ask(api, b, needs) === false ? false : true));
      if (answers.length > 0 && !answers.includes(false)) continue;
      const optional = bodies.some((b) => ask(api, b, has) !== false);
      report(api, o, optional ? "The key in the body that makes this request safe to repeat isn't required, so an agent can leave it out" : "This creates something, and has no key such as a required `Idempotency-Key` header that makes it safe to repeat");
    }
  },
);

/** Finds the JSON schemas that the body of a request can have. */
function bodyFinder(api: Api): (o: Operation) => Place[] {
  const find = parameterFinder(api, (p) => text(get(p, "in")) === "body");
  return (o) => {
    const body = api.family === "2.0" ? find(o) : child(o, "requestBody");
    return body === undefined ? [] : schemas(api, follow(api.ctx, body));
  };
}

const CODES = new Set(["code", "type", "errorcode", "errortype"]);
const ERRORS = new Set(["error", "errors"]);

const errorHasCode = rule(
  "error-has-code",
  "design",
  "info",
  "An agent decides by the error what to do next: correct the request, wait, or ask. A text for people can change at any time, and a status such as 409 has several reasons.",
  "Describe a property `code` with a fixed value for each reason, or a `type` as in RFC 9457 that isn't always `about:blank`.",
  (api) => {
    const named = (deep: number): ((p: Place) => Answer) =>
      remember((p) => {
        let answer: Answer = false;
        for (const e of entries(get(p.node, "properties"))) {
          const name = simple(e.key);
          if (CODES.has(name) && !alwaysBlank(e.value)) return true;
          if (deep === 0 || !ERRORS.has(name)) continue;
          const inner: Place = { doc: p.doc, pointer: [...p.pointer, "properties", e.key], node: e.value };
          const found = [ask(api, inner, levels[deep - 1] as (p: Place) => Answer), ...listsIn(api, inner).map((x) => (x === undefined ? undefined : ask(api, x, levels[deep - 1] as (p: Place) => Answer)))];
          if (found.includes(true)) return true;
          if (found.includes(undefined)) answer = undefined;
        }
        return answer;
      });
    const levels: ((p: Place) => Answer)[] = [];
    for (const deep of [0, 1, 2]) levels.push(named(deep));
    const isNew = unseen();
    for (const o of api.operations) for (const r of responses(api, o, /^(?:[45]..|default)$/i)) {
      if (!isNew(r)) continue;
      const bad = schemas(api, r).find((s) => ask(api, s, levels[2] as (p: Place) => Answer) === false);
      if (bad !== undefined && isNew(bad)) report(api, bad, "This error has no machine-readable `code` or `type` that says what went wrong");
    }
  },
);

/** The schema of the items, if this is a list. */
function listsIn(api: Api, p: Place): (Place | undefined)[] {
  const at = follow(api.ctx, p);
  if (isString(get(at.node, "$ref"))) return [undefined];
  const items = child(at, "items");
  return items === undefined ? [] : [items];
}

function alwaysBlank(schema: Node): boolean {
  const only = get(schema, "enum");
  const value = get(schema, "const") ?? (isArray(only) && only.items.length === 1 ? only.items[0] : undefined);
  return text(value) === "about:blank";
}

/** Names of the property with the list, in an answer that has more than the list. */
const LISTS = new Set(["data", "items", "results", "values", "records", "entries", "list", "content", "elements", "rows", "hits", "matches"]);
const LIMITS = new Set(["limit", "pagelimit", "pagesize", "perpage", "maxresults", "maxitems", "maxresultcount", "size", "count", "top", "first", "take", "resultsperpage", "itemsperpage", "maxpagesize"]);

const listHasLimit = rule(
  "list-has-limit",
  "design",
  "info",
  "Everything that an operation answers goes into the context of an agent. A list without a limit can fill it, which is slow and expensive, or fails.",
  "Add a query parameter `limit` with a `maximum`, and a `default` for requests without it. If the list is always short, say so with `maxItems`.",
  (api) => {
    const find = parameterFinder(api, (p) => text(get(p, "in")) === "query" && LIMITS.has(simple(text(get(p, "name")) ?? "")));
    const hasMaximum = remember(({ node }): Answer => ["maximum", "exclusiveMaximum", "enum", "const"].some((k) => get(node, k) !== undefined && !isFalse(get(node, k))));
    const isList = remember(({ node }): Answer => {
      const type = get(node, "type");
      return text(type) === "array" || (isArray(type) && type.items.some((t) => text(t) === "array")) || (type === undefined && get(node, "items") !== undefined);
    });
    const isShort = remember(({ node }): Answer => get(node, "maxItems") !== undefined);
    /** A list without `maxItems`, by itself or as the property that has the results. */
    const isLong = (p: Place) => ask(api, p, isList) === true && ask(api, p, isShort) === false;
    const hasLong = remember((p): Answer => entries(get(p.node, "properties")).some((e) => LISTS.has(simple(e.key)) && isLong({ doc: p.doc, pointer: [...p.pointer, "properties", e.key], node: e.value })));
    const isEndless = remember((s) => isLong(s) || ask(api, s, hasLong) === true);
    const endless = remember((r) => schemas(api, r).some(isEndless));
    const isNew = unseen();
    for (const o of api.operations) {
      if (o.method !== "GET" || !responses(api, o, /^2..$/).some(endless)) continue;
      const limit = find(o);
      if (limit === undefined) {
        report(api, o, "This answers with a list, and has no `limit` parameter or `maxItems`");
        continue;
      }
      const schema = api.family === "2.0" ? limit : child(limit, "schema");
      if (schema !== undefined && ask(api, schema, hasMaximum) === false && isNew(limit)) report(api, limit, `"${text(get(limit.node, "name"))}" has no \`maximum\`, so an agent can ask for any number`);
    }
  },
);

const bodyRefusesUnknown = rule(
  "body-refuses-unknown",
  "design",
  "info",
  "Agents sometimes make up a field, or misspell one. An API that ignores it answers as if all went well, and the agent never learns that a part of its request was lost.",
  "Write `additionalProperties: false`, or `unevaluatedProperties: false` next to `allOf` from OpenAPI 3.1 on, and answer unknown fields with an error.",
  (api) => {
    const keys = api.family === "2.0" || api.family === "3.0" ? ["additionalProperties"] : ["additionalProperties", "unevaluatedProperties"];
    // With a schema, other fields are what the body is for
    const isClosed = remember(({ node }): Answer => keys.some((k) => isFalse(get(node, k)) || (isObject(get(node, k)) && entries(get(node, k)).length > 0)));
    const hasFields = remember(({ node }): Answer => entries(get(node, "properties")).length > 0);
    const bodiesOf = bodyFinder(api);
    const isNew = unseen();
    for (const o of api.operations) for (const body of bodiesOf(o)) {
      // The schema itself is the place to change, and several operations can use it
      const at = follow(api.ctx, body);
      const schema = api.family === "2.0" || api.family === "3.0" || entries(body.node).length === 1 ? at : body;
      if (isNew(schema) && ask(api, schema, hasFields) === true && ask(api, schema, isClosed) === false) report(api, schema, "This request body doesn't refuse unknown fields");
    }
  },
);

const ALL = [operationIdIsToolName, createIsRepeatable, errorHasCode, listHasLimit, bodyRefusesUnknown];
const rulesOf = (family: Family): readonly Rule[] => ALL.map((make) => make(family));
const RULES: Record<Family, readonly Rule[]> = { "2.0": rulesOf("2.0"), "3.0": rulesOf("3.0"), "3.1": rulesOf("3.1"), "3.2": rulesOf("3.2") };

export const agentRules = (family: Family): readonly Rule[] => RULES[family];
