/** The service described in OpenAPI 3.1. Tests check it with Apiward, and real answers against it. */
import { EXAMPLES } from "./examples.ts";
import { CODES } from "./problem.ts";
import { body, boolean, HEALTH, integer, list, object, problemResponses, problemWith, problems, ref, string, withExamples, type Json } from "../description.ts";

const SPEC = "openapi: 3.1.0\ninfo: { title: Orders, version: 1.0.0 }\npaths: {}\n";
const place = { file: string("The file, by its name in the request"), line: integer("Line, from 1"), column: integer("Column, from 1"), pointer: string("JSON pointer to the place") };

/** Items in a batch, if `--max-batch` doesn't say otherwise. */
export const MOST_ITEMS = 50;

/** In one answer, if a request says how many it wants. */
export const MOST_RULES = 1000;

const NOT_CHECKED = "What could not be checked: `breaking-changes` when they are mandatory and there is no `base`, and `traffic` when rules of `apiward verify` are mandatory, and `kong` when the config names plugin files for the API and the request doesn't have all of them";

const schemas: Json = {
  PluginFiles: {
    description: "decK files with the plugins that are deployed with the description. Needs rules with `apiward:kong` or `apiward:secrets`, or a rule with `secret`",
    oneOf: [
      { type: "string", minLength: 1, description: "The text of one file (YAML or JSON)" },
      {
        type: "object",
        required: ["files"],
        additionalProperties: false,
        properties: { files: { type: "object", minProperties: 1, additionalProperties: { type: "string" }, description: "The text of each file, by its relative path" } },
      },
    ],
  },
  Source: {
    description: "An API description: the text of one file, or several files by name",
    oneOf: [
      { type: "string", minLength: 1, description: "The text of an OpenAPI or Swagger file (YAML or JSON), or of a GraphQL schema" },
      {
        type: "object",
        required: ["files"],
        additionalProperties: false,
        properties: {
          files: { type: "object", minProperties: 1, additionalProperties: { type: "string" }, description: "The text of each file, by its relative path. `$ref`s between them work" },
          entry: string("The file to start from. Needed only if several files are API descriptions that don't refer to each other"),
        },
      },
    ],
  },
  ApiName: string("Name of the API, as in `.apiward.yaml`. Its own rules, waivers and baseline apply, if it has any", { minLength: 1 }),
  RulesetName: string("Name of a rule set of this service, which is then used instead of its general rules. GET /v1/rules lists them. Not needed for an API that has one in `.apiward.yaml`", { minLength: 1 }),
  RulesUsed: object({ revision: string("Changes when the rules do; see GET /v1/rules"), ruleset: { type: ["string", "null"], description: "The rule set. Null for the general rules" } }, [], "The rules that were used"),
  Issue: object(
    {
      rule: string("ID of the rule"),
      severity: { type: "string", enum: ["error", "warn", "info", "hint"], description: "Without a `gate` in the config, errors make the check fail" },
      message: string("What is wrong"),
      why: string("Why it matters"),
      howToFix: string("What to do about it"),
      docs: string("Where to read more"),
      ...place,
      accepted: object({ by: { type: "string", enum: ["baseline", "waiver"], description: "What accepts it" }, reason: string("The reason that was given") }, ["reason"], "Set when it is accepted, so that it doesn't count"),
    },
    ["howToFix", "accepted"],
    "A place where the description breaks a rule",
  ),
  CheckReport: object(
    {
      pass: boolean("No mandatory rule fails. Without a `gate` in the config: no errors"),
      api: object({ name: string("Name of the API"), format: { type: ["string", "null"], description: "openapi or graphql" }, version: { type: ["string", "null"], description: "Version of the format" } }, [], "What was checked"),
      summary: object({ errors: integer("Errors"), warnings: integer("Warnings"), infos: integer("Suggestions"), accepted: integer("Issues that a baseline or waiver accepts") }, [], "How many there are"),
      problems: list({ type: "string" }, "Reasons why something could not be checked"),
      issues: list(ref("Issue"), "What was found, by place"),
    },
    [],
    "The result of the rules",
  ),
  Place: object(place, [], "A place in a file"),
  Change: object(
    {
      kind: string("Kind of change, as in the reference"),
      class: { type: "string", enum: ["breaking", "risky", "safe"], description: "What it means for clients" },
      message: string("What changed"),
      why: string("What happens to clients"),
      instead: string("How to reach the same goal without breaking clients"),
      text: object({ before: string("The old text; missing if there was none"), after: string("The new text; missing if there is none any more") }, ["before", "after"], "For a changed summary or description, which are listed for an API that uses `apiward:agents`: up to 10,000 characters of each"),
      details: object(
        { field: string("What has the values, such as `maximum`, `enum` or `status`"), before: { description: "The old value, as JSON; missing if there was none" }, after: { description: "The new value, as JSON; missing if there is none any more" } },
        ["before", "after"],
        "The old and the new value, for programs. Only for the kinds of changes that the documentation lists, and not if the values are very large",
      ),
      subject: string("What it is about; used to accept the change in the waivers file"),
      fails: boolean("Whether it makes the comparison fail"),
      before: ref("Place"),
      after: ref("Place"),
      accepted: object({ by: { type: "string", enum: ["waiver", "request"], description: "Where it was accepted" }, reason: string("The reason that was given") }, [], "Set when the waivers file or the request accepts the change"),
    },
    ["instead", "text", "details", "before", "after", "accepted"],
    "A difference between the two versions",
  ),
  DiffReport: object(
    {
      pass: boolean("No breaking changes, except accepted ones, or they aren't mandatory"),
      from: { type: ["string", "null"], description: "Version of the format before" },
      to: { type: ["string", "null"], description: "Version of the format after" },
      summary: object({ breaking: integer("Breaking changes"), risky: integer("Risky changes"), safe: integer("Safe changes"), accepted: integer("Changes that the waivers file or the request accepts"), failing: integer("Breaking changes that aren't accepted") }, [], "How many there are"),
      problems: list({ type: "string" }, "Reasons why the versions could not be compared"),
      changes: list(ref("Change"), "All changes, the worst first"),
    },
    [],
    "The result of the comparison",
  ),
  CheckResult: { description: "The answer to a check", allOf: [ref("CheckReport"), object({ notChecked: list({ type: "string" }, NOT_CHECKED), version: { const: 1, description: "Version of this format" }, rules: ref("RulesUsed") })] },
  DiffResult: { description: "The answer to a comparison", allOf: [ref("DiffReport"), object({ version: { const: 1, description: "Version of this format" }, rules: ref("RulesUsed") })] },
  PrecheckResult: object(
    {
      version: { const: 1, description: "Version of this format" },
      pass: boolean("Whether the API can be deployed: no mandatory rule fails. Without a `gate` in the config, that is no errors and no breaking changes"),
      reasons: list({ type: "string" }, "Why it did not pass, in short"),
      advice: list({ type: "string" }, "What to do about it"),
      report: string("The same as a text to print: what failed, where, and what to do"),
      notChecked: list({ type: "string" }, NOT_CHECKED),
      gate: {
        description: "What decided, from `gate` in the config. Null without one",
        oneOf: [object({ mandatory: list({ type: "string" }, "The mandatory rules"), failed: list({ type: "string" }, "The ones that failed") }, [], "The gate for this API"), { type: "null" }],
      },
      check: ref("CheckReport"),
      diff: { description: "Null when the request had no `base`", oneOf: [ref("DiffReport"), { type: "null" }] },
      rules: ref("RulesUsed"),
    },
    [],
    "Both results, and what they mean together",
  ),
  PrecheckBatchResult: object(
    {
      version: { const: 1, description: "Version of this format" },
      pass: boolean("Whether all APIs can be deployed: every item was checked and passed"),
      report: string("The reports of all items as one text to print"),
      summary: object({ apis: integer("Items"), passed: integer("Items that passed"), failed: integer("Items that were checked and did not pass"), unchecked: integer("Items with a `problem`") }, [], "How many there are"),
      revision: string("The rules that every item was checked with; see GET /v1/rules"),
      results: list(
        object(
          {
            api: { type: ["string", "null"], description: "Name of the API in the request. Null if it has none" },
            pass: boolean("Whether this API can be deployed. False if there is a `problem`"),
            result: { description: "What POST /v1/precheck answers for this item. Null if there is a `problem`", oneOf: [ref("PrecheckResult"), { type: "null" }] },
            problem: { description: "Why this item could not be checked. Null if there is a `result`", oneOf: [ref("Problem"), { type: "null" }] },
          },
          [],
          "One item: its result or its problem",
        ),
        "One for each item, in the order of the request",
      ),
    },
    [],
    "Several prechecks with the same rules",
  ),
  Verdict: object({ pass: boolean("Whether the description passes"), reasons: list({ type: "string" }, "Why it doesn't, in short") }, [], "The result of one description with one version of the rules"),
  RulesTestResult: object(
    {
      version: { const: 1, description: "Version of this format" },
      pass: boolean("No description fails that passed before"),
      report: string("The result as a text to print"),
      summary: object({ apis: integer("Descriptions"), newlyFailing: integer("Pass now, and wouldn't with the changed rules"), newlyPassing: integer("Fail now, and wouldn't with the changed rules"), failing: integer("All that fail with the changed rules") }, [], "How many there are"),
      revision: string("The rules in use that the changed ones were compared with"),
      rules: list(
        object(
          {
            ruleset: { type: ["string", "null"], description: "The rule set. Null for the general rules" },
            added: list({ type: "string" }, "Rules that are new or were turned on"),
            removed: list({ type: "string" }, "Rules that are gone or were turned off"),
            mandatory: object({ added: list({ type: "string" }, "Entries that are new"), removed: list({ type: "string" }, "Entries that are gone") }, [], "What changed in `gate.mandatory`"),
            severity: list(object({ rule: string("ID of the rule"), from: { description: "Severity now" }, to: { description: "Severity with the changed rules" } }, [], "A rule with another severity"), "Rules with another severity"),
          },
          [],
          "What changed in one set of rules",
        ),
        "What changed in the rules. A rule that only looks for something else isn't listed",
      ),
      notes: list({ type: "string" }, "What could not be used of the changed rules"),
      apis: list(
        object(
          {
            api: string("Name of the API, or its place in the request"),
            ruleset: { type: ["string", "null"], description: "The rule set that the request named" },
            result: { type: "string", enum: ["newly-fails", "newly-passes", "still-fails", "still-passes", "fails", "passes"], description: "`fails` and `passes` are for a rule set that is new" },
            before: { description: "With the rules in use. Null for a rule set that is new", oneOf: [ref("Verdict"), { type: "null" }] },
            after: ref("Verdict"),
            newIssueCount: integer("Places that only the changed rules find"),
            newIssues: list(ref("Issue"), "The first 100 of them"),
          },
          [],
          "What the changed rules mean for one description",
        ),
        "Each description, in the order of the request",
      ),
    },
    [],
    "What changed rules would mean",
  ),
  GatewayOperation: object({ operation: string("Method and path, as in its file"), ...place }, [], "An operation that only one of the two has"),
  GatewayDifference: object(
    {
      kind: string("Kind of change, as in the reference"),
      class: { type: "string", enum: ["breaking", "risky", "safe"], description: "What it means for a client that relies on the gateway's description" },
      message: string("What differs, read from what the gateway says to what the backend does"),
      subject: string("What it is about"),
      gateway: ref("Place"),
      backend: ref("Place"),
    },
    ["gateway", "backend"],
    "Something that the gateway describes differently from the backend",
  ),
  GatewayResult: object(
    {
      version: { const: 1, description: "Version of this format" },
      pass: boolean("Whether the backend does what the gateway promises: every published operation exists, without breaking differences"),
      gatewayPrefix: string("What the gateway has in front of the paths: as given, or found by comparing them"),
      backendPrefix: string("What the backend has in front of the paths: as given, or found by comparing them"),
      summary: object({ shared: integer("Operations that both have"), withoutBackend: integer("Published, but not in the backend"), notPublished: integer("In the backend, but not published"), breaking: integer("Breaking differences in the shared ones"), outsidePrefix: integer("Paths of the gateway outside `gatewayPrefix`") }, [], "How many there are"),
      problems: list({ type: "string" }, "Reasons why they could not be compared"),
      withoutBackend: list(ref("GatewayOperation"), "Operations that the gateway publishes and the backend doesn't have"),
      notPublished: list(ref("GatewayOperation"), "Operations of the backend that the gateway doesn't publish. They don't make it fail"),
      differences: list(ref("GatewayDifference"), "Differences in the operations that both have"),
      security: list(ref("GatewayDifference"), "Differences in how clients log in. They are usually intended, and don't make it fail"),
      outsidePrefix: list({ type: "string" }, "Paths of the gateway that aren't below the given `gatewayPrefix`, and weren't compared"),
    },
    [],
    "A backend and what a gateway publishes of it",
  ),
  UpgradeResult: object(
    {
      version: { const: 1, description: "Version of this format" },
      from: string("The version it had"),
      to: string("The version it has now"),
      files: { type: "object", additionalProperties: { type: "string" }, description: "The text of each file that changed" },
      remarks: list(object({ message: string("What to look at"), places: list(object({ file: string("The file"), line: integer("Line, from 1") }), "Where") }), "What a person should look at"),
      newErrors: list(object({ rule: string("ID of the rule"), message: string("What is wrong"), file: string("The file"), line: integer("Line, from 1") }), "Errors that come from the stricter rules of the new version"),
      changesForClients: list({ type: "string" }, "What differs for clients. There should be nothing"),
    },
    [],
    "The description in a later version",
  ),
  RuleList: object(
    {
      version: { const: 1, description: "Version of this format" },
      engine: string("Version of Apiward"),
      revision: string("Changes when the rules, waivers or baselines do"),
      loadedAt: string("When they were loaded", { format: "date-time" }),
      context: string("The severity context, such as dev or ci"),
      mistakes: list({ type: "string" }, "Mistakes in the newest rule files. While there are any, the rules from before are used"),
      apis: list({ type: "string" }, "APIs that have settings of their own"),
      notes: list({ type: "string" }, "Waivers and baselines that are ignored, and why"),
      rulesets: list({ type: "string" }, "The rule sets that a request can name"),
      ruleset: { type: ["string", "null"], description: "The rule set that `gate` and `rules` are about. Null for the general rules" },
      gate: {
        description: "What an API must fulfil to pass. Null if the config has no gate. An API can have one of its own",
        oneOf: [object({ mandatory: list({ type: "string" }, "The mandatory rules"), acceptBreaking: boolean("Whether a request may accept breaking changes with a reason"), requireBase: boolean("Whether a precheck without a `base` fails") }, [], "The gate for all APIs"), { type: "null" }],
      },
      rules: list(
        object(
          {
            id: string("ID of the rule"),
            severity: { description: "Severity here, or one for each context", oneOf: [{ type: "string" }, { type: "object", additionalProperties: { type: "string" } }] },
            source: { type: "string", enum: ["built-in", "recommended", "custom"], description: "Where it comes from" },
            category: string("What it is about"),
            why: string("Why it exists"),
            docs: string("Where to read more"),
            formats: list({ type: "string" }, "Formats that it is for; all of them if missing"),
            versions: list({ type: "string" }, "Versions of the format that it is for; all of them if missing"),
          },
          ["formats", "versions"],
        ),
        "The rules in use, by ID",
      ),
      next: { type: ["string", "null"], description: "Send it as `after` to get the next rules. Null if there are no more" },
    },
    [],
    "The rules that the service uses",
  ),
  Health: object({ status: { const: "ok", description: "The service works" }, version: string("Version of Apiward"), rules: object({ revision: string("The rules in use"), upToDate: boolean("False when the newest rule files have a mistake") }, [], "State of the rules") }, [], "State of the service"),
  Problem: problemWith(CODES),
};

const PROBLEMS: Readonly<Record<string, string>> = {
  "400": "The request can't be read",
  "401": "The token is missing or wrong",
  "403": "The token lacks a scope. Or no token is needed, and the service then only answers to localhost",
  "404": "There is no such rule set, or the service has no metrics",
  "413": "The request is too large",
  "415": "Another content type is needed",
  "422": "The text is not an API description that can be used",
  "503": "There are too many requests, or the identity provider can't be reached; try again soon",
  "504": "It took too long",
};

function operation(open: Json, id: string, summary: string, description: string, request: Json, required: readonly string[], result: string, example: Json, extra: { readonly parameters?: readonly Json[]; readonly content?: Json } = {}): Json {
  return {
    post: {
      operationId: id,
      ...open,
      tags: ["API descriptions"],
      summary,
      description,
      ...(extra.parameters !== undefined ? { parameters: extra.parameters } : {}),
      requestBody: {
        required: true,
        description: "JSON, or the description as it is if nothing else is needed",
        content: {
          "application/json": { schema: { type: "object", required, additionalProperties: false, properties: request }, example },
          ...(required.length === 1 && request["spec"] !== undefined ? { "application/yaml": { schema: { type: "string" }, example: SPEC } } : {}),
        },
      },
      responses: { "200": { description: `${summary}: the result. It is also 200 when the description did not pass`, content: { ...body(result), ...extra.content } }, ...problems(...Object.keys(PROBLEMS).filter((s) => s !== "404")) },
    },
  };
}

/** With OAuth 2, what a client needs to know. */
export interface OAuthInfo {
  readonly scopes: readonly string[];
  readonly tokenUrl?: string;
}

export function describeService(version: string, auth: boolean | OAuthInfo, mostItems = MOST_ITEMS): Json {
  const needsToken = auth !== false;
  const oauth2 = typeof auth === "object" ? auth : undefined;
  const scheme: Json =
    oauth2?.tokenUrl !== undefined
      ? { type: "oauth2", description: "An access token from the identity provider", flows: { clientCredentials: { tokenUrl: oauth2.tokenUrl, scopes: Object.fromEntries(oauth2.scopes.map((s) => [s, "Needed for every request"])) } } }
      : { type: "http", scheme: "bearer", ...(oauth2 !== undefined ? { bearerFormat: "JWT", description: "An access token from the identity provider" } : { description: "The value of APIWARD_TOKEN" }) };
  const open: Json = needsToken ? {} : { security: [] };
  const spec = { spec: ref("Source") };
  const base = { base: { ...ref("Source"), description: "An earlier version of the same description, such as the last release. Not the one of a gateway: POST /v1/compare is for that" } };
  const api = { api: ref("ApiName"), ruleset: ref("RulesetName") };
  const kong = { kong: ref("PluginFiles") };
  const precheck = { ...spec, ...base, ...api, ...kong, acceptBreaking: string("The reason for intended breaking changes. They then don't fail the check, if the config has `acceptBreaking: true` in its gate", { minLength: 1 }) };
  const query = (name: string, schema: Json, description: string): Json => ({ name, in: "query", required: false, description, schema });
  const apiQuery = query("api", ref("ApiName"), "Name of the API, when the body is the description itself");
  const rulesetQuery = query("ruleset", ref("RulesetName"), "Name of a rule set");
  return {
    openapi: "3.1.0",
    info: {
      title: "Apiward",
      version,
      description: "Checks API descriptions against rules and finds breaking changes. Nothing that is sent is stored.",
      license: { name: "Apache-2.0", identifier: "Apache-2.0" },
      contact: { name: "Apiward", url: "https://github.com/rahuljhs/apiward" },
    },
    servers: [{ url: "/", description: "This service" }],
    ...(needsToken ? { security: [{ token: oauth2?.tokenUrl !== undefined ? [...oauth2.scopes] : [] }] } : {}),
    tags: [{ name: "API descriptions", description: "Work with the files in the request" }, { name: "Service", description: "About the service itself" }],
    paths: {
      "/v1/precheck": operation(open, "precheck", "Check before a deployment", "Runs the rules, and looks for breaking changes if there is a `base`. `pass` says whether to go on.", precheck, ["spec"], "PrecheckResult", { api: "orders", spec: SPEC, base: SPEC }, { parameters: [apiQuery, rulesetQuery] }),
      "/v1/precheck/batch": operation(
        open,
        "precheckBatch",
        "Check several APIs before a deployment",
        "Does a precheck of each item, all with the same rules, also when the rules change in the meantime. An item that can't be checked has a `problem`, and the others keep their results. The size and the time are limited as for one request.",
        {
          items: {
            type: "array",
            minItems: 1,
            maxItems: mostItems,
            description: "The APIs to check. Each takes the same fields as POST /v1/precheck",
            items: { type: "object", required: ["spec"], additionalProperties: false, properties: precheck },
          },
        },
        ["items"],
        "PrecheckBatchResult",
        { items: [{ api: "orders", spec: SPEC, base: SPEC }, { api: "payments", spec: SPEC }] },
      ),
      "/v1/check": operation(open, "check", "Check the rules", "Finds the places where a description breaks a rule. With `Accept: application/sarif+json` the result is SARIF.", { ...spec, ...api, ...kong }, ["spec"], "CheckResult", { api: "orders", spec: SPEC }, {
        parameters: [apiQuery, rulesetQuery],
        content: { "application/sarif+json": { schema: { type: "object", description: "A SARIF 2.1.0 log" } } },
      }),
      "/v1/diff": operation(open, "diff", "Find breaking changes", "Compares two versions of an API.", { ...spec, ...base, ...api }, ["spec", "base"], "DiffResult", { spec: SPEC, base: SPEC }),
      "/v1/compare": operation(
        open,
        "compare",
        "Compare a backend with its gateway",
        "Says whether the backend does what the gateway's description promises. Extensions, servers and a path prefix don't count as differences, and security is listed apart.",
        {
          backend: { ...ref("Source"), description: "The description of the backend" },
          gateway: { ...ref("Source"), description: "The description that the gateway publishes" },
          gatewayPrefix: string("What the gateway puts in front of the paths, such as `/shop`. Found by comparing them, if left out. Other paths are then left out"),
          backendPrefix: string("What only the backend has in front of the paths, such as `/api/v1`. Found by comparing them, if left out"),
        },
        ["backend", "gateway"],
        "GatewayResult",
        { backend: SPEC, gateway: SPEC, gatewayPrefix: "/shop" },
      ),
      "/v1/upgrade": operation(open, "upgrade", "Write it in a later version", "Writes a Swagger 2.0 or OpenAPI description in a later version, with its comments.", { ...spec, to: { type: "string", enum: ["3.0", "3.1", "3.2"], description: "The next version, if left out" } }, ["spec"], "UpgradeResult", { spec: SPEC, to: "3.2" }, {
        parameters: [query("to", { type: "string", enum: ["3.0", "3.1", "3.2"] }, "The version, when the body is the description itself")],
      }),
      "/v1/rules/test": operation(
        open,
        "testRules",
        "Try changed rules",
        "Says which APIs would start to fail, before the changed rules are in use. They are used for this request only: it changes nothing in the service. Breaking changes aren't looked for, as rules have no part in them.",
        {
          rules: {
            description: "The changed rules: the text of `.apiward.yaml`, or that file and the others it uses",
            oneOf: [
              { type: "string", minLength: 1, description: "The text of .apiward.yaml" },
              { type: "object", required: ["files"], additionalProperties: false, properties: { files: { type: "object", minProperties: 1, additionalProperties: { type: "string" }, description: "The text of each file, by its path in the folder of the rules. Waivers and baselines that are left out are those of the service" } } },
            ],
          },
          specs: {
            type: "array",
            minItems: 1,
            description: "The descriptions to try them on",
            items: { type: "object", required: ["spec"], additionalProperties: false, properties: { ...api, spec: ref("Source") } },
          },
        },
        ["rules", "specs"],
        "RulesTestResult",
        { rules: "extends: [apiward:recommended]\ngate: { mandatory: [apiward/operation-description] }\n", specs: [{ api: "orders", spec: SPEC }] },
      ),
      "/v1/rules": {
        get: { ...open, operationId: "listRules", tags: ["Service"], summary: "List the rules", description: "The rules in use. They come from files, so there is no way to change them here. Without `limit`, all of them at once.", parameters: [rulesetQuery, query("limit", { type: "integer", minimum: 1, maximum: MOST_RULES }, "How many rules to answer with at most"), query("after", { type: "string", minLength: 1 }, "Only the rules after this ID: `next` of the answer before")], responses: { "200": { description: "The rules", content: body("RuleList") }, ...problems("400", "401", "403", "404") } },
      },
      "/health": HEALTH,
      "/metrics": {
        get: { ...open, operationId: "getMetrics", tags: ["Service"], summary: "Ask how it is doing", description: "Numbers for Prometheus and programs that read its format: requests, their duration, workers and the state of the rules. Only with `apiward serve --metrics`; otherwise it is 404.", responses: { "200": { description: "The numbers at the moment", content: { "text/plain": { schema: { type: "string", description: "One number on each line, in version 0.0.4 of the text format of Prometheus" }, examples: { queued: { summary: "Two requests wait", value: "# HELP apiward_requests_queued Requests that wait for a worker.\n# TYPE apiward_requests_queued gauge\napiward_requests_queued 2\n" } } } } }, ...problems("401", "403", "404") } },
      },
      "/openapi.json": {
        get: { operationId: "getDescription", tags: ["Service"], summary: "Get this description", description: "It needs no token.", security: [], responses: { "200": { description: "The description of this service", content: { "application/json": { schema: { type: "object", description: "An OpenAPI document" } } } }, ...problems("403") } },
      },
    },
    components: {
      schemas: withExamples(schemas, EXAMPLES),
      responses: problemResponses(PROBLEMS),
      ...(needsToken ? { securitySchemes: { token: scheme } } : {}),
    },
  };
}
