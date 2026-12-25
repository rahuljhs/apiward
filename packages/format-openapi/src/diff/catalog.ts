import {
  detailsOf,
  DiffProblem,
  get,
  getString,
  isString,
  matchBy,
  PairMemo,
  toValue,
  type ApiGraph,
  type ChangeCatalog,
  type DiffInput,
  type Document,
  type Located,
  type Node,
  type RawChange,
} from "@apiward/engine";
import { isOpenApiGraph, isUnchecked, refDocumentUri, splitRef } from "../assemble.ts";
import { operationsOf } from "../types.ts";
import { DescriptionDiffer } from "./descriptions.ts";
import { OPENAPI_CHANGE_KINDS } from "./kinds.ts";
import { canHaveText, derefPure, json, lostRef, plainProperties, propertiesOf, SchemaDiffer, shapeOf, typesAt, type Dir as Side, type SchemaChange } from "./schema.ts";
import { asOpenApi3, UNKNOWN_MEDIA_TYPE } from "./swagger.ts";

/** Media type without parameters, lower-cased: "application/json; charset=utf-8" → "application/json". */
function essence(mediaType: string): string {
  return (mediaType.split(";")[0] ?? "").trim().toLowerCase();
}

/** OpenAPI change catalog: what changed between two revisions of one API. */
export const openapiChangeCatalog: ChangeCatalog = catalog(true);
/** Without the requests that the API sends, in webhooks and callbacks: they don't go through a gateway. */
export const gatewayChangeCatalog: ChangeCatalog = catalog(false);

function catalog(sends: boolean): ChangeCatalog {
  const diff: ChangeCatalog["diff"] = (input) => {
    const before = input.beforeVersion === "2.0" ? asOpenApi3(input.before) : undefined;
    const after = input.afterVersion === "2.0" ? asOpenApi3(input.after) : undefined;
    const changes = new OpenApiDiff({ ...input, before: before?.graph ?? input.before, after: after?.graph ?? input.after }, sends).run(input.descriptions === true ? [input.beforeVersion, input.afterVersion] : undefined);
    if (before === undefined && after === undefined) return changes;
    return changes.map((c) => ({
      ...c,
      ...(c.before && before && { before: before.origin(c.before) }),
      ...(c.after && after && { after: after.origin(c.after) }),
    }));
  };
  return { kinds: OPENAPI_CHANGE_KINDS, diff };
}

/** The scopes that one security requirement needs, by scheme. */
type Scopes = ReadonlyMap<string, ReadonlySet<string>>;
/** The requests of a callback. */
interface Requests {
  readonly list: readonly { readonly key: string; readonly expression: string; readonly deprecated: boolean; readonly loc: Located }[];
  readonly expressions: ReadonlySet<string>;
  /** Path items that can't be followed, by their expression. */
  readonly lost: ReadonlyMap<string, NonNullable<ReturnType<typeof lostRef>>>;
}
/** An address with its variables filled in isn't longer. */
const LONGEST_ADDRESS = 10_000;
/** Combinations of the values of a server's variables. */
const MOST_COMBINATIONS = 1000;

interface Variable {
  /** Its default. */
  readonly fallback: string | undefined;
  /** Undefined without `enum`: it can have any value. */
  readonly values: ReadonlySet<string> | undefined;
  /** The values in lower case, for a host. */
  readonly lower: ReadonlySet<string>;
  readonly lengths: ReadonlySet<number>;
}
interface Server {
  /** Its URL, with the names of variables at the odd places. */
  readonly parts: readonly string[];
  readonly variables: ReadonlyMap<string, Variable>;
  /** The URL without the names of its variables. */
  readonly pattern: string;
  readonly size: number;
  readonly loc: Located;
}
interface Servers {
  readonly all: readonly Server[];
  readonly alike: ReadonlyMap<string, readonly Server[]>;
  /** The addresses without variables. */
  readonly fixed: ReadonlySet<string>;
  /** The servers with variables. */
  readonly open: readonly Server[];
}
/** Security requirements, servers and callbacks to look at for all operations together: each can have those that all others share. */
const MOST_SHARED = 1_000_000;
/** A callback's request counts as so many: its payload is compared too. */
const PAYLOAD_COST = 10;

const IGNORED_HEADERS = new Set(["accept", "content-type", "authorization"]);

interface Operation {
  /** As sent: "GET", or any method in OAS 3.2 `additionalOperations`. */
  readonly method: string;
  /** Path template as written, e.g. /orders/{orderId}. */
  readonly template: string;
  /** Template with parameter names removed: /orders/{}. */
  readonly key: string;
  readonly loc: Located;
  readonly pathItem: Located;
  /** OAS 3.1 webhook: the API sends the request and receives the response, so directions flip. */
  readonly webhook: boolean;
}

interface Param {
  readonly key: string;
  readonly name: string;
  readonly in: string;
  readonly loc: Located;
  /** Its entry in the operation's or path's own list, which can be a `$ref`. */
  readonly use: Located;
  /** For a property of a querystring form: whether it's required, and its schema. */
  readonly property?: { readonly required: boolean; readonly schema: Located };
}

const loc = (parent: Located, segs: readonly (string | number)[], node: Node): Located => ({
  doc: parent.doc,
  pointer: [...parent.pointer, ...segs],
  node,
});

type Dir = Exclude<Side, "answer">;

/** `2XX` for `200`. */
const rangeOf = (key: string) => (/^[1-5]\d\d$/.test(key) ? `${key[0]}XX` : undefined);

export function normalizeTemplate(template: string): string {
  return template.replace(/\{[^{}]*\}/g, "{}"); // [^{}]: linear time, also for "{{{{…"
}

function templateParams(template: string): string[] {
  return [...template.matchAll(/\{([^}]*)\}/g)].map((m) => m[1] ?? "");
}

class OpenApiDiff {
  private readonly before: ApiGraph;
  private readonly after: ApiGraph;
  private readonly schemas: SchemaDiffer;
  /** One of the two is a Swagger 2.0 document, and the other one isn't. */
  private readonly fromSwagger: boolean;
  private readonly out: RawChange[] = [];
  private readonly sends: boolean;

  constructor(input: DiffInput, sends: boolean) {
    this.sends = sends;
    this.before = input.before;
    this.after = input.after;
    this.fromSwagger = (input.beforeVersion === "2.0") !== (input.afterVersion === "2.0");
    this.schemas = new SchemaDiffer(input.before, input.after);
  }

  private texts: DescriptionDiffer | undefined;

  /** With versions, also finds changed descriptions. */
  run(versions?: readonly [string, string]): RawChange[] {
    const b = this.before.entry;
    const a = this.after.entry;
    if (b === undefined || a === undefined) return [];
    if (versions !== undefined) {
      const [was, is] = versions.map((v) => /^3\.[1-9]/.test(v)) as [boolean, boolean];
      this.texts = new DescriptionDiffer({ graph: this.before, besideRef: was }, { graph: this.after, besideRef: is });
    }
    const operations = (graph: ApiGraph) => [...this.operations(graph, "paths"), ...(this.sends ? this.operations(graph, "webhooks") : [])];
    const [bOps, aOps] = [operations(this.before), operations(this.after)];
    const m = matchBy(bOps, aOps, (o) => `${o.method} ${o.key}`);
    const lostBefore = this.lostPaths(this.before);
    const lostAfter = this.lostPaths(this.after);
    for (const [key, { template, at }] of lostAfter) {
      const had = bOps.find((o) => o.key === key);
      if (had !== undefined) this.push({ kind: "reference-lost", direction: "both", message: `${template} ${at.detail}`, subject: template, group: template, before: had.pathItem, after: at.loc });
    }
    for (const op of m.removed) {
      if (lostAfter.has(op.key)) continue;
      const deprecated = get(op.loc.node, "deprecated");
      const wasDeprecated = deprecated?.kind === "scalar" && deprecated.value === true;
      this.push({
        kind: wasDeprecated ? "deprecated-operation-removed" : op.webhook ? "webhook-removed" : "operation-removed",
        direction: "none",
        message: `${label(op)} was removed${wasDeprecated ? " (it was deprecated)" : ""}`,
        subject: subjectOf(op),
        group: label(op),
        before: op.loc,
      });
    }
    for (const op of m.added) {
      if (lostBefore.has(op.key)) continue;
      this.push({ kind: op.webhook ? "webhook-added" : "operation-added", direction: "none", message: `${label(op)} was added`, subject: subjectOf(op), group: label(op), after: op.loc });
    }
    // Operations with servers of their own are compared one by one
    const called = m.matched.filter(([x]) => !x.webhook);
    if (called.length === 0 || called.some(([x, y]) => this.ownAddresses(x) === undefined && this.ownAddresses(y) === undefined)) this.servers(b, a);
    for (const [key, { template, at }] of lostBefore) {
      const is = lostAfter.get(key);
      if (is !== undefined) this.unresolved(at.loc, is.at.loc, template);
    }
    for (const [bo, ao] of m.matched) this.operation(bo, ao);
    for (const { dir, changes } of this.schemas.extensions()) this.schemaChanges(changes, dir, "", "", "", ""); // all about a named schema
    for (const c of this.texts?.changes() ?? []) this.push(c);
    this.securitySchemes();
    for (const { before, after } of this.schemas.unresolved) this.unresolved(before, after);
    return this.out;
  }

  private push(c: RawChange): void {
    this.out.push(c);
  }

  private readonly told = new Set<string>();
  private identical: boolean | undefined;

  /** Whether all files are the same in both versions: then no change can be missed. */
  private sameFiles(): boolean {
    if (this.identical === undefined) {
      const texts = (graph: ApiGraph) => new Set([...graph.documents.values()].map((d) => d.text));
      const [was, is] = [texts(this.before), texts(this.after)];
      this.identical = was.size === is.size && [...is].every((text) => was.has(text));
    }
    return this.identical;
  }

  /** A `$ref` that leads nowhere in either version: nothing behind it was compared, which has to be said, once. */
  private unresolved(b: Located, a: Located, group?: string): void {
    // With a reference in one version only, the other side is the whole schema
    const text = ({ node }: Located) => (isString(node) ? node.value : undefined);
    const at = text(a) !== undefined ? a : b;
    const [was, is] = [text(b), text(at) ?? ""];
    // A remote file that is still the same one: `apiward check` says that it isn't read
    const { uriPart } = splitRef(is);
    const address = (graph: ApiGraph, l: Located) => {
      const id = isOpenApiGraph(graph) && text(l) !== undefined ? graph.byId(l.doc, uriPart, l.node) : undefined;
      return id === undefined ? refDocumentUri(l.doc.uri, uriPart) : id.address;
    };
    const moved = () => {
      const [from, to] = [address(this.before, b), address(this.after, a)];
      return from !== to && (/^https?:/i.test(from ?? "") || /^https?:/i.test(to ?? ""));
    };
    if (was === is && !moved() && isUnchecked(at === a ? this.after : this.before, at.doc, uriPart, at.node)) return;
    if (this.sameFiles()) return;
    const key = `${at.doc.uri} ${is}`;
    if (this.told.has(key)) return;
    this.told.add(key);
    this.push({ kind: "reference-unresolved", direction: "none", message: `What is behind the ${String(at.pointer.at(-1))} "${is}" wasn't compared: it can't be followed`, subject: is, ...(group !== undefined ? { group } : {}), before: b, after: a });
  }

  // -------------------------------------------------------------------------
  // Servers

  /** The servers in a list; undefined if there is none. */
  private addresses(owner: Located): Servers | undefined {
    const list = get(owner.node, "servers");
    if (list?.kind !== "array" || list.items.length === 0) return undefined;
    let known = this.addressesOf.get(list);
    if (known === undefined) {
      const all = list.items.flatMap((item, i) => {
        const url = getString(item, "url");
        return url === undefined ? [] : [serverOf(url, get(item, "variables"), loc(owner, ["servers", i], item))];
      });
      const alike = new Map<string, Server[]>();
      for (const s of all) {
        const others = alike.get(s.pattern);
        if (others === undefined) alike.set(s.pattern, [s]);
        else others.push(s);
      }
      this.addressesOf.set(list, (known = { all, alike, fixed: new Set(all.flatMap((s) => (s.variables.size === 0 ? [s.pattern] : []))), open: all.filter((s) => s.variables.size > 0) }));
    }
    return known;
  }

  private readonly addressesOf = new WeakMap<Node, Servers>();

  private readonly samplesOf = new WeakMap<Server, readonly string[]>();

  /** The addresses of a server, with `{name}` for a variable that can have any value. With very many combinations, one variable at a time. */
  private samples(server: Server): readonly string[] {
    const known = this.samplesOf.get(server);
    if (known !== undefined) return known;
    const { parts, variables } = server;
    const usual = parts.map((p, i) => (i % 2 === 0 ? p : variables.get(p)?.values === undefined ? `{${p}}` : (variables.get(p)?.fallback as string)));
    const several = [...variables].flatMap(([name, v]) => (v.values !== undefined && v.values.size > 1 ? [[name, [...v.values]] as const] : []));
    let choices: ReadonlyMap<string, string>[] = [new Map()];
    if (several.reduce((n, [, values]) => n * values.length, 1) <= MOST_COMBINATIONS) {
      for (const [name, values] of several) choices = choices.flatMap((c) => values.map((v) => new Map([...c, [name, v]])));
    } else for (const [name, values] of several) for (const v of values) choices.push(new Map([[name, v]]));
    const out = new Set<string>();
    for (const c of [new Map<string, string>(), ...choices]) {
      const all = c.size === 0 ? usual : usual.map((p, i) => (i % 2 === 0 ? p : (c.get(parts[i] as string) ?? p)));
      const length = all.reduce((n, p) => n + p.length, 0);
      this.count(parts.length + (length > LONGEST_ADDRESS ? 0 : Math.ceil(length / 20)), "servers"); // all of them are kept
      if (length <= LONGEST_ADDRESS) out.add(normalAddress(all.join("")));
    }
    const result = [...out];
    this.samplesOf.set(server, result);
    return result;
  }

  /** Whether one of the servers has this address. */
  private allowed(servers: Servers, url: string): boolean {
    if (listed(servers.fixed, url)) return true;
    const scheme = /^https?:(?=\/\/)/.exec(url)?.[0];
    const ways = url.startsWith("//") ? [url, `https:${url}`, `http:${url}`] : scheme !== undefined ? [url, url.slice(scheme.length)] : [url];
    return servers.open.some((s) => ways.some((way) => this.fits(s, way)));
  }

  /** Follows all ways to read the address at the same time, so that many variables don't multiply them. */
  private fits({ parts, variables }: Server, url: string): boolean {
    let ends: ReadonlySet<number> = new Set([0]);
    for (const [i, part] of parts.entries()) {
      this.count(1 + Math.ceil(ends.size / 20), "servers");
      const next = new Set<number>();
      // As `normalAddress` writes it
      const text = i === parts.length - 1 ? part.replace(/\/$/, "") : part;
      const v = i % 2 === 0 ? undefined : variables.get(part);
      if (i % 2 === 0) {
        const lower = text.toLowerCase();
        for (const at of ends) if (url.startsWith(text, at) || (at < hostEnd(url) && url.startsWith(lower, at))) next.add(at + text.length);
      } else if (v?.values === undefined) {
        let start = url.length;
        for (const at of ends) start = Math.min(start, at);
        for (let at = start; at <= url.length; at++) next.add(at);
      } else {
        for (const at of ends) for (const length of v.lengths) if (at + length <= url.length && (v.values.has(url.slice(at, at + length)) || (at < hostEnd(url) && v.lower.has(url.slice(at, at + length))))) next.add(at + length);
      }
      if (next.size === 0) return false;
      ends = next;
    }
    return ends.has(url.length);
  }

  /** Addresses that `one` has and `other` doesn't. */
  private lacking(one: Servers, other: Servers | undefined): [string, Located][] {
    const out = new Map<string, Located>();
    for (const x of one.all) {
      const alike = other?.alike.get(x.pattern) ?? [];
      const same = alike.find((y) => {
        this.count(x.size, "servers");
        return within(x, y);
      });
      if (same !== undefined) {
        // Any value is still allowed, but clients that leave it out go somewhere else
        if (![...x.variables.values()].some((v, i) => v.values === undefined && v.fallback !== [...same.variables.values()][i]?.fallback)) continue;
        const url = normalAddress(x.parts.map((p, i) => (i % 2 === 0 ? p : (x.variables.get(p)?.fallback ?? `{${p}}`))).join(""));
        if (url.length <= LONGEST_ADDRESS) out.set(url, x.loc);
        continue;
      }
      const all = this.samples(x);
      this.count(all.length, "servers");
      const gone = other === undefined ? all : all.filter((url) => !this.allowed(other, url));
      // The whole server once, and not each of its addresses
      for (const url of gone.length === all.length ? gone.slice(0, 1) : gone) if (!out.has(url)) out.set(url, x.loc);
    }
    return [...out];
  }

  private ownAddresses({ loc: at, pathItem }: Operation): Servers | undefined {
    return this.addresses(at) ?? this.addresses(pathItem);
  }

  private servers(b: Located | Document, a: Located | Document, op?: { readonly was: Operation; readonly is: Operation; readonly group: string; readonly subject: string }): void {
    const root = (l: Located | Document): Located => ("root" in l ? { doc: l, pointer: [], node: l.root } : l);
    const [wasRoot, isRoot] = [this.addresses(root(b)), this.addresses(root(a))];
    let [was, is] = [wasRoot, isRoot];
    if (op !== undefined) {
      const [x, y] = [this.ownAddresses(op.was), this.ownAddresses(op.is)];
      if (x === undefined && y === undefined) return; // compared for the whole API
      [was, is] = [x ?? wasRoot, y ?? isRoot];
      if (was !== undefined && is !== undefined && was === wasRoot && is === isRoot) return;
    }
    if (was === undefined) return; // nobody was told an address
    this.count(was.all.length + (is?.all.length ?? 0), "servers");
    const group = op === undefined ? {} : { group: op.group };
    const where = op === undefined ? "" : ` from ${op.group}`;
    const prefix = op === undefined ? "" : `${op.subject} `;
    for (const [url, at] of this.lacking(was, is)) {
      if (is === undefined && url === "") continue;
      this.push({ kind: "server-removed", direction: "none", message: `Server ${url || "/"} was removed${where}`, subject: `${prefix}server ${url || "/"}`, ...group, before: at, after: op === undefined ? root(a) : op.is.loc });
    }
    for (const [url, at] of is === undefined ? [] : this.lacking(is, was)) {
      this.push({ kind: "server-added", direction: "none", message: `Server ${url || "/"} was added${op === undefined ? "" : ` to ${op.group}`}`, subject: `${prefix}server ${url || "/"}`, ...group, before: op === undefined ? root(b) : op.was.loc, after: at });
    }
  }

  // -------------------------------------------------------------------------
  // Webhooks and callbacks: the API sends the request, so what clients receive is its body, and the responses are theirs

  /** Lists without a change, so that thousands of webhooks can share a long one. */
  private readonly sameAnswers = new PairMemo<true>();

  /** The responses of a webhook or callback: receivers send them, and the API has to accept them. */
  private answers(bo: Located, ao: Located, what: string, group: string, subject: string): void {
    const [bn, an] = [get(bo.node, "responses"), get(ao.node, "responses")];
    if (bn === undefined || (an !== undefined && this.sameAnswers.get(bn, an) === true)) return;
    const start = this.out.length;
    const [was, is] = [this.responsesOf(this.before, bo), this.responsesOf(this.after, ao)];
    this.count(was.length + is.length, "callbacks and webhooks");
    if (was.length === 0) return; // nothing said what the API accepts
    if (is.length === 0) {
      this.push({ kind: "receiver-status-undescribed", direction: "input", message: `${group} no longer says which answers it accepts`, subject: `${subject} responses`, group, before: loc(bo, ["responses"], bn), after: ao });
      return;
    }
    const success = (key: string) => /^2(?:\d\d|XX)$/.test(key);
    const [old, now] = [new Map(was.map((x) => [x.key, x])), new Map(is.map((x) => [x.key, x]))];
    const successIn = new Map([old, now].map((list) => [list, [...list.keys()].some(success)]));
    /** What says something about a status without naming it: its range, or `default`. With a success status in the list, `default` is for failures. */
    const cover = (list: typeof old, key: string) => {
      const others = key === "DEFAULT" || (success(key) && successIn.get(list) === true);
      return list.get(rangeOf(key) ?? "") ?? (others ? undefined : list.get("DEFAULT"));
    };
    const compare = (x: (typeof was)[number], y: (typeof was)[number], key: string) => this.answer(x.loc, y.loc, `${y.label} response`, what, group, `${subject} response ${key}`);
    for (const x of was) {
      const same = now.get(x.key);
      const y = same ?? cover(now, x.key);
      if (y !== undefined) compare(x, y, x.key);
      // `default` that is new can say it instead; one that was there already says something else
      if (same !== undefined || (y !== undefined && (success(x.key) || y.key !== "DEFAULT" || !old.has("DEFAULT")))) continue;
      const any = x.key === "DEFAULT" && !successIn.get(old);
      const accepted = success(x.key) || (any && !now.has("2XX"));
      const status = x.key === "DEFAULT" ? "any status (default)" : `status ${x.label}`;
      this.push({
        kind: accepted ? "receiver-status-removed" : "receiver-status-undescribed",
        direction: "input",
        message: accepted ? `${group} no longer accepts ${status} as the answer` : `${group} no longer says what ${status} as the answer means`,
        subject: `${subject} response ${x.key}`,
        group,
        before: x.use,
        after: ao,
        ...detailsOf("status", x.label, undefined),
      });
    }
    const rest = now.get("DEFAULT");
    if (rest !== undefined && old.has("DEFAULT") && !successIn.get(old) && successIn.get(now) && !now.has("2XX")) {
      this.push({ kind: "receiver-status-undescribed", direction: "input", message: `${group} no longer says what other success statuses as the answer mean: beside ${is.filter((x) => success(x.key)).map((x) => x.label).join(", ")}, default is for failures`, subject: `${subject} response DEFAULT`, group, before: old.get("DEFAULT")?.use ?? bo, after: rest.use });
    }
    for (const y of is) {
      if (old.has(y.key)) continue;
      // Receivers could answer with it before, and what it asks for now can be more
      const x = cover(old, y.key);
      if (x !== undefined) compare(x, y, y.key);
      if (x !== undefined && (x.key !== "DEFAULT" || success(y.key))) continue;
      this.push({ kind: "receiver-status-added", direction: "input", message: `${group} now describes status ${y.label} as an answer`, subject: `${subject} response ${y.key}`, group, before: bo, after: y.use, ...detailsOf("status", undefined, y.label) });
    }
    if (this.out.length === start && an !== undefined) this.sameAnswers.set(bn, an, "", true);
  }

  private answer(b: Located, a: Located, label: string, what: string, group: string, subject: string): void {
    if (this.lost(b, a, "input", `The ${label}`, group, subject)) return;
    const [was, is] = [this.headersOf(this.before, b), this.headersOf(this.after, a)];
    const size = (l: Located) => { const c = get(l.node, "content"); return c?.kind === "object" ? c.entries.length : 0; };
    this.count(was.length + is.length + size(b) + size(a), "callbacks and webhooks");
    const m = matchBy(was, is, (x) => x.key);
    const push = (kind: string, message: string, key: string, before: Located, after: Located) => this.push({ kind, direction: "input", message, subject: `${subject} header ${key}`, group, before, after });
    const whole = `the ${label} of ${group}`;
    for (const x of m.removed) push("receiver-header-removed", `Header ${x.label} was removed from ${whole}`, x.key, x.loc, a);
    for (const y of m.added) {
      const required = isTrue(get(y.loc.node, "required"));
      push(required ? "receiver-header-required" : "receiver-header-added", `Header ${y.label} was added to ${whole}${required ? " and is required" : ""}`, y.key, b, y.loc);
    }
    for (const [x, y] of m.matched) {
      if (this.lost(x.loc, y.loc, "input", `Header ${y.label} of the ${label}`, group, `${subject} header ${y.key}`)) continue;
      const [before, after] = [isTrue(get(x.loc.node, "required")), isTrue(get(y.loc.node, "required"))];
      if (!before && after) push("receiver-header-required", `Header ${y.label} of ${whole} became required`, y.key, x.loc, y.loc);
      if (before && !after) push("receiver-header-became-optional", `Header ${y.label} of ${whole} became optional`, y.key, x.loc, y.loc);
      const [bs, as] = [paramSchema(this.before, x.loc), paramSchema(this.after, y.loc)];
      if (bs !== undefined && as !== undefined) this.schemaChanges(this.schemas.compare(bs, as, "answer"), "answer", `${what} response header ${y.label}`, "", group, `${subject} header ${y.key}`);
    }
    if (size(b) === 0 && size(a) > 0) this.push({ kind: "receiver-body-added", direction: "input", message: `${cap(whole)} has a body now`, subject, group, before: b, after: a });
    else if (size(b) > 0 && size(a) === 0) this.push({ kind: "receiver-body-removed", direction: "input", message: `${cap(whole)} has no body any more`, subject, group, before: b, after: a });
    else this.content(b, a, "input", `${label}`, group, subject, "response property");
  }

  private payload(bo: Located, ao: Located, what: string, group: string, subject: string): void {
    const bb = this.body(this.before, bo);
    const ab = this.body(this.after, ao);
    if (bb === undefined && ab === undefined) return;
    if (bb === undefined || ab === undefined) {
      const removed = ab === undefined;
      this.push({ kind: removed ? "payload-removed" : "payload-added", direction: "output", message: `The ${what} payload of ${group} was ${removed ? "removed" : "added"}`, subject: `${subject} request`, group, before: bb ?? bo, after: ab ?? ao });
      return;
    }
    if (this.lost(bb, ab, "output", `The ${what} payload`, group, `${subject} request`)) return;
    this.bodyTexts(bo, ao, `the ${what} payload of ${group}`, group, `${subject} request`);
    this.content(bb, ab, "output", `${what} payload`, group, `${subject} request`);
  }

  /** Callbacks without a change, so that thousands of operations can share one. */
  private readonly sameCallbacks = new PairMemo<true>();

  private readonly requestsOf = new WeakMap<Node, Requests>();

  private requests(graph: ApiGraph, callback: Located): Requests {
    let known = this.requestsOf.get(callback.node);
    if (known === undefined) {
      const list: Requests["list"][number][] = [];
      const lost = new Map<string, NonNullable<ReturnType<typeof lostRef>>>();
      for (const e of callback.node.kind === "object" ? callback.node.entries : []) {
        if (e.key.startsWith("x-") || e.key === "$ref") continue;
        const item = derefPure(graph, loc(callback, [e.key], e.value));
        const at = lostRef(graph, item);
        if (at !== undefined) lost.set(e.key, at);
        for (const { method, path, node } of operationsOf(item.node)) {
          if (node.kind === "object") list.push({ key: `${method} ${e.key}`, expression: e.key, deprecated: isTrue(get(node, "deprecated")), loc: loc(item, path, node) });
        }
      }
      this.requestsOf.set(callback.node, (known = { list, expressions: new Set(list.map((o) => o.expression)), lost }));
    }
    return known;
  }

  private callbacks(bo: Operation, ao: Operation, group: string, opSubject: string): void {
    const list = (graph: ApiGraph, op: Located) => {
      const c = get(op.node, "callbacks");
      return c?.kind === "object" ? c.entries.map((e) => ({ name: e.key, loc: derefPure(graph, loc(op, ["callbacks", e.key], e.value)) })) : [];
    };
    const m = matchBy(list(this.before, bo.loc), list(this.after, ao.loc), (c) => c.name);
    const push = (kind: string, message: string, name: string, before: Located, after: Located) => this.push({ kind, direction: "none", message, subject: `${opSubject} callback ${name}`, group, before, after });
    const removed = (name: string, detail: string, requests: Requests["list"], before: Located, after: Located) => {
      const deprecated = requests.length > 0 && requests.every((o) => o.deprecated);
      push(deprecated ? "deprecated-callback-removed" : "callback-removed", `Callback "${name}"${detail} was removed from ${group}${deprecated ? " (it was deprecated)" : ""}`, name, before, after);
    };
    const added = (name: string, detail: string, before: Located, after: Located) => push("callback-added", `Callback "${name}"${detail} was added to ${group}`, name, before, after);
    for (const c of m.removed) {
      const { list, lost } = this.requests(this.before, c.loc);
      this.count(list.length, "callbacks");
      removed(c.name, "", lost.size > 0 ? [] : list, c.loc, ao.loc); // nobody knows about the lost ones
    }
    for (const c of m.added) added(c.name, "", bo.loc, c.loc);
    for (const [x, y] of m.matched) {
      const subject = `${opSubject} callback ${y.name}`;
      if (this.sameCallbacks.get(x.loc.node, y.loc.node) === true) continue;
      const before = this.out.length;
      if (this.lost(x.loc, y.loc, "output", `Callback "${y.name}"`, group, subject)) continue;
      const [was, is] = [this.requests(this.before, x.loc), this.requests(this.after, y.loc)];
      this.count((was.list.length + is.list.length + is.lost.size) * PAYLOAD_COST, "callbacks");
      for (const [expression, at] of is.lost) {
        const had = was.lost.get(expression);
        if (had !== undefined) this.unresolved(had.loc, at.loc, group);
        else if (was.expressions.has(expression)) this.push({ kind: "reference-lost", direction: "output", message: `Callback "${y.name}" (${expression}) of ${group} ${at.detail}`, subject, group, before: x.loc, after: at.loc });
      }
      const r = matchBy(was.list, is.list, (o) => o.key);
      for (const [expression, at] of was.lost) if (!is.lost.has(expression) && !is.expressions.has(expression)) removed(y.name, ` (${expression})`, [], at.loc, y.loc);
      for (const o of r.removed) if (!is.lost.has(o.expression)) removed(y.name, ` (${o.key})`, [o], o.loc, y.loc);
      for (const o of r.added) if (!was.lost.has(o.expression)) added(y.name, ` (${o.key})`, x.loc, o.loc);
      for (const [p, q] of r.matched) {
        this.parameterTexts({ template: "", loc: p.loc, pathItem: p.loc }, { template: "", loc: q.loc, pathItem: q.loc }, `${group} callback "${y.name}"`, `${subject} ${q.key}`);
        this.texts?.operation(p.loc, q.loc, { what: `${group} callback "${y.name}"`, subject: `${subject} ${q.key}`, group });
        this.payload(p.loc, q.loc, "callback", `${group} callback "${y.name}"`, `${subject} ${q.key}`);
        this.answers(p.loc, q.loc, "callback", `${group} callback "${y.name}"`, `${subject} ${q.key}`);
      }
      if (this.out.length === before) this.sameCallbacks.set(x.loc.node, y.loc.node, "", true);
    }
  }

  /** Paths and webhooks whose `$ref` can't be followed, by the key of their operations. */
  private lostPaths(graph: ApiGraph): Map<string, { template: string; at: NonNullable<ReturnType<typeof lostRef>> }> {
    const out = new Map<string, { template: string; at: NonNullable<ReturnType<typeof lostRef>> }>();
    const root = graph.entry;
    for (const section of ["paths", "webhooks"] as const) {
      const paths = root && get(root.root, section);
      if (root === undefined || paths?.kind !== "object") continue;
      for (const e of paths.entries) {
        const at = lostRef(graph, derefPure(graph, { doc: root, pointer: [section, e.key], node: e.value }));
        if (at !== undefined) out.set(section === "webhooks" ? `webhook ${e.key}` : normalizeTemplate(e.key), { template: e.key, at });
      }
    }
    return out;
  }

  /** True if one of the two can't be compared, as its `$ref` can't be followed. Says so if that is new. */
  private lost(b: Located, a: Located, dir: Dir, what: string, group: string, subject: string): boolean {
    const was = lostRef(this.before, b);
    const is = lostRef(this.after, a);
    if (is !== undefined && was === undefined) this.push({ kind: "reference-lost", direction: dir, message: `${what} of ${group} ${is.detail}`, subject, group, before: b, after: is.loc });
    if (is !== undefined && was !== undefined) this.unresolved(was.loc, is.loc, group);
    return is !== undefined || was !== undefined;
  }

  private operations(graph: ApiGraph, section: "paths" | "webhooks"): Operation[] {
    const root = graph.entry;
    if (root === undefined) return [];
    const paths = get(root.root, section);
    const ops: Operation[] = [];
    if (paths?.kind !== "object") return ops;
    const webhook = section === "webhooks";
    for (const e of paths.entries) {
      if (!webhook && !e.key.startsWith("/")) continue;
      if (e.key.startsWith("x-")) continue;
      const item = derefPure(graph, { doc: root, pointer: [section, e.key], node: e.value });
      for (const { method, path, node: op } of operationsOf(item.node)) {
        if (op.kind !== "object") continue;
        const key = webhook ? `webhook ${e.key}` : normalizeTemplate(e.key);
        ops.push({ method, template: e.key, key, loc: loc(item, path, op), pathItem: item, webhook });
      }
    }
    return ops;
  }

  private operation(bo: Operation, ao: Operation): void {
    const group = label(ao);
    const subject = subjectOf(ao);
    const both = { group, before: bo.loc, after: ao.loc };
    this.texts?.operation(bo.loc, ao.loc, { what: group, subject, group });

    const bDep = get(bo.loc.node, "deprecated");
    const aDep = get(ao.loc.node, "deprecated");
    const isTrue = (n: Node | undefined) => n?.kind === "scalar" && n.value === true;
    if (!isTrue(bDep) && isTrue(aDep)) this.push({ kind: "operation-deprecated", direction: "none", message: `${group} was marked deprecated`, subject, ...both });
    if (isTrue(bDep) && !isTrue(aDep)) this.push({ kind: "operation-undeprecated", direction: "none", message: `${group} is no longer deprecated`, subject, ...both });
    const bId = getString(bo.loc.node, "operationId");
    const aId = getString(ao.loc.node, "operationId");
    if (bId !== undefined && aId !== undefined && bId !== aId) {
      this.push({ kind: "operation-id-changed", direction: "none", message: `operationId of ${group} changed from "${bId}" to "${aId}"`, subject, ...both });
    }

    if (ao.webhook) {
      this.parameterTexts(bo, ao, group, subject);
      this.payload(bo.loc, ao.loc, "webhook", group, subject);
      this.answers(bo.loc, ao.loc, "webhook", group, subject);
      return;
    }
    if (this.before.entry !== undefined && this.after.entry !== undefined) this.servers(this.before.entry, this.after.entry, { was: bo, is: ao, group, subject });
    this.parameters(bo, ao, group, subject);
    this.requestBody(bo, ao, group, subject);
    this.responses(bo, ao, group, subject);
    if (this.sends) this.callbacks(bo, ao, group, subject);
    this.security(bo, ao, group, subject);
  }

  // -------------------------------------------------------------------------
  // Parameters

  /** Of a request that the API sends. Its parameters aren't compared otherwise. */
  private parameterTexts(b: Pick<Operation, "template" | "loc" | "pathItem">, a: Pick<Operation, "template" | "loc" | "pathItem">, group: string, opSubject: string): void {
    if (this.texts === undefined || this.texts.stopped) return;
    for (const [x, y] of matchBy(this.params(this.before, b), this.params(this.after, a), (p) => p.key).matched) {
      const named = { what: `${y.in} parameter "${y.name}" of ${group}`, subject: `${opSubject} ${y.in} ${y.name}`, group };
      this.texts.part(x.use, y.use, named);
      const [bs, as] = [paramSchema(this.before, x.loc), paramSchema(this.after, y.loc)];
      if (bs !== undefined && as !== undefined) this.texts.schema(bs, as, { ...named, what: `the schema of ${named.what}` });
    }
  }

  private params(graph: ApiGraph, op: Pick<Operation, "template" | "loc" | "pathItem">): Param[] {
    const positions = templateParams(op.template);
    const byKey = new Map<string, Param>();
    for (const [owner, ownerLoc] of [
      [op.pathItem.node, op.pathItem],
      [op.loc.node, op.loc],
    ] as const) {
      const list = get(owner, "parameters");
      if (list?.kind !== "array") continue;
      list.items.forEach((item, i) => {
        const use = loc(ownerLoc, ["parameters", i], item);
        const p = derefPure(graph, use);
        const name = getString(p.node, "name");
        const where = getString(p.node, "in");
        if (name === undefined || where === undefined) return;
        if (where === "header" && IGNORED_HEADERS.has(name.toLowerCase())) return;
        let key = `${where}:${where === "header" ? name.toLowerCase() : name}`;
        if (where === "path") {
          const idx = positions.indexOf(name);
          if (idx >= 0) key = `path:#${idx}`;
        }
        if (where === "querystring") key = where; // at most one, and its name is never sent
        byKey.set(key, { key, name, in: where, loc: p, use }); // operation level overrides path level
      });
    }
    return [...byKey.values()];
  }

  /**
   * OAS 3.2 can describe the whole query string as one form. When one revision does that and
   * the other lists `query` parameters, compare them one by one, if the URLs look the same.
   */
  private alignQuery(b: Param[], a: Param[]): [Param[], Param[]] {
    const bq = b.find((p) => p.in === "querystring");
    const aq = a.find((p) => p.in === "querystring");
    if ((bq === undefined) === (aq === undefined)) return [b, a];
    const form = bq !== undefined ? formParams(this.before, bq, "before") : formParams(this.after, aq as Param, "after");
    if (form === undefined) return [b, a];
    const [graph, listed] = bq !== undefined ? [this.after, a] : [this.before, b];
    for (const p of listed) {
      const q = p.in === "query" ? form.find((f) => f.name === p.name) : undefined;
      if (q === undefined) continue;
      const format = queryFormat(graph, p.loc);
      if (format === undefined || format !== q.format) return [b, a];
    }
    const others = (all: Param[]) => all.filter((p) => p.in !== "querystring");
    return bq !== undefined ? [[...others(b), ...form], a] : [b, [...others(a), ...form]];
  }

  private lostParams(graph: ApiGraph, op: Operation): NonNullable<ReturnType<typeof lostRef>>[] {
    return [op.pathItem, op.loc].flatMap((owner) => {
      const list = get(owner.node, "parameters");
      return list?.kind === "array" ? list.items.flatMap((item, i) => lostRef(graph, derefPure(graph, loc(owner, ["parameters", i], item))) ?? []) : [];
    });
  }

  private parameters(bo: Operation, ao: Operation, group: string, opSubject: string): void {
    const [bps, aps] = this.alignQuery(this.params(this.before, bo), this.params(this.after, ao));
    const m = matchBy(bps, aps, (p) => p.key);
    // A parameter whose `$ref` can't be followed has no name: there is no telling which one it is
    const lost = matchBy(this.lostParams(this.before, bo), this.lostParams(this.after, ao), (at) => String(toValue(at.loc.node)));
    const [lostBefore, lostAfter] = [lost.removed, lost.added];
    const became = lostAfter.slice(0, lostBefore.length).map((at, i) => [lostBefore[i] as typeof at, at] as const);
    for (const [was, is] of [...lost.matched, ...became]) this.unresolved(was.loc, is.loc, group);
    // Each one can be one that is new, or a `$ref` that was repaired without a change to report
    const refs = (op: Operation) => [op.pathItem, op.loc].flatMap(({ node }) => { const list = get(node, "parameters"); return list?.kind === "array" ? list.items.flatMap((x) => getString(x, "$ref") ?? []) : []; });
    const unknown = lostBefore.slice(lostAfter.length);
    const old = new Set(unknown.length === 0 ? [] : refs(bo));
    const repaired = unknown.length === 0 ? 0 : refs(ao).filter((ref) => !old.has(ref)).length;
    for (const at of unknown.slice(Math.max(m.added.length, repaired))) {
      this.push({ kind: "request-parameter-removed", direction: "input", message: `The parameter behind the $ref "${String(toValue(at.loc.node))}" was removed from ${group}`, subject: `${opSubject} parameters`, group, before: at.loc, after: ao.loc });
    }
    if (lostBefore.length === 0) {
      for (const at of lostAfter) this.push({ kind: "reference-lost", direction: "input", message: `A parameter of ${group} ${at.detail}`, subject: `${opSubject} parameters`, group, before: bo.loc, after: at.loc });
    }
    const required = (p: Param) => p.property?.required ?? (p.in === "path" || isTrue(get(p.loc.node, "required")));
    const desc = (p: Param) => `${p.in} parameter "${p.name}"`;
    const subj = (p: Param) => `${opSubject} ${p.in} ${p.in === "path" ? p.key.slice(5) : p.name}`;
    for (const p of lostAfter.length > 0 ? [] : m.removed) {
      this.push({ kind: "request-parameter-removed", direction: "input", message: `${cap(desc(p))} was removed from ${group}`, subject: subj(p), group, before: p.use, after: ao.loc });
    }
    // The lost ones can be as many of the new ones. Required ones are what matters, so those are told
    const news = lostBefore.length === 0 ? m.added : m.added.toSorted((x, y) => Number(required(x)) - Number(required(y))).slice(lostBefore.length);
    for (const p of news) {
      const req = required(p);
      this.push({
        kind: req ? "request-parameter-required-added" : "request-parameter-added",
        direction: "input",
        message: `${req ? "Required" : "Optional"} ${desc(p)} was added to ${group}`,
        subject: subj(p),
        group,
        before: bo.loc,
        after: p.use,
      });
    }
    for (const [bp, ap] of m.matched) {
      const sides = { group, before: bp.loc, after: ap.loc, subject: subj(ap) };
      if (bp.in === "path" && bp.name !== ap.name) {
        this.push({ kind: "path-parameter-renamed", direction: "input", message: `Path parameter "${bp.name}" was renamed to "${ap.name}" in ${group}`, ...sides });
      }
      const what = `${desc(ap)} of ${group}`;
      this.texts?.part(bp.use, ap.use, { what, subject: subj(ap), group });
      const br = required(bp);
      const ar = required(ap);
      if (!br && ar) this.push({ kind: "request-parameter-became-required", direction: "input", message: `${cap(desc(ap))} became required in ${group}`, ...sides });
      if (br && !ar) this.push({ kind: "request-parameter-became-optional", direction: "input", message: `${cap(desc(ap))} became optional in ${group}`, ...sides });
      if (!isTrue(get(bp.loc.node, "deprecated")) && isTrue(get(ap.loc.node, "deprecated"))) {
        this.push({ kind: "request-parameter-deprecated", direction: "input", message: `${cap(desc(ap))} was marked deprecated in ${group}`, ...sides });
      }
      const bs = bp.property?.schema ?? paramSchema(this.before, bp.loc);
      const as = ap.property?.schema ?? paramSchema(this.after, ap.loc);
      if (bs !== undefined && as !== undefined) {
        this.schemaChanges(this.schemas.compare(bs, as, "input"), "input", desc(ap), "", group, subj(ap));
        this.texts?.schema(bs, as, { what: `the schema of ${what}`, subject: subj(ap), group }, bp.property !== undefined || ap.property !== undefined);
        const was = bp.property === undefined && bp.in === ap.in ? sentAs(this.before, bp, bs) : undefined;
        const is = ap.property === undefined ? sentAs(this.after, ap, as) : undefined;
        if (was !== undefined && is !== undefined && was.shape === is.shape && was.text !== is.text) {
          this.push({ kind: "request-parameter-style-changed", direction: "input", message: `${cap(desc(ap))} of ${group} is now sent as ${is.text} instead of ${was.text}`, ...sides, ...detailsOf("serialization", was.as, is.as) });
        }
        if (bp.in === "query" && ap.in === "query" && isTrue(get(bp.loc.node, "allowReserved")) && !isTrue(get(ap.loc.node, "allowReserved")) && canHaveText(this.after, as)) {
          this.push({ kind: "request-parameter-encoding-changed", direction: "input", message: `${cap(desc(ap))} of ${group} no longer takes reserved characters such as "/" and "?" as they are`, ...sides, ...detailsOf("allowReserved", true, flag(get(ap.loc.node, "allowReserved"))) });
        }
      }
    }
  }

  // -------------------------------------------------------------------------
  // Bodies and responses

  private requestBody(bo: Operation, ao: Operation, group: string, opSubject: string): void {
    const bb = this.body(this.before, bo.loc);
    const ab = this.body(this.after, ao.loc);
    const subject = `${opSubject} request`;
    if (bb === undefined && ab === undefined) return;
    if (bb === undefined && ab !== undefined) {
      const req = isTrue(get(ab.node, "required"));
      this.push({ kind: req ? "request-body-required-added" : "request-body-added", direction: "input", message: `${req ? "A required" : "An optional"} request body was added to ${group}`, subject, group, before: bo.loc, after: loc(ao.loc, ["requestBody"], get(ao.loc.node, "requestBody") as Node) });
      return;
    }
    if (bb !== undefined && ab === undefined) {
      this.push({ kind: "request-body-removed", direction: "input", message: `The request body was removed from ${group}`, subject, group, before: loc(bo.loc, ["requestBody"], get(bo.loc.node, "requestBody") as Node), after: ao.loc });
      return;
    }
    if (bb === undefined || ab === undefined || this.lost(bb, ab, "input", "The request body", group, subject)) return;
    this.bodyTexts(bo.loc, ao.loc, `the request body of ${group}`, group, subject);
    const br = isTrue(get(bb.node, "required"));
    const ar = isTrue(get(ab.node, "required"));
    if (!br && ar) this.push({ kind: "request-body-became-required", direction: "input", message: `The request body of ${group} became required`, subject, group, before: bb, after: ab });
    if (br && !ar) this.push({ kind: "request-body-became-optional", direction: "input", message: `The request body of ${group} became optional`, subject, group, before: bb, after: ab });
    this.content(bb, ab, "input", "request body", group, subject);
  }

  private bodyTexts(b: Located, a: Located, what: string, group: string, subject: string): void {
    const use = (op: Located) => { const n = get(op.node, "requestBody"); return n && loc(op, ["requestBody"], n); };
    this.texts?.part(use(b), use(a), { what, subject, group });
  }

  private body(graph: ApiGraph, op: Located): Located | undefined {
    const n = get(op.node, "requestBody");
    return n === undefined ? undefined : derefPure(graph, loc(op, ["requestBody"], n));
  }

  /** `prop` is what to call a property in the answer of a receiver. */
  private content(b: Located, a: Located, dir: Dir, what: string, group: string, subject: string, prop?: string): void {
    const bc = get(b.node, "content");
    const ac = get(a.node, "content");
    const entries = (graph: ApiGraph, parent: Located, n: Node | undefined) =>
      n?.kind === "object" ? n.entries.map((e) => ({ key: essence(e.key), label: e.key, loc: derefPure(graph, loc(parent, ["content", e.key], e.value)) })) : [];
    const full = (t: string) => t.replace(/\s+/g, "").toLowerCase();
    // Exact names first: `application/json` and `application/json;stream=watch` can both be there
    const [was, is] = [entries(this.before, b, bc), entries(this.after, a, ac)];
    const unknown = (all: typeof was) => all[0]?.label === UNKNOWN_MEDIA_TYPE;
    if (unknown(was) !== unknown(is) && was.length > 0 && is.length > 0) {
      // Swagger 2.0 without `consumes` or `produces`: naming the media types isn't a change, only the schema can be
      const [x, y] = [was[0], is[0]] as [(typeof was)[0], (typeof was)[0]];
      const named = unknown(is) ? x : y;
      if (FORMS.has(named.key)) this.formFields(x.loc, y.loc, named.key, dir, group, `${subject} ${named.key}`, new Set());
      return this.mediaTypeSchemas(x.loc, y.loc, dir, what, group, `${subject} ${named.key}`, prop);
    }
    const exact = matchBy(was, is, (x) => full(x.label));
    const rest = matchBy(exact.removed, exact.added, (x) => x.key);
    const left = (all: typeof exact.removed, used: typeof exact.removed) => all.filter((x) => !used.includes(x));
    const m = {
      matched: [...exact.matched, ...rest.matched],
      removed: left(exact.removed, rest.matched.map(([x]) => x)),
      added: left(exact.added, rest.matched.map(([, y]) => y)),
    };
    for (const x of m.removed) {
      this.push({ kind: "media-type-removed", direction: dir, message: `Media type ${x.label} was removed from the ${what} of ${group}`, subject: `${subject} ${x.key}`, group, before: x.loc, after: a, ...mediaTypes(x.label, undefined) });
    }
    for (const x of m.added) {
      this.push({ kind: "media-type-added", direction: dir, message: `Media type ${x.label} was added to the ${what} of ${group}`, subject: `${subject} ${x.key}`, group, before: b, after: x.loc, ...mediaTypes(undefined, x.label) });
    }
    const told = new Set<string>();
    for (const [x, y] of m.matched) {
      if (this.lost(x.loc, y.loc, dir, `Media type ${y.label} in the ${what}`, group, `${subject} ${y.key}`)) continue;
      if (full(x.label) !== full(y.label)) {
        this.push({ kind: "media-type-parameters-changed", direction: dir, message: `Media type ${x.label} changed to ${y.label} in the ${what} of ${group}`, subject: `${subject} ${x.key}`, group, before: x.loc, after: y.loc, ...mediaTypes(x.label, y.label) });
      }
      if (FORMS.has(y.key) || y.label === UNKNOWN_MEDIA_TYPE) this.formFields(x.loc, y.loc, y.key, dir, group, `${subject} ${y.key}`, told);
      this.mediaTypeSchemas(x.loc, y.loc, dir, m.matched.length > 1 ? `${what} (${y.label})` : what, group, `${subject} ${y.key}`, prop);
    }
  }

  /** How the fields of a form are written. `told` has what was already said about another media type of the same body. */
  private formFields(b: Located, a: Located, type: string, dir: Dir, group: string, subject: string, told: Set<string>): void {
    const fields = (graph: ApiGraph, media: Located) => {
      const schema = get(media.node, "schema");
      return schema === undefined ? new Map<string, Located>() : propertiesOf(graph, loc(media, ["schema"], schema));
    };
    const old = fields(this.before, b);
    for (const [name, schema] of fields(this.after, a)) {
      const had = old.get(name);
      if (had === undefined) continue;
      const was = formField(this.before, b, name, had);
      const is = formField(this.after, a, name, schema);
      const push = (c: Pick<RawChange, "kind" | "message" | "details">) => {
        if (told.has(c.message)) return;
        told.add(c.message);
        this.push({ ...c, direction: dir, subject: `${subject} ${name}`, group, before: was.loc, after: is.loc });
      };
      const field = `form field "${name}" of ${group}`;
      if (was.types !== undefined && is.types !== undefined) {
        const [x, y] = [was.types, is.types];
        const covers = (all: readonly string[], type: string) => all.some((t) => t === type || t === "*/*" || (t.endsWith("/*") && type.startsWith(t.slice(0, -1))));
        for (const t of x.filter((t) => !covers(y, t))) push({ kind: "media-type-removed", message: `Media type ${t} was removed from ${field}`, ...mediaTypes(t, undefined) });
        for (const t of y.filter((t) => !covers(x, t))) push({ kind: "media-type-added", message: `Media type ${t} was added to ${field}`, ...mediaTypes(undefined, t) });
        continue;
      }
      if (was.sent === undefined || is.sent === undefined || was.sent.shape !== is.sent.shape || was.sent.text === is.sent.text) continue;
      // What Swagger 2.0 can say and OpenAPI 3 can't: tabs, and (in 3.0) a list in one part of a multipart form
      if (this.fromSwagger && (type === "multipart/form-data" ? !was.styled || !is.styled : `${was.sent.text}${is.sent.text}`.includes("%09"))) continue;
      push({ kind: "form-field-style-changed", message: `${cap(field)} is now sent as ${is.sent.text} instead of ${was.sent.text}`, ...detailsOf("serialization", was.sent.as, is.sent.as) });
    }
  }

  private mediaTypeSchemas(b: Located, a: Located, dir: Dir, label: string, group: string, subject: string, prop?: string): void {
    const [bs, as] = contentSchemas(this.before, b, this.after, a);
    if (bs === undefined && as === undefined) return;
    if (bs === undefined || as === undefined) {
      const change: SchemaChange =
        bs === undefined
          ? { kind: "type-narrowed", path: [], detail: "now has a schema (any value was allowed)", before: b, after: a }
          : { kind: "type-widened", path: [], detail: "no longer has a schema (any value is allowed)", before: b, after: a };
      this.schemaChanges([change], dir, label, "", group, subject);
      return;
    }
    this.texts?.schema(bs, as, { what: `the schema of the ${label} of ${group}`, subject, group });
    const side = prop === undefined ? dir : "answer";
    this.schemaChanges(this.schemas.compare(bs, as, side), side, label, prop ?? `${dir === "input" ? "request" : "response"} property`, group, subject);
  }

  private responsesOf(graph: ApiGraph, op: Located): { readonly key: string; readonly label: string; readonly use: Located; readonly loc: Located }[] {
    const r = get(op.node, "responses");
    const seen = new Set<string>();
    return r?.kind === "object"
      ? r.entries.filter((e) => !e.key.startsWith("x-") && !seen.has(e.key.toUpperCase()) && seen.add(e.key.toUpperCase())).map((e) => ({ key: e.key.toUpperCase(), label: e.key, use: loc(op, ["responses", e.key], e.value), loc: derefPure(graph, loc(op, ["responses", e.key], e.value)) }))
      : [];
  }

  /** The headers of a response. The content type is in `content`. */
  private headersOf(graph: ApiGraph, r: Located): { readonly key: string; readonly label: string; readonly use: Located; readonly loc: Located }[] {
    const h = get(r.node, "headers");
    return h?.kind === "object"
      ? h.entries
          .filter((e) => e.key.toLowerCase() !== "content-type")
          .map((e) => ({ key: e.key.toLowerCase(), label: e.key, use: loc(r, ["headers", e.key], e.value), loc: derefPure(graph, loc(r, ["headers", e.key], e.value)) }))
      : [];
  }

  private responses(bo: Operation, ao: Operation, group: string, opSubject: string): void {
    const after = this.responsesOf(this.after, ao.loc);
    const m = matchBy(this.responsesOf(this.before, bo.loc), after, (x) => x.key);
    const pairs = [...m.matched];
    // "2XX" says the same about 200, and 200 is one of those that "2XX" announced
    const ranges = new Map(after.filter((x) => /^[1-5]XX$/.test(x.key)).map((x) => [x.key, x]));
    const gone = m.removed.filter((x) => {
      const wider = ranges.get(rangeOf(x.key) ?? "");
      const parts = /^[1-5]XX$/.test(x.key) ? m.added.filter((y) => rangeOf(y.key) === x.key) : wider !== undefined ? [wider] : [];
      for (const y of parts) pairs.push([x, y]);
      return parts.length === 0;
    });
    for (const x of gone) {
      const success = /^2/.test(x.key);
      this.push({
        kind: success ? "response-success-status-removed" : "response-status-removed",
        direction: "output",
        message: `Response ${x.label} was removed from ${group}`,
        subject: `${opSubject} response ${x.key}`,
        group,
        before: x.use,
        after: ao.loc,
        ...detailsOf("status", x.label, undefined),
      });
    }
    for (const x of m.added) {
      this.push({ kind: "response-status-added", direction: "output", message: `Response ${x.label} was added to ${group}`, subject: `${opSubject} response ${x.key}`, group, before: bo.loc, after: x.use, ...detailsOf("status", undefined, x.label) });
    }
    for (const [x, y] of pairs) {
      const subject = `${opSubject} response ${y.key}`;
      if (this.lost(x.loc, y.loc, "output", `The ${y.label} response`, group, subject)) continue;
      this.texts?.part(x.use, y.use, { what: `the ${y.label} response of ${group}`, subject, group });
      this.headers(x.loc, y.loc, y.label, group, subject);
      this.content(x.loc, y.loc, "output", `${y.label} response`, group, subject);
    }
  }

  private headers(b: Located, a: Located, status: string, group: string, subject: string): void {
    const m = matchBy(this.headersOf(this.before, b), this.headersOf(this.after, a), (x) => x.key);
    for (const x of m.removed) {
      const req = isTrue(get(x.loc.node, "required"));
      this.push({
        kind: req ? "response-required-header-removed" : "response-header-removed",
        direction: "output",
        message: `Response header ${x.label} was removed from the ${status} response of ${group}`,
        subject: `${subject} header ${x.key}`,
        group,
        before: x.loc,
        after: a,
      });
    }
    for (const x of m.added) {
      this.push({ kind: "response-header-added", direction: "output", message: `Response header ${x.label} was added to the ${status} response of ${group}`, subject: `${subject} header ${x.key}`, group, before: b, after: x.loc });
    }
    for (const [x, y] of m.matched) {
      const hs = `${subject} header ${y.key}`;
      if (this.lost(x.loc, y.loc, "output", `Response header ${y.label}`, group, hs)) continue;
      if (isTrue(get(x.loc.node, "required")) && !isTrue(get(y.loc.node, "required"))) {
        this.push({ kind: "response-header-became-optional", direction: "output", message: `Response header ${y.label} of the ${status} response of ${group} is no longer required`, subject: hs, group, before: x.loc, after: y.loc });
      }
      const what = `response header ${y.label} of the ${status} response of ${group}`;
      this.texts?.part(x.use, y.use, { what, subject: hs, group });
      const bs = paramSchema(this.before, x.loc);
      const as = paramSchema(this.after, y.loc);
      if (bs !== undefined && as !== undefined) {
        this.schemaChanges(this.schemas.compare(bs, as, "output"), "output", `response header ${y.label}`, "", group, hs);
        this.texts?.schema(bs, as, { what: `the schema of ${what}`, subject: hs, group });
      }
    }
  }

  // -------------------------------------------------------------------------
  // Security

  private readonly alternativesOf = new WeakMap<Node, ReadonlyMap<string, readonly Scopes[]>>();
  /** Lists without a change, so that thousands of operations can share a long one. */
  private readonly sameSecurity = new PairMemo<true>();

  private security(bo: Operation, ao: Operation, group: string, subject: string): void {
    const list = (graph: ApiGraph, op: Located) => get(op.node, "security") ?? get(graph.entry?.root, "security");
    const [bn, an] = [list(this.before, bo.loc), list(this.after, ao.loc)];
    if (bn !== undefined && an !== undefined && this.sameSecurity.get(bn, an) === true) return;
    this.count((bn?.kind === "array" ? bn.items.length : 0) + (an?.kind === "array" ? an.items.length : 0), "alternatives under security");
    const before = this.out.length;
    this.alternatives(bo, ao, bn, an, group, subject);
    if (bn !== undefined && an !== undefined && this.out.length === before) this.sameSecurity.set(bn, an, "", true);
  }

  private alternatives(bo: Operation, ao: Operation, bn: Node | undefined, an: Node | undefined, group: string, subject: string): void {
    /** Requirement alternatives by their scheme names, each with the scopes per scheme. */
    const reqs = (graph: ApiGraph, n: Node | undefined): ReadonlyMap<string, readonly Scopes[]> => {
      const out = new Map<string, Scopes[]>();
      if (n?.kind !== "array") return out;
      const known = this.alternativesOf.get(n);
      if (known !== undefined) return known;
      this.alternativesOf.set(n, out);
      for (const r of n.items) {
        if (r.kind !== "object") continue;
        const nameOf = (k: string) => {
          const own = k.replace(/^#\/components\/securitySchemes\//, ""); // 3.2 also allows the URI
          return (graph === this.before ? this.renamedSchemes().get(own) : undefined) ?? own;
        };
        const key = r.entries.map((e) => nameOf(e.key)).sort().join(" + ");
        const scopes = new Map<string, Set<string>>();
        for (const e of r.entries) {
          scopes.set(nameOf(e.key), new Set(e.value.kind === "array" ? e.value.items.map((s) => String(s.kind === "scalar" ? s.value : "")) : []));
        }
        const others = out.get(key);
        if (others === undefined) out.set(key, [scopes]);
        else others.push(scopes);
      }
      return out;
    };
    const b = reqs(this.before, bn);
    const a = reqs(this.after, an);
    const name = (k: string) => (k === "" ? "anonymous access" : k);
    const sides = { group, before: bo.loc, after: ao.loc };
    if (b.size === 0 && a.size > 0) {
      if (!a.has("")) this.push({ kind: "security-added", direction: "input", message: `${group} now requires authentication (${[...a.keys()].map(name).join(" or ")})`, subject: `${subject} security`, ...sides });
      return;
    }
    if (b.size > 0 && a.size === 0) {
      this.push({ kind: "security-removed", direction: "input", message: `${group} no longer requires authentication`, subject: `${subject} security`, ...sides });
      return;
    }
    for (const [k, was] of b) {
      const is = a.get(k);
      if (is === undefined) this.push({ kind: "security-requirement-removed", direction: "input", message: `${group} no longer accepts ${name(k)}`, subject: `${subject} security ${k}`, ...sides });
      else this.scopes(k, was, is, sides, subject);
    }
    for (const k of a.keys()) {
      if (!b.has(k)) this.push({ kind: "security-requirement-added", direction: "input", message: `${group} now also accepts ${name(k)}`, subject: `${subject} security ${k}`, ...sides });
    }
  }

  /** Alternatives with the same schemes, such as one scope or another one. */
  private scopes(k: string, was: readonly Scopes[], is: readonly Scopes[], sides: Pick<RawChange, "group" | "before" | "after">, opSubject: string): void {
    const { group } = sides;
    const subject = `${opSubject} security ${k}`;
    const push = (kind: string, message: string) => this.push({ kind, direction: "input", message, subject, ...sides });
    const written = (x: Scopes) => json([...x].map(([scheme, scopes]) => [scheme, [...scopes].sort()]).sort(([p], [q]) => (String(p) < String(q) ? -1 : 1)));
    const m = matchBy(was, is, written);
    if (m.removed.length === 0 && m.added.length === 0) return;
    this.count(m.removed.length * is.length, "alternatives under security");
    /** What a client that meets `x` lacks for `y`. */
    const lacks = (x: Scopes, y: Scopes) => [...y].map(([scheme, scopes]) => [scheme, [...scopes].filter((s) => x.get(scheme)?.has(s) !== true)] as const).filter(([, scopes]) => scopes.length > 0);
    const text = (x: Scopes) => `${k} with ${[...x].flatMap(([, scopes]) => [...scopes]).join(", ") || "no scopes"}`;
    const added = new Set(m.added);
    for (const x of m.removed) {
      const enough = [...added, ...is].find((y) => lacks(x, y).length === 0);
      // One that is new can be what this one became
      const now = enough ?? [...added].sort((p, q) => lacks(x, p).length - lacks(x, q).length)[0];
      if (now === undefined) {
        push("security-requirement-removed", `${group} no longer accepts ${text(x)}`);
        continue;
      }
      added.delete(now);
      for (const [scheme, scopes] of lacks(x, now)) push("security-scopes-added", `${group} now requires the ${scheme} scopes ${scopes.join(", ")}`);
      for (const [scheme, scopes] of lacks(now, x)) push("security-scopes-reduced", `${group} no longer requires the ${scheme} scopes ${scopes.join(", ")}`);
    }
    for (const y of added) push("security-requirement-added", `${group} now also accepts ${text(y)}`);
  }

  private counted = 0;

  private count(more: number, what: string): void {
    this.counted += more;
    if (this.counted > MOST_SHARED) throw new DiffProblem(`the operations have too many ${what} to compare them all`);
  }

  private schemesOf(graph: ApiGraph): { key: string; loc: Located }[] {
    const root = graph.entry;
    const n = get(get(root?.root, "components"), "securitySchemes");
    if (root === undefined || n?.kind !== "object") return [];
    return n.entries.map((e) => ({ key: e.key, loc: derefPure(graph, { doc: root, pointer: ["components", "securitySchemes", e.key], node: e.value }) }));
  }

  private renamed: ReadonlyMap<string, string> | undefined;

  /** Schemes that have another name now and are the same otherwise. Clients never see the name. */
  private renamedSchemes(): ReadonlyMap<string, string> {
    if (this.renamed !== undefined) return this.renamed;
    const m = matchBy(this.schemesOf(this.before), this.schemesOf(this.after), (x) => x.key);
    const means = ({ loc }: { loc: Located }) => {
      const { description: _, ...rest } = Object(toValue(loc.node)) as Record<string, unknown>;
      return json(Object.fromEntries(Object.entries(rest).filter(([k]) => !k.startsWith("x-"))));
    };
    const letters = (name: string) => name.toLowerCase().replace(/[^a-z0-9]/g, "");
    const out = new Map<string, string>();
    for (const x of m.removed) {
      const alike = m.added.filter((y) => means(x) === means(y));
      const rivals = m.removed.filter((y) => means(x) === means(y));
      const [found, ...more] = alike.length === 1 && rivals.length === 1 ? alike : alike.filter((y) => letters(x.key) === letters(y.key));
      if (found !== undefined && more.length === 0) out.set(x.key, found.key);
    }
    return (this.renamed = out);
  }

  /** Changes to how credentials are sent, in components.securitySchemes. */
  private securitySchemes(): void {
    const m = matchBy(this.schemesOf(this.before), this.schemesOf(this.after), (x) => x.key);
    for (const [x, y] of m.matched) {
      const subject = `security scheme ${y.key}`;
      const group = `Security scheme "${y.key}"`;
      const headerKey = getString(y.loc.node, "in") === "header";
      for (const field of ["type", "in", "name", "scheme"]) {
        let bv = getString(x.loc.node, field);
        let av = getString(y.loc.node, field);
        if (field === "scheme" || (field === "name" && headerKey)) {
          bv = bv?.toLowerCase();
          av = av?.toLowerCase();
        }
        if (bv === av) continue;
        this.push({ kind: "security-scheme-changed", direction: "none", message: `${group}: ${field} changed from ${bv ?? "none"} to ${av ?? "none"}`, subject: `${subject} ${field}`, group, before: x.loc, after: y.loc });
      }
      const urls = (n: Node) => {
        const out = new Map<string, string>();
        const oidc = getString(n, "openIdConnectUrl");
        if (oidc !== undefined) out.set("openIdConnectUrl", oidc);
        const metadata = getString(n, "oauth2MetadataUrl");
        if (metadata !== undefined) out.set("oauth2MetadataUrl", metadata);
        const flows = get(n, "flows");
        if (flows?.kind === "object") {
          for (const f of flows.entries) {
            for (const u of ["authorizationUrl", "deviceAuthorizationUrl", "tokenUrl", "refreshUrl"]) {
              const v = getString(f.value, u);
              if (v !== undefined) out.set(`${f.key}.${u}`, v);
            }
          }
        }
        return out;
      };
      const flows = (n: Node) => {
        const f = get(n, "flows");
        return f?.kind === "object" ? f.entries.map((e) => e.key).filter((k) => !k.startsWith("x-")) : [];
      };
      const left = flows(y.loc.node);
      for (const flow of left.length > 0 ? flows(x.loc.node) : []) {
        if (!left.includes(flow)) this.push({ kind: "security-scheme-changed", direction: "none", message: `${group}: the ${flow} flow was removed`, subject: `${subject} ${flow}`, group, before: x.loc, after: y.loc });
      }
      const bu = urls(x.loc.node);
      const au = urls(y.loc.node);
      for (const [k, v] of bu) {
        const w = au.get(k);
        if (w !== undefined && w !== v) {
          this.push({ kind: "security-scheme-url-changed", direction: "none", message: `${group}: ${k} changed from ${v} to ${w}`, subject: `${subject} ${k}`, group, before: x.loc, after: y.loc });
        }
      }
    }
  }

  // -------------------------------------------------------------------------

  private schemaChanges(changes: readonly SchemaChange[], from: Side, whole: string, prop: string, group: string, subject: string): void {
    const dir = from === "answer" ? "input" : from; // receivers send it, and the API has to accept it
    for (const c of changes) {
      const path = readable(c.path);
      const sides = { ...(c.before ? { before: c.before } : {}), ...(c.after ? { after: c.after } : {}), ...(c.details ? { details: c.details } : {}) };
      const component = c.anchor ?? c.component;
      let shared: RawChange["shared"];
      if (component !== undefined) {
        const side = from === "answer" ? "answer" : from === "input" ? "request" : "response";
        const what = path === "" ? `Schema "${component}" (in ${side}s)` : `${cap(side)} property "${path}" of schema "${component}"`;
        shared = {
          message: `${what} ${c.detail}`,
          subject: `${side} schema ${component}${c.path.length > 0 ? ` ${c.path.join("/")}` : ""}`,
          group: `schema ${component}`,
        };
      }
      if (c.anchor !== undefined && shared !== undefined) {
        // A nested shared component: reported once for the API, not per operation
        this.push({ kind: c.kind, direction: dir, ...shared, shared, ...sides });
        continue;
      }
      const what =
        path === ""
          ? `The ${whole} of ${group}`
          : path === "[]"
            ? prop === ""
              ? `Each item of the ${whole} in ${group}`
              : `Each ${prop.replace("property", "item")} of ${group}`
          : prop === ""
            ? `Property "${path}" of the ${whole} in ${group}`
            : `${cap(prop)} "${path}" of ${group}`;
      this.push({
        kind: c.kind,
        direction: dir,
        message: `${what} ${c.detail}`,
        subject: path === "" ? subject : `${subject} ${c.path.join("/")}`,
        group,
        ...(shared ? { shared } : {}),
        ...sides,
      });
    }
  }
}

/** Where the host ends: capitals make no difference before that. */
function hostEnd(url: string): number {
  return /^(?:[a-z][a-z\d+.-]*:)?\/\/[^/]*/i.exec(url)?.[0].length ?? 0;
}

/** Host names are the same in capitals, but not the names of variables in them; a slash at the end makes no difference. */
function normalAddress(url: string): string {
  const end = hostEnd(url);
  const key = url.slice(0, end).split(/(\{[^{}]*\})/).map((p, i) => (i % 2 === 0 ? p.toLowerCase() : p)).join("") + url.slice(end);
  return key.endsWith("/") ? key.slice(0, -1) : key;
}

/** Whether `y`, which is written in the same way, has every address of `x`. */
function within(x: Server, y: Server): boolean {
  const theirs = [...y.variables.values()];
  return [...x.variables.values()].every((v, i) => {
    const other = theirs[i]?.values;
    return other === undefined || (v.values !== undefined && [...v.values].every((value) => other.has(value)));
  });
}

function serverOf(url: string, described: Node | undefined, at: Located): Server {
  const parts = url.split(/\{([^{}]*)\}/); // names at odd places
  const text = (n: Node | undefined) => (n?.kind === "scalar" && n.value !== null ? String(n.value) : undefined);
  const variables = new Map<string, Variable>();
  const places = new Map<string, number>();
  let size = parts.length;
  for (const [i, name] of parts.entries()) {
    if (i % 2 === 0 || places.has(name)) continue;
    places.set(name, places.size);
    const v = get(described, name);
    const list = get(v, "enum");
    const values = list?.kind === "array" ? list.items.flatMap((x) => text(x) ?? []) : [];
    const fallback = text(get(v, "default")) ?? values[0];
    const all = values.length === 0 ? undefined : new Set([...(fallback === undefined ? [] : [fallback]), ...values]);
    variables.set(name, { fallback, values: all, lower: new Set([...(all ?? [])].map((x) => x.toLowerCase())), lengths: new Set([...(all ?? [])].map((x) => x.length)) });
    size += values.length;
  }
  // The names of the variables make no difference
  return { parts, variables, size, loc: at, pattern: normalAddress(parts.map((p, i) => (i % 2 === 0 ? p : `{${places.get(p)}}`)).join("")) };
}

/** Without a scheme, as in Swagger 2.0 that has no `schemes`, an address can be either one. */
function listed(addresses: ReadonlySet<string>, url: string): boolean {
  return addresses.has(url) || (url.startsWith("//") ? addresses.has(`https:${url}`) || addresses.has(`http:${url}`) : addresses.has(url.replace(/^https?:(?=\/\/)/, "")));
}

function isTrue(n: Node | undefined): boolean {
  return n?.kind === "scalar" && n.value === true;
}

/** Media types whose fields the Encoding Object describes. */
const FORMS = new Set(["application/x-www-form-urlencoded", "multipart/form-data"]);

interface Sent {
  readonly shape: string;
  readonly text: string;
  /** What decides it, for programs, with the defaults that apply. */
  readonly as: { readonly style: string; readonly explode: boolean } | { readonly contentType: string };
}

/** The names of the media types, unless the description gives none. */
const mediaTypes = (before: string | undefined, after: string | undefined) => (before === UNKNOWN_MEDIA_TYPE || after === UNKNOWN_MEDIA_TYPE ? {} : detailsOf("mediaType", before, after));

/** How a field of a form is written: as given by `encoding`, or the default for its type. */
function formField(graph: ApiGraph, media: Located, name: string, schema: Located): { readonly loc: Located; readonly styled: boolean; readonly sent?: Sent; readonly types?: readonly string[] } {
  const encoding = get(media.node, "encoding");
  const own = get(encoding, name);
  const at = own === undefined ? media : loc(media, ["encoding", name], own);
  const shape = shapeOf(graph, schema);
  const styled = ["style", "explode", "allowReserved"].some((k) => get(own, k) !== undefined);
  const types = styled ? undefined : (getString(own, "contentType")?.split(",").map(essence) ?? (shape === "object" ? ["application/json"] : undefined));
  if (shape === undefined || shape === "primitive" || (shape === "array" && types !== undefined)) return { loc: at, styled, ...(types && { types }) };
  const sent = types !== undefined ? { shape, text: types.join(" or "), as: { contentType: types.join(", ") } } : written(name, shape, true, getString(own, "style") ?? "form", flag(get(own, "explode")));
  return { loc: at, styled, sent, ...(types && { types }) };
}

/** How a parameter's value is written in the request, by example. Undefined when it isn't clear. */
function sentAs(graph: ApiGraph, p: Param, schema: Located): Sent | undefined {
  const shape = shapeOf(graph, schema);
  if (get(p.loc.node, "schema") === undefined) return asContent(graph, p, schema, shape);
  // In a parameter with `schema`, nothing says how a list of objects is written
  if (shape === undefined) return undefined;
  const inName = p.in === "query" || p.in === "cookie";
  return written(p.name, shape, inName, getString(p.loc.node, "style") ?? (inName ? "form" : "simple"), flag(get(p.loc.node, "explode")));
}

/** A parameter with `content` is one text in a media type. */
function asContent(graph: ApiGraph, p: Param, schema: Located, shape: string | undefined): Sent | undefined {
  const content = get(p.loc.node, "content");
  const type = content?.kind === "object" ? content.entries[0]?.key : undefined;
  if (type === undefined) return undefined;
  // The name of the media type is never sent
  const media = essence(type).replace(/^.*[/+]json$/, "application/json");
  // A number is the same in JSON; a text gets quotes
  const same = shape === "primitive" && (media === "text/plain" || (media === "application/json" && typesAt(graph, schema)?.has("string") === false));
  const name = p.in === "query" || p.in === "cookie" ? `${p.name}=` : "";
  return { shape: shape ?? "", text: same ? `\`${name}a\`` : media, as: { contentType: type } };
}

/** `inName`: written as `name=value`, not as the value only. */
function written(name: string, shape: string, inName: boolean, style: string, exploded: boolean | undefined): Sent {
  const explode = exploded ?? style === "form";
  const given = inName ? `${name}=` : "";
  const text = (() => {
    if (shape === "primitive") return style === "label" ? ".a" : style === "matrix" ? `;${name}=a` : `${given}a`;
    if (shape === "object" && style === "deepObject") return `${name}[x]=1&${name}[y]=2`; // `explode` makes no difference
    if (shape === "object") return style === "simple" || style === "form" ? (explode ? "x=1" + (inName ? "&" : ",") + "y=2" : `${given}x,1,y,2`) : `${style}${explode ? " (explode)" : ""}`;
    if (inName && explode) return `${given}a&${given}b`; // the delimited styles are the same then
    switch (style) {
      case "label": return explode ? ".a.b" : ".a,b";
      case "matrix": return explode ? `;${name}=a;${name}=b` : `;${name}=a,b`;
      case "spaceDelimited": return `${given}a%20b`;
      case "tabDelimited": return `${given}a%09b`; // only in Swagger 2.0
      case "pipeDelimited": return `${given}a|b`;
      default: return `${given}a,b`;
    }
  })();
  return { shape, text: `\`${text}\``, as: { style, explode } };
}

/** How a value looks in a query string, e.g. "a=1&a=2" for an exploded array. Undefined when it isn't clear. */
function formatOf(graph: ApiGraph, schema: Located, style: string, explode: boolean | undefined): string | undefined {
  const shape = shapeOf(graph, schema);
  if (shape === undefined) return undefined;
  return shape === "primitive" ? shape : `${shape} ${style} ${explode ?? style === "form"}`;
}

const flag = (n: Node | undefined) => (n?.kind === "scalar" && typeof n.value === "boolean" ? n.value : undefined);

function queryFormat(graph: ApiGraph, param: Located): string | undefined {
  const schema = get(param.node, "schema");
  if (schema === undefined) return undefined;
  return formatOf(graph, loc(param, ["schema"], schema), getString(param.node, "style") ?? "form", flag(get(param.node, "explode")));
}

/** The properties of a querystring form, as `query` parameters; undefined if it's more than a plain list of them. */
function formParams(graph: ApiGraph, qs: Param, side: "before" | "after"): (Param & { readonly format: string | undefined })[] | undefined {
  const content = get(qs.loc.node, "content");
  const entry = content?.kind === "object" ? content.entries[0] : undefined;
  if (entry === undefined || essence(entry.key) !== "application/x-www-form-urlencoded") return undefined;
  const media = derefPure(graph, loc(qs.loc, ["content", entry.key], entry.value));
  const schema = get(media.node, "schema");
  const plain = schema === undefined ? undefined : plainProperties(graph, loc(media, ["schema"], schema));
  if (plain === undefined) return undefined;
  const given = isTrue(get(qs.loc.node, "required"));
  // A query string that must be there although no property is required has no `query` equivalent
  if (given && plain.required.size === 0) return undefined;
  return [...plain.properties].map(([name, property]) => {
    const encoding = get(get(media.node, "encoding"), name);
    const styled = ["style", "explode", "allowReserved"].some((k) => get(encoding, k) !== undefined);
    const format =
      get(encoding, "contentType") !== undefined || (!styled && shapeOf(graph, property) === "object") // sent as JSON or another media type
        ? undefined
        : formatOf(graph, property, getString(encoding, "style") ?? "form", flag(get(encoding, "explode")));
    // An optional query string may be left out. But once anything is sent, its required properties must be too.
    const required = plain.required.has(name) && (given || (side === "after" && plain.properties.size > 1));
    return { key: `query:${name}`, name, in: "query", loc: property, use: property, property: { required, schema: property }, format };
  });
}

/**
 * The schemas to compare for one media type. From OAS 3.2, `itemSchema` describes each
 * item of a stream. Before, people wrote that as the `schema` itself or as an array of
 * items, so moving to `itemSchema` compares those instead of reporting a lost schema.
 */
function contentSchemas(bg: ApiGraph, b: Located, ag: ApiGraph, a: Located): [Located | undefined, Located | undefined] {
  const at = (l: Located, key: string) => {
    const n = get(l.node, key);
    return n === undefined || (n.kind === "scalar" && n.value === true) ? undefined : loc(l, [key], n);
  };
  const bs = at(b, "schema");
  const as = at(a, "schema");
  if (bs !== undefined && as !== undefined) return [bs, as];
  const bi = at(b, "itemSchema");
  const ai = at(a, "itemSchema");
  const itemsOf = (graph: ApiGraph, schema: Located): Located => {
    const s = derefPure(graph, schema);
    return getString(s.node, "type") === "array" ? (at(s, "items") ?? s) : schema;
  };
  if (bs === undefined && as === undefined) return [bi, ai];
  if (bs !== undefined) return ai === undefined ? [bs, undefined] : bi === undefined ? [itemsOf(bg, bs), ai] : [bi, ai];
  return bi === undefined ? [undefined, as] : ai === undefined ? [bi, itemsOf(ag, as as Located)] : [bi, ai];
}

/** Schema of a parameter or header: `schema`, or the schema of its single `content` entry. */
function paramSchema(graph: ApiGraph, p: Located): Located | undefined {
  const s = get(p.node, "schema");
  if (s !== undefined) return loc(p, ["schema"], s);
  const content = get(p.node, "content");
  if (content?.kind !== "object") return undefined;
  const e = content.entries[0];
  if (e === undefined) return undefined;
  const media = derefPure(graph, loc(p, ["content", e.key], e.value));
  const cs = get(media.node, "schema");
  return cs === undefined ? undefined : loc(media, ["schema"], cs);
}

function label(op: Operation): string {
  return `${op.method} ${op.template}`;
}

function subjectOf(op: Operation): string {
  return `${op.method} ${op.key}`;
}

function cap(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1);
}

/** ["items", "[]", "id"] → "items[].id" */
function readable(path: readonly string[]): string {
  let out = "";
  for (const seg of path) {
    if (seg === "[]") out += "[]";
    else if (seg.startsWith("(")) out += out === "" ? seg : ` ${seg}`;
    else out += out === "" ? seg : `.${seg}`;
  }
  return out;
}
