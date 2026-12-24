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
/** The answers with these statuses, which are under `components`. */
export const problems = (...statuses: string[]): Json => Object.fromEntries(statuses.map((s) => [s, { $ref: `#/components/responses/Problem${s}` }]));
export const problemResponses = (descriptions: Readonly<Record<string, string>>): Json =>
  Object.fromEntries(Object.entries(descriptions).map(([status, description]) => [`Problem${status}`, { description, content: { "application/problem+json": { schema: ref("Problem") } } }]));

/** The health check, which is the same for all our services. */
export const HEALTH = { get: { operationId: "getHealth", tags: ["Service"], summary: "Ask whether it works", description: "For load balancers and containers. It needs no token.", security: [], responses: { "200": { description: "It works", content: body("Health") }, ...problems("403") } } };
