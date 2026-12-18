import { HostError, type ApiGraph, type Diagnostic, type Document, type Host } from "@apiward/engine";
import { parseGraphql } from "./syntax/parser.ts";

/**
 * A GraphQL API is a set of SDL files merged by type name (`extend type`
 * may live in another file). There are no references to follow, so
 * `resolve` never finds anything and every file is a walk root.
 */
export async function assembleFiles(uris: readonly string[], host: Host): Promise<ApiGraph> {
  const documents = new Map<string, Document>();
  const roots: Document[] = [];
  const diagnostics: Diagnostic[] = [];
  for (const uri of uris) {
    if (documents.has(uri)) continue;
    let text: string;
    try {
      text = await host.readText(uri);
    } catch (err) {
      const message = err instanceof HostError && err.code === "not-found" ? "File not found" : `Could not read file: ${String(err)}`;
      diagnostics.push({ ruleId: "graphql/file-unreadable", uri, message });
      continue;
    }
    const parsed = parseGraphql(text, uri);
    diagnostics.push(...parsed.diagnostics);
    if (parsed.doc === undefined) continue;
    documents.set(uri, parsed.doc);
    roots.push(parsed.doc);
  }
  const entry = roots[0];
  return {
    ...(entry && { entry }),
    documents,
    roots,
    diagnostics,
    resolve: () => undefined,
  };
}
