/** What a GraphQL request asks for, and what is wrong with it. */
import type { Deviation, Exchange, TrafficPlace } from "@apiward/engine";
import { isNonNull, type TypeDef } from "../model.ts";
import { parseQuery, TooDeep, type Operation, type QueryDocument, type Selections, type Variable } from "../syntax/query.ts";
import type { Budget } from "./budget.ts";
import { clipped } from "./names.ts";
import type { Schema } from "./schema.ts";
import { checkInput, inputWhere, type Json, type Wrong } from "./values.ts";

export type Record_ = Readonly<Record<string, unknown>>;
export const isRecord = (v: unknown): v is Record_ => typeof v === "object" && v !== null && !Array.isArray(v);

/** Without parameters and in small letters; undefined if there is none. */
export function mediaType(header: string | undefined): string | undefined {
  const type = header?.split(/[;,]/, 1)[0]?.trim().toLowerCase();
  return type === undefined || type === "" ? undefined : clipped(type);
}

export const isJson = (type: string): boolean => /^(?:application|text)\/(?:[^/+]+\+)?json$/.test(type);

export function parsed(text: string): { readonly value: unknown } | undefined {
  try {
    return { value: JSON.parse(text) };
  } catch {
    return undefined;
  }
}

/** Of the text after the `?`. The first one counts. */
export function parameters(query: string): Map<string, string> {
  const out = new Map<string, string>();
  const decoded = (text: string) => {
    try {
      return decodeURIComponent(text.replaceAll("+", " "));
    } catch {
      return text;
    }
  };
  for (const part of query.split("&")) {
    const mark = part.indexOf("=");
    const name = decoded(mark === -1 ? part : part.slice(0, mark));
    if (name !== "" && !out.has(name)) out.set(name, mark === -1 ? "" : decoded(part.slice(mark + 1)));
  }
  return out;
}

export type Asked =
  | { readonly skipped: string }
  /** Why no operation can be chosen. `detail` is what differs from one request to the next. */
  | { readonly wrong: string; readonly detail?: string }
  | { readonly document: QueryDocument; readonly operation: Operation; readonly variables: Record_ };

/** Where clients put the ID of a persisted query, which stands for its text: Hive and Hot Chocolate, Relay, and others. Apollo has it in `extensions`. */
const IDS = ["documentId", "doc_id", "id"];

function isPersisted(fields: Record_): boolean {
  const { extensions } = fields;
  const persisted = isRecord(extensions) ? extensions["persistedQuery"] : undefined;
  return [...IDS.map((id) => fields[id]), isRecord(persisted) ? persisted["sha256Hash"] : undefined].some((id) => typeof id === "string" && id !== "");
}

/** Whether the text after the `?` has something that GraphQL reads. */
export const asksInUrl = (asked: ReadonlyMap<string, string>): boolean => ["query", "extensions", ...IDS].some((name) => asked.has(name));

/** The operation that a request asks for (spec §6.1 "Executing Requests"). */
export function readRequest(exchange: Exchange, budget: Budget): Asked {
  const read = sent(exchange);
  if (!("fields" in read)) return read;
  const { query, operationName: name, variables = {} } = read.fields;
  // Some clients send the text as empty
  if ((query === undefined || query === null || query === "") && isPersisted(read.fields)) return { skipped: "persisted queries, whose text isn't in the request" };
  if (query === undefined || query === null) return { skipped: "requests without a query" };
  if (typeof query !== "string") return { wrong: "its query isn't a text" };
  // Some clients send an empty name if there is none
  if (name !== undefined && name !== null && typeof name !== "string") return { wrong: "its operationName isn't a text" };
  let document: ReturnType<typeof parseQuery>;
  try {
    document = parseQuery(query);
  } catch (err) {
    if (err instanceof TooDeep) return { skipped: "queries that are nested too deeply" };
    throw err;
  }
  budget.spend(1);
  if ("wrongAt" in document) {
    const before = query.slice(0, document.wrongAt).split(/\r\n|\n|\r/);
    return { wrong: "its query isn't valid GraphQL", detail: ` from line ${before.length}, column ${(before.at(-1) ?? "").length + 1} on` };
  }
  if (document.ambiguous) return { wrong: "two fragments of its query have the same name" };
  const { operations } = document;
  const named = name === undefined || name === null || name === "" ? operations : operations.filter((o) => o.name === name);
  if (operations.length === 0) return { wrong: "its query has no operation" };
  if (named.length === 0) return { wrong: "its operationName isn't one of the operations in its query" };
  const [operation] = named;
  if (operation === undefined || named.length > 1) return { wrong: named === operations ? "its query has several operations, and it doesn't name one" : "several operations of its query have the name that it asks for" };
  if (operation.type === "subscription") return { skipped: "subscriptions" };
  if (variables !== null && !isRecord(variables)) return { wrong: "its variables aren't an object" };
  return { document, operation, variables: variables ?? {} };
}

function sent({ method, query, headers, body }: Exchange): { readonly fields: Record_ } | { readonly skipped: string } | { readonly wrong: string } {
  const inUrl = parameters(query);
  if (method === "GET" || (body === "" && inUrl.has("query"))) {
    const variables = inUrl.get("variables");
    const read = variables === undefined || variables === "" ? { value: undefined } : parsed(variables);
    return read === undefined ? { wrong: "its variables aren't valid JSON" } : { fields: { ...Object.fromEntries(IDS.map((id) => [id, inUrl.get(id)])), query: inUrl.get("query"), operationName: inUrl.get("operationName"), variables: read.value, extensions: parsed(inUrl.get("extensions") ?? "")?.value } };
  }
  if (body === undefined) return { skipped: "request bodies that the recording leaves out" };
  const type = mediaType(headers["content-type"]);
  if (type !== undefined && !isJson(type) && type !== "text/plain") return { skipped: `request bodies in ${type}` };
  const read = parsed(body);
  if (read === undefined) return { wrong: "its body isn't valid JSON" };
  if (Array.isArray(read.value)) return { skipped: "batches of several queries" };
  return isRecord(read.value) ? { fields: read.value } : { wrong: "its body isn't a JSON object" };
}

export interface Checked {
  readonly deviations: readonly Deviation[];
  /** The request asks for something, and for nothing that the schema has. */
  readonly foreign: boolean;
  /** It asks for something that the schema has. */
  readonly known: boolean;
}

const ACCEPTS = "The API accepts a wrong request: ";

export const accepted = (message: string, place: TrafficPlace): Deviation => ({ rule: "wrong-request-refused", place, message: `${ACCEPTS}${message}` });

/** What the schema doesn't allow: fields, arguments, their values, and variables. Each fragment is looked at once. */
export function checkRequest(schema: Schema, budget: Budget, { document, operation, variables: given }: Extract<Asked, { document: unknown }>): Checked {
  const root = schema.root(operation.type);
  if (root === undefined) return { deviations: [{ rule: "operation-documented", place: schema.home, message: `The API has a ${operation.type}, and the contract has none` }], foreign: true, known: false };
  const out: Deviation[] = [];
  const wrong: Wrong = (message, place) => {
    budget.spendOn(message);
    out.push(accepted(message, place));
  };
  const variables = new Map<string, Variable>();
  for (const v of operation.variables) {
    budget.spend(1);
    if (variables.has(v.name)) wrong(`the variable "$${clipped(v.name)}" is there twice`, schema.home);
    variables.set(v.name, v);
    checkVariable(schema, budget, v, given, wrong);
  }
  const undeclared = new Set<string>();
  /** Which fragments one has in it; "" is the operation. */
  const spreads = new Map<string, Set<string>>();
  let [known, unknown] = [0, 0];
  const work: { readonly selections: Selections; readonly type: TypeDef | undefined; readonly inside: string }[] = [{ selections: operation.selections, type: root, inside: "" }];
  const args = (label: string, has: Parameters<Schema["required"]>[0], named: readonly (readonly [string, Parameters<typeof checkInput>[3]])[], place: TrafficPlace) => {
    const names = new Set(named.map(([n]) => n));
    const required = schema.required(has);
    budget.spend(named.length + required.length);
    if (names.size < named.length) wrong(`an argument of ${label} is there twice`, place);
    for (const name of required) if (!names.has(name)) wrong(`${label} needs the argument "${name}", and it is missing`, schema.at(has.get(name)?.loc));
    for (const [name, value] of named) {
      const arg = has.get(name);
      if (arg === undefined) wrong(`${label} has no argument "${clipped(name)}"`, place);
      else checkInput(schema, budget, schema.ref(arg.type), value, inputWhere(schema, `${label}(${name})`, arg), variables, wrong);
      uses(value);
    }
  };
  const uses = (value: Parameters<typeof checkInput>[3]): void => {
    budget.spend(1);
    if (value.kind === "variable") {
      if (variables.has(value.name) || undeclared.has(value.name)) return;
      undeclared.add(value.name);
      wrong(`the variable "$${clipped(value.name)}" isn't declared`, schema.home);
    } else if (value.kind === "list") value.items.forEach(uses);
    else if (value.kind === "object") for (const [, v] of value.fields) uses(v);
  };
  for (let next = work.pop(); next !== undefined; next = work.pop()) {
    const { selections, type, inside } = next;
    for (const s of selections) {
      budget.spend(1);
      for (const d of s.directives) {
        // Others can be for a tool between the client and the API, and schema files often leave them out
        const def = d.name === "skip" || d.name === "include" ? schema.model.directives.get(d.name) : undefined;
        if (def?.builtin === true) args(`@${d.name}`, def.args, d.args, schema.home);
      }
      if (s.kind === "inline" || s.kind === "spread") {
        const fragment = s.kind === "spread" ? document.fragments.get(s.name) : undefined;
        if (s.kind === "spread") {
          if (fragment === undefined) {
            wrong(`the fragment "${clipped(s.name)}" isn't in its query`, schema.home);
            continue;
          }
          const has = spreads.get(inside) ?? new Set();
          spreads.set(inside, has.add(s.name));
          if (spreads.has(s.name)) continue;
          spreads.set(s.name, new Set());
        }
        const on = fragment?.on ?? (s.kind === "inline" ? s.on : undefined);
        const target = on === undefined ? type : schema.type(on);
        if (on !== undefined && (target === undefined || !["OBJECT", "INTERFACE", "UNION"].includes(target.kind))) wrong(`a fragment is for ${clipped(on)}, which ${target === undefined ? "the contract doesn't have" : "has no fields"}`, schema.home);
        // But not every one has the same entities
        if (type?.name === "_Entity" && on !== undefined && on !== type.name) target === undefined ? unknown++ : known++;
        work.push({ selections: fragment?.selections ?? (s.kind === "inline" ? s.selections : []), type: target, inside: fragment?.name ?? inside });
        continue;
      }
      if (s.name === "__typename" || type === undefined) {
        // The selections are still needed to find fragments
        if (s.selections !== undefined) work.push({ selections: s.selections, type: undefined, inside });
        continue;
      }
      const field = schema.field(type, s.name);
      const label = `${type.name}.${clipped(s.name)}`;
      // Every subgraph has what federation adds
      if (type === root && !s.name.startsWith("__") && (field === undefined || !schema.isAdded(field))) field === undefined ? unknown++ : known++;
      if (field === undefined) {
        // An API can have an older or newer version of the types that every API has
        budget.spendOn(label);
        if (!type.name.startsWith("__")) out.push(type === root ? { rule: "operation-documented", place: schema.at(root.loc), message: `The API has ${label}, and the contract doesn't` } : accepted(`${type.name} has no field "${clipped(s.name)}"`, schema.at(type.loc)));
        if (s.selections !== undefined) work.push({ selections: s.selections, type: undefined, inside });
        continue;
      }
      if (!type.name.startsWith("__")) args(label, field.args, s.args, schema.at(field.loc));
      const target = schema.type(schema.named(field.type));
      const leaf = target?.kind === "SCALAR" || target?.kind === "ENUM";
      if (target !== undefined && leaf !== (s.selections === undefined)) wrong(leaf ? `${label} is ${field.type}, which has no fields to ask for` : `${label} is ${field.type}, and the request doesn't say which fields it wants`, schema.typeOf(field.loc));
      if (s.selections !== undefined) work.push({ selections: s.selections, type: leaf ? undefined : target, inside });
    }
  }
  if (hasCircle(spreads)) wrong("a fragment contains itself", schema.home);
  return { deviations: out, foreign: known === 0 && unknown > 0, known: known > 0 };
}

function checkVariable(schema: Schema, budget: Budget, v: Variable, given: Record_, wrong: Wrong): void {
  const label = `the variable "$${clipped(v.name)}"`;
  const target = schema.type(schema.named(v.type));
  if (target === undefined || !["SCALAR", "ENUM", "INPUT_OBJECT"].includes(target.kind)) return wrong(`${label} is ${clipped(v.type)}, ${target === undefined ? "which the contract doesn't have" : "which can't be sent"}`, schema.home);
  const where = { label, place: schema.home, preset: false };
  const type = schema.ref(v.type);
  if (v.default !== undefined) checkInput(schema, budget, type, v.default, where, new Map(), wrong);
  if (Object.hasOwn(given, v.name)) checkInput(schema, budget, type, { kind: "json", value: given[v.name] } satisfies Json, where, new Map(), wrong);
  else if (isNonNull(v.type) && v.default === undefined) wrong(`${label} is ${clipped(v.type)}, and it is missing`, schema.home);
}

/** Takes away what has nothing in it that is left, until only circles are. */
function hasCircle(spreads: ReadonlyMap<string, ReadonlySet<string>>): boolean {
  const users = new Map<string, string[]>();
  const open = new Map<string, number>();
  for (const [name, has] of spreads) {
    open.set(name, has.size);
    for (const h of has) {
      const list = users.get(h);
      if (list === undefined) users.set(h, [name]);
      else list.push(name);
    }
  }
  const done = [...open].flatMap(([name, n]) => (n === 0 ? [name] : []));
  let left = open.size;
  for (let name = done.pop(); name !== undefined; name = done.pop()) {
    left--;
    for (const user of users.get(name) ?? []) {
      const n = (open.get(user) ?? 0) - 1;
      open.set(user, n);
      if (n === 0) done.push(user);
    }
  }
  return left > 0;
}
