import { at, getEntry, positionAt, type ApiGraph, type Document, type Host, type SemanticTypeTree } from "@apiward/engine";
import { openapiPack } from "../pack.ts";
import { familyOf, typesFor, type Family } from "../types.ts";
import { Conversion, type Conversions, type UpgradedFile, type UpgradeNote } from "./convert.ts";
import { planSwagger, SWAGGER_TREE, TO_3_0 } from "./v30.ts";
import { planMoves, TO_3_1 } from "./v31.ts";
import { TO_3_2 } from "./v32.ts";

export type { UpgradedFile } from "./convert.ts";

interface Step {
  readonly from: Family;
  readonly to: Family;
  readonly conversions: Conversions;
  readonly prepare?: (c: Conversion) => void;
  readonly tree?: SemanticTypeTree;
}

const STEPS: readonly Step[] = [
  { from: "2.0", to: "3.0", conversions: TO_3_0, prepare: planSwagger, tree: SWAGGER_TREE },
  { from: "3.0", to: "3.1", conversions: TO_3_1, prepare: planMoves },
  { from: "3.1", to: "3.2", conversions: TO_3_2 },
];

/** The versions that an API can be upgraded to, the next one first. */
export function upgradesFrom(version: string): readonly string[] {
  const at = STEPS.findIndex((s) => s.from === familyOf(version));
  return at === -1 ? [] : STEPS.slice(at).map((s) => s.to);
}

/** Something to look at after an upgrade. */
export interface UpgradeRemark {
  readonly text: string;
  /** Lines of the files as they are after it. */
  readonly places: readonly { readonly uri: string; readonly line: number }[];
}

export interface Upgrade {
  /** The files that change. */
  readonly files: readonly UpgradedFile[];
  readonly remarks: readonly UpgradeRemark[];
  /** The API as it was, and as it is now. */
  readonly before: ApiGraph;
  readonly after: ApiGraph;
}

/**
 * Write an OpenAPI description in a later version, with its comments and formatting.
 * `to` is one of `upgradesFrom`. Nothing is written to disk.
 */
export async function upgradeOpenApi(entryUri: string, disk: Host, to: string): Promise<Upgrade> {
  const files = new Map<string, UpgradedFile>();
  const host: Host = { readText: async (uri) => files.get(uri)?.after ?? disk.readText(uri) };
  let notes: UpgradeNote[] = [];
  const before = await openapiPack.assemble(entryUri, host);
  let graph = before;
  for (;;) {
    const version = openapiPack.version(graph);
    if (version === undefined || familyOf(version) === to) break;
    const step = STEPS.find((s) => s.from === familyOf(version));
    if (step === undefined) throw new Error(`can't upgrade from OpenAPI ${version} to ${to}`);
    const c = new Conversion(graph, step.tree ?? typesFor(step.from), step.from, step.conversions);
    step.prepare?.(c);
    for (const f of c.files()) {
      const first = files.get(f.uri);
      files.set(f.uri, { ...f, before: first?.before ?? f.before, kept: f.kept && first?.kept !== false });
    }
    const { documents } = graph;
    notes = [...notes.map((n) => ({ ...n, pointer: c.relocate(documents.get(n.uri) as Document, n.pointer) })), ...c.notes];
    graph = await openapiPack.assemble(entryUri, host);
  }

  const remarks = new Map<string, Map<string, { uri: string; line: number }>>();
  for (const { text, uri, pointer } of notes) {
    const doc = graph.documents.get(uri);
    if (doc === undefined) continue;
    let places = remarks.get(text);
    if (places === undefined) remarks.set(text, (places = new Map()));
    const key = getEntry(at(doc.root, pointer.slice(0, -1)), String(pointer.at(-1)))?.keyRange.start;
    const { line } = positionAt(doc, key ?? at(doc.root, pointer)?.range.start ?? 0);
    places.set(`${uri}:${line}`, { uri, line });
  }
  return { files: [...files.values()], remarks: [...remarks].map(([text, places]) => ({ text, places: [...places.values()].sort((a, b) => (a.uri < b.uri ? -1 : a.uri > b.uri ? 1 : a.line - b.line)) })), before, after: graph };
}
