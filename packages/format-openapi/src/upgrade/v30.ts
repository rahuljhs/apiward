import { get, getEntry, getString, isObject, isString, planValue, resolveUri, type ArrayNode, type Document, type Entry, type Node, type ObjectNode, type Plan, type PlanEntry, type PlanItem, type PointerSegment } from "@apiward/engine";
import { splitRef } from "../assemble.ts";
import { operationsOf, typesFor } from "../types.ts";
import { made, objectOf, type Conversion, type Conversions } from "./convert.ts";

/**
 * Swagger 2.0 → OpenAPI 3.0. What 3.0 says in another place moves there: the body, form fields,
 * media types, the server, and everything that can be reused. The comparison of both versions
 * (`diff/swagger.ts`) reads 2.0 in the same way.
 */

const NO_CONSUMES = "Swagger 2.0 doesn't require a media type (`consumes`), and there was none for this body. It is application/json now. Correct it if the API expects something else";
const NO_PRODUCES = "Swagger 2.0 doesn't require a media type (`produces`), and there was none for this response. It is application/json now. Correct it if the API returns something else";
const NO_SCHEME = "The file doesn't say whether the API uses http or https, so the server starts with //. Add the scheme";
const RENAMED = "OpenAPI 3.0 allows only letters, digits, . - and _ in the name of a component, so this one was renamed, also where it is used";
const FORMAT = "OpenAPI 3.0 has no way to write this `collectionFormat`. Describe in words how the items are separated";
const TUPLE = "OpenAPI 3.0 can't give each item of a list a schema of its own, so every item may match any of them now. OpenAPI 3.1 has `prefixItems` for this";
const EXAMPLES = "These examples belong to no media type of the response, so they are in `x-examples` now. Move them to the media type that they are for";
const UNUSED_FORM = "Form fields can't be shared in OpenAPI 3.0. The ones in use were copied to their operations. This one wasn't used, so it is gone";

const FORM = /^(multipart\/form-data|application\/x-www-form-urlencoded)\s*(;|$)/i;
const MULTIPART = /^multipart\//i;
const FLOWS: Readonly<Record<string, string>> = { application: "clientCredentials", accessCode: "authorizationCode" };
const COMPONENTS: readonly (readonly [string, string])[] = [["definitions", "schemas"], ["responses", "responses"], ["parameters", "parameters"], ["securityDefinitions", "securitySchemes"]];
/** Fields of a parameter or header that aren't about its value. The others move to its `schema`. */
const NOT_VALUE = new Set(["name", "in", "required", "description", "collectionFormat", "allowEmptyValue", "deprecated", "example", "schema", "$ref"]);
const VALUE_EXTENSION = /^x-(nullable$|enum|ms-enum)/;
const isValueField = (key: string) => (key.startsWith("x-") ? VALUE_EXTENSION.test(key) : !NOT_VALUE.has(key));

const isTrue = (node: Node | undefined) => node?.kind === "scalar" && node.value === true;
const strings = (node: Node | undefined): string[] | undefined => (node?.kind === "array" ? node.items.flatMap((x) => (isString(x) ? [x.value] : [])) : undefined);
const same = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((x) => b.includes(x));

type Kind = "consumes" | "produces";

interface Listed {
  readonly use: Node;
  readonly target: ObjectNode;
}

interface State {
  /** Body and form parameters of the path that an operation is in. */
  readonly shared: Map<Node, readonly Listed[]>;
  /** New names of the members of a map, if they change. */
  readonly names: Map<Node, ReadonlyMap<string, string>>;
  /** New names of security schemes, for the places that require them. */
  readonly schemes: Map<string, string>;
  /** Form parameters that were copied to an operation. */
  readonly used: Set<Node>;
}
const states = new WeakMap<Conversion, State>();
const stateOf = (c: Conversion) => states.get(c) as State;

/** The media types of the whole API. `[]` when it has none. */
const defaults = (c: Conversion, kind: Kind) => strings(get(c.graph.entry?.root, kind)) ?? [];
const typesOf = (c: Conversion, op: Node, kind: Kind) => strings(get(op, kind)) ?? defaults(c, kind);
const isSwagger = (node: Node) => getEntry(node, "swagger") !== undefined;
const placeOf = (p: Node | undefined) => getString(p, "in");
const isBodyOrForm = (p: Node | undefined) => placeOf(p) === "body" || placeOf(p) === "formData";

function listed(c: Conversion, owner: Node): Listed[] {
  const list = get(owner, "parameters");
  if (list?.kind !== "array") return [];
  return list.items.flatMap((use) => {
    const target = c.target(use);
    return isObject(target) ? [{ use, target }] : [];
  });
}

// ---------------------------------------------------------------------------
// Where things go

/** Work out everything that moves, so that references can follow. */
export function planSwagger(c: Conversion): void {
  const state: State = { shared: new Map(), names: new Map(), schemes: new Map(), used: new Set() };
  states.set(c, state);

  for (const root of c.all("Root")) {
    if (!isSwagger(root)) continue;
    const parts = new Map(COMPONENTS);
    for (const [from, to] of COMPONENTS) {
      const map = get(root, from);
      if (!isObject(map)) continue;
      const names = newNames(map);
      if (names.size > 0) state.names.set(map, names);
      if (from === "securityDefinitions") for (const [a, b] of names) state.schemes.set(a, b);
      c.moves.set(map, (key) => {
        const name = names.get(String(key)) ?? key;
        if (from !== "parameters") return [name];
        return ["components", placeOf(memberOf(c, map, String(key))) === "body" ? "requestBodies" : to, name];
      });
    }
    c.moves.set(root, (key) => (key === "swagger" ? ["openapi"] : key === "parameters" ? [] : parts.has(String(key)) ? ["components", parts.get(String(key)) as string] : [key]));
  }

  const value = (key: PointerSegment) => (isValueField(String(key)) ? ["schema", key] : [key]);
  for (const p of c.all("Parameter")) {
    const media = defaults(c, "consumes")[0] ?? "application/json";
    c.moves.set(p, placeOf(p) === "body" ? (key) => (key === "schema" ? ["content", media, "schema"] : [key]) : value);
  }
  for (const h of c.all("Header")) c.moves.set(h, value);
  for (const r of c.all("Response")) moveResponse(c, r, defaults(c, "produces"));

  for (const item of c.all("PathItem")) {
    const shared = listed(c, item).filter((p) => isBodyOrForm(p.target));
    if (shared.length > 0) moveList(c, item, false);
    for (const { node: op } of operationsOf(item, "2.0")) {
      state.shared.set(op, shared);
      moveList(c, op, true);
      const body = listed(c, op).find((p) => placeOf(p.target) === "body" && p.use === p.target);
      const consumes = typesOf(c, op, "consumes");
      if (body !== undefined) c.moves.set(body.target, (key) => (key === "schema" ? ["content", consumes[0] ?? "application/json", "schema"] : [key]));
      const responses = get(op, "responses");
      if (isObject(responses)) for (const e of responses.entries) if (isObject(e.value)) moveResponse(c, e.value, typesOf(c, op, "produces"));
    }
  }
}

function memberOf(c: Conversion, map: ObjectNode, key: string): Node | undefined {
  const member = get(map, key);
  return member === undefined ? undefined : c.target(member);
}

function moveResponse(c: Conversion, r: ObjectNode, produces: readonly string[]): void {
  const [media] = responseTypes(r, produces);
  if (media !== undefined) c.moves.set(r, (key) => (key === "schema" ? ["content", media, "schema"] : [key]));
}

/** The list of parameters becomes shorter, and the body of an operation is beside it. */
function moveList(c: Conversion, owner: Node, isOperation: boolean): void {
  const list = get(owner, "parameters");
  if (list?.kind !== "array") return;
  const gone = list.items.map((p) => isBodyOrForm(c.target(p)));
  if (!gone.includes(true)) return;
  c.moves.set(owner, (key) => (key === "parameters" ? [] : [key]));
  c.moves.set(list, (key) => (gone[Number(key)] === true && isOperation ? ["requestBody"] : ["parameters", gone.slice(0, Number(key)).filter((g) => !g).length]));
}

function newNames(map: ObjectNode): Map<string, string> {
  const taken = new Set(map.entries.map((e) => e.key));
  const out = new Map<string, string>();
  for (const { key } of map.entries) {
    if (/^[\w.-]+$/.test(key)) continue;
    const base = key.replace(/[^\w.-]+/g, "_").replace(/^_+(?=.)|(?<=.)_+$/g, "");
    let name = base;
    for (let i = 2; taken.has(name); i++) name = `${base}_${i}`;
    taken.add(name);
    out.set(key, name);
  }
  return out;
}

// ---------------------------------------------------------------------------
// The document

function root(node: ObjectNode, c: Conversion): readonly PlanEntry[] | undefined {
  if (!isSwagger(node)) return undefined;
  const components = componentsOf(node, c);
  const at = getEntry(node, "definitions") ?? node.entries.find((e) => COMPONENTS.some(([from]) => from === e.key));
  const servers = serversOf(node, c, strings(get(node, "schemes")) ?? []);
  let placed = false;
  return node.entries.flatMap((e): PlanEntry[] => {
    switch (e.key) {
      case "swagger":
        return [{ key: "openapi", value: made("3.0.3"), source: e }];
      case "consumes":
      case "produces":
        return [];
      case "host":
      case "basePath":
      case "schemes": {
        const first = !placed;
        placed = true;
        return first && servers !== undefined ? [{ key: "servers", value: servers, source: e }] : [];
      }
      default:
        if (!COMPONENTS.some(([from]) => from === e.key)) return [c.entry(e)];
        return e === at && components.length > 0 ? [{ key: "components", value: objectOf(components) }] : [];
    }
  });
}

function componentsOf(node: ObjectNode, c: Conversion): PlanEntry[] {
  return COMPONENTS.flatMap(([from, to]): PlanEntry[] => {
    const source = getEntry(node, from);
    if (source === undefined) return [];
    const map = source.value;
    if (!isObject(map)) return [{ key: to, value: c.convert(map), source }];
    const names = stateOf(c).names.get(map);
    const entries = (list: readonly Entry[]) =>
      list.map((e): PlanEntry => {
        const name = names?.get(e.key);
        if (name !== undefined) c.note(RENAMED, map, e.key);
        return { ...c.entry(e), key: name ?? e.key };
      });
    if (from !== "parameters") return map.entries.length === 0 ? [] : [{ key: to, value: objectOf(entries(map.entries), map), source }];
    const where = (e: Entry) => placeOf(c.target(e.value));
    const bodies = map.entries.filter((e) => where(e) === "body");
    const others = map.entries.filter((e) => !isBodyOrForm(c.target(e.value)));
    for (const e of map.entries) if (where(e) === "formData" && !isUsed(c, c.target(e.value))) c.note(UNUSED_FORM, node);
    return [
      ...(others.length > 0 ? [{ key: to, value: objectOf(entries(others), map), source }] : []),
      ...(bodies.length > 0 ? [{ key: "requestBodies", value: objectOf(entries(bodies)), ...(others.length === 0 && { source }) }] : []),
    ];
  });
}

function isUsed(c: Conversion, form: Node | undefined): boolean {
  const state = stateOf(c);
  if (state.used.size === 0) {
    for (const item of c.all("PathItem")) for (const p of listed(c, item)) state.used.add(p.target);
    for (const op of c.all("Operation")) for (const p of listed(c, op)) state.used.add(p.target);
  }
  return form !== undefined && state.used.has(form);
}

function serversOf(node: Node | undefined, c: Conversion, schemes: readonly string[]): Plan | undefined {
  const host = getString(node, "host");
  let path = getString(node, "basePath") ?? "";
  while (path.endsWith("/")) path = path.slice(0, -1);
  if (host === undefined) return path === "" ? undefined : made([{ url: path }]);
  if (schemes.length === 0 && node !== undefined) c.note(NO_SCHEME, node, "servers");
  return made((schemes.length > 0 ? schemes.map((s) => `${s}:`) : [""]).map((s) => ({ url: `${s}//${host}${path === "" || path.startsWith("/") ? path : `/${path}`}` })));
}

// ---------------------------------------------------------------------------
// Operations

function withoutBodies(c: Conversion, e: Entry): PlanEntry[] {
  const list = e.value;
  if (list.kind !== "array") return [c.entry(e)];
  const items = list.items.flatMap((use, index): PlanItem[] => (isBodyOrForm(c.target(use)) ? [] : [{ value: c.convert(use), source: { array: list, index } }]));
  if (items.length === list.items.length) return [c.entry(e)];
  return items.length === 0 ? [] : [{ key: e.key, value: { make: "array", like: list, items }, source: e }];
}

const pathItem = (node: ObjectNode, c: Conversion): readonly PlanEntry[] => node.entries.flatMap((e) => (e.key === "parameters" ? withoutBodies(c, e) : [c.entry(e)]));

function operation(node: ObjectNode, c: Conversion): readonly PlanEntry[] {
  const body = requestBody(node, c);
  const entry = c.graph.entry?.root;
  const schemes = strings(get(node, "schemes"));
  const bodyEntry: PlanEntry[] = body === undefined ? [] : [{ key: "requestBody", value: body }];
  const hasList = getEntry(node, "parameters") !== undefined;
  return node.entries.flatMap((e): PlanEntry[] => {
    switch (e.key) {
      case "consumes":
      case "produces":
        return [];
      case "schemes": {
        const servers = schemes === undefined || schemes.length === 0 || getString(entry, "host") === undefined || same(schemes, strings(get(entry, "schemes")) ?? []) ? undefined : serversOf(entry, c, schemes);
        return servers === undefined ? [] : [{ key: "servers", value: servers, source: e }];
      }
      case "parameters":
        return [...withoutBodies(c, e), ...bodyEntry];
      case "responses":
        return [...(hasList ? [] : bodyEntry), responses(node, e, c)];
      default:
        return [c.entry(e)];
    }
  });
}

/** An object that is written in one document and used in another. Only its values can move there. */
function local(c: Conversion, at: Node, node: Node, plan: Plan): Plan {
  const here = c.documentOf(at);
  const there = c.documentOf(node);
  if (here === undefined || there === undefined || here === there) return plan;
  const rebase = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(rebase);
    if (typeof v !== "object" || v === null) return v;
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, k === "$ref" && typeof x === "string" ? relativeRef(here, there, x) : rebase(x)]));
  };
  return made(rebase(planValue(plan)));
}

function relativeRef(here: Document, there: Document, ref: string): string {
  const { uriPart, fragment } = splitRef(ref);
  const to = uriPart === "" ? there.uri : resolveUri(there.uri, uriPart);
  if (to === here.uri) return `#${fragment}`;
  const a = here.uri.split("/").slice(0, -1);
  const b = to.split("/");
  let shared = 0;
  while (shared < a.length && shared < b.length - 1 && a[shared] === b[shared]) shared++;
  const path = shared < 3 ? to : [...a.slice(shared).map(() => ".."), ...b.slice(shared)].join("/");
  return ref.includes("#") ? `${path}#${fragment}` : path;
}

function requestBody(op: ObjectNode, c: Conversion): Plan | undefined {
  const own = listed(c, op);
  const shared = stateOf(c).shared.get(op) ?? [];
  const consumes = typesOf(c, op, "consumes");
  const isIn = (where: string) => (p: Listed) => placeOf(p.target) === where;
  const body = own.find(isIn("body")) ?? shared.find(isIn("body"));
  if (body !== undefined) {
    const { use, target } = body;
    if (use !== target && same(consumes, defaults(c, "consumes"))) return local(c, op, use, c.convert(use));
    if (consumes.length === 0) c.note(NO_CONSUMES, op, "requestBody");
    return local(c, op, target, objectOf(bodyFields(target, c, consumes), target));
  }

  const name = (p: Listed) => getString(p.target, "name") ?? "";
  const mine = own.filter(isIn("formData"));
  const form = [...shared.filter(isIn("formData")).filter((p) => !mine.some((m) => name(m) === name(p))), ...mine];
  if (form.length === 0) return undefined;
  const isFile = form.some((p) => getString(p.target, "type") === "file");
  const given = consumes.filter((t) => FORM.test(t));
  const types = given.length > 0 ? given : [isFile ? "multipart/form-data" : "application/x-www-form-urlencoded"];
  const required = form.filter((p) => isTrue(get(p.target, "required"))).map(name);
  const properties = form.map((p): PlanEntry => {
    const fields = formField(p.target, c);
    return { key: name(p), value: local(c, op, p.target, objectOf(fields, p.target)) };
  });
  const schema = objectOf([{ key: "type", value: made("object") }, ...(required.length > 0 ? [{ key: "required", value: made(required) }] : []), { key: "properties", value: objectOf(properties) }]);
  const lists = form.filter((p) => getString(p.target, "type") === "array" && getString(p.target, "collectionFormat") !== "multi");
  if (lists.some((p) => getString(p.target, "collectionFormat") === "tsv") || (lists.length > 0 && types.some((t) => MULTIPART.test(t)))) c.note(FORMAT, op, "requestBody");
  const encoding = Object.fromEntries(
    lists.flatMap((p) => {
      const style = { csv: "form", ssv: "spaceDelimited", pipes: "pipeDelimited" }[getString(p.target, "collectionFormat") ?? "csv"];
      return style === undefined ? [] : [[name(p), { style, explode: false }]];
    }),
  );
  const content = types.map((t): PlanEntry => ({ key: t, value: objectOf([{ key: "schema", value: schema }, ...(Object.keys(encoding).length > 0 && !MULTIPART.test(t) ? [{ key: "encoding", value: made(encoding) }] : [])]) }));
  return objectOf([...(required.length > 0 ? [{ key: "required", value: made(true) }] : []), { key: "content", value: objectOf(content) }]);
}

/** A body parameter as a Request Body. */
function bodyFields(p: ObjectNode, c: Conversion, consumes: readonly string[]): PlanEntry[] {
  const types = consumes.length > 0 ? consumes : ["application/json"];
  const schema = getEntry(p, "schema");
  const content = (): PlanEntry => ({ key: "content", value: objectOf(types.map((t) => ({ key: t, value: objectOf(schema === undefined ? [] : [c.entry(schema)]) }))) });
  return [
    ...p.entries.flatMap((e): PlanEntry[] => (e.key === "name" || e.key === "in" ? [] : e.key === "schema" ? [content()] : [c.entry(e)])),
    ...(schema === undefined ? [content()] : []),
  ];
}

// ---------------------------------------------------------------------------
// Responses

const isMediaType = (key: string) => /^[\w*.+-]+\/[\w*.+-]+/.test(key);
const bare = (type: string) => (type.split(";")[0] as string).trim().toLowerCase();

/** The media types of a response: none if it has no content. */
function responseTypes(r: ObjectNode, produces: readonly string[]): readonly string[] {
  const examples = get(r, "examples");
  const keys = isObject(examples) ? examples.entries.map((e) => e.key).filter(isMediaType) : [];
  if (getEntry(r, "schema") === undefined) return keys;
  if (produces.length > 0) return produces;
  if (keys.length > 0) return keys;
  return [getString(get(r, "schema"), "type") === "file" ? "application/octet-stream" : "application/json"];
}

function responses(op: ObjectNode, source: Entry, c: Conversion): PlanEntry {
  const all = source.value;
  if (!isObject(all)) return c.entry(source);
  const produces = typesOf(c, op, "produces");
  const entries = all.entries.map((e): PlanEntry => {
    const target = c.target(e.value);
    if (e.key.startsWith("x-") || !isObject(target)) return c.entry(e);
    const isShared = target !== e.value;
    // A shared response has the media types of the whole API
    if (isShared && (same(produces, defaults(c, "produces")) || same(responseTypes(target, produces), responseTypes(target, defaults(c, "produces"))))) return c.entry(e);
    return { key: e.key, value: local(c, op, target, objectOf(responseFields(target, c, produces), target)), source: e };
  });
  return { key: source.key, value: objectOf(entries, all), source };
}

function responseFields(r: ObjectNode, c: Conversion, produces: readonly string[]): PlanEntry[] {
  const schema = getEntry(r, "schema");
  const examples = getEntry(r, "examples");
  const types = responseTypes(r, produces);
  const left = new Set(isObject(examples?.value) ? examples.value.entries : []);
  const content = types.map((t): PlanEntry => {
    const example = [...left].find((e) => e.key === t) ?? [...left].find((e) => isMediaType(e.key) && bare(e.key) === bare(t));
    if (example !== undefined) left.delete(example);
    return { key: t, value: objectOf([...(schema === undefined ? [] : [c.entry(schema)]), ...(example === undefined ? [] : [{ key: "example", value: example.value, source: example }])]) };
  });
  if (schema !== undefined && produces.length === 0 && types.length === 1 && types[0] === "application/json" && (examples === undefined || left.size > 0)) c.note(NO_PRODUCES, r, "content");
  if (left.size > 0) c.note(EXAMPLES, r, "x-examples");
  let placed = false;
  return r.entries.flatMap((e): PlanEntry[] => {
    if (e.key !== "schema" && e.key !== "examples") return [c.entry(e)];
    const out: PlanEntry[] = [];
    if (!placed && content.length > 0) out.push({ key: "content", value: objectOf(content) });
    placed = true;
    if (e.key === "examples" && left.size > 0) out.push({ key: "x-examples", value: objectOf([...left].map((x) => ({ key: x.key, value: x.value, source: x })), e.value), source: e });
    return out;
  });
}

// ---------------------------------------------------------------------------
// Values

/** Fields that a schema and the value of a parameter share. */
function valueField(e: Entry, owner: ObjectNode, c: Conversion): PlanEntry[] {
  if (e.key === "type" && isString(e.value) && e.value.value === "file") {
    return [{ key: "type", value: made("string"), source: e }, ...(getEntry(owner, "format") === undefined ? [{ key: "format", value: made("binary") }] : [])];
  }
  if (e.key === "format" && getString(owner, "type") === "file") return [{ key: "format", value: made("binary"), source: e }];
  if (e.key === "x-nullable" && e.value.kind === "scalar" && typeof e.value.value === "boolean" && getEntry(owner, "nullable") === undefined) return e.value.value ? [{ key: "nullable", value: made(true), source: e }] : [];
  return [c.entry(e)];
}

const valueFields = (p: ObjectNode, c: Conversion): PlanEntry[] => p.entries.filter((e) => isValueField(e.key)).flatMap((e) => valueField(e, p, c));

/** A form parameter as a property of the body's schema. */
function formField(p: ObjectNode, c: Conversion): PlanEntry[] {
  return p.entries.flatMap((e) => (isValueField(e.key) ? valueField(e, p, c) : e.key === "description" || e.key === "example" || e.key === "deprecated" || e.key.startsWith("x-") ? [c.entry(e)] : []));
}

/** `style` and `explode`, where the default of 3.0 is something else. */
function styleOf(p: ObjectNode, c: Conversion): PlanEntry[] {
  if (getString(p, "type") !== "array") return [];
  const format = getString(p, "collectionFormat") ?? "csv";
  const isQuery = placeOf(p) === "query";
  if (format === "csv") return isQuery ? [{ key: "explode", value: made(false) }] : [];
  if (format === "multi" && isQuery) return [];
  const style = isQuery ? { ssv: "spaceDelimited", pipes: "pipeDelimited" }[format] : undefined;
  if (style === undefined) {
    c.note(FORMAT, p);
    return [];
  }
  return [{ key: "style", value: made(style) }, { key: "explode", value: made(false) }];
}

function parameter(p: ObjectNode, c: Conversion): readonly PlanEntry[] | undefined {
  if (isString(get(p, "$ref")) || placeOf(p) === "formData") return undefined;
  if (placeOf(p) === "body") {
    const consumes = defaults(c, "consumes");
    if (consumes.length === 0) c.note(NO_CONSUMES, p);
    return bodyFields(p, c, consumes);
  }
  const style = styleOf(p, c);
  const schema: PlanEntry = { key: "schema", value: objectOf(valueFields(p, c), p) };
  let placed = false;
  const entries = p.entries.flatMap((e): PlanEntry[] => {
    if (isValueField(e.key)) {
      if (placed) return [];
      placed = true;
      return [...style, schema];
    }
    if (e.key === "collectionFormat" || (e.key === "allowEmptyValue" && placeOf(p) !== "query")) return [];
    return [c.entry(e)];
  });
  return placed || getEntry(p, "schema") !== undefined ? entries : [...entries, schema];
}

function items(node: ObjectNode, c: Conversion): readonly PlanEntry[] {
  return node.entries.flatMap((e) => (e.key === "collectionFormat" ? [] : valueField(e, node, c)));
}

function schema(node: ObjectNode, c: Conversion): readonly PlanEntry[] {
  const ref = getEntry(node, "$ref");
  if (isString(ref?.value)) {
    // 3.0 ignores `nullable` beside a reference
    if (!isTrue(get(node, "x-nullable"))) return node.entries.map((e) => c.entry(e));
    return node.entries.flatMap((e): PlanEntry[] => {
      if (e.key === "x-nullable") return [{ key: "nullable", value: made(true), source: e }];
      return e === ref ? [{ key: "allOf", value: { make: "array", items: [{ value: objectOf([c.entry(e)]) }] } }] : [c.entry(e)];
    });
  }
  return node.entries.flatMap((e): PlanEntry[] => {
    if (e.key === "discriminator" && isString(e.value)) return [{ key: e.key, value: objectOf([{ key: "propertyName", value: e.value }]), source: e }];
    if (e.key === "type" && e.value.kind === "array") return typeList(e, e.value, node);
    if (e.key === "type" && isString(e.value) && e.value.value === "null") {
      return [{ key: "nullable", value: made(true) }, ...(getEntry(node, "enum") === undefined ? [{ key: "enum", value: made([null], true), source: e }] : [])];
    }
    if (e.key === "items" && e.value.kind === "array") {
      c.note(TUPLE, node);
      const items = e.value.items.map((x) => ({ value: c.convert(x) }));
      return [{ key: "items", value: items.length === 0 ? made({}) : objectOf([{ key: "anyOf", value: { make: "array", items } }]), source: e }];
    }
    return valueField(e, node, c);
  });
}

/** A list of types: 3.0 has only `nullable` and `anyOf`. */
function typeList(source: Entry, list: ArrayNode, node: ObjectNode): PlanEntry[] {
  const all = strings(list) ?? [];
  const types = all.filter((t) => t !== "null");
  const nullable: PlanEntry[] = all.includes("null") && getEntry(node, "x-nullable") === undefined ? [{ key: "nullable", value: made(true) }] : [];
  if (types.length === 1) return [{ key: "type", value: made(types[0]), source }, ...nullable];
  return [{ key: "anyOf", value: made(types.map((type) => (type === "array" ? { type, items: {} } : { type }))), source }, ...nullable];
}

// ---------------------------------------------------------------------------
// Security

function securityScheme(node: ObjectNode, c: Conversion): readonly PlanEntry[] | undefined {
  const type = getString(node, "type");
  if (type === "basic") return node.entries.flatMap((e) => (e.key === "type" ? [{ key: "type", value: made("http"), source: e }, { key: "scheme", value: made("basic") }] : [c.entry(e)]));
  if (type !== "oauth2") return undefined;
  const inFlow = node.entries.filter((e) => ["authorizationUrl", "tokenUrl", "scopes"].includes(e.key));
  const flow = getString(node, "flow");
  if (flow === undefined) return undefined;
  const fields = objectOf([...inFlow.map((e) => c.entry(e)), ...(getEntry(node, "scopes") === undefined ? [{ key: "scopes", value: made({}) }] : [])]);
  let placed = false;
  return node.entries.flatMap((e): PlanEntry[] => {
    if (e.key !== "flow" && !inFlow.includes(e)) return [c.entry(e)];
    if (placed) return [];
    placed = true;
    return [{ key: "flows", value: objectOf([{ key: FLOWS[flow] ?? flow, value: fields }]) }];
  });
}

const securityRequirement = (node: ObjectNode, c: Conversion): readonly PlanEntry[] => node.entries.map((e) => ({ ...c.entry(e), key: stateOf(c).schemes.get(e.key) ?? e.key }));

// ---------------------------------------------------------------------------

export const TO_3_0: Conversions = {
  Root: root,
  PathItem: pathItem,
  Operation: operation,
  Parameter: parameter,
  Response: (node, c) => (isString(get(node, "$ref")) ? undefined : responseFields(node, c, defaults(c, "produces"))),
  Header: parameter,
  Items: items,
  Schema: schema,
  SecurityScheme: securityScheme,
  SecurityRequirement: securityRequirement,
};

const tree = typesFor("2.0");
/** Azure describes paths with a query string in `x-ms-paths`, with everything else the same. */
export const SWAGGER_TREE = {
  ...tree,
  types: { ...tree.types, MsPaths: { additionalProperties: "PathItem" }, Schema: { ...tree.types["Schema"], items: "Schema" }, Root: { ...tree.types["Root"], properties: { ...tree.types["Root"]?.properties, "x-ms-paths": "MsPaths" } } },
};
