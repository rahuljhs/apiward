// A Tier 3 rule: plain default export, `import type` only.
interface Ctx {
  report(r: { message: string; at?: (string | number)[] }): void;
  pointer(...segs: (string | number)[]): (string | number)[];
  options: { property?: string };
}
export default {
  id: "acme/id-readonly",
  category: "design",
  severity: "warn",
  why: "Clients must not send server-assigned IDs.",
  given: { type: "Schema" },
  check(schema: { properties?: Record<string, { readOnly?: boolean }> }, ctx: Ctx) {
    const name = ctx.options.property ?? "id";
    const prop = schema?.properties?.[name];
    if (prop && !prop.readOnly) ctx.report({ message: `\`${name}\` must be readOnly`, at: ctx.pointer("properties", name) });
  },
};
