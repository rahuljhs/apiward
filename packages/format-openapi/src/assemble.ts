import {
  at,
  decodePointer,
  encodePointer,
  get,
  HostError,
  isString,
  resolveUri,
  type ApiGraph,
  type Diagnostic,
  type Document,
  type Host,
  type Node,
  type ParseResult,
  type Target,
} from "@apiward/engine";

/** The OpenAPI graph also remembers why files are missing, for clearer $ref messages. */
export interface OpenApiGraph extends ApiGraph {
  /** Referenced files that don't exist. */
  readonly missing: ReadonlySet<string>;
  /** Referenced files that exist but could not be read or parsed. */
  readonly failed: ReadonlySet<string>;
  /** Documents by published address (OAS 3.2): their own `$self`, or a place next to another document's `$self`. */
  readonly bySelf: ReadonlyMap<string, Document>;
  /** The loaded document that a reference's URI part names, if any. */
  documentFor(from: Document, uriPart: string): Document | undefined;
  /** Whether schemas have an `$id`, so that references can be relative to it. */
  readonly ids: boolean;
  /**
   * What a reference is relative to an `$id`, or names one. `address` is undefined when it can't be known, and `known`
   * says that something here has it. Undefined for all others, which only depend on where the file is.
   */
  byId(from: Document, uriPart: string, node?: Node): { readonly address: string | undefined; readonly known: boolean } | undefined;
  /** Every schema with this `$dynamicAnchor`: a `$dynamicRef` can lead to each of them. Undefined before OAS 3.1, which has none. */
  dynamicAnchors(name: string): readonly Target[] | undefined;
}

export function isOpenApiGraph(graph: ApiGraph): graph is OpenApiGraph {
  return "missing" in graph && "failed" in graph;
}

export interface SplitRef {
  /** Part before `#` ("" for same-document refs). */
  readonly uriPart: string;
  /** Part after `#`, still percent-encoded ("" when absent). */
  readonly fragment: string;
}

export function splitRef(ref: string): SplitRef {
  const i = ref.indexOf("#");
  return i < 0 ? { uriPart: ref, fragment: "" } : { uriPart: ref.slice(0, i), fragment: ref.slice(i + 1) };
}

/** Absolute URI of the document a ref points into, or undefined if the ref is malformed. */
export function refDocumentUri(fromUri: string, uriPart: string): string | undefined {
  if (uriPart === "") return fromUri;
  try {
    return resolveUri(fromUri, uriPart);
  } catch {
    return undefined;
  }
}

/**
 * Whether a reference leaves the API's home and so isn't followed (FR-IN-9).
 * For local entry files every http(s) URI is remote. For an API opened by URL
 * (the web playground), the entry's own origin is home: its relative $refs are
 * followed, other hosts are not.
 */
export function isRemote(uri: string, entryUri?: string): boolean {
  if (!(uri.startsWith("http:") || uri.startsWith("https:"))) return false;
  if (entryUri === undefined || !(entryUri.startsWith("http:") || entryUri.startsWith("https:"))) return true;
  const origin = (u: string) => /^(https?:\/\/[^/?#]*)/i.exec(u)?.[1]?.toLowerCase();
  return origin(uri) !== origin(entryUri);
}

/**
 * Where the document published at `target` would be on disk, given a document published at
 * `self` and stored at `uri`: the same relative path. Published addresses often leave out
 * the file extension, so those are tried too.
 */
function filesNextTo(uri: string, self: string, target: string): string[] {
  const parts = (u: string) => /^(https?:\/\/[^/?#]+)\/([^?#]*)$/i.exec(u);
  const s = parts(self);
  const t = parts(target);
  if (s === null || t === null || s[1] !== t[1] || /^https?:/i.test(uri)) return [];
  const from = (s[2] as string).split("/").slice(0, -1);
  const to = (t[2] as string).split("/");
  let same = 0;
  while (same < from.length && same < to.length - 1 && from[same] === to[same]) same++;
  const path = [...from.slice(same).map(() => ".."), ...to.slice(same)].join("/");
  if (path === "" || path.endsWith("/")) return [];
  return ["", ".yaml", ".yml", ".json"].flatMap((ext) => refDocumentUri(uri, `./${path}${ext}`) ?? []);
}

/** Whether a reference points outside the loaded API, at a remote document that isn't checked. */
export function isUnchecked(graph: ApiGraph, from: Document, uriPart: string, node?: Node): boolean {
  if (isOpenApiGraph(graph)) {
    if (graph.documentFor(from, uriPart) !== undefined) return false;
    const id = graph.byId(from, uriPart, node);
    if (id !== undefined) return !id.known && (id.address === undefined || isRemote(id.address, graph.entry?.uri));
  }
  const uri = refDocumentUri(from.uri, uriPart);
  return uri !== undefined && isRemote(uri, graph.entry?.uri);
}

/** Decode a URI fragment into JSON pointer segments (RFC 6901 §6). */
export function fragmentToPointer(fragment: string): string[] | undefined {
  let decoded: string;
  try {
    decoded = decodeURIComponent(fragment);
  } catch {
    return undefined;
  }
  return decodePointer(decoded);
}

/** Whether a `$ref` names a file that was looked for and isn't there. An `$id` around it doesn't excuse that: most write one that says nothing about where the files are. */
export function lacksFile(graph: ApiGraph, from: Document, uriPart: string): boolean {
  const uri = refDocumentUri(from.uri, uriPart);
  return uri !== undefined && isOpenApiGraph(graph) && (graph.missing.has(uri) || graph.failed.has(uri));
}

/**
 * Where a reference leads that an `$id` has a part in, as `uri#/pointer`: for the validator, which only has plain values.
 * `uri` and `pointer` are the place of the schema with the reference.
 */
export function referById(graph: ApiGraph): ((uri: string, pointer: string, ref: string) => string | undefined) | undefined {
  if (!isOpenApiGraph(graph) || !graph.ids) return undefined;
  return (uri, pointer, ref) => {
    const doc = graph.documents.get(uri) ?? graph.bySelf.get(uri);
    const path = decodePointer(pointer);
    const node = doc === undefined || path === undefined ? undefined : at(doc.root, path);
    if (doc === undefined || node === undefined || graph.byId(doc, splitRef(ref).uriPart, node) === undefined) return undefined;
    const target = graph.resolve(doc, ref, node);
    return target === undefined ? undefined : `${target.doc.uri}#${encodePointer(target.pointer).replaceAll("%", "%25")}`;
  };
}

/** A schema with an `$id`, and the anchors inside it. */
interface Identified {
  readonly schema: Target;
  readonly named: Map<string, Target>;
}

interface Anchors {
  /** By `$anchor` or `$dynamicAnchor`, which a `$ref` treats alike. */
  readonly named: ReadonlyMap<string, Target>;
  readonly dynamic: ReadonlyMap<string, readonly Target[]>;
  /** By their address. */
  readonly ids: ReadonlyMap<string, Identified>;
  /** For the references below an `$id`: the address that they start from, and the schema that has it. */
  readonly bases: ReadonlyMap<Node, { readonly address: Base; readonly inside: Identified }>;
}

/** Longer than any real address: below thousands of `$id`s, each could be longer than the one around it. */
const LONGEST_ADDRESS = 2000;
/** The address of the closest `$id`; null when it is malformed or too long. */
type Base = string | null;

function addressFrom(base: Base, uri: string): Base {
  return base === null || base.length + uri.length > LONGEST_ADDRESS ? null : (refDocumentUri(base, uri) ?? null);
}

/** What the `$id` of a schema makes of the address around it. In older dialects, `#name` is an anchor. */
function baseBelow(node: Node, around: Base): Base | undefined {
  const $id = get(node, "$id");
  return isString($id) && !$id.value.startsWith("#") ? addressFrom(around, splitRef($id.value).uriPart) : undefined;
}

/** Keys whose value is data, unless they are names, such as the `default` response. */
const DATA = new Set(["enum", "const", "default", "example", "examples"]);
const NAMES = new Set(["webhooks", "properties", "patternProperties", "dependentSchemas", "$defs", "definitions", "schemas", "responses", "headers", "parameters", "requestBodies", "callbacks", "pathItems", "mediaTypes", "content", "encoding"]);

/** The names that schemas of a document give themselves. The first one counts. `address` is that of the document. */
function anchorsOf(doc: Document, address: string): Anchors {
  const ids = new Map<string, Identified>();
  const bases = new Map<Node, { readonly address: Base; readonly inside: Identified }>();
  const named = new Map<string, Target>();
  const dynamic = new Map<string, Target[]>();
  /** `up` is the way back, so that deep documents don't need a pointer for each node. */
  interface Step { readonly node: Node; readonly key: string | number; readonly up: Step | undefined; readonly names: boolean; readonly base?: Base | undefined; readonly inside?: Identified | undefined }
  const pointerOf = (step: Step) => {
    const out: (string | number)[] = [];
    for (let s: Step | undefined = step; s?.up !== undefined; s = s.up) out.push(s.key);
    return out.reverse();
  };
  const stack: Step[] = [{ node: doc.root, key: "", up: undefined, names: false }];
  for (let step = stack.pop(); step !== undefined; step = stack.pop()) {
    const { node, names } = step;
    let { base, inside } = step;
    if (node.kind === "array") {
      for (let i = node.items.length - 1; i >= 0; i--) stack.push({ node: node.items[i] as Node, key: i, up: step, names: false, base, inside });
    } else if (node.kind === "object") {
      const own = names ? undefined : baseBelow(node, base === undefined ? address : base);
      if (own !== undefined) {
        const place = step;
        base = own;
        inside = { schema: { doc, node, get pointer() { return pointerOf(place); } }, named: new Map() };
        if (own !== null && !ids.has(own)) ids.set(own, inside);
      }
      if (!names && base !== undefined && inside !== undefined) {
        const start = { address: base, inside };
        for (const ref of [get(node, "$ref"), get(node, "$dynamicRef")]) if (ref !== undefined) bases.set(ref, start);
      }
      for (const key of names ? [] : ["$anchor", "$dynamicAnchor"]) {
        const name = get(node, key);
        if (!isString(name)) continue;
        const place = step;
        // Made when it is asked for: thousands of anchors can be deep inside
        const target: Target = { doc, node, get pointer() { return pointerOf(place); } };
        if (!named.has(name.value)) named.set(name.value, target);
        if (inside !== undefined && !inside.named.has(name.value)) inside.named.set(name.value, target);
        if (key === "$anchor") continue;
        const others = dynamic.get(name.value);
        if (others === undefined) dynamic.set(name.value, [target]);
        else others.push(target);
      }
      for (let i = node.entries.length - 1; i >= 0; i--) {
        const e = node.entries[i] as (typeof node.entries)[number];
        if (!names && (DATA.has(e.key) || e.key.startsWith("x-"))) continue;
        stack.push({ node: e.value, key: e.key, up: step, names: !names && NAMES.has(e.key), base, inside });
      }
    }
  }
  return { named, dynamic, ids, bases };
}

/** The address a document gives itself with `$self`, resolved. */
function selfUri(doc: Document): string | undefined {
  const $self = get(doc.root, "$self");
  return isString($self) ? refDocumentUri(doc.uri, $self.value) : undefined;
}

/** Whether schemas have `$anchor`, `$dynamicAnchor` and `$dynamicRef`: from OpenAPI 3.1. */
export function hasAnchors(version: string): boolean {
  return /^3\.[1-9]/.test(version);
}

/**
 * Every `$ref` string anywhere in a tree (generic scan, no type knowledge), and security schemes named by URI (OAS 3.2).
 * With `schemas`, every `$dynamicRef` of a schema as well, and the `$id` around a reference counts: `base` is what it
 * makes of `address`, that of the document. In data and extensions both mean nothing.
 */
function collectRefs(root: Node, schemas: boolean, address: string): { readonly refs: readonly { readonly ref: string; readonly inExtension: boolean; readonly base?: Base | undefined }[]; readonly ids: boolean } {
  const refs: { ref: string; inExtension: boolean; base?: Base | undefined }[] = [];
  let ids = false;
  /** `names`: its keys are names. `extended`: except those with `x-`. `data`: it is a value, such as an example. */
  interface Step { readonly node: Node; readonly key?: string; readonly inExtension: boolean; readonly names: boolean; readonly extended?: boolean; readonly data: boolean; readonly base?: Base | undefined }
  const stack: Step[] = [{ node: root, inExtension: false, names: false, data: false }];
  while (stack.length > 0) {
    const { node, key, inExtension, names, extended, data, base: around } = stack.pop() as Step;
    let base = around;
    if (node.kind === "object") {
      const own = !schemas || names || data || inExtension ? undefined : baseBelow(node, around === undefined ? address : around);
      if (own !== undefined) {
        base = own;
        ids = true;
      }
      for (const e of node.entries) {
        if (e.key === "$ref" && e.value.kind === "scalar" && typeof e.value.value === "string") refs.push({ ref: e.value.value, inExtension, base });
        else if (schemas && !names && !data && !inExtension && e.key === "$dynamicRef" && isString(e.value)) refs.push({ ref: e.value.value, inExtension, base });
        else stack.push({ node: e.value, key: e.key, inExtension: inExtension || ((!names || extended === true) && e.key.startsWith("x-")), names: !names && NAMES.has(e.key), extended: e.key === "responses" && key !== "components", data: data || (!names && DATA.has(e.key)), base });
        if (e.key === "security" && e.value.kind === "array") {
          for (const r of e.value.items) if (r.kind === "object") refs.push(...r.entries.map((x) => x.key).filter((k) => k.includes("/")).map((ref) => ({ ref, inExtension })));
        }
      }
    } else if (node.kind === "array") {
      for (const item of node.items) stack.push({ node: item, inExtension, names: false, data, base });
    }
  }
  return { refs, ids };
}

/**
 * Load the entry file and, breadth-first, every local file it references.
 * Remote (http/https) references are never fetched (NFR-DET-2).
 */
export async function assemble(
  entryUri: string,
  host: Host,
  parse: (text: string, uri: string) => ParseResult,
): Promise<OpenApiGraph> {
  const documents = new Map<string, Document>();
  const diagnostics: Diagnostic[] = [];
  const missing = new Set<string>();
  const failed = new Set<string>();
  const bySelf = new Map<string, Document>();
  const selfOf = new Map<Document, string>();
  const queue = [entryUri];
  const queued = new Set(queue);
  /** References from documents that have a published address, to look up once all files are loaded. */
  const published: { readonly from: Document; readonly uriPart: string }[] = [];

  const documentFor = (from: Document, uriPart: string): Document | undefined => {
    if (uriPart === "") return from;
    // A document's own URI first ($self is the base of its references), then where the file is.
    const named = bySelf.size === 0 ? undefined : bySelf.get(refDocumentUri(selfOf.get(from) ?? from.uri, uriPart) ?? "");
    if (named !== undefined) return named;
    const docUri = refDocumentUri(from.uri, uriPart);
    return docUri === undefined || isRemote(docUri, entryUri) ? undefined : documents.get(docUri);
  };

  /** The entry says which version all files have. It is the first one to be added. */
  let withAnchors = false;
  let withIds = false;

  const add = (uri: string, doc: Document): void => {
    if (uri === entryUri) {
      const version = get(doc.root, "openapi");
      withAnchors = isString(version) && hasAnchors(version.value);
    }
    documents.set(uri, doc);
    const self = selfUri(doc);
    if (self !== undefined) {
      selfOf.set(doc, self);
      if (!bySelf.has(self)) bySelf.set(self, doc);
    }
    const { refs, ids } = collectRefs(doc.root, withAnchors, self ?? uri);
    withIds ||= ids;
    for (const { ref, inExtension, base } of refs) {
      const { uriPart } = splitRef(ref);
      if (uriPart === "") continue;
      // Code samples and the like, included by an extension: not part of the API
      if (inExtension && !/\.(?:json|ya?ml)$/i.test(uriPart)) continue;
      if (self !== undefined) published.push({ from: doc, uriPart });
      // Relative to its `$id`, and to the file: many write one that says nothing about where the file is
      for (const target of [typeof base === "string" ? addressFrom(base, uriPart) : undefined, refDocumentUri(uri, uriPart)]) {
        if (target === undefined || target === null || isRemote(target, entryUri) || queued.has(target)) continue;
        queued.add(target);
        queue.push(target);
      }
    }
  };

  /** Find the file for a published address that no loaded document has. Never reads from the network. */
  const findPublished = async (from: Document, uriPart: string): Promise<void> => {
    const self = selfOf.get(from) as string;
    const target = refDocumentUri(self, uriPart);
    if (target === undefined || documentFor(from, uriPart) !== undefined) return;
    for (const uri of filesNextTo(from.uri, self, target)) {
      let doc = documents.get(uri);
      if (doc === undefined) {
        if (missing.has(uri) || failed.has(uri)) continue;
        let text: string;
        try {
          text = await host.readText(uri);
        } catch {
          continue; // only a guess: ref-resolvable or remote-ref-unchecked reports the reference
        }
        const parsed = parse(text, uri);
        doc = parsed.doc;
        if (doc === undefined) {
          failed.add(uri);
          diagnostics.push(...parsed.diagnostics);
          return;
        }
        // A file with another address of its own is a different document
        if ((selfUri(doc) ?? target) !== target) continue;
        diagnostics.push(...parsed.diagnostics);
        queued.add(uri);
        add(uri, doc);
      } else if ((selfOf.get(doc) ?? target) !== target) continue;
      bySelf.set(target, doc);
      return;
    }
  };

  while (queue.length > 0 || published.length > 0) {
    const uri = queue.shift();
    if (uri === undefined) {
      const next = published.shift() as (typeof published)[number];
      await findPublished(next.from, next.uriPart);
      continue;
    }
    let text: string;
    try {
      text = await host.readText(uri);
    } catch (err) {
      if (err instanceof HostError && err.code === "not-found") missing.add(uri);
      else {
        failed.add(uri);
        diagnostics.push({ ruleId: "openapi/file-unreadable", uri, message: `Could not read file: ${String(err)}` });
      }
      continue;
    }
    const parsed = parse(text, uri);
    diagnostics.push(...parsed.diagnostics);
    if (parsed.doc === undefined) {
      failed.add(uri);
      continue;
    }
    add(uri, parsed.doc);
  }

  const entry = documents.get(entryUri);
  const anchors = new Map<Document, Anchors>();
  const dynamic = new Map<string, readonly Target[]>();
  const anchorsIn = (doc: Document): Anchors => {
    let known = anchors.get(doc);
    if (known === undefined) anchors.set(doc, (known = anchorsOf(doc, selfOf.get(doc) ?? doc.uri)));
    return known;
  };
  let identified: Map<string, { readonly first: Identified; readonly files: number }> | undefined;
  /** The schemas with an address. Copies of a file, such as those of an older version, can have the same. */
  const withId = (address: string): { readonly first: Identified; readonly files: number } | undefined => {
    if (identified === undefined) {
      identified = new Map();
      for (const doc of documents.values()) {
        for (const [address, x] of anchorsIn(doc).ids) {
          const known = identified.get(address);
          identified.set(address, { first: known?.first ?? x, files: (known?.files ?? 0) + 1 });
        }
      }
    }
    return identified.get(address);
  };
  /** The parts of a schema can be in a copy of it, but the references are the same nodes. */
  const baseOf = (doc: Document, node: Node | undefined): { readonly address: Base; readonly inside: Identified } | undefined => {
    if (node === undefined) return undefined;
    const { bases } = anchorsIn(doc);
    for (const n of [node, get(node, "$ref"), get(node, "$dynamicRef")]) {
      const base = n === undefined ? undefined : bases.get(n);
      if (base !== undefined) return base;
    }
    return undefined;
  };
  /** The address that a reference names, if an `$id` has a part in it. */
  const addressOf = (from: Document, uriPart: string, node: Node | undefined): Base | undefined => {
    if (!withIds) return undefined;
    const base = baseOf(from, node);
    if (base !== undefined) return uriPart === "" ? base.address : addressFrom(base.address, uriPart);
    const address = uriPart === "" ? null : addressFrom(selfOf.get(from) ?? from.uri, uriPart);
    return address !== null && withId(address) !== undefined ? address : undefined;
  };
  const isAnchor = (fragment: string) => withAnchors && /^[A-Za-z_][\w.-]*$/.test(fragment);
  const inDocument = (doc: Document, fragment: string): Target | undefined => {
    const pointer = fragmentToPointer(fragment);
    if (pointer === undefined) return isAnchor(fragment) ? anchorsIn(doc).named.get(fragment) : undefined;
    const node = at(doc.root, pointer);
    return node === undefined ? undefined : { doc, node, pointer };
  };
  const inSchema = ({ schema, named }: Identified, fragment: string): Target | undefined => {
    const pointer = fragmentToPointer(fragment);
    if (pointer === undefined) return isAnchor(fragment) ? named.get(fragment) : undefined;
    const node = at(schema.node, pointer);
    return node === undefined || pointer.length === 0 ? node && schema : { doc: schema.doc, node, pointer: [...schema.pointer, ...pointer] };
  };
  const inFile = (from: Document, uriPart: string, fragment: string): Target | undefined => {
    const doc = documentFor(from, uriPart);
    return doc === undefined ? undefined : inDocument(doc, fragment);
  };
  return {
    ...(entry && { entry }),
    documents,
    diagnostics,
    missing,
    failed,
    bySelf,
    documentFor,
    ids: withIds,
    byId(from, uriPart, node) {
      const address = addressOf(from, uriPart, node);
      if (address === undefined) return undefined;
      return address === null ? { address: undefined, known: false } : { address, known: withId(address) !== undefined || bySelf.has(address) || documents.has(address) };
    },
    resolve(from, ref, node): Target | undefined {
      const { uriPart, fragment } = splitRef(ref);
      if (!withIds) return inFile(from, uriPart, fragment);
      // The `$id` first. Then the file, as if there were none: `#/components/schemas/Pet` below one means the file to most
      if (uriPart === "") {
        const base = baseOf(from, node);
        return (base && inSchema(base.inside, fragment)) ?? inFile(from, uriPart, fragment);
      }
      const address = addressOf(from, uriPart, node);
      if (typeof address !== "string") return inFile(from, uriPart, fragment);
      const own = anchorsIn(from).ids.get(address);
      const others = withId(address);
      const doc = bySelf.get(address) ?? documents.get(address);
      return (
        (own && inSchema(own, fragment)) ??
        // When several files have it, the one that the reference names as a file is meant
        (others?.files === 1 ? inSchema(others.first, fragment) : undefined) ??
        (doc && inDocument(doc, fragment)) ??
        inFile(from, uriPart, fragment) ??
        (others && inSchema(others.first, fragment))
      );
    },
    dynamicAnchors(name) {
      if (!withAnchors) return undefined;
      let known = dynamic.get(name);
      if (known === undefined) dynamic.set(name, (known = [...documents.values()].flatMap((doc) => anchorsIn(doc).dynamic.get(name) ?? [])));
      return known;
    },
  };
}
