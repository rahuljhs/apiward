/** The service of `apiward mock --uploads` in OpenAPI 3.1. Tests check it with Apiward, and every answer they get against it. */
import { MOCK_CODES } from "@apiward/mock";
import { body, HEALTH, integer, list, object, problemResponses, problemWith, problems, ref, string, withExamples, type Json } from "../description.ts";

/** What the service has, apart from the mocks themselves. A route without a description doesn't compile. */
export const ROUTES = {
  "/health": ["GET"],
  "/openapi.json": ["GET"],
  "/mocks": ["GET"],
  "/mocks/{name}": ["GET", "PUT", "DELETE"],
} as const;
export type Route = keyof typeof ROUTES;
/** Each one is a program that runs. */
export const MOST_MOCKS = 500;
type Paths = { readonly [R in Route]: { readonly [M in Lowercase<(typeof ROUTES)[R][number]>]: Json } };

const PROBLEMS = {
  "400": "The name can't be used, or nothing was sent",
  "401": "The token is missing or wrong",
  "403": "Without a token, the service only answers to localhost",
  "404": "There is no such mock",
  "408": "The request didn't arrive in time",
  "413": "The request is too large",
  "415": "The request is compressed, which the service doesn't read",
  "422": "The text is not an OpenAPI description that can be used. A mock that was there stays as it was",
  "503": "There are too many requests; try again soon",
  "507": "The service has as many mocks as it can have",
} as const;

const EXAMPLES: Readonly<Record<string, Json>> = {
  Mock: { name: "orders", urls: ["https://mocks.example.com/m/orders/v1"], operations: 12, problems: [], updated: "2026-12-25T19:14:56.551Z", expires: "2027-01-24T19:14:56.551Z" },
  Health: { status: "ok", version: "0.53.0" },
  Problem: { title: "Not found", status: 404, code: "NOT_FOUND", detail: "there is no mock orders" },
};
const EXAMPLE = "openapi: 3.1.0\ninfo: { title: Orders, version: 1.0.0 }\npaths: {}\n";

export function describeUploads(version: string, needsToken: boolean): Json {
  const open: Json = needsToken ? {} : { security: [] };
  const name = { name: "name", in: "path", required: true, description: "Name of the mock", schema: ref("MockName"), example: "orders" };
  const paths: Paths = {
    "/mocks": {
      get: { ...open, operationId: "listMocks", tags: ["Mocks"], summary: "List the mocks", description: "All mocks, by name.", responses: { "200": { description: "The mocks", content: { "application/json": { schema: { ...list(ref("Mock"), "The mocks, by name"), maxItems: MOST_MOCKS } } } }, ...problems("401", "403") } },
    },
    "/mocks/{name}": {
      get: { ...open, operationId: "getMock", tags: ["Mocks"], summary: "Get one mock", description: "Where the mock is, and until when. Not the description that was uploaded.", parameters: [name], responses: { "200": { description: "The mock", content: body("Mock") }, ...problems("400", "401", "403", "404") } },
      put: {
        ...open,
        operationId: "putMock",
        tags: ["Mocks"],
        summary: "Add or replace a mock",
        description: "Takes a Swagger 2.0 or OpenAPI description in one file. The mock is there at once, and one with the same name is replaced.",
        parameters: [name],
        requestBody: {
          required: true,
          description: "The description as it is, in UTF-8. The service finds out itself whether it is YAML or JSON",
          content: { "application/yaml": { schema: { type: "string", minLength: 1 }, example: EXAMPLE }, "application/json": { schema: { type: "object", description: "An OpenAPI document" }, example: { openapi: "3.1.0", info: { title: "Orders", version: "1.0.0" }, paths: {} } } },
        },
        responses: { "200": { description: "The mock was replaced", content: body("Mock") }, "201": { description: "The mock is new", content: body("Mock") }, ...problems("400", "401", "403", "408", "413", "415", "422", "503", "507") },
      },
      delete: { ...open, operationId: "deleteMock", tags: ["Mocks"], summary: "Delete a mock", description: "The mock and its description are gone.", parameters: [name], responses: { "204": { description: "The mock was deleted" }, ...problems("400", "401", "403", "404") } },
    },
    "/health": HEALTH,
    "/openapi.json": {
      get: { operationId: "getDescription", tags: ["Service"], summary: "Get this description", description: "It needs no token.", security: [], responses: { "200": { description: "The description of this service", content: { "application/json": { schema: { type: "object", description: "An OpenAPI document" } } } }, ...problems("403") } },
    },
  };
  return {
    openapi: "3.1.0",
    info: {
      title: "Apiward mocks",
      version,
      description: "Takes API descriptions and serves mocks of them. The mocks are at the `urls` of each one, below `/m/<name>`, and answer as their own descriptions say. They need an `X-Mock-Token` header if the service has `APIWARD_MOCK_TOKEN`.",
      license: { name: "Apache-2.0", identifier: "Apache-2.0" },
      contact: { name: "Apiward", url: "https://github.com/rahuljhs/apiward" },
    },
    servers: [{ url: "/", description: "This service" }],
    ...(needsToken ? { security: [{ token: [] }] } : {}),
    tags: [{ name: "Mocks", description: "Add, replace and delete mocks" }, { name: "Service", description: "About the service itself" }],
    paths,
    components: {
      schemas: withExamples({
        MockName: string("Small letters, digits and dashes, with no dash at either end", { minLength: 1, maxLength: 63, pattern: "^[a-z0-9]([a-z0-9-]*[a-z0-9])?$" }),
        Mock: object(
          {
            name: ref("MockName"),
            urls: list({ type: "string" }, "Where the mock is: one address for each path that its servers have"),
            operations: integer("How many operations it answers"),
            problems: list({ type: "string" }, "What the mock can't use of the description: what leads nowhere, such as references to other files, and patterns that aren't regular expressions"),
            updated: string("When it was uploaded last", { format: "date-time" }),
            expires: string("When it is deleted, unless it is uploaded again", { format: "date-time" }),
          },
          [],
          "A mock",
        ),
        Health: object({ status: { const: "ok", description: "The service works" }, version: string("Version of Apiward") }, [], "State of the service"),
        Problem: problemWith(MOCK_CODES),
      }, EXAMPLES),
      responses: problemResponses(PROBLEMS),
      ...(needsToken ? { securitySchemes: { token: { type: "http", scheme: "bearer", description: "The value of APIWARD_TOKEN" } } } : {}),
    },
  };
}
