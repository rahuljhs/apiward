import { toolsChangeText } from "../tools.ts";
import { observedText } from "./observed.ts";
import { describeUses, type Change, type DiffResult } from "./run.ts";
import type { ChangeClass } from "./types.ts";

export interface ChangelogOptions {
  /** Heading for the changelog, e.g. "orders-v2: main → this branch". */
  readonly title?: string;
  /** Include safe changes (default true). */
  readonly includeSafe?: boolean;
}

const SECTIONS: readonly { readonly cls: ChangeClass; readonly heading: string }[] = [
  { cls: "breaking", heading: "Breaking changes" },
  { cls: "risky", heading: "Changes that may affect clients" },
  { cls: "safe", heading: "Safe changes" },
];

/** Human-readable Markdown changelog (FR-BC-5), grouped by class, then by operation. */
export function renderChangelog(result: DiffResult, options: ChangelogOptions = {}): string {
  const out: string[] = [];
  if (options.title !== undefined) out.push(`# ${options.title}`, "");
  if (result.toolErrors.length > 0) {
    for (const e of result.toolErrors) out.push(`- ⚠ ${escape(e)}`);
    return `${out.join("\n")}\n`;
  }
  const s = result.summary;
  const tools = result.tools && toolsChangeText(result.tools);
  const size = tools === undefined ? [] : ["", `As tools for an AI agent: ${tools}`];
  if (result.changes.length === 0) {
    out.push("No changes to the API contract.", ...size);
    return `${out.join("\n")}\n`;
  }
  const parts = [`${s.breaking} breaking`, `${s.risky} risky`, `${s.safe} safe`];
  if (s.acknowledged > 0) parts.push(`${s.acknowledged} acknowledged`);
  out.push(parts.join(" · "), ...size);
  if (result.lineage === "successor" && s.breaking > 0) {
    out.push("", "_This is a new API version (`supersedes`): breaking changes are reported but allowed._");
  }

  for (const { cls, heading } of SECTIONS) {
    if (cls === "safe" && options.includeSafe === false) continue;
    const changes = result.changes.filter((c) => c.class === cls);
    if (changes.length === 0) continue;
    out.push("", `## ${heading} (${changes.length})`);
    for (const [group, items] of groupBy(changes)) {
      out.push("");
      if (group !== "") out.push(`### \`${group}\``, "");
      for (const c of items) out.push(`- ${line(c)}`);
    }
  }
  return `${out.join("\n")}\n`;
}

function line(c: Change): string {
  let text = escape(c.message);
  if (c.usedBy) text += ` (${escape(describeUses(c.usedBy, 10))})`;
  if (c.acknowledged) text += ` _(acknowledged: ${escape(c.acknowledged.reason)})_`;
  if (c.observed) text += ` — recorded: ${escape(observedText([c.observed]) as string)}`;
  return text;
}

function groupBy(changes: readonly Change[]): Map<string, Change[]> {
  const groups = new Map<string, Change[]>();
  for (const c of changes) {
    const key = c.group ?? "";
    let list = groups.get(key);
    if (list === undefined) groups.set(key, (list = []));
    list.push(c);
  }
  return groups;
}

/** Keep messages from turning into Markdown structure. */
function escape(text: string): string {
  return text.replace(/[\\<>*_[\]]/g, (ch) => `\\${ch}`).replace(/\n/g, " ");
}
