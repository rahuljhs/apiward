import {
  at,
  decodePointer,
  HostError,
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

/** Every `$ref` string anywhere in a tree (generic scan, no type knowledge). */
function collectRefs(root: Node): string[] {
  const refs: string[] = [];
  const stack: Node[] = [root];
  while (stack.length > 0) {
    const node = stack.pop() as Node;
    if (node.kind === "object") {
      for (const e of node.entries) {
        if (e.key === "$ref" && e.value.kind === "scalar" && typeof e.value.value === "string") refs.push(e.value.value);
        else stack.push(e.value);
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
    for (const ref of collectRefs(parsed.doc.root)) {
      const { uriPart } = splitRef(ref);
      if (uriPart === "") continue;
      const target = refDocumentUri(uri, uriPart);
      if (target === undefined || isRemote(target, entryUri) || queued.has(target)) continue;
      queued.add(target);
      queue.push(target);
    }
  }

  const entry = documents.get(entryUri);
  return {
    ...(entry && { entry }),
    documents,
    diagnostics,
    missing,
    failed,
    resolve(from: Document, ref: string): Target | undefined {
      const { uriPart, fragment } = splitRef(ref);
      const docUri = refDocumentUri(from.uri, uriPart);
      if (docUri === undefined || isRemote(docUri, entryUri)) return undefined;
      const doc = documents.get(docUri);
      if (doc === undefined) return undefined;
      const pointer = fragmentToPointer(fragment);
      if (pointer === undefined) return undefined;
      const node = at(doc.root, pointer);
      return node === undefined ? undefined : { doc, node, pointer };
    },
  };
}
