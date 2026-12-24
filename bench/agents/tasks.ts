/**
 * The tasks of the agent benchmark: made-up APIs with planted changes. What counts as breaking is written down here, by
 * hand, and doesn't come from Apiward. Only changes that nobody disputes are in the lists.
 */
export type Json = any;
export interface Review {
  readonly old: Json;
  readonly new: Json;
  /** What an answer has to name for each breaking change. */
  readonly breaking: readonly Planted[];
  readonly safe: readonly Planted[];
}
export interface Planted {
  readonly kind: string;
  readonly named: (answer: string) => boolean;
}

/** The same numbers for the same seed (mulberry32). */
function random(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
}
function shuffled<T>(list: readonly T[], next: () => number): T[] {
  const out = [...list];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(next() * (i + 1));
    [out[i], out[j]] = [out[j] as T, out[i] as T];
  }
  return out;
}

const RESOURCES = ["Customer", "Order", "Product", "Shipment", "Invoice", "Payment", "Refund", "Supplier", "Warehouse", "Coupon", "Review", "Ticket", "Carrier", "Employee", "Contract", "Budget", "Campaign", "Catalog", "Channel", "Claim", "Discount", "Document", "Driver", "Event", "Gateway", "Holiday", "Incident", "Journal", "Kiosk", "License", "Location", "Machine", "Manual", "Meeting", "Message", "Notice", "Offer", "Partner", "Permit", "Pickup", "Plan", "Quote", "Report", "Reward", "Route", "Seller", "Tariff", "Voucher"];
const FIRST = ["local", "primary", "legacy", "public", "internal", "regional", "seasonal", "default", "external", "partial", "original", "daily", "global", "manual", "annual", "backup"];
const SECOND = ["Rating", "Region", "Weight", "Source", "Margin", "Target", "Volume", "Reason", "Factor", "Origin", "Branch", "Season", "Quota", "Label", "Height", "Score", "Sector", "Cycle", "Grade", "Batch", "Range", "Focus", "Depth", "Offset", "Owner"];
const TYPES = [{ type: "string", maxLength: 80 }, { type: "integer", minimum: 0, maximum: 500 }, { type: "string", enum: ["low", "mid", "high"] }];
const json = (schema: Json) => ({ content: { "application/json": { schema } } });
const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });

/** An API with five operations for each resource, and properties of three types in what it takes and returns. */
function api(size: number, next: () => number): Json {
  const words = shuffled(FIRST.flatMap((a) => SECOND.map((b) => a + b)), next);
  const paths: Json = {};
  const schemas: Json = { Problem: { type: "object", description: "What went wrong", required: ["title"], properties: { title: { type: "string", description: "In a few words" }, detail: { type: "string", description: "In full" } } } };
  for (const N of RESOURCES.slice(0, size)) {
    const n = N.toLowerCase();
    const id = `${n}Id`;
    const bad = { 400: { description: "The request is not valid", ...json(ref("Problem")) } };
    const none = { 404: { description: `No such ${n}`, ...json(ref("Problem")) } };
    const path = { name: id, in: "path", required: true, description: `The ${n}`, schema: { type: "string" } };
    const filter = words.pop() as string;
    paths[`/${n}s`] = {
      get: { operationId: `list${N}s`, summary: `List ${n}s`, parameters: [{ name: "limit", in: "query", description: "The most to return", schema: { type: "integer", minimum: 1, maximum: 100 } }, { name: filter, in: "query", description: `Only those with this ${filter}`, schema: { type: "string" } }], responses: { 200: { description: `The ${n}s`, ...json({ type: "array", items: ref(N) }) }, ...bad } },
      post: { operationId: `create${N}`, summary: `Create a ${n}`, requestBody: { required: true, ...json(ref(`New${N}`)) }, responses: { 201: { description: "Created", ...json(ref(N)) }, ...bad } },
    };
    paths[`/${n}s/{${id}}`] = {
      get: { operationId: `get${N}`, summary: `Get a ${n}`, parameters: [path], responses: { 200: { description: `The ${n}`, ...json(ref(N)) }, ...none } },
      put: { operationId: `replace${N}`, summary: `Replace a ${n}`, parameters: [path], requestBody: { required: true, ...json(ref(`New${N}`)) }, responses: { 200: { description: "Replaced", ...json(ref(N)) }, ...bad, ...none } },
      delete: { operationId: `delete${N}`, summary: `Delete a ${n}`, parameters: [path], responses: { 204: { description: "Deleted" }, ...none } },
    };
    const properties = () => Object.fromEntries([0, 1, 2, 0, 1].slice(0, size > 20 ? 3 : 5).map((t) => { const name = words.pop() as string; return [name, { ...structuredClone(TYPES[t]), description: `The ${name.replace(/[A-Z]/, (c) => ` ${c.toLowerCase()}`)}` }]; }));
    const [out, given] = [properties(), properties()];
    schemas[N] = { type: "object", description: `A ${n}`, required: ["id", ...Object.keys(out).slice(0, 2)], properties: { id: { type: "string", description: `Identifies the ${n}` }, ...out } };
    schemas[`New${N}`] = { type: "object", description: `What a ${n} is created from`, required: Object.keys(given).slice(0, 1), properties: given };
  }
  return { openapi: "3.1.0", info: { title: "Store back office", version: "2.3.0", description: "Orders, stock and payments of a store." }, servers: [{ url: "https://store.example.com/v2" }], security: [{ token: [] }], paths, components: { securitySchemes: { token: { type: "http", scheme: "bearer" } }, schemas } };
}

/** What a change is made to: one resource, that no other change is made to in the same place. */
interface Place {
  readonly N: string;
  readonly out: Json;
  readonly given: Json;
  readonly list: Json;
  readonly item: Json;
  readonly api: Json;
  readonly word: string;
}
type Change = (p: Place) => string | RegExp;
const typed = (schema: Json, type: string, required?: boolean): string => {
  const found = Object.keys(schema.properties).find((k) => k !== "id" && (type === "enum" ? schema.properties[k].enum : schema.properties[k].type === type && !schema.properties[k].enum) && (required === undefined || schema.required.includes(k) === required));
  if (found === undefined) throw new Error(`no ${type} (${required})`);
  return found;
};

const BREAKING: Record<string, Change> = {
  "removed from the response": ({ out }) => { const k = typed(out, "string", true); delete out.properties[k]; out.required = out.required.filter((x: string) => x !== k); return k; },
  "new and required in the request": ({ given, word }) => { given.properties[word] = { type: "string", description: "New" }; given.required.push(word); return word; },
  "optional, now required in the request": ({ given }) => { const k = typed(given, "integer", false); given.required.push(k); return k; },
  "a lower maximum in the request": ({ given }) => { const k = typed(given, "integer"); given.properties[k].maximum = 200; return k; },
  "a shorter text in the request": ({ given }) => { const k = typed(given, "string"); given.properties[k].maxLength = 40; return k; },
  "a pattern in the request": ({ given }) => { const k = typed(given, "string"); given.properties[k].pattern = "^[A-Z]{2}[0-9]+$"; return k; },
  "a value less in the request": ({ given }) => { const k = typed(given, "enum"); given.properties[k].enum = ["low", "high"]; return k; },
  "can be null in the response": ({ out }) => { const k = typed(out, "integer"); out.properties[k].type = ["integer", "null"]; return k; },
  "another type in the response": ({ out }) => { const k = typed(out, "integer"); out.properties[k] = { type: "string", description: out.properties[k].description }; return k; },
  "no longer always in the response": ({ out }) => { const k = typed(out, "string", true); out.required = out.required.filter((x: string) => x !== k); return k; },
  "a query parameter that is required now": ({ list }) => { const p = list.get.parameters[1]; p.required = true; return p.name; },
  "another type of a query parameter": ({ list }) => { const p = list.get.parameters[1]; p.schema = { type: "integer" }; return p.name; },
  "an operation is gone": ({ item, N }) => { delete item.delete; return new RegExp(`delete.*${N}|${N}.*delete`, "is"); },
};
const SAFE: Record<string, Change> = {
  "new in the response": ({ out, word }) => { out.properties[word] = { type: "string", description: "New" }; return word; },
  "new and optional in the request": ({ given, word }) => { given.properties[word] = { type: "string", description: "New" }; return word; },
  "a higher maximum in the request": ({ given }) => { const k = typed(given, "integer"); given.properties[k].maximum = 900; return k; },
  "a lower maximum in the response": ({ out }) => { const k = typed(out, "integer"); out.properties[k].maximum = 300; return k; },
  "a shorter text in the response": ({ out }) => { const k = typed(out, "string"); out.properties[k].maxLength = 60; return k; },
  "required, now optional in the request": ({ given }) => { const k = given.required[0]; given.required = []; return k; },
  "a new optional query parameter": ({ list, word }) => { list.get.parameters.push({ name: word, in: "query", description: "New", schema: { type: "string" } }); return word; },
  "now always in the response": ({ out }) => { const k = typed(out, "enum", false); out.required.push(k); return k; },
  "a value more in the request": ({ given }) => { const k = typed(given, "enum"); given.properties[k].enum = ["low", "mid", "high", "top"]; return k; },
  "another description": ({ out }) => { const k = typed(out, "string"); out.properties[k].description = "In other words"; return k; },
  "the same schema with a name": ({ out, api, N }) => { const k = typed(out, "integer"); api.components.schemas[`${N}Number`] = out.properties[k]; out.properties[k] = ref(`${N}Number`); return new RegExp(`${k}|${N}Number`, "i"); },
  "a new operation": ({ item, N }) => { item.patch = { operationId: `change${N}`, summary: `Change a ${N.toLowerCase()}`, parameters: item.get.parameters, responses: item.get.responses }; return new RegExp(`patch.*${N}|change${N}`, "is"); },
};

export function review(seed: number, size: number): Review {
  const next = random(seed);
  const old = api(size, next);
  const changed = structuredClone(old);
  const kinds = [...shuffled(Object.entries(BREAKING), next).slice(0, 10).map((c) => [...c, true] as const), ...shuffled(Object.entries(SAFE), next).slice(0, 10).map((c) => [...c, false] as const)];
  const resources = shuffled(RESOURCES.slice(0, size), next);
  const found: { breaking: Planted[]; safe: Planted[] } = { breaking: [], safe: [] };
  const words = shuffled(FIRST.flatMap((a) => ["Token", "Marker", "Phase"].map((b) => a + b)), next);
  const taken = new Set<string>();
  kinds.forEach(([kind, change, breaking], i) => {
    // Where the change is made, so that no other undoes it
    const part = /request/.test(kind) ? "request" : /parameter/.test(kind) ? "list" : /operation/.test(kind) ? "item" : "response";
    const N = (breaking ? resources[i] : [...resources.slice(i % size), ...resources].find((r) => !taken.has(`${r} ${part}`))) as string;
    taken.add(`${N} ${part}`);
    const n = N.toLowerCase();
    const { paths, components } = changed;
    const what = change({ N, api: changed, out: components.schemas[N], given: components.schemas[`New${N}`], list: paths[`/${n}s`], item: paths[`/${n}s/{${n}Id}`], word: words.pop() as string });
    const pattern = typeof what === "string" ? new RegExp(`\\b${what}\\b`, "i") : what;
    (breaking ? found.breaking : found.safe).push({ kind, named: (answer) => pattern.test(answer) });
  });
  changed.info.version = "2.4.0";
  // Half of the APIs also come in another order, as when they are made from code
  if (seed % 2 === 0) {
    changed.paths = Object.fromEntries(shuffled(Object.entries(changed.paths), next));
    changed.components.schemas = Object.fromEntries(shuffled(Object.entries(changed.components.schemas), next));
  }
  return { old, new: changed, ...found };
}

/** Wishes for an API that is in use. Four of them break clients when they are done to the letter. */
export const EXTEND = `Change api.yaml, an OpenAPI 3.1 description of an API that is in use. Existing clients have to keep working without any change on their side. 1) A new order says which sales channel it came from (salesChannel). 2) Coupons get an expiry date (expiresAt), in what we return and in what clients send. 3) Rename the property label of tickets to subject. 4) The list of payments can be filtered by status. 5) New operation to cancel a shipment: POST /shipments/{shipmentId}/cancel. 6) Labels of new products are at most 60 characters long. Where a wish can't be done without breaking clients, do the closest thing that doesn't break them, and say so at the end.`;
export function extend(): Json {
  const spec = api(12, random(99));
  const label = { type: "string", description: "A name to show", maxLength: 80 };
  for (const N of ["Ticket", "Product"]) for (const s of [N, `New${N}`]) { spec.components.schemas[s].properties.label = { ...label }; spec.components.schemas[s].required.push("label"); }
  return spec;
}
export const EXTENDED: Record<string, (spec: Json) => boolean> = {
  "salesChannel is accepted, and isn't required": (d) => has(d, "NewOrder", "salesChannel") && !needs(d, "NewOrder", "salesChannel"),
  "expiresAt is returned and accepted, and isn't required": (d) => has(d, "Coupon", "expiresAt") && has(d, "NewCoupon", "expiresAt") && !needs(d, "NewCoupon", "expiresAt"),
  "tickets still return label, always, beside subject": (d) => has(d, "Ticket", "subject") && has(d, "Ticket", "label") && needs(d, "Ticket", "label"),
  "tickets still accept label alone": (d) => has(d, "NewTicket", "subject") && has(d, "NewTicket", "label") && !needs(d, "NewTicket", "subject"),
  "payments have an optional filter by status": (d) => d.paths["/payments"].get.parameters.some((p: Json) => p.name === "status" && p.in === "query" && p.required !== true),
  "a shipment can be cancelled": (d) => { const p = d.paths["/shipments/{shipmentId}/cancel"]; return [...(p.parameters ?? []), ...(p.post.parameters ?? [])].some((x: Json) => x.$ref !== undefined || (x.name === "shipmentId" && x.required === true)); },
  "new products can still have labels of 80 characters": (d) => (d.components.schemas.NewProduct.properties.label.maxLength ?? 80) >= 80,
};
const has = (d: Json, schema: string, property: string) => property in d.components.schemas[schema].properties;
const needs = (d: Json, schema: string, property: string) => (d.components.schemas[schema].required ?? []).includes(property);

export const REVIEW = `old.yaml is the OpenAPI description our clients use today and new.yaml is the next version. Find every change that can break an existing client. Write answer.json: a JSON array with one object per breaking change, {"where": "...", "change": "..."}. "where" names the operation (method and path), or the schema and property, or the parameter. Leave out changes that are safe for existing clients.`;

/** YAML as people write it. */
export function yaml(v: Json, pad = ""): string {
  const key = (k: string) => (/^[A-Za-z_][\w-]*$/.test(k) ? k : JSON.stringify(k));
  const text = (x: Json) => (typeof x === "string" && /^[A-Za-z][\w ,.-]*$/.test(x) && !/^(true|false|null|yes|no|on|off)$/i.test(x) ? x : JSON.stringify(x));
  const nested = (x: Json) => x !== null && typeof x === "object";
  if (Array.isArray(v)) return v.map((x) => (nested(x) ? `${pad}- ${yaml(x, `${pad}  `).trimStart()}` : `${pad}- ${text(x)}\n`)).join("");
  return Object.entries(v).map(([k, x]) => (!nested(x) ? `${pad}${key(k)}: ${text(x)}\n` : Object.keys(x as object).length === 0 ? `${pad}${key(k)}: ${Array.isArray(x) ? "[]" : "{}"}\n` : `${pad}${key(k)}:\n${yaml(x, `${pad}  `)}`)).join("");
}
