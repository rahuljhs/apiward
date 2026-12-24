import { at, encodePointer, get, getString, type ApiGraph, type ChangeSide, type Document, type Entry, type Located, type Node, type PointerSegment, type ScalarValue } from "@apiward/engine";
import { isOpenApiGraph, refDocumentUri, splitRef } from "../assemble.ts";
import { operationsOf } from "../types.ts";

/**
 * Swagger 2.0 seen as OpenAPI 3, so that one comparison works for every version, also
 * between a 2.0 document and the 3.x one that replaces it. Schemas are the document's own
 * nodes; only what is around them is rebuilt. `origin` leads back from a place in this
 * view to what was written.
 */
export interface SwaggerView {
  readonly graph: ApiGraph;
  origin(side: ChangeSide): ChangeSide;
}

/** The media type of a body for which the document gives none. It is compared with whatever the other revision has. */
export const UNKNOWN_MEDIA_TYPE = "unknown media type";
const FORM = /^(multipart\/form-data|application\/x-www-form-urlencoded)\s*(;|$)/i;
const FLOWS: Readonly<Record<string, string>> = { implicit: "implicit", password: "password", application: "clientCredentials", accessCode: "authorizationCode" };
/** How 2.0 separates the items of an array, as `style` and `explode`. OpenAPI 3 has no tabs. */
const COLLECTION_STYLES: Readonly<Record<string, string>> = { ssv: "spaceDelimited", tsv: "tabDelimited", pipes: "pipeDelimited" };
/** Fields of a parameter, header or item that aren't about its value. */
const NOT_SCHEMA = new Set(["name", "in", "required", "description", "collectionFormat", "allowEmptyValue", "deprecated"]);
/** References to converted objects, which aren't in any file. */
const CONVERTED = "swagger2:";

interface Listed {
  readonly use: Located;
  /** Undefined if its `$ref` leads nowhere. */
  readonly target: Located | undefined;
}

type Field = readonly [key: string, value: Node | undefined];

const child = (l: Located, ...path: PointerSegment[]): Located | undefined => {
  const node = at(l.node, path);
  return node === undefined ? undefined : { doc: l.doc, node, pointer: [...l.pointer, ...path] };
};

export function asOpenApi3(graph: ApiGraph): SwaggerView | undefined {
  const entry = graph.entry;
  return entry === undefined ? undefined : new Converter(graph, entry).view();
}

class Converter {
  private readonly graph: ApiGraph;
  private readonly entry: Document;
  private readonly origins = new WeakMap<Node, Located>();
  /** The documents of this view. All of them stand for the entry document. */
  private readonly made = new Set<Document>();
  private readonly converted = new Map<string, Located>();
  private readonly parameterRefs = new Map<Node, string>();

  constructor(graph: ApiGraph, entry: Document) {
    this.graph = graph;
    this.entry = entry;
  }

  view(): SwaggerView {
    const entry = this.document(this.root({ doc: this.entry, node: this.entry.root, pointer: [] }));
    const real = (doc: Document) => (this.made.has(doc) ? this.entry : doc);
    const { graph } = this;
    const view: ApiGraph = {
      ...graph,
      entry,
      resolve: (from, ref, node) => {
        if (ref.startsWith(CONVERTED)) return this.converted.get(ref);
        const target = graph.resolve(real(from), ref, node);
        if (target?.doc !== this.entry || target.pointer[0] !== "definitions") return target;
        return { doc: entry, node: target.node, pointer: ["components", "schemas", ...target.pointer.slice(1)] };
      },
      ...(isOpenApiGraph(graph) && { documentFor: (from: Document, uriPart: string) => graph.documentFor(real(from), uriPart) }),
    };
    return { graph: view, origin: (side) => this.origin(side) };
  }

  private origin(side: ChangeSide): ChangeSide {
    if (!this.made.has(side.doc)) return side;
    let node: Node | undefined = side.doc.root;
    let known = this.origins.get(node);
    let rest = side.pointer;
    for (const [i, segment] of side.pointer.entries()) {
      node = at(node, [segment]);
      if (node === undefined) break;
      const origin = this.origins.get(node);
      if (origin !== undefined) [known, rest] = [origin, side.pointer.slice(i + 1)];
    }
    if (known === undefined) return { doc: this.entry, node: this.entry.root, pointer: [] };
    return child(known, ...rest) ?? known;
  }

  // -------------------------------------------------------------------------
  // Building nodes

  private document(root: Node): Document {
    const doc = { uri: this.entry.uri, text: this.entry.text, root };
    this.made.add(doc);
    return doc;
  }

  private from<T extends Node>(origin: Located, node: T): T {
    this.origins.set(node, origin);
    return node;
  }

  private object(origin: Located, fields: readonly Field[]): Node {
    const range = origin.node.range;
    const entries = fields.flatMap(([key, value]): Entry[] => (value === undefined ? [] : [{ key, keyRange: range, value }]));
    return this.from(origin, { kind: "object", entries, range });
  }

  private list(origin: Located, items: readonly Node[]): Node {
    return this.from(origin, { kind: "array", items, range: origin.node.range });
  }

  private scalar(origin: Located, value: ScalarValue): Node {
    return this.from(origin, { kind: "scalar", value, range: origin.node.range });
  }

  /** A part of the document, as it is. */
  private keep(l: Located | undefined): Node | undefined {
    return l && this.from(l, l.node);
  }

  /** A reference at `use` to an object that was converted, so that both places are known. */
  private reference(use: Located, node: Node, key = `${CONVERTED}${this.converted.size}`): Node {
    if (!this.converted.has(key)) this.converted.set(key, { doc: this.document(node), node, pointer: [] });
    return this.object(use, [["$ref", this.scalar(use, key)]]);
  }

  /** A reference that can't be followed, for the comparison to report. */
  private lost(use: Located): Node {
    const ref = getString(use.node, "$ref") ?? "";
    const { uriPart, fragment } = splitRef(ref);
    const from = refDocumentUri(use.doc.uri, uriPart);
    if (use.doc === this.entry || from === undefined) return this.from(use, use.node);
    return this.object(use, [["$ref", this.scalar(use, `${from}#${fragment}`)]]);
  }

  private readonly followed = new Map<Node, Located | undefined>();

  /** What the `$ref`s of `use` lead to; undefined if that is nothing, or a circle. */
  private follow(use: Located): Located | undefined {
    const passed = new Set<Node>();
    let l: Located | undefined = use;
    while (l !== undefined) {
      if (this.followed.has(l.node)) {
        l = this.followed.get(l.node);
        break;
      }
      const ref = getString(l.node, "$ref");
      if (ref === undefined) break;
      if (passed.has(l.node)) l = undefined;
      else {
        passed.add(l.node);
        l = this.graph.resolve(l.doc, ref, l.node);
      }
    }
    for (const node of passed) this.followed.set(node, l);
    return l;
  }

  // -------------------------------------------------------------------------
  // The document

  private root(root: Located): Node {
    const definitions = child(root, "definitions");
    return this.object(root, [
      ["openapi", this.scalar(root, "3.0.4")],
      ["servers", this.servers(root)],
      ["paths", this.entries(child(root, "paths"), (l, key) => (key.startsWith("/") ? this.pathItem(l) : undefined))],
      ["components", this.object(definitions ?? root, [["schemas", this.keep(definitions)], ["securitySchemes", this.entries(child(root, "securityDefinitions"), (l) => this.securityScheme(l))]])],
      ["security", this.keep(child(root, "security"))],
    ]);
  }

  /** As `apiward upgrade` writes them. */
  private servers(root: Located, op?: Located): Node | undefined {
    const host = getString(root.node, "host");
    const base = getString(root.node, "basePath") ?? "";
    const path = base === "" || base.startsWith("/") ? base : `/${base}`;
    const list = (at: Located) => {
      const schemes = child(at, "schemes")?.node;
      return schemes?.kind === "array" ? schemes.items.flatMap((n) => (n.kind === "scalar" ? [`${String(n.value)}:`] : [])) : [];
    };
    const names = list(op ?? root);
    if (op !== undefined) {
      const all = list(root);
      if (names.length === 0 || host === undefined || (names.length === all.length && names.every((n) => all.includes(n)))) return undefined;
    }
    const origin = (op && child(op, "schemes")) ?? child(root, "host") ?? child(root, "basePath");
    if (origin === undefined) return undefined;
    const urls = host === undefined ? [path] : (names.length > 0 ? names : [""]).map((scheme) => `${scheme}//${host}${path}`);
    return this.list(origin, urls.map((url) => this.object(origin, [["url", this.scalar(origin, url)]])));
  }

  /** The same object, with each value converted. */
  private entries(l: Located | undefined, convert: (value: Located, key: string) => Node | undefined): Node | undefined {
    if (l?.node.kind !== "object") return undefined;
    return this.object(l, l.node.entries.map((e) => [e.key, convert({ doc: l.doc, node: e.value, pointer: [...l.pointer, e.key] }, e.key)]));
  }

  private pathItem(use: Located): Node {
    const item = this.follow(use);
    if (item === undefined) return this.lost(use);
    const shared = this.parameters(item);
    const node = this.object(item, [
      ["parameters", this.parameterList(item, shared)],
      ...operationsOf(item.node, "2.0").map(({ path, node: op }): Field => [path[0] as string, this.operation({ doc: item.doc, node: op, pointer: [...item.pointer, ...path] }, shared)]),
    ]);
    return item === use ? node : this.reference(use, node);
  }

  private operation(op: Located, shared: readonly Listed[]): Node {
    if (op.node.kind !== "object") return op.node;
    const own = this.parameters(op);
    return this.object(op, [
      ["operationId", this.keep(child(op, "operationId"))],
      ["summary", this.keep(child(op, "summary"))],
      ["description", this.keep(child(op, "description"))],
      ["deprecated", this.keep(child(op, "deprecated"))],
      ["security", this.keep(child(op, "security"))],
      ["servers", this.servers({ doc: this.entry, pointer: [], node: this.entry.root }, op)],
      ["parameters", this.parameterList(op, own)],
      ["requestBody", this.requestBody(op, own, shared)],
      ["responses", this.entries(child(op, "responses"), (l, key) => (key.startsWith("x-") ? undefined : this.response(l, op)))],
    ]);
  }

  /** The operation's media types, or those of the whole document, with where each is written. */
  private mediaTypes(op: Located, key: "consumes" | "produces"): { readonly name: string; readonly at: Located }[] {
    const list = child(op, key) ?? child({ doc: this.entry, node: this.entry.root, pointer: [] }, key);
    if (list?.node.kind !== "array") return [];
    return list.node.items.flatMap((n, i) => (n.kind === "scalar" && typeof n.value === "string" ? [{ name: n.value, at: { doc: list.doc, node: n, pointer: [...list.pointer, i] } }] : []));
  }

  // -------------------------------------------------------------------------
  // Parameters and bodies

  private parameters(owner: Located): Listed[] {
    const list = get(owner.node, "parameters");
    if (list?.kind !== "array") return [];
    return list.items.map((node, i) => {
      const use = { doc: owner.doc, node, pointer: [...owner.pointer, "parameters", i] };
      return { use, target: this.follow(use) };
    });
  }

  /** The ones that aren't the body. */
  private parameterList(owner: Located, listed: readonly Listed[]): Node | undefined {
    const place = child(owner, "parameters");
    if (place === undefined) return undefined;
    return this.list(place, listed.flatMap(({ use, target }) => {
      if (target === undefined) return [this.lost(use)];
      const where = getString(target.node, "in");
      if (where === "body" || where === "formData") return [];
      if (target === use) return [this.parameter(target)];
      let key = this.parameterRefs.get(target.node);
      if (key === undefined) this.parameterRefs.set(target.node, (key = `${CONVERTED}parameter/${this.parameterRefs.size}`));
      return [this.reference(use, this.parameter(target), key)];
    }));
  }

  /** How the items of an array are written; nothing for other values. */
  private listStyle(p: Located, usual: string): Field[] {
    if (getString(p.node, "type") !== "array") return [];
    const format = getString(p.node, "collectionFormat") ?? "csv";
    return [["style", this.scalar(p, COLLECTION_STYLES[format] ?? usual)], ["explode", this.scalar(p, format === "multi")]];
  }

  private parameter(p: Located): Node {
    return this.object(p, [
      ["name", this.keep(child(p, "name"))],
      ["in", this.keep(child(p, "in"))],
      ["description", this.keep(child(p, "description"))],
      ["required", this.keep(child(p, "required"))],
      ["deprecated", this.keep(child(p, "deprecated"))],
      ...this.listStyle(p, getString(p.node, "in") === "query" ? "form" : "simple"),
      ["schema", this.valueSchema(p)],
    ]);
  }

  /** The schema that 2.0 mixes with the other fields of a parameter or header. */
  private valueSchema(p: Located): Node {
    if (getString(p.node, "type") === "file") return this.file(p);
    const entries = p.node.kind === "object" ? p.node.entries.filter((e) => !NOT_SCHEMA.has(e.key)) : [];
    return this.object(p, entries.map((e) => [e.key, this.keep(child(p, e.key))]));
  }

  /** In OpenAPI 3, the description of a form field is that of its schema. */
  private formField(p: Located): Node {
    const schema = this.valueSchema(p);
    const description = child(p, "description");
    return description === undefined || schema.kind !== "object" ? schema : this.from(p, { ...schema, entries: [...schema.entries, { key: "description", keyRange: description.node.range, value: this.keep(description) as Node }] });
  }

  private file(l: Located): Node {
    return this.object(l, [["type", this.scalar(l, "string")], ["format", this.scalar(l, "binary")]]);
  }

  private schema(l: Located): Node {
    if (getString(l.node, "type") === "file") return this.file(l);
    if (l.doc === this.entry) return this.from(l, l.node);
    // Its own references are relative to its own file
    const fragment = encodePointer(l.pointer).split("/").map(encodeURIComponent).join("/");
    return this.object(l, [["$ref", this.scalar(l, `${l.doc.uri}#${fragment}`)]]);
  }

  private requestBody(op: Located, own: readonly Listed[], shared: readonly Listed[]): Node | undefined {
    const isIn = (where: string) => (p: Listed) => getString(p.target?.node, "in") === where;
    const body = own.find(isIn("body")) ?? shared.find(isIn("body"));
    const consumes = this.mediaTypes(op, "consumes");
    if (body?.target !== undefined) {
      const { use, target } = body;
      const types = consumes.length > 0 ? consumes : [{ name: UNKNOWN_MEDIA_TYPE, at: target }];
      const schema = child(target, "schema");
      const node = this.object(target, [
        ["description", this.keep(child(target, "description"))],
        ["required", this.keep(child(target, "required"))],
        ["content", this.object(target, types.map((t) => [t.name, this.object(t.at, [["schema", schema && this.schema(schema)]])]))],
      ]);
      return target === use ? node : this.reference(use, node);
    }
    const name = (p: Listed) => getString(p.target?.node, "name") ?? "";
    const mine = own.filter(isIn("formData"));
    const form = [...shared.filter(isIn("formData")).filter((p) => !mine.some((m) => name(m) === name(p))), ...mine];
    if (form.length === 0) return undefined;
    const origin = (form[0] as Listed).use;
    const required = form.filter((p) => isTrue(get(p.target?.node, "required")));
    const schema = this.object(origin, [
      ["type", this.scalar(origin, "object")],
      ["required", required.length > 0 ? this.list(origin, required.map((p) => this.scalar(p.use, name(p)))) : undefined],
      ["properties", this.object(origin, form.map((p) => [name(p), p.target && this.formField(p.target)]))],
    ]);
    const encoding = this.object(origin, form.map((p) => {
      const style = p.target === undefined ? [] : this.listStyle(p.target, "form");
      return [name(p), p.target && style.length > 0 ? this.object(p.target, style) : undefined];
    }));
    const types = consumes.filter((t) => FORM.test(t.name));
    const media = types.length > 0 ? types : [{ name: UNKNOWN_MEDIA_TYPE, at: origin }];
    return this.object(origin, [
      ["required", this.scalar(origin, required.length > 0)],
      ["content", this.object(origin, media.map((t) => [t.name, this.object(t.at, [["schema", schema], ["encoding", encoding]])]))],
    ]);
  }

  private response(use: Located, op: Located): Node {
    const r = this.follow(use);
    if (r === undefined) return this.lost(use);
    const schema = child(r, "schema");
    const produces = this.mediaTypes(op, "produces");
    const types = produces.length > 0 ? produces : [{ name: UNKNOWN_MEDIA_TYPE, at: schema ?? r }];
    const node = this.object(r, [
      ["description", this.keep(child(r, "description"))],
      ["headers", this.entries(child(r, "headers"), (h) => this.object(h, [["description", this.keep(child(h, "description"))], ["schema", this.valueSchema(h)]]))],
      // Without a schema, "no content is returned"
      ["content", schema && this.object(schema, types.map((t) => [t.name, this.object(t.at, [["schema", this.schema(schema)]])]))],
    ]);
    return r === use ? node : this.reference(use, node);
  }

  // -------------------------------------------------------------------------

  private securityScheme(s: Located): Node {
    const type = getString(s.node, "type");
    if (type === "basic") return this.object(s, [["type", this.scalar(s, "http")], ["scheme", this.scalar(s, "basic")]]);
    if (type !== "oauth2") return this.from(s, s.node);
    const flow = FLOWS[getString(s.node, "flow") ?? ""];
    const urls = ["authorizationUrl", "tokenUrl", "scopes"].map((k): Field => [k, this.keep(child(s, k))]);
    return this.object(s, [["type", this.keep(child(s, "type"))], ["flows", this.object(s, flow === undefined ? [] : [[flow, this.object(s, urls)]])]]);
  }
}

function isTrue(n: Node | undefined): boolean {
  return n?.kind === "scalar" && n.value === true;
}
