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
  /** Documents by the URI they give themselves with `$self` (OAS 3.2). */
  readonly bySelf: ReadonlyMap<string, Document>;
  /** The loaded document that a reference's URI part names, if any. */
  documentFor(from: Document, uriPart: string): Document | undefined;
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

/** Every `$ref` string anywhere in a tree (generic scan, no type knowledge), and security schemes named by URI (OAS 3.2). */
function collectRefs(root: Node): string[] {
  const refs: string[] = [];
  const stack: Node[] = [root];
  while (stack.length > 0) {
    const node = stack.pop() as Node;
    if (node.kind === "object") {
      for (const e of node.entries) {
        if (e.key === "$ref" && e.value.kind === "scalar" && typeof e.value.value === "string") refs.push(e.value.value);
        else stack.push(e.value);
        if (e.key === "security" && e.value.kind === "array") {
          for (const r of e.value.items) if (r.kind === "object") refs.push(...r.entries.map((x) => x.key).filter((k) => k.includes("/")));
        }
      }
    } else if (node.kind === "array") {
      for (const item of node.items) stack.push(item);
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

  while (queue.length > 0) {
    const uri = queue.shift() as string;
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
    documents.set(uri, parsed.doc);
    const $self = get(parsed.doc.root, "$self");
    const self = isString($self) ? refDocumentUri(uri, $self.value) : undefined;
    if (self !== undefined) {
      selfOf.set(parsed.doc, self);
      if (!bySelf.has(self)) bySelf.set(self, parsed.doc);
    }
    for (const ref of collectRefs(parsed.doc.root)) {
      const { uriPart } = splitRef(ref);
      if (uriPart === "") continue;
      const target = refDocumentUri(uri, uriPart);
      if (target === undefined || isRemote(target, entryUri) || queued.has(target)) continue;
      queued.add(target);
      queue.push(target);
    }
  }

  const documentFor = (from: Document, uriPart: string): Document | undefined => {
    if (uriPart === "") return from;
    // A document's own URI first ($self is the base of its references), then where the file is.
    const named = bySelf.size === 0 ? undefined : bySelf.get(refDocumentUri(selfOf.get(from) ?? from.uri, uriPart) ?? "");
    if (named !== undefined) return named;
    const docUri = refDocumentUri(from.uri, uriPart);
    return docUri === undefined || isRemote(docUri, entryUri) ? undefined : documents.get(docUri);
  };
  const entry = documents.get(entryUri);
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
      if (pointer === undefined) return undefined;
      const node = at(doc.root, pointer);
      return node === undefined ? undefined : { doc, node, pointer };
    },
  };
}
