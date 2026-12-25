/** What the descriptions of Apiward's own services have in common. */
export type Json = Record<string, unknown>;

export const ref = (name: string): Json => ({ $ref: `#/components/schemas/${name}` });
export const object = (properties: Json, optional: readonly string[] = [], description?: string): Json => ({
  type: "object",
  ...(description !== undefined ? { description } : {}),
  required: Object.keys(properties).filter((k) => !optional.includes(k)),
  properties,
});
export const string = (description: string, extra: Json = {}): Json => ({ type: "string", description, ...extra });
export const integer = (description: string): Json => ({ type: "integer", minimum: 0, description });
export const boolean = (description: string): Json => ({ type: "boolean", description });
export const list = (items: Json, description: string): Json => ({ type: "array", description, items });

export const PROBLEM = object({ title: string("The kind of problem"), status: integer("The HTTP status"), detail: string("What is wrong and what to do") }, [], "Problem details (RFC 9457)");
export const body = (name: string): Json => ({ "application/json": { schema: ref(name) } });
/** The same with a `code` for each reason, for programs. */
export const problemWith = (codes: Readonly<Record<string, string>>): Json => {
  const { title, status, detail } = PROBLEM["properties"] as Json;
  const code = string(`The reason, for programs. Later versions can have more:\n${Object.entries(codes).map(([name, means]) => `- \`${name}\`: ${means}`).join("\n")}`, { enum: Object.keys(codes) });
  return object({ title, status, code, detail }, [], "Problem details (RFC 9457)");
};
/** The answers with these statuses, which are under `components`. */
export const problems = (...statuses: string[]): Json => Object.fromEntries(statuses.map((s) => [s, { $ref: `#/components/responses/Problem${s}` }]));
export const problemResponses = (descriptions: Readonly<Record<string, string>>): Json =>
  Object.fromEntries(Object.entries(descriptions).map(([status, description]) => [`Problem${status}`, { description, ...(status === "503" ? { headers: { "Retry-After": { required: true, description: "Seconds to wait before the next try", schema: { type: "integer", minimum: 0 } } } } : {}), content: { "application/problem+json": { schema: ref("Problem") } } }]));

/** Each with its example, so that people see real data. */
export const withExamples = (schemas: Json, examples: Readonly<Record<string, Json>>): Json => Object.fromEntries(Object.entries(schemas).map(([name, schema]) => [name, Object.hasOwn(examples, name) ? { ...(schema as Json), examples: [examples[name]] } : schema]));

/** The health check, which is the same for all our services. */
export const HEALTH = { get: { operationId: "getHealth", tags: ["Service"], summary: "Ask whether it works", description: "For load balancers and containers. It needs no token.", security: [], responses: { "200": { description: "It works", content: body("Health") }, ...problems("403") } } };
