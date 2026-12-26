/** `apiward cases`: requests at the limits of a contract, one per line. It sends nothing. */
import { visible, type ApiCases, type ApiSpec, type FormatPack, type Host } from "@apiward/engine";
import { pickPack } from "./diff.ts";

export interface MadeCases {
  /** JSON Lines. With the answer added as `response`, `apiward verify` reads them. */
  readonly lines: string;
  readonly counts: Readonly<Record<"accepted" | "refused" | "undefined", number>>;
  readonly skipped: readonly { readonly name: string; readonly reason: string }[];
  /** APIs that couldn't be read, or have no cases. */
  readonly notes: readonly { readonly api: string; readonly note: string; readonly failed: boolean }[];
  /** Names of operations that were asked for and aren't there. */
  readonly unknown: readonly string[];
  /** The names that there are, to suggest one. */
  readonly known: readonly string[];
}

type Operation = ApiCases["operations"][number];
const SHOWN = 10;
const nameOf = (o: Operation) => o.id ?? `${o.method} ${o.path}`;

export async function makeCases(apis: readonly Pick<ApiSpec, "id" | "entry" | "format">[], packs: readonly FormatPack[], host: Host, options: { readonly seed: number; readonly operations?: readonly string[] | undefined }): Promise<MadeCases> {
  const lines: string[] = [];
  const counts = { accepted: 0, refused: 0, undefined: 0 };
  const skipped: { name: string; reason: string }[] = [];
  const notes: { api: string; note: string; failed: boolean }[] = [];
  const known = new Set<string>();
  const wanted = options.operations === undefined ? undefined : new Set(options.operations);
  const found = new Set<string>();
  for (const { id: api, entry, format } of apis) {
    const none = (note: string, failed: boolean) => void notes.push({ api, note, failed });
    if (entry === undefined) {
      none("there are only cases for OpenAPI descriptions", false);
      continue;
    }
    try {
      await host.readText(entry);
    } catch (err) {
      none((err as Error).message, true);
      continue;
    }
    const pack = await pickPack(packs, host, format, entry);
    if (pack !== undefined && pack.cases === undefined) {
      none("there are only cases for OpenAPI descriptions", false);
      continue;
    }
    const graph = await pack?.assemble(entry, host);
    const version = graph && pack?.version(graph);
    if (pack?.cases === undefined || graph === undefined || version === undefined || !pack.supports(version)) {
      none("not an OpenAPI description that Apiward can read; apiward check says more", true);
      continue;
    }
    const { operations, problems } = pack.cases(graph, version, options.seed);
    if (operations.length === 0) none("it has no operations", false);
    for (const { message } of problems.slice(0, SHOWN)) none(message, false);
    if (problems.length > SHOWN) none(`${problems.length - SHOWN} more such problems; apiward check shows them`, false);
    for (const o of operations) {
      const names = [...(o.id !== undefined ? [o.id] : []), `${o.method} ${o.path}`];
      for (const n of names) known.add(n);
      const hits = names.filter((n) => wanted?.has(n));
      if (wanted !== undefined && hits.length === 0) continue;
      for (const n of hits) found.add(n);
      const made = o.make();
      for (const { name, about, expect, statuses, needs, request } of made.cases) {
        counts[expect]++;
        const { path, query, headers, body } = request;
        lines.push(JSON.stringify({
          case: `${nameOf(o)}/${name}`, api, operation: nameOf(o), about, expect, statuses, ...(needs !== undefined ? { needs } : {}),
          request: { method: o.method, url: `${o.base}${path}${query === "" ? "" : `?${query}`}`, headers, ...(body !== "" ? { body } : {}) },
        }));
      }
      for (const { name, reason } of made.skipped) skipped.push({ name: `${nameOf(o)}/${name}`, reason });
    }
  }
  return { lines: lines.map((l) => `${l}\n`).join(""), counts, skipped, notes, unknown: [...(wanted ?? [])].filter((n) => !found.has(n)), known: [...known] };
}

/** For people, beside the cases. */
export function casesReport({ counts, skipped, notes }: MadeCases, all: boolean): string {
  const n = counts.accepted + counts.refused + counts.undefined;
  const lines = notes.map(({ api, note, failed }) => `${failed ? "✖ " : ""}${api}: ${note}`);
  if (n > 0) lines.push(`${n} case${n === 1 ? "" : "s"}: ${counts.accepted} valid, ${counts.refused} that break the contract, ${counts.undefined} that it doesn't define`);
  if (skipped.length > 0) {
    lines.push(`${skipped.length} left out:`, ...(all ? skipped : skipped.slice(0, SHOWN)).map(({ name, reason }) => `  ${name}: ${reason}`));
    if (!all && skipped.length > SHOWN) lines.push(`  and ${skipped.length - SHOWN} more (--all to list)`);
  }
  return lines.map((l) => `${visible(l)}\n`).join("");
}
