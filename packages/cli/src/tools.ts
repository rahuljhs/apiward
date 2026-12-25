/** `apiward tools`: how large APIs are as tools of an AI agent. */
import { charactersText, operationsText, toolsChangeText, type ApiSpec, type ApiTools, type FormatPack, type Host } from "@apiward/engine";
import { isRecord, parseJsonFile } from "./compare.ts";
import { pickPack } from "./diff.ts";

export interface MeasuredApi extends Partial<ApiTools> {
  readonly api: string;
  /** Why there is no size. */
  readonly note?: string;
  /** Set when the API couldn't be read. */
  readonly failed?: true;
  /** The largest size that is allowed. */
  readonly maxCharacters?: number;
  readonly overLimit?: true;
  /** Undefined without `--compare`. */
  readonly compared?: Compared;
}

export interface Compared {
  /** Why there is nothing to compare. */
  readonly note?: string;
  readonly before?: { readonly operations: number; readonly characters: number };
  /** The largest changes first. Without `before` an operation is new, and without `after` it is gone. */
  readonly changed?: readonly { readonly name: string; readonly operation: string; readonly before?: number; readonly after?: number }[];
}

const TOO_LARGE = "too large to measure";

export async function measureTools(apis: readonly Pick<ApiSpec, "id" | "entry" | "format">[], packs: readonly FormatPack[], host: Host): Promise<MeasuredApi[]> {
  const out: MeasuredApi[] = [];
  for (const { id: api, entry, format } of apis) {
    if (entry === undefined) {
      out.push({ api, note: "only OpenAPI descriptions can be measured" });
      continue;
    }
    try {
      await host.readText(entry);
    } catch (err) {
      out.push({ api, note: (err as Error).message, failed: true });
      continue;
    }
    const pack = await pickPack(packs, host, format, entry);
    if (pack !== undefined && pack.tools === undefined) {
      out.push({ api, note: "only OpenAPI descriptions can be measured" });
      continue;
    }
    const graph = await pack?.assemble(entry, host);
    const version = graph && pack?.version(graph);
    if (pack === undefined || graph === undefined || version === undefined || !pack.supports(version)) {
      out.push({ api, note: "not an OpenAPI description that Apiward can read; apiward check says more", failed: true });
      continue;
    }
    const size = pack.tools?.(graph, version);
    out.push(size === undefined ? { api, note: TOO_LARGE } : { api, ...size });
  }
  return out;
}

/** One that is too large to measure is larger than any limit. */
export function withLimit(api: MeasuredApi, max: number | undefined): MeasuredApi {
  if (max === undefined || (api.characters === undefined && api.note !== TOO_LARGE)) return api;
  return { ...api, maxCharacters: max, ...(api.characters === undefined || api.characters > max ? { overLimit: true } : {}) };
}

/** An earlier `apiward tools --format json`; undefined if the file is something else. */
export function parseSizes(file: Uint8Array): ReadonlyMap<string, MeasuredApi> | undefined {
  const raw = parseJsonFile(file);
  if (!isRecord(raw) || raw["version"] !== 1 || !Array.isArray(raw["apis"])) return undefined;
  const isSize = (t: unknown) => isRecord(t) && typeof t["name"] === "string" && typeof t["operation"] === "string" && typeof t["characters"] === "number";
  const isApi = (a: unknown) => isRecord(a) && typeof a["api"] === "string" && (typeof a["note"] === "string" || (typeof a["characters"] === "number" && Array.isArray(a["tools"]) && a["tools"].every(isSize)));
  return raw["apis"].every(isApi) ? new Map((raw["apis"] as MeasuredApi[]).map((a) => [a.api, a])) : undefined;
}

export function withEarlier(api: MeasuredApi, earlier: MeasuredApi | undefined): MeasuredApi {
  if (api.tools === undefined) return api;
  if (earlier?.characters === undefined || earlier.tools === undefined) return { ...api, compared: { note: earlier === undefined ? "it isn't in the earlier result" : "the earlier result has no size for it" } };
  const old = new Map(earlier.tools.map((t) => [t.operation, t]));
  const changed: { name: string; operation: string; before?: number; after?: number }[] = [];
  for (const { name, operation, characters: after } of api.tools) {
    const before = old.get(operation)?.characters;
    old.delete(operation);
    if (before !== after) changed.push({ name, operation, ...(before !== undefined ? { before } : {}), after });
  }
  for (const { name, operation, characters: before } of old.values()) changed.push({ name, operation, before });
  const by = (c: (typeof changed)[number]) => Math.abs((c.after ?? 0) - (c.before ?? 0));
  return { ...api, compared: { before: { operations: earlier.tools.length, characters: earlier.characters }, changed: changed.sort((a, b) => by(b) - by(a)) } };
}

const SHOWN = 10;

const number = (n: number) => n.toLocaleString("en-US");

export function toolsReport(apis: readonly MeasuredApi[], all: boolean): string {
  const lines: string[] = [];
  /** Numbers to the right. */
  const table = (rows: readonly (readonly [string, string, { readonly name: string; readonly operation: string }])[]) => {
    const [first, second] = [0, 1].map((k) => rows.reduce((n, r) => Math.max(n, (r[k] as string).length), 0)) as [number, number];
    for (const [a, b, t] of rows) lines.push(`  ${a.padStart(first)}  ${b.padStart(second)}  ${t.operation}${t.name === t.operation ? "" : `  ${t.name}`}`);
  };
  const more = (n: number) => void (n > 0 && lines.push(`  and ${number(n)} more (--all to list)`));
  for (const { api, characters, tools, missing, note, failed, maxCharacters, overLimit, compared } of apis) {
    const limit = overLimit === true && maxCharacters !== undefined ? [`  ✖ larger than the limit of ${charactersText(maxCharacters)}${characters === undefined ? "" : `, by ${number(characters - maxCharacters)}`}`] : [];
    if (characters === undefined || tools === undefined) {
      lines.push(`${failed ? "✖ " : ""}${api}: ${note ?? ""}`, ...limit, "");
      continue;
    }
    const change = compared?.before && toolsChangeText({ before: compared.before, after: { operations: tools.length, characters } });
    lines.push(`${api}: ${change ?? `${operationsText(tools.length)}, ${charactersText(characters)}`}`, ...limit);
    if (missing !== undefined) lines.push(`  ⚠ ${missing} reference${missing === 1 ? " leads" : "s lead"} nowhere, so the size is too small`);
    if (compared?.note !== undefined) lines.push(`  ⚠ not compared: ${compared.note}`);
    if (compared?.changed !== undefined) {
      const { changed } = compared;
      if (changed.length === 0) lines.push("  the same as in the earlier result");
      const shown = all ? changed : changed.slice(0, SHOWN);
      table(shown.map((c) => [`${(c.after ?? 0) < (c.before ?? 0) ? "-" : "+"}${number(Math.abs((c.after ?? 0) - (c.before ?? 0)))}`, c.before === undefined ? "new" : c.after === undefined ? "gone" : `${number(c.before)} → ${number(c.after)}`, c]));
      more(changed.length - shown.length);
    }
    // What to make smaller
    if (compared?.changed === undefined || overLimit === true) {
      if (compared?.changed !== undefined) lines.push("", "  The largest:");
      const shown = all ? tools : tools.slice(0, SHOWN);
      table(shown.map((t) => [number(t.characters), `${Math.round((t.characters / characters) * 100)}%`, t]));
      more(tools.length - shown.length);
    }
    lines.push("");
  }
  if (apis.some((a) => a.tools !== undefined)) lines.push("This is the JSON of each operation's name, texts and input schema. If all of them are tools,", "an agent reads it with each request. How many tokens that is depends on the model.");
  return `${lines.join("\n").trimEnd()}\n`;
}
