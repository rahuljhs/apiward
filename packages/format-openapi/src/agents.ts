/** `apiward:agents`: rules for APIs whose operations become the tools of AI agents. */
import { get, isObject, isString, type Node, type Rule } from "@apiward/engine";
import { follow, type Place } from "./kong/api.ts";
import { operationsOf, type Family } from "./types.ts";

const DOCS = "https://github.com/rahuljhs/apiward/blob/main/docs/agents.md";
const LONGEST = 64;

const operationIdIsToolName = (family: Family): Rule => ({
  meta: {
    id: "agents/operation-id-is-tool-name",
    category: "naming",
    severity: "error",
    formats: ["openapi"],
    why: "Tools for AI agents take the operationId as the name of the tool. Most allow 1 to 64 letters, digits, '_' and '-', and refuse a tool with another name, or all tools of the API.",
    howToFix: "Use only letters, digits, '_' and '-', at most 64 of them, such as `addThing`. If generated clients already use the old name, their method is renamed too.",
    docs: `${DOCS}#agentsoperation-id-is-tool-name`,
  },
  // Only what `paths` leads to: webhooks and callbacks are calls that the API makes, and can share a path item with it
  create: (ctx) => ({
    visit: {},
    end: () => {
      const doc = ctx.graph.entry;
      if (doc === undefined) return;
      const paths = follow(ctx, { doc, pointer: ["paths"], node: get(doc.root, "paths") ?? doc.root });
      if (!isObject(paths.node) || paths.node === doc.root) return;
      // Each once: thousands of paths can lead to one path item with thousands of operations
      const seen = new Set<Node>();
      const isNew = ({ node }: Place) => !seen.has(node) && seen.add(node) !== undefined;
      const items = paths.node.entries.filter((e) => e.key.startsWith("/")).map((e) => follow(ctx, { doc: paths.doc, pointer: [...paths.pointer, e.key], node: e.value })).filter(isNew);
      for (const item of items) for (const o of operationsOf(item.node, family)) {
        const { doc: file, pointer, node } = follow(ctx, { doc: item.doc, pointer: [...item.pointer, ...o.path], node: o.node });
        if (!isNew({ doc: file, pointer, node })) continue;
        const id = get(node, "operationId");
        if (!isString(id) || id.value === "") continue; // there is another rule for that
        const problem = id.value.length > LONGEST ? `it has ${id.value.length} characters, and ${LONGEST} is a common limit` : /^[A-Za-z0-9_-]+$/.test(id.value) ? undefined : "it has other characters than letters, digits, '_' and '-'";
        if (problem !== undefined) ctx.reportAt(file, [...pointer, "operationId"], id, `operationId "${id.value}" can't be the name of a tool: ${problem}`);
      }
    },
  }),
});

const RULES: Record<Family, readonly Rule[]> = { "2.0": [operationIdIsToolName("2.0")], "3.0": [operationIdIsToolName("3.0")], "3.1": [operationIdIsToolName("3.1")], "3.2": [operationIdIsToolName("3.2")] };

export const agentRules = (family: Family): readonly Rule[] => RULES[family];
