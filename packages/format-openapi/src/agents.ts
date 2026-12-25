/** `apiward:agents`: rules for APIs whose operations become the tools of AI agents. */
import { get, isArray, isObject, isString, type Category, type Node, type Rule, type RuleContext, type SeveritySetting } from "@apiward/engine";
import { child, entries, follow, text, type Place } from "./kong/api.ts";
import { perSecond } from "./retry.ts";
import { operationsOf, type Family } from "./types.ts";

const DOCS = "https://github.com/rahuljhs/apiward/blob/main/docs/agents.md";
const LONGEST = 64;
/** A schema with more parts than this isn't judged. */
const MOST_PARTS = 200;

interface Operation extends Place {
  readonly method: string;
  readonly item: Place;
  /** The last parts of the paths that lead to it, as in `simple`, without parameters. */
  readonly last: ReadonlySet<string>;
}

interface Api {
  readonly ctx: RuleContext;
  readonly family: Family;
  /** Each once: thousands of paths can lead to one path item with thousands of operations. */
  readonly operations: readonly Operation[];
}

/** `undefined`: a part of it isn't known, such as a file that wasn't loaded. */
type Answer = boolean | undefined;

function rule(name: string, category: Category, severity: SeveritySetting, why: string, howToFix: string, run: (api: Api) => void): (family: Family) => Rule {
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
  const names = new Map<Node, Set<string>>();
  return entries(paths.node)
    .filter((e) => e.key.startsWith("/"))
    .map((e) => ({ path: e.key, item: follow(ctx, { doc: paths.doc, pointer: [...paths.pointer, e.key], node: e.value }) }))
    .filter(({ path, item }) => {
      const last = names.get(item.node) ?? new Set();
      names.set(item.node, last);
      // A few are enough: thousands of paths can share an item with thousands of operations
      if (last.size < 20) last.add(lastPart(path));
      last.delete("");
      return isNew(item);
    })
    .flatMap(({ item }) => operationsOf(item.node, family).map((o) => ({ ...follow(ctx, { doc: item.doc, pointer: [...item.pointer, ...o.path], node: o.node }), method: o.method, item, last: names.get(item.node) ?? new Set<string>() })))
    .filter(isNew);
}

/** "/v2/order-items/" and "/v2/orderItems.json" end with "orderitems", and "/orders/{id}" with a parameter. */
function lastPart(path: string): string {
  const parts = path.split("/").filter((p) => p !== "");
  const last = parts.at(-1) ?? "";
  return last.includes("{") ? "" : simple(last.replace(/\.(?:json|xml)$/i, ""));
}

/** Where a `$ref` leads. All rules of the pack ask for the same ones, thousands of times. */
function targetOf({ ctx }: Api, p: Place): Place | undefined {
  let known = targets.get(ctx.graph);
  if (known === undefined) targets.set(ctx.graph, (known = new Map()));
  if (!known.has(p.node)) {
    const target = ctx.resolve(p.doc, p.node);
    known.set(p.node, target && { doc: target.doc, pointer: target.pointer, node: target.node });
  }
  return known.get(p.node);
}
const targets = new WeakMap<RuleContext["graph"], Map<Node, Place | undefined>>();

function unseen(): (p: Place) => boolean {
  const seen = new Set<Node>();
  return ({ node }) => !seen.has(node) && seen.add(node) !== undefined;
}

/** Marks the key of a place, and not all that is in it. */
function report({ ctx }: Api, p: Place, message: string, detail?: string): void {
  const key = p.pointer.at(-1);
  const owner = child({ doc: p.doc, pointer: [], node: p.doc.root }, ...p.pointer.slice(0, -1));
  if (owner !== undefined && isObject(owner.node) && key !== undefined) ctx.reportAt(p.doc, owner.pointer, owner.node, message, String(key), undefined, detail);
  else ctx.reportAt(p.doc, p.pointer, p.node, message, undefined, undefined, detail);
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
    const target = targetOf(api, p);
    answers.push(target === undefined ? undefined : inside(target));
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
/** `own`, asked about whole schemas. Each is only gone through once, and so are the parts that they share. */
function asker(api: Api, own: (p: Place) => Answer): (p: Place) => Answer {
  const known = remember(own);
  const whole = remember((p) => holds(api, p, known, { left: MOST_PARTS }));
  return (p) => {
    // Many places can refer to the same schema
    for (let i = 0; i < MOST_PARTS && isString(get(p.node, "$ref")) && entries(p.node).length === 1; i++) {
      const target = targetOf(api, p);
      if (target === undefined) return undefined;
      p = target;
    }
    return whole(p);
  };
}

/** One at a time: a list can be very long, and is often left early. */
function* list(p: Place, key: string): Generator<Place> {
  const node = get(p.node, key);
  if (isArray(node)) for (const [i, item] of node.items.entries()) yield { doc: p.doc, pointer: [...p.pointer, key, i], node: item };
}

const FORM = /^(?:multipart\/form-data|application\/x-www-form-urlencoded)\s*(?:;|$)/i;
const isJsonOrForm = (type: string) => isJson(type) || FORM.test(type);
const isJson = (type: string) => /^[^/;]+\/(?:[^/;]+\+)?json\s*(?:;|$)/i.test(type);

type Schemas = readonly Place[];
const NONE: Schemas = [];

/**
 * Finds the schemas of a response or a request body, for the media types that `reads` accepts: the same list for the same one, as thousands of operations can
 * share one with thousands of media types. In Swagger 2.0, the media types are those of the operation or of the document.
 */
function schemaFinder(api: Api, of: "response" | "request", reads: (type: string) => boolean = isJson): (o: Operation, p: Place) => Schemas {
  if (api.family === "2.0") {
    const hasJson = remember(({ node }) => !isArray(node) || node.items.length === 0 || node.items.some((t) => reads(text(t) ?? "")));
    const schemaOf = remember((p): Schemas => [child(p, "schema")].filter((x) => x !== undefined));
    return (o, p) => {
      const key = of === "request" ? "consumes" : "produces";
      const node = get(o.node, key) ?? get(api.ctx.graph.entry?.root, key);
      return node === undefined || hasJson({ ...p, node }) ? schemaOf(p) : NONE;
    };
  }
  const find = remember((p): Schemas =>
    entries(get(p.node, "content"))
      .filter((e) => reads(e.key))
      .map((e) => child(follow(api.ctx, { doc: p.doc, pointer: [...p.pointer, "content", e.key], node: e.value }), "schema"))
      .filter((x) => x !== undefined),
  );
  return (_, p) => find(p);
}

/** The schemas, with what they refer to and their `allOf`; the first 200 of them. */
function partsIn(api: Api, all: Schemas): Schemas {
  const parts = new Map<Node, Place>();
  const open = all.slice(0, MOST_PARTS).reverse();
  let left = MOST_PARTS;
  for (let p = open.pop(); p !== undefined && parts.size < MOST_PARTS; p = open.pop()) {
    if (parts.has(p.node)) continue;
    const target = isString(get(p.node, "$ref")) ? targetOf(api, p) : undefined;
    if (target !== undefined) open.push(target);
    // Before OpenAPI 3.1, nothing next to a `$ref` counts
    if (isString(get(p.node, "$ref")) && (api.family === "2.0" || api.family === "3.0")) {
      if (--left < 0) break; // also stops circles
      continue;
    }
    parts.set(p.node, p);
    for (const part of list(p, "allOf")) {
      if (--left < 0) break;
      open.push(part);
    }
  }
  return [...parts.values()];
}

/** Remembers what was found out about a list of schemas. */
function perList<T>(find: (all: Schemas) => T): (all: Schemas) => T {
  const known = new Map<Schemas, T>();
  return (all) => {
    if (!known.has(all)) known.set(all, find(all));
    return known.get(all) as T;
  };
}

function responses(api: Api, o: Operation, status: RegExp): Place[] {
  return entries(get(o.node, "responses")).flatMap((e) => (status.test(e.key) ? [follow(api.ctx, { doc: o.doc, pointer: [...o.pointer, "responses", e.key], node: e.value })] : []));
}

/** "page[limit]", "page_limit" and "pageLimit" are the same name. */
const simple = (name: string) => name.slice(0, 100).toLowerCase().replace(/[^a-z\d]/g, "");
const isTrue = (n: Node | undefined) => n?.kind === "scalar" && n.value === true;
const isFalse = (n: Node | undefined) => n?.kind === "scalar" && n.value === false;

interface Found {
  readonly places: readonly Place[];
  /** One of the parameters is in a file that wasn't loaded: it can be the one. */
  readonly unknown: boolean;
}

/** The parameters that `is` accepts, of the operation or else of its path. */
function parameterFinder(api: Api, is: (p: Node) => boolean): (o: Operation) => Found {
  const inList = remember((owner): Found => {
    const all = [...list(owner, "parameters")].map((p) => follow(api.ctx, p));
    return { places: all.filter((p) => is(p.node)), unknown: all.some(isLost) };
  });
  return (o) => {
    const [own, shared] = [inList(o), inList(o.item)];
    const key = ({ node }: Place) => JSON.stringify([text(get(node, "in")), text(get(node, "name"))]);
    const mine = new Set(own.places.map(key)); // these count instead of those of the path
    return { places: [...own.places, ...shared.places.filter((p) => !mine.has(key(p)))], unknown: own.unknown || shared.unknown };
  };
}

/** After `follow`, a `$ref` is one that leads nowhere. */
const isLost = (p: Place) => isString(get(p.node, "$ref"));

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
    const find = parameterFinder(api, (p) => /^(?:header|query|formData)$/.test(text(get(p, "in")) ?? "") && isRepeatKey(text(get(p, "name")) ?? ""));
    const bodiesOf = bodyFinder(api, () => true);
    const has = asker(api, ({ node }) => entries(get(node, "properties")).some((e) => isRepeatKey(e.key)));
    const needs = asker(api, ({ node }) => {
      const required = get(node, "required");
      return isArray(required) && required.items.some((k) => isRepeatKey(text(k) ?? ""));
    });
    const allNeed = perList((all) => all.length > 0 && all.every((b) => needs(b) !== false));
    const someHave = perList((all) => all.some((b) => has(b) !== false));
    for (const o of api.operations) {
      // One that only searches or calculates answers with 200
      if (o.method !== "POST" || get(get(o.node, "responses"), "201") === undefined) continue;
      const { places, unknown } = find(o);
      const bodies = bodiesOf(o);
      if (unknown || bodies === undefined || places.some((p) => isTrue(get(p.node, "required")))) continue;
      if (allNeed(bodies)) continue;
      const [key] = places;
      if (key !== undefined) report(api, o, `"${text(get(key.node, "name"))}" makes this request safe to repeat, but it isn't required, so an agent can leave it out`);
      else if (someHave(bodies)) report(api, o, "The key in the body that makes this request safe to repeat isn't required, so an agent can leave it out");
      else report(api, o, "This creates something, and has no key such as a required `Idempotency-Key` header that makes it safe to repeat");
    }
  },
);

/** Finds the schemas that the body of a request can have, for the media types that `reads` accepts; undefined if its `$ref` leads nowhere. */
function bodyFinder(api: Api, reads: (type: string) => boolean): (o: Operation) => Schemas | undefined {
  const schemas = schemaFinder(api, "request", reads);
  const find = parameterFinder(api, (p) => text(get(p, "in")) === "body");
  return (o) => {
    const at = api.family === "2.0" ? find(o) : undefined;
    if (at?.unknown === true) return undefined;
    const body = at === undefined ? child(o, "requestBody") : at.places[0];
    if (body === undefined) return NONE;
    const target = follow(api.ctx, body);
    return isLost(target) ? undefined : schemas(o, target);
  };
}

const CODES = new Set(["code", "type", "errorcode", "errortype"]);
const ERRORS = new Set(["error", "errors"]);

const errorHasCode = rule(
  "error-has-code",
  "design",
  "info",
  "An agent decides by the error what to do next: correct the request, wait, or ask. A text for people can change at any time, and a status such as 409 has several reasons.",
  "Describe a property `code` with a fixed value for each reason, or a `type` as in RFC 9457 that isn't always `about:blank`. A required property with another name counts too, if it lists its values with `enum` or `const`.",
  (api) => {
    const isFixed = asker(api, ({ node }) => fixed(node).some(isString));
    // A value that is the same for every error says nothing
    const says = asker(api, ({ node }) => fixed(node).some((v) => isString(v) && !/^(?:errors?|fail(?:ed|ure)?|success(?:ful)?|succeeded|ok|about:blank)$/i.test(v.value)));
    const isBlank = asker(api, ({ node }) => fixed(node).length === 1 && text(fixed(node)[0]) === "about:blank");
    const telling = remember((p) => entries(get(p.node, "properties")).flatMap((e): [string, Answer][] => {
      const answer = says({ doc: p.doc, pointer: [...p.pointer, "properties", e.key], node: e.value });
      return answer === false ? [] : [[e.key, answer]];
    }));
    const requiredIn = remember((p) => new Set([...list(p, "required")].map((r) => text(r.node))));
    /** A required property that lists its values: whatever its name is, an agent can decide by it. `required` can be in another part of `allOf`. */
    const hasNamed = remember((p): Answer => {
      const parts = partsIn(api, [p]);
      let left = 2000;
      let answer: Answer = false;
      for (const part of parts) for (const [name, says] of telling(part)) for (const other of parts) {
        if (--left < 0) return undefined;
        if (!requiredIn(other).has(name)) continue;
        if (says === true) return true;
        answer = undefined;
      }
      return answer;
    });
    // Inside `error` or `errors`, and in an `error` in there
    const levels: ((p: Place) => Answer)[] = [];
    for (const deep of [0, 1, 2]) {
      const inner = levels[deep - 1];
      const inItems = inner && asker(api, (p) => { const items = child(p, "items"); return items === undefined ? false : inner(items); });
      levels.push(asker(api, (p) => {
        let answer: Answer = false;
        for (const e of entries(get(p.node, "properties"))) {
          const name = simple(e.key);
          const at: Place = { doc: p.doc, pointer: [...p.pointer, "properties", e.key], node: e.value };
          if (CODES.has(name) && isBlank(at) !== true) return true;
          if (!ERRORS.has(name)) continue;
          // As in OAuth 2.0: `error` is the code, and the text for people is next to it
          const found = [isFixed(at) || (name === "error" && get(get(p.node, "properties"), "error_description") !== undefined), inner?.(at), inItems?.(at)];
          if (found.includes(true)) return true;
          if (inner !== undefined && found.includes(undefined)) answer = undefined;
        }
        const named = hasNamed(p);
        return named === false ? answer : named;
      }));
    }
    const inBody = levels[2] as (p: Place) => Answer;
    /** The body can also be a list of errors. */
    const hasCode = asker(api, (p) => { const items = child(p, "items"); return inBody(p) || (items === undefined ? inBody(p) : inBody(items)); });
    const schemas = schemaFinder(api, "response");
    const firstBad = perList((all) => all.find((s) => hasCode(s) === false));
    const isNew = unseen();
    for (const o of api.operations) for (const r of responses(api, o, /^(?:[45]..|default)$/i)) {
      const bad = firstBad(schemas(o, r));
      if (bad === undefined) continue;
      // As for request bodies, the schema itself is the place to change
      const end = follow(api.ctx, bad);
      const schema = isLost(end) ? bad : end;
      if (isNew(schema)) report(api, schema, "This error has no machine-readable `code` or `type` that says what went wrong");
    }
  },
);

/** The only values that a schema allows, if it lists them. */
function fixed(node: Node): readonly Node[] {
  const [one, some] = [get(node, "const"), get(node, "enum")];
  return one !== undefined ? [one] : isArray(some) ? some.items : [];
}

/** Names of the property with the list, in an answer that has more than the list. */
const LISTS = new Set(["data", "items", "results", "values", "records", "entries", "list", "content", "elements", "rows", "hits", "matches"]);
const LIMITS = new Set(["limit", "pagelimit", "pagesize", "perpage", "maxresults", "maxitems", "maxresultcount", "size", "count", "top", "first", "take", "resultsperpage", "itemsperpage", "maxpagesize"]);

/** Schemas that are a list, or can be one. */
function listAsker(api: Api): (p: Place) => Answer {
  return asker(api, ({ node }) => {
    const type = get(node, "type");
    return text(type) === "array" || (isArray(type) && type.items.some((t) => text(t) === "array")) || (type === undefined && get(node, "items") !== undefined);
  });
}

/** Lists that an answer can have next to the one that it is about. */
const BESIDE_LIST = new Set(["errors", "warnings", "links"]);

/**
 * Whether these schemas of an answer have a list that `is` accepts: by itself, as the property that has the results, or with the
 * name of what the path is about. If the operation has a parameter for where a page starts, the only list in its answer is the one, whatever its name.
 */
function listFinder(api: Api, is: (p: Place) => boolean): (o: Operation, all: Schemas) => boolean {
  const at = (p: Place, name: string, node: Node): Place => ({ doc: p.doc, pointer: [...p.pointer, "properties", name], node });
  const inside = asker(api, (p) => entries(get(p.node, "properties")).some((e) => LISTS.has(simple(e.key)) && is(at(p, e.key, e.value))));
  const direct = perList((all) => all.some((s) => is(s) || inside(s) === true));
  // `locations` in `GET /locations`
  const names = remember((p) => new Set(entries(get(p.node, "properties")).filter((e) => is(at(p, e.key, e.value))).map((e) => simple(e.key))));
  const partsOf = perList((all) => partsIn(api, all));
  const isList = listAsker(api);
  const hasPages = pagesAsker(api);
  const hasListInside = asker(api, (p) => entries(get(p.node, "properties")).some((e) => isList(at(p, e.key, e.value)) !== false));
  /** Lists, and objects with one in them, which can be the page: `{ result: { items: [] }, messages: [] }`. The first two, which is enough to know that there isn't only one. Thousands of operations can share a schema with thousands of fields. */
  const listsOf = remember((p) => {
    const found: { readonly key: string; readonly place: Place }[] = [];
    for (const e of entries(get(p.node, "properties"))) {
      const place = at(p, e.key, e.value);
      if (!BESIDE_LIST.has(simple(e.key)) && (isList(place) !== false || hasListInside(place) !== false) && found.push({ key: e.key, place }) > 1) break;
    }
    return found;
  });
  const only = perList((all) => {
    const found = new Map<string, Place[]>();
    const parts = partsOf(all);
    // What can't be read can have another list
    if (parts.length >= MOST_PARTS || parts.some((p) => ["oneOf", "anyOf", "$dynamicRef"].some((k) => get(p.node, k) !== undefined) || (isString(get(p.node, "$ref")) && targetOf(api, p) === undefined))) return false;
    for (const p of parts) {
      // With an `id`, it is one thing that has a list in it
      if (get(get(p.node, "properties"), "id") !== undefined) return false;
      for (const { key, place } of listsOf(p)) {
        const known = found.get(key);
        if (known === undefined) found.set(key, [place]);
        else known.push(place);
        if (found.size > 1) return false;
      }
    }
    // Each part of an `allOf` can say something about the same property
    return [...found.values()].some((places) => places.every(is));
  });
  return (o, all) => direct(all) || (o.last.size > 0 && partsOf(all).some((p) => [...o.last].some((name) => names(p).has(name)))) || (hasPages(o) && only(all));
}

const listHasLimit = rule(
  "list-has-limit",
  "design",
  "info",
  "Everything that an operation answers goes into the context of an agent. A list without a limit can fill it, which is slow and expensive, or fails.",
  "Add a query parameter `limit` with a `maximum`, and a `default` for requests without it. If the list is always short, say so with `maxItems`.",
  (api) => {
    const find = parameterFinder(api, (p) => text(get(p, "in")) === "query" && LIMITS.has(simple(text(get(p, "name")) ?? "")));
    const isNumber = (n: Node) => n.kind === "scalar" && n.value !== null && typeof n.value !== "boolean" && String(n.value).trim() !== "" && Number.isFinite(Number(n.value));
    const hasMaximum = asker(api, ({ node }) => ["maximum", "exclusiveMaximum"].some((k) => get(node, k) !== undefined && !isFalse(get(node, k))) || (fixed(node).length > 0 && fixed(node).every(isNumber)));
    // `$count` of OData asks for the total
    const isOther = asker(api, ({ node }) => /^(?:boolean|string|array|object)$/.test(text(get(node, "type")) ?? ""));
    const isList = listAsker(api);
    const isShort = asker(api, ({ node }) => get(node, "maxItems") !== undefined);
    const isLong = listFinder(api, (p) => isList(p) === true && isShort(p) === false);
    const schemas = schemaFinder(api, "response");
    const isNew = unseen();
    for (const o of api.operations) {
      if (o.method !== "GET" || !responses(api, o, /^2..$/).some((r) => isLong(o, schemas(o, r)))) continue;
      const { places, unknown } = find(o);
      const limits = places.map((at) => ({ at, schema: api.family === "2.0" ? at : child(at, "schema") })).filter(({ schema }) => schema === undefined || hasMaximum(schema) === true || isOther(schema) !== true);
      if (unknown || limits.some(({ schema }) => schema === undefined || hasMaximum(schema) !== false)) continue;
      const [limit] = limits;
      if (limit === undefined) report(api, o, "This answers with a list, and has no `limit` parameter or `maxItems`");
      else if (isNew(limit.at)) report(api, limit.at, `"${text(get(limit.at.node, "name"))}" has no \`maximum\`, so an agent can ask for any number`);
    }
  },
);

/** Where a page starts. */
const POSITIONS = new Set(["cursor", "page", "pagenumber", "pagenum", "pageno", "pageindex", "offset", "skip", "after", "startingafter", "startafter", "endingbefore", "pagetoken", "pagecursor", "nexttoken", "nextpagetoken", "nextcursor", "continuationtoken", "marker", "startindex", "startat"]);
const MORE = /hasmore|^more|cursor|continuation|truncated|^links?$|^pages$|^pagecount$|^(?:is)?lastpage$|^islast$|^(?:items?|results?|records?)?count$|^contentrange$/;
/** Not `nextPaymentDate`. */
const NEXT = /next(?:$|page|cursor|token|link|ur[il]|href|offset|marker|key|start|index|skip|batch|results?$|records?$|items?$|set$|id$)/;
/** How many there are, such as `total`, `x-total-count` and `itemsRemaining`, and not `subtotal`. */
const TOTAL = /^(.*?)(?:total|remaining)(.*)$/;
/** In a field: `orderTotal` is a sum. A header isn't. */
const BEFORE_TOTAL = /^(?:x|num|number|numberof|items?|results?|records?|elements?|pages?|count|query|list|estimated|approx|approximate|overall)?$/;
const COUNTED = /^(?:$|count|number|size|hits|found|available|matches|matched|matching|in|of|(?:item|result|record|page|element|row|entry|object)(?:s|count)?$)/;
/** Sums and times end with an "s" too, as in `totalSales`, and `totalOrders` is a number of them. */
const NOT_COUNTED = /(?:amount|price|cost|fee|balance|charge|payment|tax(?:e)?|sale|earning|saving|discount|refund|credit|debit|point|second|minute|hour|day|byte|buy|spent)s$/;

/** Says that there is more, or how much there is. */
function saysMoreBy(name: string, isHeader = false): boolean {
  const s = simple(name);
  if (MORE.test(s) || NEXT.test(s)) return true;
  const [, before = "", rest] = TOTAL.exec(s) ?? [];
  if (rest === undefined || /(?:sub|grand)$/.test(before)) return false;
  if (rest.endsWith("count") && !/(?:dis|ac)count$/.test(rest)) return true;
  return (isHeader || BEFORE_TOTAL.test(before)) && (COUNTED.test(rest) || (rest.endsWith("s") && !NOT_COUNTED.test(rest)));
}

/** What can have it, one level down. */
const ABOUT_PAGE = new Set(["meta", "metadata", "responsemetadata", "pagination", "paging", "page", "pageinfo", "pageinformation", "paginator"]);

/** Whether a parameter says where a page starts. `after` can also be a date to search from. */
function positionAsker(api: Api): (p: Place) => boolean {
  const isDate = asker(api, ({ node }) => /^date/.test(text(get(node, "format")) ?? ""));
  return remember((p) => {
    if (!POSITIONS.has(simple(nameOf(p)))) return false;
    const schema = api.family === "2.0" ? p : child(p, "schema");
    return schema === undefined || isDate(schema) === false;
  });
}

/** Whether an operation has a query parameter for where a page starts. */
function pagesAsker(api: Api): (o: Operation) => boolean {
  const isPosition = positionAsker(api);
  const find = parameterFinder(api, (p) => text(get(p, "in")) === "query" && POSITIONS.has(simple(text(get(p, "name")) ?? "")));
  return (o) => find(o).places.some(isPosition);
}

const nameOf = (p: Place): string => text(get(p.node, "name")) ?? "";

const pageSaysMore = rule(
  "page-says-more",
  "design",
  "info",
  "An agent often takes the first page for the whole list, and then adds up or reports a part of it. Only the answer can tell it that there is more.",
  "Add a property such as `next_cursor` or `has_more` to the answer, or describe the `Link` header if the API sends one.",
  (api) => {
    const hasPages = pagesAsker(api);
    const isList = listAsker(api);
    const hasList = listFinder(api, (p) => isList(p) === true);
    const schemas = schemaFinder(api, "response");
    const field = (p: Place, name: string, node: Node): Place => ({ doc: p.doc, pointer: [...p.pointer, "properties", name], node });
    /** Nothing says what is in it. */
    const isOpen = ({ node }: Place) => !["$ref", "$dynamicRef", "properties", "allOf", "oneOf", "anyOf"].some((k) => get(node, k) !== undefined);
    const saysMore = asker(api, ({ node }) => entries(get(node, "properties")).some((e) => saysMoreBy(e.key)));
    const inside = asker(api, (p) => {
      const answers = entries(get(p.node, "properties")).filter((e) => ABOUT_PAGE.has(simple(e.key))).map((e): Answer => { const at = field(p, e.key, e.value); return isOpen(at) ? undefined : saysMore(at); });
      return answers.includes(true) ? true : answers.includes(undefined) ? undefined : false;
    });
    const tells = perList((all) => all.some((s) => saysMore(s) !== false || inside(s) !== false));
    const inHeaders = remember(({ node }) => entries(get(node, "headers")).some((e) => saysMoreBy(e.key, true) && !/rate|quota/.test(simple(e.key))));
    for (const o of api.operations) {
      if (o.method !== "GET") continue;
      if (!hasPages(o)) continue;
      const pages = responses(api, o, /^2..$/).filter((r) => hasList(o, schemas(o, r)));
      if (pages.length > 0 && pages.every((r) => !inHeaders(r) && !tells(schemas(o, r)))) report(api, o, "This answers with a page of a list, and nothing in the answer says whether there is more");
    }
  },
);

/** How the answer looks, and not what is in it. */
const LOOKS = new Set(["sort", "order", "dir", "direction", "sortdirection", "sortorder", "orderby", "sortby", "ordering", "field", "fields", "fieldmask", "select", "format", "view", "locale", "lang", "language", "timezone", "tz", "pretty", "prettyprint", "alt", "callback", "version", "apiversion", "key", "apikey", "accesstoken", "before", "last", "total"]);

/** Such as `include_total` or `with_counts`, but not `within` or `show_id`. */
function saysWhatToShow(name: string): boolean {
  const all = words(name);
  return /^(?:includes?|with|expand|embed|show)$/.test(all[0] ?? "") && !(all.length > 1 && /^ids?$/.test(all.at(-1) ?? ""));
}

const listCanBeNarrowed = rule(
  "list-can-be-narrowed",
  "design",
  // Off by default: many lists are short in practice, and a description doesn't say so. Ten large APIs have about 300 of these.
  "off",
  "An agent that looks for one thing in a list reads page after page if it can't filter, and all of them go into its context. That is expensive, and it gets more answers wrong.",
  "Add a parameter that fits the list, such as `status`, `from` and `to`, or a text to search for.",
  (api) => {
    const isPosition = positionAsker(api);
    const isDate = asker(api, ({ node }) => /^date/.test(text(get(node, "format")) ?? ""));
    const isFilter = remember((p) => {
      const name = simple(nameOf(p));
      const schema = api.family === "2.0" ? p : child(p, "schema");
      if (schema !== undefined && isDate(schema) !== false) return true;
      return !(isPosition(p) || LIMITS.has(name) || LOOKS.has(name) || saysWhatToShow(nameOf(p)));
    });
    // In OpenAPI 3.2, one parameter can be the whole query
    const find = parameterFinder(api, (p) => /^query(?:string)?$/.test(text(get(p, "in")) ?? ""));
    const isList = listAsker(api);
    const hasList = listFinder(api, (p) => isList(p) === true);
    const schemas = schemaFinder(api, "response");
    for (const o of api.operations) {
      if (o.method !== "GET") continue;
      const { places, unknown } = find(o);
      if (unknown || !places.some(isPosition) || places.some(isFilter)) continue;
      if (responses(api, o, /^2..$/).some((r) => hasList(o, schemas(o, r)))) report(api, o, "This list has pages, and no parameter to find something in it");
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
    // `additionalProperties: false` would refuse the fields in `allOf`, and there is nothing else before OpenAPI 3.1
    const isClosed = asker(api, ({ node }) => (keys.length === 1 && get(node, "allOf") !== undefined) || keys.some((k) => isFalse(get(node, k)) || entries(get(node, k)).length > 0));
    const hasFields = asker(api, ({ node }) => entries(get(node, "properties")).length > 0);
    const bodiesOf = bodyFinder(api, isJsonOrForm);
    const isNew = unseen();
    const lists = new Set(api.operations.map((o) => bodiesOf(o) ?? NONE));
    for (const list of lists) for (const body of list) {
      // The schema itself is the place to change, and several operations can use it
      if (hasFields(body) !== true || isClosed(body) !== false) continue;
      const end = follow(api.ctx, body);
      const schema = isLost(end) ? body : end;
      if (isNew(schema)) report(api, schema, "This request body doesn't refuse unknown fields");
    }
  },
);

const argumentHasSimpleName = rule(
  "argument-has-simple-name",
  "naming",
  "info",
  "The names of parameters and body fields become the names of a tool's arguments. Some models can't write one such as `filter[name]` or `order.key`, and then every call of the tool fails.",
  "In a new API, use only letters, digits and '_', such as `filter_name`. A new name for an existing query parameter or field breaks clients, so turn this rule off there.",
  (api) => {
    const tell = (p: Place, name: string) => {
      if (name !== "" && !/^[A-Za-z0-9_]+$/.test(name)) report(api, p, `"${name}" has other characters than letters, digits and '_', and not every model can write such a name for an argument`);
    };
    const isNew = unseen();
    const isAnswer = asker(api, ({ node }) => isTrue(get(node, "readOnly")));
    const isRef = (p: Place) => isString(get(p.node, "$ref"));
    const bodiesOf = bodyFinder(api, () => true);
    const inContent = (p: Place) => entries(get(p.node, "content")).flatMap((e) => child(follow(api.ctx, { doc: p.doc, pointer: [...p.pointer, "content", e.key], node: e.value }), "schema") ?? []);
    const lists = new Set<Schemas>();
    for (const o of api.operations) {
      // Not headers: `Idempotency-Key` is right for one
      for (const owner of [o, o.item].filter(isNew)) for (const p of list(owner, "parameters")) {
        const at = follow(api.ctx, p);
        const where = text(get(at.node, "in")) ?? "";
        if (!/^(?:query|querystring|path|formData)$/.test(where) || !isNew(at)) continue;
        if (where !== "querystring") tell(at, text(get(at.node, "name")) ?? ""); // its fields are the parameters
        // An object has fields too
        const own = child(at, "schema");
        lists.add(own !== undefined ? [own] : inContent(at));
      }
      lists.add(bodiesOf(o) ?? NONE);
    }
    for (const schemas of lists) {
      const open = [...schemas];
      for (let p = open.pop(); p !== undefined; p = open.pop()) {
        if (!isNew(p)) continue;
        if (isRef(p)) {
          const target = targetOf(api, p); // one step: what is next to each reference counts
          if (target !== undefined) open.push(target);
          if (api.family === "2.0" || api.family === "3.0") continue; // nothing next to it counts
        }
        for (const e of entries(get(p.node, "properties"))) {
          const field: Place = { doc: p.doc, pointer: [...p.pointer, "properties", e.key], node: e.value };
          if (isAnswer(field) === true) continue; // only in answers
          tell(field, e.key);
          open.push(field);
        }
        for (const key of ["allOf", "anyOf", "oneOf", "prefixItems"]) for (const part of list(p, key)) open.push(part);
        if (api.family !== "2.0" && api.family !== "3.0") {
          for (const key of ["dependentSchemas", "patternProperties"]) for (const e of entries(get(p.node, key))) open.push({ doc: p.doc, pointer: [...p.pointer, key, e.key], node: e.value });
          for (const key of ["then", "else"]) open.push(child(p, key) ?? p);
        }
        for (const key of ["items", "additionalProperties"]) {
          const inner = child(p, key);
          if (inner !== undefined && isObject(inner.node)) open.push(inner);
        }
      }
    }
  },
);

/** Words of a name: "unitPrice" and "unit_price" are "unit" and "price". */
const words = (name: string) => name.slice(0, 200).replace(/([a-z\d])([A-Z])/g, "$1 $2").toLowerCase().split(/[^a-z\d]+/).filter((w) => w !== "");
const MONEY = new Set(["amount", "price", "cost", "fee", "balance", "subtotal"]);
/** What can follow, as in `unitPriceNet` and `amountDue`. */
const AFTER_MONEY = new Set(["net", "gross", "due", "paid", "min", "max", "before", "after", "total"]);
const CURRENCY = /currenc|\b(?:cents?|pence|penn(?:y|ies)|dollars?|euros?|pounds?|francs?|pesos?|yen|yuan|renminbi|rupees?|rupiah|reais|rand|lira|krone[rn]?|kron(?:a|or)|zloty|dirhams?|riyals?|shekels?|baht|ringgit|bitcoins?|satoshis?|iso[ -]?4217|(?:minor|smallest|subunit)s? (?:currency )?units?|usd|eur|gbp|jpy|cny|inr|chf|cad|aud|brl|mxn|sek|nok|dkk|pln|btc|eth)\b|[$€£¥₹₩₽₺₪฿₫₱]/i;
/** ISO 4217, in upper case as some of them are words. */
const CODES_4217 = new RegExp(`\\b(?:${"AED AFN ALL AMD ANG AOA ARS AUD AWG AZN BAM BBD BDT BGN BHD BIF BMD BND BOB BRL BSD BTN BWP BYN BZD CAD CDF CHF CLP CNY COP CRC CUP CVE CZK DJF DKK DOP DZD EGP ERN ETB EUR FJD FKP GBP GEL GHS GIP GMD GNF GTQ GYD HKD HNL HTG HUF IDR ILS INR IQD IRR ISK JMD JOD JPY KES KGS KHR KMF KPW KRW KWD KYD KZT LAK LBP LKR LRD LSL LYD MAD MDL MGA MKD MMK MNT MOP MRU MUR MVR MWK MXN MYR MZN NAD NGN NIO NOK NPR NZD OMR PAB PEN PGK PHP PKR PLN PYG QAR RON RSD RUB RWF SAR SBD SCR SDG SEK SGD SHP SLE SOS SRD SSP STN SVC SYP SZL THB TJS TMT TND TOP TRY TTD TWD TZS UAH UGX USD UYU UZS VES VND VUV WST XAF XCD XCG XOF XPF YER ZAR ZMW ZWG".replaceAll(" ", "|")})\\b`);
/** Points of a loyalty card have a balance too, and a fee can be a part of an amount. */
const OTHER_UNIT = new Set(["point", "points", "miles", "stars", "percent", "percentage"]);
/** What the value itself is, and not only "including 19% VAT". */
const SAYS_OTHER_UNIT = /\b(?:in|as an?|number of|amount of) (?:loyalty |reward |bonus |basis )?(?:points|miles|stars|percent(?:age)?|bytes)\b|^\W*(?:the |an? )?(?:(?:loyalty|reward|bonus|basis) points|percentage)\b/i;

/** "space_amount" is in bytes, and "days_since_low_balance" in days. */
const NAMES_OTHER = new Set(["space", "storage", "bytes", "keep", "count", "number", "quantity", "token", "tokens", "days", "hours", "minutes", "seconds"]);

/** "The ID of the price object", or "Only those with this price ID" */
const SAYS_ID = /^\W*(?:the |an? |its )?(?:unique )?(?:ids?|identifiers?|uuid)\b|\b(?:ids?|identifiers?) (?:of|for) (?:the|an?|this|its)\b|\b(?:price|cost|fee|balance|amount)(?: object)?(?:'s)? (?:ids?|identifiers?)\b/i;

function isMoneyName(name: string): boolean {
  const all = words(name);
  for (let i = all.lastIndexOf("total"); i > 0 && all[i - 1] === "sub"; i = -1) all.splice(i - 1, 2, "subtotal");
  while (all.length > 1 && AFTER_MONEY.has(all.at(-1) ?? "")) all.pop();
  const last = all.at(-1) ?? "";
  // A `storage_cost` is money, whatever is stored
  return MONEY.has(last) && !all.some((w) => OTHER_UNIT.has(w) || ((last === "amount" || last === "balance") && NAMES_OTHER.has(w)));
}

const descriptionOf = (node: Node) => (text(get(node, "description")) ?? "").slice(0, 2000);
const saysNotMoney = (description: string) => SAYS_OTHER_UNIT.test(description) || SAYS_ID.test(description);
const saysCurrency = (description: string) => CURRENCY.test(description) || CODES_4217.test(description);

/** Something says that a text named `price` is an amount: it is often the ID of a price, and then nothing else is said about it. */
function saysAmount(node: Node): boolean {
  const examples = get(node, "examples"); // those of a parameter have names
  const all = [get(node, "example"), get(node, "default"), ...(isArray(examples) ? examples.items : entries(examples).map((e) => get(e.value, "value")))];
  return ["description", "pattern", "format"].some((k) => get(node, k) !== undefined) || all.some((n) => /^\W*\d/.test(text(n) ?? ""));
}

/** Whether a schema with such a name holds an amount of money. A parameter can say more about it. */
function moneyAsker(api: Api): (name: string, p: Place, parameter?: Node) => boolean {
  const typesOf = (node: Node) => {
    const type = get(node, "type");
    return (isArray(type) ? type.items : type === undefined ? [] : [type]).map((t) => text(t) ?? "").filter((t) => t !== "null");
  };
  const isValue = asker(api, ({ node }) => typesOf(node).some((t) => /^(?:number|integer|string)$/.test(t)));
  const isText = asker(api, ({ node }) => { const types = typesOf(node); return types.length > 0 && types.every((t) => t === "string"); });
  // `cost: { enum: [low, high] }`
  const isWord = (n: Node) => isString(n) && n.value !== "" && !/\d/.test(n.value);
  const isOther = asker(api, ({ node }) => saysNotMoney(descriptionOf(node)) || text(get(node, "format")) === "uuid" || fixed(node).some(isWord));
  const isAmount = asker(api, ({ node }) => saysAmount(node));
  return (name, p, parameter) => isMoneyName(name) && isValue(p) === true && isOther(p) === false
    && (words(name).at(-1) !== "price" || isText(p) !== true || isAmount(p) !== false || (parameter !== undefined && saysAmount(parameter)));
}

interface Field extends Place {
  readonly name: string;
  /** The object that has it. */
  readonly owner: Place;
  /** That object, or one around it, has what was looked for, or can have it: a part of it isn't known. */
  readonly explained: boolean;
}

/** The schemas of all requests and answers. */
function bodies(api: Api): Set<Schemas> {
  const bodiesOf = bodyFinder(api, () => true);
  const answers = schemaFinder(api, "response", () => true);
  const lists = new Set<Schemas>();
  for (const o of api.operations) {
    lists.add(bodiesOf(o) ?? NONE);
    for (const r of responses(api, o, /./)) lists.add(answers(o, r));
  }
  return lists;
}

/** All properties in these schemas. One that is in several objects can come twice: with and without a property next to it that `explains`. */
function* fieldsIn(api: Api, lists: Iterable<Schemas>, explains?: (name: string) => boolean): Generator<Field> {
  const own = asker(api, ({ node }) => explains !== undefined && entries(get(node, "properties")).some((e) => explains(e.key)));
  const seen = { with: unseen(), without: unseen() };
  type Item = { readonly at: Place; readonly explained: boolean };
  for (const schemas of lists) {
    const open: Item[] = schemas.map((at) => ({ at, explained: false }));
    for (let item = open.pop(); item !== undefined; item = open.pop()) {
      const { at: p } = item;
      const explained = item.explained || (explains !== undefined && own(p) !== false);
      if (!(explained ? seen.with : seen.without)(p)) continue;
      const add = (at: Place | undefined) => {
        if (at !== undefined && isObject(at.node)) open.push({ at, explained });
      };
      if (isString(get(p.node, "$ref"))) {
        const target = targetOf(api, p);
        if (target !== undefined) add(target);
        if (api.family === "2.0" || api.family === "3.0") continue; // nothing next to it counts
      }
      for (const e of entries(get(p.node, "properties"))) {
        const at: Place = { doc: p.doc, pointer: [...p.pointer, "properties", e.key], node: e.value };
        yield { ...at, name: e.key, owner: p, explained };
        add(at);
      }
      for (const key of ["allOf", "anyOf", "oneOf", "prefixItems"]) for (const part of list(p, key)) add(part);
      for (const key of ["items", "additionalProperties"]) add(child(p, key));
    }
  }
}

/** The schemas of a parameter: in Swagger 2.0 it is one itself, and it can have `content`. */
function parameterSchemas(api: Api, p: Place): Schemas {
  if (api.family === "2.0") return [p];
  const schema = child(p, "schema");
  if (schema !== undefined) return [schema];
  return entries(get(p.node, "content")).flatMap((e) => child(follow(api.ctx, { doc: p.doc, pointer: [...p.pointer, "content", e.key], node: e.value }), "schema") ?? []);
}

/**
 * The parameters in these places that at least one operation has without another one next to it that `explains`. Each comes
 * once: thousands of operations can share thousands with their path. With one that isn't known, nothing is said about the others.
 */
function* unexplainedParameters(api: Api, isIn: RegExp, explains: (name: string) => boolean): Generator<Place> {
  const keyOf = (p: Place) => `${text(get(p.node, "in"))} ${nameOf(p)}`;
  const inList = remember((owner) => {
    const all = [...list(owner, "parameters")].map((p) => follow(api.ctx, p));
    return { explained: all.some((p) => isLost(p) || explains(nameOf(p))), keys: new Set(all.map(keyOf)), found: all.filter((p) => isIn.test(text(get(p.node, "in")) ?? "")) };
  });
  const isNew = unseen();
  const left = new Map<Node, readonly Place[]>();
  for (const o of api.operations) {
    const [own, shared] = [inList(o), inList(o.item)];
    if (own.explained || shared.explained) continue;
    for (const p of own.found) if (isNew(p)) yield p;
    const later: Place[] = [];
    for (const p of left.get(o.item.node) ?? shared.found) {
      if (own.keys.has(keyOf(p))) later.push(p); // the operation has its own instead
      else if (isNew(p)) yield p;
    }
    left.set(o.item.node, later);
  }
}

const moneyHasCurrency = rule(
  "money-has-currency",
  "design",
  "info",
  "Without a currency, an agent has to guess whether 1000 means dollars, cents or yen, and it guesses about somebody's money.",
  "Add a property `currency` next to the amount, with a code of ISO 4217 such as `EUR`. If it is always the same one, name it in the description, such as \"In euro cents\".",
  (api) => {
    const says = asker(api, ({ node }) => saysCurrency(descriptionOf(node)));
    const isMoney = moneyAsker(api);
    const isCurrency = (name: string) => simple(name).includes("currency");
    const isNew = unseen();
    const tell = (p: Place, name: string) => {
      if (!CURRENCY.test(words(name).join(" ")) && isNew(p)) report(api, p, `Nothing says which currency "${name}" is in`);
    };
    const look = (lists: Iterable<Schemas>) => {
      for (const f of fieldsIn(api, lists, isCurrency)) if (!f.explained && isMoney(f.name, f) && says(f) === false) tell(f, f.name);
    };
    look(bodies(api));
    // An agent that looks for orders above 50 dollars sends 50 or 5000, and a wrong guess only gives a wrong list
    const inside: Schemas[] = [];
    for (const p of unexplainedParameters(api, /^query(?:string)?$/, isCurrency)) {
      const description = descriptionOf(p.node);
      if (saysCurrency(description)) continue;
      const schemas = parameterSchemas(api, p);
      if (!saysNotMoney(description) && schemas.some((s) => isMoney(nameOf(p), s, p.node) && says(s) === false)) tell(p, nameOf(p));
      inside.push(schemas);
    }
    look(inside);
  },
);

const moneyIsExact = rule(
  "money-is-exact",
  "design",
  "info",
  "Most clients read `type: number` as a binary floating point number, which can't hold 0.1 exactly, so sums are off by a cent sooner or later.",
  "In a new API, use an integer in the smallest unit, such as cents, or a string such as \"12.50\". Another type breaks the clients of an existing one, so turn this rule off there.",
  (api) => {
    const isFloat = asker(api, ({ node }) => {
      const type = get(node, "type");
      return text(type) === "number" || (isArray(type) && type.items.some((t) => text(t) === "number"));
    });
    const isNew = unseen();
    const isMoney = moneyAsker(api);
    for (const f of fieldsIn(api, bodies(api))) if (isMoney(f.name, f) && isFloat(f) === true && isNew(f)) report(api, f, `"${f.name}" is money as a floating point number, which can't hold every amount exactly`);
  },
);

/** What needs a unit. `quantity` mostly counts pieces, and `length`, `depth` and `temperature` mostly mean something else. */
const MEASURES = new Set(["duration", "timeout", "ttl", "interval", "weight", "distance", "volume"]);
/** Those of an image or a screen are in pixels. Next to `weight` or `depth` they are those of a parcel. */
const SIZES = new Set(["width", "height"]);
const UNIT = /\b(?:(?:milli|micro|nano)?seconds?|(?:milli|micro|nano)s|m?secs?|ms|ns|minutes?|mins|hours?|hrs?|days?|weeks?|months?|years?|(?:kilo|milli)?gram(?:me)?s?|[km]g|kgs|lbs?|pounds?|oz|ounces?|tons?|tonnes?|(?:kilo|centi|milli)?met(?:er|re)s?|[kcm]m|miles?|ft|feet|foot|inch(?:es)?|yards?|(?:milli)?lit(?:er|re)s?|ml|gallons?|cubic|pixels?|px|percent(?:age)?|decibels?|db|ticks?|frames?|blocks?|shares?|units?|uom)\b|%|(?<![a-z])[µμ]s\b|\b(?:in|unit:?) (?:[smhgl]|us|min)\b|\((?:[smhgl]|us|min)\)|\d ?(?:[mnuµμ]?s|secs?|min|[mhdgl]|[km]g|lbs?|oz|[kcm]m|ml)\b/i;
/** Says what the value counts, as in "The number of billing cycles", and not "Time to wait before the number of retries is reset". */
const COUNTS = /(?:^|[.;:(]|\b(?:in|as|is)\s)\s*(?:(?:the|total|max|min|maximum|minimum)\s+){0,3}(?:number of|count of|how many)\b/i;
const saysUnit = (description: string) => UNIT.test(description) || COUNTS.test(description);
/** These can also be a factor, or say how alike two things are. That has no unit. */
const FACTORS = new Set(["weight", "volume", "distance"]);
const FACTOR = /\b(?:relative|similar(?:ity)?|threshold|factor|ratio|multiplier|multiplied|proportion(?:al)?|probability|importance|scor(?:e|es|ing)|rank(?:s|ed|ing)?|priority|weighted|weighting|[01](?:\.0)? ?(?:-|–|to|and|through) ?1(?:\.0|00)?)\b(?!\.?\d)/i;

const quantityHasUnit = rule(
  "quantity-has-unit",
  "design",
  "info",
  "An agent that reads `duration: 30` can't tell seconds from milliseconds, and one that sends `timeout: 30` guesses.",
  "Name the unit in the description, such as \"In seconds\". In a new API, put it in the name too: `timeout_ms`.",
  (api) => {
    const lastOf = (name: string) => words(name).at(-1) ?? "";
    // Not `unit_price`, `units_sold` or `business_unit`
    const isUnit = (name: string) => /(?:^|(?<!business|organi[sz]ation|organi[sz]ational|org) )(?:units?|uom|unit of measure(?:ment)?)$/.test(words(name).join(" "));
    const isNumeric = asker(api, ({ node }) => {
      const type = get(node, "type");
      return (isArray(type) ? type.items : [type]).some((t) => /^(?:number|integer)$/.test((t && text(t)) ?? ""));
    });
    // Also titles, such as `ONE_MINUTE` for 60
    const says = asker(api, ({ node }) => saysUnit(descriptionOf(node)) || UNIT.test(words(text(get(node, "title")) ?? "").join(" ")));
    // `weight: { maximum: 1 }`, and the volume of a sound
    const isFactor = asker(api, ({ node }) => {
      const most = get(node, "maximum");
      const number = most?.kind === "scalar" && most.value !== null ? Number(most.value) : NaN;
      return number <= 1 || number === 100 || FACTOR.test(descriptionOf(node));
    });
    const needs = (name: string, p: Place) => {
      if (UNIT.test(words(name).join(" ")) || isNumeric(p) !== true || says(p) !== false) return false;
      return !FACTORS.has(lastOf(name)) || isFactor(p) === false;
    };
    const isNew = unseen();
    const tell = (p: Place, name: string) => {
      if (isNew(p)) report(api, p, `Nothing says which unit "${name}" has`);
    };
    /** `screen_width` isn't next to `color_depth`, but to `screen_depth`. */
    const lasts = remember((p) => {
      const found = new Map<string, Set<string>>();
      for (const e of entries(get(p.node, "properties"))) {
        const all = words(e.key), last = all.pop() ?? "", before = all.join(" ");
        const known = found.get(before);
        if (known === undefined) found.set(before, new Set([last]));
        else known.add(last);
      }
      return found;
    });
    const isMeasure = (f: Field) => {
      const last = lastOf(f.name);
      const beside = () => lasts(f.owner).get(words(f.name).slice(0, -1).join(" "));
      if (SIZES.has(last)) return beside()?.has("weight") === true || beside()?.has("depth") === true;
      // An event that repeats: `frequency: weekly, interval: 2`
      return MEASURES.has(last) && !(last === "interval" && (beside()?.has("frequency") === true || beside()?.has("freq") === true));
    };
    const look = (lists: Iterable<Schemas>) => {
      for (const f of fieldsIn(api, lists, isUnit)) {
        if (!f.explained && isMeasure(f) && needs(f.name, f)) tell(f, f.name);
      }
    };
    look(bodies(api));
    const inside: Schemas[] = [];
    for (const p of unexplainedParameters(api, /^(?:query|querystring|header|path|formData)$/, isUnit)) {
      const description = descriptionOf(p.node);
      if (saysUnit(description)) continue;
      const schemas = parameterSchemas(api, p);
      const last = lastOf(nameOf(p));
      if (MEASURES.has(last) && !(FACTORS.has(last) && FACTOR.test(description)) && schemas.some((s) => needs(nameOf(p), s))) tell(p, nameOf(p));
      inside.push(schemas);
    }
    look(inside);
  },
);

/** Headers that lead to the result, or say when to ask again: `Location`, `Operation-Location`, `Retry-After`, `X-Job-Id`. */
const LEADS_ON = /location$|^link$|^retryafter$|asyncoperation$|(?:job|task|operation)(?:id|url|status)?$/;
/** Words with which a description says how to learn the result. */
const SAYS_NEXT = new RegExp(
  [
    /\bpoll(?:s|ed|ing)?\b/,
    // An operation that is about emails says nothing about its result with that word
    /\b(?:webhooks?|callbacks?|notif(?:y|ied|ies|ications?)|e-?mails?)\b[^.]{0,80}\b(?:results?|status|done|complet(?:e|es|ed|ion)|ready|finish(?:es|ed)|processed)\b/,
    /\byou(?:'ll| will)? (?:get|receive) (?:an?|the) (?:webhook|callback|notification|e-?mail|message)\b|\byou(?:'ll be| will be| are) notified\b/,
    /\b(?:get|check|see|query|fetch|retrieve|track|monitor)\b[^.]{0,80}\b(?:status|progress|result|state)\b/,
    /\b(?:when|once|after|until)\b[^.]{0,80}\b(?:ready|complet(?:e|es|ed)|finish(?:es|ed)|done|processed)\b/,
    /\b(?:try|call|request|ask|check)(?: \w+){0,3} (?:again|later)\b|\bsubsequent requests?\b|\b(?:GET|HEAD) `?\//,
  ].map((r) => r.source).join("|"),
  "i",
);

/** Remembers what was found out about a text: thousands of operations can share a very long one. */
function perText<T>(find: (s: string) => T): (s: string) => T {
  const known = new Map<string, T>();
  return (s) => {
    if (!known.has(s)) known.set(s, find(s));
    return known.get(s) as T;
  };
}

const acceptedSaysNext = rule(
  "accepted-says-next",
  "design",
  "info",
  "An agent that gets `202 Accepted` and nothing else can't tell whether the work is done, still running or waiting for a person. Some then report it as done, and others send it again.",
  "Answer with an `id` or a `status`, or with a `Location` header that leads to the result. If that isn't possible, say in the description how to see that it is done.",
  (api) => {
    const schemas = schemaFinder(api, "response", () => true);
    const saysSomething = asker(api, ({ node }) => {
      const type = get(node, "type");
      const hasValue = (isArray(type) ? type.items : type === undefined ? [] : [type]).some((t) => !/^(?:object|null)$/.test(text(t) ?? ""));
      return hasValue || entries(get(node, "properties")).length > 0 || entries(get(node, "additionalProperties")).length > 0 || fixed(node).length > 0;
    });
    const hasBody = perList((all) => all.some((s) => saysSomething(s) !== false));
    const isExplained = perText((s) => SAYS_NEXT.test(s));
    const explains = (n: Node) => isExplained(text(get(n, "description")) ?? "");
    // In OpenAPI 3.2, a stream has a schema for each of its items
    const hasItems = (r: Place) => entries(get(r.node, "content")).some((e) => get(e.value, "itemSchema") !== undefined);
    const leadsOn = remember((r) => isLost(r) || entries(get(r.node, "links")).length > 0 || entries(get(r.node, "headers")).some((e) => LEADS_ON.test(simple(e.key))) || explains(r.node) || hasItems(r));
    for (const o of api.operations) {
      const node = get(get(o.node, "responses"), "202");
      const [r] = responses(api, o, /^202$/);
      if (node === undefined || r === undefined || leadsOn(r) || explains(o.node) || hasBody(schemas(o, r))) continue;
      // From OpenAPI 3.1 on, a description next to a `$ref` counts instead of the other. The result can also come as a callback
      if ((api.family !== "2.0" && api.family !== "3.0" && explains(node)) || entries(get(o.node, "callbacks")).length > 0) continue;
      report(api, { doc: o.doc, pointer: [...o.pointer, "responses", "202"], node }, "This says that the work is accepted, and nothing about how to learn that it is done");
    }
  },
);

/** When a limit is over: `reset_at` and `quotaReset`, and not `password_reset` or `offset`. */
const RESET = String.raw`(?:^|(?:limit|limiting|quota|throttle|throttling|window|usage|budget|credits?|tokens?|requests?))resets?`;
/** Headers that say when to try again: `Retry-After`, `X-RateLimit-Reset`, and `RateLimit`, which has the seconds in it. */
const RESETS = new RegExp(String.raw`retryafter|retryin(?!g)|ratelimit$|${RESET}`);
/** Properties that say it. `retry_attempts` and `retrying` don't. */
const WAITS = new RegExp(String.raw`retryafter|retry(?:at(?!t)|in(?!g)|delay|time(?!s)|when)|(?:next|earliest)(?:retry|try|attempt)|(?:available|allowed)(?:at|in|after)$|${RESET}(?:at|in|after|time|s|ms|seconds)?$|wait(?:for|time|seconds|ms|until)|cooldown|backoff`);
/** Not in "a second time", "an hour-long session" or "within a month of signup". */
const UNIT_OF_TIME = String.raw`(?:ms|milliseconds?|s|secs?|seconds?|mins?|minutes?|h|hours?|days?|months?)\b(?!-| (?:of|time|attempt|try|retry|request|call)\b)`;
const COUNT = String.raw`\d{1,9}(?:\.\d{1,9})?|one|two|three|five|ten|fifteen|thirty|sixty`;
const TIME = String.raw`\b(?:${COUNT}|an?|(?:a )?few|(?:a )?couple of|several|next)[ -]?${UNIT_OF_TIME}`;
/** Within a sentence; the point in 1.5 doesn't end one. */
const NEAR = String.raw`(?:[^.]|\.\d){0,40}`;
const EACH = String.raw`(?:\bper|\ban?|\bevery|\beach|\/) ?${UNIT_OF_TIME}`;
const RETRY_WORDS = String.raw`\bretry[- _]?after\b|\bback(?:s|ed|ing)?[- ]?off\b|rate-?limit(?:-[a-z]{1,20}){0,3}-reset\b|\b(?:retry|try|wait|again)\b${NEAR}${TIME}`;
/** Words with which the description of a 429 says it. A limit such as "100 per minute" does, too. */
const SAYS_WHEN = new RegExp(String.raw`${RETRY_WORDS}|\b(?:resets?|available)\b${NEAR}(?:${TIME}|${EACH})|\b(?:after|within|every|per|each|for|in)(?: [a-z]{1,12}){0,3} ${TIME}|\b(?:\d[\d,]{0,15}|${COUNT})(?: [^.]{0,40})?${EACH}`, "i");
/** An operation can mention times for other reasons: "the weather of the next 5 days". */
const LIMITS_USE = new RegExp(String.raw`${RETRY_WORDS}|\brate[- ]?limit(?:s|ed)?\b${NEAR}${TIME}|\b(?:limit(?:s|ed)?|throttled|quota)\b${NEAR}${EACH}|\b(?:requests?|calls?|req)\b[^.]{0,20}${EACH}`, "i");

const busySaysWhen = rule(
  "busy-says-when",
  "design",
  "info",
  "An agent that gets `429 Too Many Requests` or `503 Service Unavailable` has to decide when to try again. Without a hint it tries at once, which makes it worse, or gives up and says that it failed.",
  "Add a `Retry-After` header with the number of seconds. Or describe what the API has instead, such as `X-RateLimit-Reset` or a property `retry_after`. If there is nothing, say in the description how long to wait.",
  (api) => {
    const schemas = schemaFinder(api, "response");
    // In the error itself, or in an object or list in it: `{ error: { details: { retry_after: 5 } } }`
    let inBody: ((p: Place) => Answer) | undefined;
    for (let deep = 0; deep < 3; deep++) {
      const inner = inBody;
      inBody = asker(api, (p) => {
        const items = child(p, "items");
        const answers: Answer[] = [items === undefined || inner === undefined ? false : inner(items)];
        for (const e of entries(get(p.node, "properties"))) {
          if (perSecond(e.key) !== undefined || WAITS.test(simple(e.key))) return true;
          if (inner !== undefined) answers.push(inner({ doc: p.doc, pointer: [...p.pointer, "properties", e.key], node: e.value }));
        }
        return answers.includes(true) ? true : answers.includes(undefined) ? undefined : false;
      });
    }
    const hasWait = perList((all) => all.some((s) => inBody?.(s) !== false));
    const isExplained = perText((s) => SAYS_WHEN.test(s.replace(/\s+/g, " ")));
    const explains = (n: Node) => isExplained(text(get(n, "description")) ?? "");
    const isLimited = perText((s) => LIMITS_USE.test(s.replace(/\s+/g, " ")));
    const says = remember((r) => isLost(r) || entries(get(r.node, "headers")).some((e) => RESETS.test(simple(e.key))) || explains(r.node));
    const isNew = unseen();
    const plain = perText((s) => s.toLowerCase().replace(/\s+/g, " ").trim());
    const found = new Map<string, { readonly at: Place; readonly status: string; copies: number }>();
    for (const o of api.operations) {
      for (const status of ["429", "503"]) {
        const node = get(get(o.node, "responses"), status);
        const [r] = responses(api, o, new RegExp(`^${status}$`));
        if (node === undefined || r === undefined || says(r) || isLimited(text(get(o.node, "description")) ?? "") || hasWait(schemas(o, r))) continue;
        // From OpenAPI 3.1 on, a description next to a `$ref` counts instead of the other
        if (api.family !== "2.0" && api.family !== "3.0" && explains(node)) continue;
        if (!isNew(r)) continue; // most operations share one, and that is the place to change
        // Others have a copy of it
        const key = r.node === node ? `${status} ${plain(text(get(node, "description")) ?? "")}` : `$ref ${found.size}`;
        const known = found.get(key);
        if (known === undefined) found.set(key, { at: r, status, copies: 0 });
        else known.copies++;
      }
    }
    for (const { at, status, copies } of found.values()) {
      report(api, at, `This ${status} doesn't say how long to wait before trying again`, copies === 0 ? undefined : `, and ${copies === 1 ? "one other operation has the same" : `${copies} other operations have the same`}`);
    }
  },
);

const descriptionTellsApart = rule(
  "description-tells-apart",
  "docs",
  "info",
  "An agent chooses between tools by their names and descriptions. With the same description, only the names are left, and it takes the wrong one more often. Often such a text was copied, and is wrong in one place.",
  "Say in each description what this operation does that the others don't.",
  (api) => {
    const groups = new Map<string, Operation[]>();
    const plain = perText((s) => s.toLowerCase().replace(/\s+/g, " ").trim());
    for (const o of api.operations) {
      // The old and the new one of a pair can say the same, and nothing makes a tool of the others
      if (isTrue(get(o.node, "deprecated")) || o.method === "HEAD" || o.method === "OPTIONS") continue;
      const said = [text(get(o.node, "description")), text(get(o.node, "summary"))].find((s) => s !== undefined && plain(s) !== "");
      if (said === undefined) continue;
      const key = plain(said);
      const known = groups.get(key);
      if (known === undefined) groups.set(key, [o]);
      else known.push(o);
    }
    const named = (o: Operation) => (text(get(o.node, "operationId")) || `${o.method} ${o.pointer.at(-2) ?? ""}`).slice(0, 100);
    for (const [first, ...others] of groups.values()) {
      if (first === undefined || others.length === 0) continue;
      const what = plain(text(get(first.node, "description")) ?? "") === "" ? "summary" : "description";
      const summaries = new Set([first, ...others].map((o) => plain(text(get(o.node, "summary")) ?? "")));
      const rest = others.length > 3 ? `${others.slice(0, 3).map((o) => `"${named(o)}"`).join(", ")} and ${others.length - 3} more` : others.map((o) => `"${named(o)}"`).join(", ").replace(/, (?="[^"]*"$)/, " and ");
      const hint = what === "description" && summaries.size > others.length ? ". Their summaries differ, but not every tool has them" : "";
      report(api, first, `"${named(first)}" has the same ${what} as ${rest}${hint}`);
    }
  },
);

const ALL = [operationIdIsToolName, createIsRepeatable, errorHasCode, listHasLimit, pageSaysMore, listCanBeNarrowed, bodyRefusesUnknown, argumentHasSimpleName, moneyHasCurrency, moneyIsExact, quantityHasUnit, acceptedSaysNext, busySaysWhen, descriptionTellsApart];
const rulesOf = (family: Family): readonly Rule[] => ALL.map((make) => make(family));
const RULES: Record<Family, readonly Rule[]> = { "2.0": rulesOf("2.0"), "3.0": rulesOf("3.0"), "3.1": rulesOf("3.1"), "3.2": rulesOf("3.2") };

export const agentRules = (family: Family): readonly Rule[] => RULES[family];
