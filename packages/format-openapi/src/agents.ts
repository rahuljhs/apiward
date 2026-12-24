/** `apiward:agents`: rules for APIs whose operations become the tools of AI agents. */
import { get, isString, type Rule } from "@apiward/engine";
import { operations } from "./kong/api.ts";

const DOCS = "https://github.com/rahuljhs/apiward/blob/main/docs/agents.md";
const LONGEST = 64;

const operationIdIsToolName: Rule = {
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
      const found = new Map(operations(ctx, { doc, pointer: [], node: doc.root }).map((o) => [o.node, o]));
      for (const o of found.values()) {
        const id = get(o.node, "operationId");
        if (!isString(id) || id.value === "") continue; // there is another rule for that
        const problem = id.value.length > LONGEST ? `it has ${id.value.length} characters, and ${LONGEST} is a common limit` : /^[A-Za-z0-9_-]+$/.test(id.value) ? undefined : "it has other characters than letters, digits, '_' and '-'";
        if (problem !== undefined) ctx.reportAt(o.doc, [...o.pointer, "operationId"], id, `operationId "${id.value}" can't be the name of a tool: ${problem}`);
      }
    },
  }),
};

export const agentRules: readonly Rule[] = [operationIdIsToolName];
