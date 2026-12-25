/** `tools.maxCharacters` of an API as a rule, so that `check` fails where `apiward tools` would. It runs for each API that sets the limit. */
import type { FormatPack } from "./format.ts";
import { isObject } from "./model.ts";
import type { Rule, RuleMeta } from "./rules.ts";
import { charactersText } from "./tools.ts";

export const TOOLS_LIMIT: RuleMeta = {
  id: "apiward/tools-limit",
  category: "governance",
  severity: "error",
  why: "An AI agent reads the names, texts and schemas of its tools with each request. An API that grows past its limit makes each of them slower and more expensive, and leaves less room for the task.",
  howToFix: "Shorten the texts and schemas of the largest operations; apiward tools lists them. If the API may be this large, raise tools.maxCharacters in .apiward.yaml.",
  docs: "https://github.com/rahuljhs/apiward/blob/main/docs/agents.md#a-limit-for-ci",
};

const LARGEST = 3;

export function toolsLimit(max: number, measure: NonNullable<FormatPack["tools"]>): Rule {
  return {
    meta: TOOLS_LIMIT,
    create: (ctx) => ({
      visit: {},
      end: () => {
        const { entry } = ctx.graph;
        const size = measure(ctx.graph, ctx.api.version);
        if (entry === undefined || (size !== undefined && size.characters <= max)) return;
        const largest = size?.tools.slice(0, LARGEST).map((t) => `${t.operation} (${t.characters.toLocaleString("en-US")})`);
        // The size changes with each edit, and it stays the same problem
        const detail = size === undefined ? "; it is too large to measure" : `: it has ${size.characters.toLocaleString("en-US")}. The largest: ${largest?.join(", ")}`;
        // The place doesn't depend on which key is the first, as a baseline knows it
        ctx.reportAt(entry, [], (isObject(entry.root) ? entry.root.entries[0]?.value : undefined) ?? entry.root, `As tools for an AI agent, the API is larger than its limit of ${charactersText(max)}`, undefined, undefined, detail);
      },
    }),
  };
}
