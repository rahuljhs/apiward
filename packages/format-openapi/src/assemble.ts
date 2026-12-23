import {
  at,
  decodePointer,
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
export function isUnchecked(graph: ApiGraph, from: Document, uriPart: string): boolean {
  if (isOpenApiGraph(graph) && graph.documentFor(from, uriPart) !== undefined) return false;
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

interface Anchors {
  /** By `$anchor` or `$dynamicAnchor`, which a `$ref` treats alike. */
  readonly named: ReadonlyMap<string, Target>;
  readonly dynamic: ReadonlyMap<string, readonly Target[]>;
}

/** Keys whose value is data, unless they are names, such as the `default` response. */
const DATA = new Set(["enum", "const", "default", "example", "examples"]);
const NAMES = new Set(["webhooks", "properties", "patternProperties", "dependentSchemas", "$defs", "definitions", "schemas", "responses", "headers", "parameters", "requestBodies", "callbacks", "pathItems", "mediaTypes", "content", "encoding"]);

/** The names that schemas of a document give themselves. The first one counts. */
function anchorsOf(doc: Document): Anchors {
  const named = new Map<string, Target>();
  const dynamic = new Map<string, Target[]>();
  /** `up` is the way back, so that deep documents don't need a pointer for each node. */
  interface Step { readonly node: Node; readonly key: string | number; readonly up: Step | undefined; readonly names: boolean }
  const pointerOf = (step: Step) => {
    const out: (string | number)[] = [];
    for (let s: Step | undefined = step; s?.up !== undefined; s = s.up) out.push(s.key);
    return out.reverse();
  };
  const stack: Step[] = [{ node: doc.root, key: "", up: undefined, names: false }];
  for (let step = stack.pop(); step !== undefined; step = stack.pop()) {
    const { node, names } = step;
    if (node.kind === "array") {
      for (let i = node.items.length - 1; i >= 0; i--) stack.push({ node: node.items[i] as Node, key: i, up: step, names: false });
    } else if (node.kind === "object") {
      for (const key of names ? [] : ["$anchor", "$dynamicAnchor"]) {
        const name = get(node, key);
        if (!isString(name)) continue;
        const place = step;
        // Made when it is asked for: thousands of anchors can be deep inside
        const target: Target = { doc, node, get pointer() { return pointerOf(place); } };
        if (!named.has(name.value)) named.set(name.value, target);
        if (key === "$anchor") continue;
        const others = dynamic.get(name.value);
        if (others === undefined) dynamic.set(name.value, [target]);
        else others.push(target);
      }
      for (let i = node.entries.length - 1; i >= 0; i--) {
        const e = node.entries[i] as (typeof node.entries)[number];
        if (!names && (DATA.has(e.key) || e.key.startsWith("x-"))) continue;
        stack.push({ node: e.value, key: e.key, up: step, names: !names && NAMES.has(e.key) });
      }
    }
  }
  return { named, dynamic };
}

/** Longer than any real address: below thousands of `$id`s, each could be longer than the one around it. */
const LONGEST_ADDRESS = 2000;
type ById = "schema" | "elsewhere";
const byIds = new WeakMap<ApiGraph, ReadonlyMap<Node, ById>>();

/**
 * Whether a `$dynamicRef` depends on an `$id`: it leads to a schema with that address, or it is below one and leads
 * elsewhere. Such files aren't looked for. Undefined for all others, whose file is where they say.
 */
export function dynamicRefById(graph: ApiGraph, ref: Node): ById | undefined {
  let out = byIds.get(graph) as Map<Node, ById> | undefined;
  if (out === undefined) {
    byIds.set(graph, (out = new Map()));
    /** The schema with each address, and the anchors below it. */
    const ids = new Map<string, { readonly schema: Node; readonly anchors: Set<string> }>();
    const refs: { readonly node: Node; readonly name: string; readonly uri: string | undefined; readonly file: string | undefined; readonly below: boolean }[] = [];
    const resolve = (base: string | undefined, uri: string) => (base === undefined || base.length + uri.length > LONGEST_ADDRESS ? undefined : refDocumentUri(base, uri));
    for (const doc of graph.documents.values()) {
      const stack: { readonly node: Node; /** Undefined below one that is too long. */ readonly base: string | undefined; readonly below: boolean; readonly names: boolean }[] = [{ node: doc.root, base: doc.uri, below: false, names: false }];
      for (let step = stack.pop(); step !== undefined; step = stack.pop()) {
        const { node, names } = step;
        let { base, below } = step;
        if (node.kind === "array") for (const item of node.items) stack.push({ node: item, base, below, names: false });
        if (node.kind !== "object") continue;
        const $id = names ? undefined : get(node, "$id");
        if (isString($id) && !$id.value.startsWith("#")) {
          below = true;
          base = resolve(base, splitRef($id.value).uriPart);
          if (base !== undefined && !ids.has(base)) ids.set(base, { schema: node, anchors: new Set() });
        }
        for (const key of names || !below || base === undefined ? [] : ["$anchor", "$dynamicAnchor"]) {
          const name = get(node, key);
          if (isString(name)) ids.get(base as string)?.anchors.add(name.value);
        }
        const ref = names ? undefined : get(node, "$dynamicRef");
        if (isString(ref) && splitRef(ref.value).uriPart !== "") {
          const { uriPart, fragment } = splitRef(ref.value);
          refs.push({ node: ref, name: fragment, uri: resolve(base, uriPart), file: resolve(doc.uri, uriPart), below });
        }
        for (const e of node.entries) if (names || (!DATA.has(e.key) && !e.key.startsWith("x-"))) stack.push({ node: e.value, base, below, names: !names && NAMES.has(e.key) });
      }
    }
    for (const { node, name, uri, file, below } of refs) {
      const found = uri === undefined ? undefined : ids.get(uri);
      const path = name === "" || name.startsWith("/") ? fragmentToPointer(name) : undefined;
      if (found !== undefined && (path !== undefined ? at(found.schema, path) !== undefined : found.anchors.has(name))) out.set(node, "schema");
      else if (file !== undefined && graph.documents.has(file)) continue; // it was read
      else if (found !== undefined || (below && uri !== file)) out.set(node, "elsewhere");
    }
  }
  return out.get(ref);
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
 * With `dynamic`, every `$dynamicRef` of a schema as well; in data and extensions it means nothing.
 */
function collectRefs(root: Node, dynamic: boolean): { readonly ref: string; readonly inExtension: boolean }[] {
  const refs: { ref: string; inExtension: boolean }[] = [];
  /** `names`: its keys are names. `extended`: except those with `x-`. `data`: it is a value, such as an example. */
  interface Step { readonly node: Node; readonly key?: string; readonly inExtension: boolean; readonly names: boolean; readonly extended?: boolean; readonly data: boolean }
  const stack: Step[] = [{ node: root, inExtension: false, names: false, data: false }];
  while (stack.length > 0) {
    const { node, key, inExtension, names, extended, data } = stack.pop() as Step;
    if (node.kind === "object") {
      for (const e of node.entries) {
        if (e.key === "$ref" && e.value.kind === "scalar" && typeof e.value.value === "string") refs.push({ ref: e.value.value, inExtension });
        else if (dynamic && !names && !data && !inExtension && e.key === "$dynamicRef" && isString(e.value)) refs.push({ ref: e.value.value, inExtension });
        else stack.push({ node: e.value, key: e.key, inExtension: inExtension || ((!names || extended === true) && e.key.startsWith("x-")), names: !names && NAMES.has(e.key), extended: e.key === "responses" && key !== "components", data: data || (!names && DATA.has(e.key)) });
        if (e.key === "security" && e.value.kind === "array") {
          for (const r of e.value.items) if (r.kind === "object") refs.push(...r.entries.map((x) => x.key).filter((k) => k.includes("/")).map((ref) => ({ ref, inExtension })));
        }
      }
    } else if (node.kind === "array") {
      for (const item of node.items) stack.push({ node: item, inExtension, names: false, data });
    }
  }
  return refs;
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
    for (const { ref, inExtension } of collectRefs(doc.root, withAnchors)) {
      const { uriPart } = splitRef(ref);
      if (uriPart === "") continue;
      // Code samples and the like, included by an extension: not part of the API
      if (inExtension && !/\.(?:json|ya?ml)$/i.test(uriPart)) continue;
      if (self !== undefined) published.push({ from: doc, uriPart });
      const target = refDocumentUri(uri, uriPart);
      if (target === undefined || isRemote(target, entryUri) || queued.has(target)) continue;
      queued.add(target);
      queue.push(target);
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
    if (known === undefined) anchors.set(doc, (known = anchorsOf(doc)));
    return known;
  };
  return {
    ...(entry && { entry }),
    documents,
    diagnostics,
    missing,
    failed,
    bySelf,
    documentFor,
    resolve(from: Document, ref: string): Target | undefined {
      const { uriPart, fragment } = splitRef(ref);
      const doc = documentFor(from, uriPart);
      if (doc === undefined) return undefined;
      const pointer = fragmentToPointer(fragment);
      if (pointer === undefined) return withAnchors && /^[A-Za-z_][\w.-]*$/.test(fragment) ? anchorsIn(doc).named.get(fragment) : undefined;
      const node = at(doc.root, pointer);
      return node === undefined ? undefined : { doc, node, pointer };
    },
    dynamicAnchors(name) {
      if (!withAnchors) return undefined;
      let known = dynamic.get(name);
      if (known === undefined) dynamic.set(name, (known = [...documents.values()].flatMap((doc) => anchorsIn(doc).dynamic.get(name) ?? [])));
      return known;
    },
  };
}
