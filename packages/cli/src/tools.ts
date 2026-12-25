/** `apiward tools`: how large APIs are as tools of an AI agent. */
import { charactersText, operationsText, type ApiSpec, type ApiTools, type FormatPack, type Host } from "@apiward/engine";
import { pickPack } from "./diff.ts";

export interface MeasuredApi extends Partial<ApiTools> {
  readonly api: string;
  /** Why there is no size. */
  readonly note?: string;
  /** Set when the API couldn't be read. */
  readonly failed?: true;
}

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
    out.push(size === undefined ? { api, note: "too large to measure" } : { api, ...size });
  }
  return out;
}

const SHOWN = 10;

export function toolsReport(apis: readonly MeasuredApi[], all: boolean): string {
  const lines: string[] = [];
  for (const { api, characters, tools, missing, note, failed } of apis) {
    if (characters === undefined || tools === undefined) {
      lines.push(`${failed ? "✖ " : ""}${api}: ${note ?? ""}`, "");
      continue;
    }
    lines.push(`${api}: ${operationsText(tools.length)}, ${charactersText(characters)}`);
    if (missing !== undefined) lines.push(`  ⚠ ${missing} reference${missing === 1 ? " leads" : "s lead"} nowhere, so the size is too small`);
    const shown = all ? tools : tools.slice(0, SHOWN);
    const numbers = shown.map((t) => t.characters.toLocaleString("en-US"));
    const width = Math.max(0, ...numbers.map((n) => n.length));
    shown.forEach((t, i) => {
      const share = `${Math.round((t.characters / characters) * 100)}%`;
      lines.push(`  ${(numbers[i] ?? "").padStart(width)}  ${share.padStart(4)}  ${t.operation}${t.name === t.operation ? "" : `  ${t.name}`}`);
    });
    if (tools.length > shown.length) lines.push(`  and ${tools.length - shown.length} more (--all to list)`);
    lines.push("");
  }
  if (apis.some((a) => a.tools !== undefined)) lines.push("This is the JSON of each operation's name, texts and input schema. If all of them are tools,", "an agent reads it with each request. How many tokens that is depends on the model.");
  return `${lines.join("\n").trimEnd()}\n`;
}
