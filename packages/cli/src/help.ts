/** What `--help` prints: all commands, or one with what belongs to it. AI agents read it before they use a command, so each has only its own. */

type Option = readonly [flag: string, about: string];

export interface CommandHelp {
  /** What follows the name. */
  readonly takes?: string;
  /** For the list of all commands. */
  readonly short: string;
  readonly about?: string;
  readonly options?: readonly Option[];
  readonly examples: readonly (readonly [command: string, about: string])[];
  readonly exit: string;
  /** Its guide, below `docs/`. */
  readonly guide: string;
}

const API: Option = ["--api <id>", "Only this API from .apiward.yaml (repeatable)"];
const CONFIG: Option = ["--config <file|folder>", "Use this config instead of searching for .apiward.yaml"];
const CONTEXT: Option = ["--context <name>", "Severity context, e.g. dev or ci (default: from config, else dev)"];
const HOST: Option = ["--host <address>", "Default: 127.0.0.1, which only this computer can reach"];
const TO_FILE: Option = ["--output <file>", "Write the result to a file instead of stdout"];
const TRACE: Option = ["--trace", "With --format json: also which operations lead to each place, and through\nwhich references"];
const RUNS = "0 stopped · 3 tool, input or config error";

export const COMMANDS: Readonly<Record<string, CommandHelp>> = {
  init: {
    short: "Find API descriptions and write .apiward.yaml",
    options: [["--force", "Overwrite an existing .apiward.yaml"]],
    examples: [["apiward init", "Then run: apiward check"]],
    exit: "0 written · 3 there is a config already, or it can't be written",
    guide: "getting-started.md",
  },
  check: {
    takes: "[files...]",
    short: "Validate the project's APIs (or the given files)",
    about: "Checks OpenAPI, Swagger 2.0 and GraphQL SDL files: the specification, the recommended rules and your own.\nAn API that is larger than its tools.maxCharacters in .apiward.yaml fails too.",
    options: [
      API,
      ["--format <text|json|sarif|junit>", "Output format (default: text)"],
      ["--output <file>", "Write the report to a file instead of stdout"],
      ["--base <git-ref>", "Only the APIs that changed since this revision (e.g. origin/main)"],
      ["--compare <file>", 'Show what changed since an earlier "check --format json", such as with\nan older version of Apiward (text or json; the exit code is 0 for any result)'],
      TRACE,
      CONTEXT,
      CONFIG,
      ["--strict-config", "Fail if something in the config or a waiver does nothing, such as a misspelled rule"],
      ["--no-recommended", "Files named here: only the checks of the specification"],
      ["--watch, -w", "Check again whenever a file changes"],
      ["--fix", "Correct what has only one sensible answer, such as a misspelled field"],
      ["--dry-run", "With --fix: show the changes without writing them"],
      ["--all", "List every issue in text output (normally the first few of each rule)"],
      ["--show-suppressed", "Also list baselined and waived issues"],
      ["--no-color", "Disable colors (also: NO_COLOR environment variable)"],
    ],
    examples: [["apiward check openapi.yaml", "One file, without a config"], ["apiward check --context ci --format sarif --output report.sarif", "The project, in CI"]],
    exit: "0 no errors · 1 rule violations · 3 tool, input or config error",
    guide: "getting-started.md",
  },
  baseline: {
    short: "Accept current issues; later runs fail only on new ones",
    options: [API, CONTEXT, CONFIG],
    examples: [["apiward baseline --api orders", "Writes .apiward/baselines/orders.json"]],
    exit: "0 written · 3 tool, input or config error",
    guide: "configuration.md",
  },
  "rules test": {
    short: "Run the tests declared on the project's custom rules",
    options: [CONFIG],
    examples: [["apiward rules test", "Runs tests: { pass: [...], fail: [...] } of each rule"]],
    exit: "0 all passed · 1 a test failed · 3 tool, input or config error",
    guide: "rules.md",
  },
  "import spectral": {
    takes: "[ruleset]",
    short: "Convert a Spectral ruleset into an Apiward rule pack",
    options: [["--output <folder>", "Where to write the pack (default: spectral-rules)"], ["--namespace <name>", "Prefix for the rule IDs (default: spectral)"], ["--force", "Overwrite an earlier import"]],
    examples: [["apiward import spectral .spectral.yaml --namespace acme", "Writes spectral-rules/apiward-pack.yaml"]],
    exit: "0 written · 3 tool, input or config error",
    guide: "from-spectral.md",
  },
  lock: {
    short: "Re-pin npm rule packs in apiward.lock after an update",
    options: [CONFIG],
    examples: [["apiward lock", "After npm update; review the changes of the pack first"]],
    exit: "0 written · 3 tool, input or config error",
    guide: "rules.md",
  },
  diff: {
    takes: "<old> <new> | --base <git-ref>",
    short: "Breaking changes between two files, or since a git revision",
    options: [
      ["--base <git-ref>", "Compare with this revision (e.g. origin/main); needs .apiward.yaml"],
      API,
      ["--successor", "Two files are different API versions: report breaks, don't fail"],
      ["--format <text|json|markdown|junit>", "Output format (markdown: a changelog)"],
      TO_FILE,
      ["--descriptions", "Also list changed summaries and descriptions of an OpenAPI file, and its\nsize as tools, for AI agents (always, if the project extends apiward:agents)"],
      ["--traffic <file>", "Also say how often recorded requests and answers use what changed: a HAR\nfile, or a request with its answer per line (repeatable, OpenAPI only)"],
      ["--server <url>", "With --traffic: where the API was called, as in apiward verify"],
      TRACE,
      ["--show-safe", "Also list safe changes in text output"],
      CONFIG,
    ],
    examples: [["apiward diff --base origin/main", "The project's APIs, before a merge"], ["apiward diff old.yaml new.yaml --format markdown", "Two files, as a changelog"]],
    exit: "0 nothing breaks · 2 breaking changes · 3 tool, input or config error, or no recorded request fits",
    guide: "breaking-changes.md",
  },
  verify: {
    takes: "<recording...> | --proxy <url>",
    short: "Whether a running API does what its contract says",
    about: "Compares recorded requests and answers with the OpenAPI descriptions in .apiward.yaml: statuses, media types,\nheaders and bodies, wrong requests that were accepted, and what no request covered. With GraphQL schemas, it\ncompares queries, variables and data. A recording is a HAR file, or has one request with its answer per line.\nWith --proxy, it forwards the requests of your tests to the API, and compares them until it is stopped (OpenAPI only).",
    options: [
      ["--spec <file>", "Compare with this description, without a config (repeatable)"],
      API,
      ["--server <url>", "Where the API was called, if it isn't at the path that the contract says,\nsuch as http://localhost:3000, or http://localhost:3000/query for GraphQL;\nrequests to other addresses are left out"],
      ["--proxy <url>", "Forward requests to the API at this address, without changing them"],
      ["--port <number>", "With --proxy: where it listens (default: 4020)"],
      ["--host <address>", "With --proxy: default 127.0.0.1, which only this computer can reach"],
      ["--max-body <MB>", "With --proxy: larger bodies are forwarded, but not looked into (default: 10)"],
      ["--write-baseline", "Accept what is wrong now; later runs fail only on new problems"],
      ["--format <text|json|sarif|junit>", "Output format (default: text)"],
      ["--output <file>", "Write the report to a file instead of stdout"],
      CONTEXT,
      CONFIG,
      ["--all", "List every issue in text output (normally the first few of each rule)"],
      ["--show-suppressed", "Also list baselined and waived issues"],
      ["--no-color", "Disable colors (also: NO_COLOR environment variable)"],
    ],
    examples: [["apiward verify traffic.har", "The APIs of the project"], ["apiward verify traffic.jsonl --spec openapi.yaml --server http://localhost:3000", "One file, and an API that tests started"], ["apiward verify --proxy http://localhost:3000", "Let your tests call http://127.0.0.1:4020 instead; Ctrl-C shows the report"]],
    exit: "0 no errors · 1 the API breaks its contract · 3 tool, input or config error",
    guide: "verify.md",
  },
  retirement: {
    takes: "<recording...>",
    short: "Who still calls a deprecated API, by recorded traffic",
    about: "Shows what recorded requests say about each API with status: deprecated in .apiward.yaml: calls by operation\nand answer, when the last one was, what was not called, and the same for the API that supersedes it. A recording\nonly has the clients that called while it was made, so this never says that an API can go. It changes nothing.",
    options: [
      ["--api <id>", "This API, whatever its status is (repeatable; default: all that are deprecated)"],
      ["--format <text|json>", "Output format (default: text)"],
      TO_FILE,
      ["--all", "List every operation in text output (normally the first 10 of each list)"],
      CONFIG,
    ],
    examples: [["apiward retirement traffic.har", "All deprecated APIs"], ["apiward retirement monday.jsonl tuesday.jsonl --api orders-v1", "One API, and several recordings"]],
    exit: "0 there is a report, whatever it says · 3 tool, input or config error",
    guide: "retirement.md",
  },
  cases: {
    takes: "[files...]",
    short: "Requests to test an API with, made from its contract",
    about: "Makes requests at the limits of an OpenAPI description: valid ones, some that break one thing, and some that\nthe contract doesn't define. Each is a line of JSON with what to expect. It sends nothing: your tests do.",
    options: [
      API,
      ["--operation <name>", 'Only this operation: its operationId, or such as "GET /orders" (repeatable)'],
      ["--seed <number>", "Other generated data; the same seed gives the same cases (default: 1)"],
      TO_FILE,
      ["--all", "List everything that there is no case for (normally the first 10)"],
      CONFIG,
    ],
    examples: [["apiward cases openapi.yaml --operation createOrder --output cases.jsonl", "One operation, into a file"]],
    exit: "0 cases were made · 3 tool, input or config error",
    guide: "cases.md",
  },
  tools: {
    takes: "[files...]",
    short: "How large the APIs are as tools for an AI agent",
    options: [
      API,
      ["--format <text|json>", "Output format (default: text)"],
      TO_FILE,
      ["--max-characters <number>", "Exit code 1 if an API is larger (default: tools.maxCharacters of the API, if set)"],
      ["--compare <file>", 'Show which operations changed since an earlier "tools --format json"'],
      ["--all", "List every operation (normally the 10 largest)"],
      CONFIG,
    ],
    examples: [["apiward tools openapi.yaml --max-characters 40000", "Fails if the API is larger"]],
    exit: "0 within the limit, or without one · 1 larger than the limit · 3 tool, input or config error",
    guide: "agents.md",
  },
  upgrade: {
    takes: "[files...]",
    short: "Write APIs in a later OpenAPI version, with their comments",
    options: [["--to <version>", "3.0, 3.1 or 3.2 (default: the next one)"], API, ["--output <file>", "Write the result to another file"], ["--dry-run", "Say what would happen without writing anything"], CONFIG],
    examples: [["apiward upgrade swagger.json --to 3.1 --output openapi.json", "Keeps the old file"]],
    exit: "0 written · 1 the result has new errors · 3 tool, input or config error",
    guide: "upgrading.md",
  },
  explain: {
    takes: "[rule-id] [--api <id>]",
    short: "Show what a rule checks and why, or which rules an API gets",
    about: "Without a rule ID, it lists all rules. With --api, it shows what check uses for that API: the rules that run\nwith their severities, where both come from, the gate, the baseline and the waivers.",
    options: [
      ["--api <id>", "What applies to this API from .apiward.yaml (repeatable);\nwith a rule ID, only what becomes of that rule"],
      ["--format <text|json>", "With --api: output format (default: text)"],
      ["--output <file>", "With --api: write the result to a file instead of stdout,\nwith all rules as for --all"],
      ["--context <name>", "With --api: severity context (default: from config, else dev)"],
      ["--all", "With --api: also list the built-in rules that the project didn't change"],
      CONFIG,
    ],
    examples: [["apiward explain oas3.1/path-params-declared", "Why it matters and how to fix it"], ["apiward explain --api orders --context ci", "What check --context ci uses for this API"]],
    exit: "0 shown · 3 there is no such rule or API, its description can't be read, or the config has an error",
    guide: "configuration.md#what-applies-to-an-api",
  },
  serve: {
    short: "HTTP service: the checks for other systems, with your rules",
    options: [
      ["--port <number>", "Default: 8080"],
      HOST,
      ["--config <file|folder>", "The rules to use; changes are picked up without a restart"],
      ["--context <name>", "Severity context (default: from config, else dev)"],
      ["--timeout <seconds>", "Stop a request that takes longer (default: 30)"],
      ["--max-body <MB>", "Largest request (default: 32)"],
      ["--max-batch <number>", "Most APIs in one POST /v1/precheck/batch (default: 50)"],
      ["--workers <number>", "How many requests are checked at the same time"],
      ["--docs", "Show the service at /docs, with a form to try it"],
      ["--metrics", "Numbers for Prometheus at /metrics: requests, workers, state of the rules"],
      ["APIWARD_TOKEN", 'If this variable is set, requests need "Authorization: Bearer <token>"\n(for OAuth 2, use service.oauth2 in the config)'],
    ],
    examples: [["apiward serve --config rules --docs", "With the rules in rules/.apiward.yaml"]],
    exit: RUNS,
    guide: "service.md",
  },
  mock: {
    takes: "[apis or files...]",
    short: "HTTP server that answers as the OpenAPI descriptions say",
    about: "Answers with the examples of a description, or with data made from its schemas, and refuses requests that\nbreak the contract. Without names, it serves all OpenAPI APIs in .apiward.yaml.",
    options: [
      ["--port <number>", "Default: 4010"],
      HOST,
      ["--seed <number>", "Other generated data; the same seed gives the same data (default: 1)"],
      ["--invalid-status <400-499>", "Status for a request that breaks the contract (default: 422, or what the API has for it)"],
      ["--strict", "Also refuse query parameters and properties that aren't in the contract"],
      ["--max-body <MB>", "Largest request (default: 10)"],
      CONFIG,
      ["--drop <operation:count>", 'Give no answer to the first valid requests for an operation, to test retries;\nan operationId or "POST /orders" (repeatable)'],
      ["--docs", "Show the APIs at /docs, with a form that calls their mocks"],
      ["--uploads <folder>", "Take descriptions over HTTP (PUT /mocks/<name>) and keep them here"],
      ["--keep <days>", "With --uploads: delete what isn't uploaded again (default: 30)"],
      ["--timeout <seconds>", "With --uploads: stop a request that takes longer (default: 30)"],
      ["APIWARD_TOKEN", 'With --uploads: uploads need "Authorization: Bearer <token>"'],
      ["APIWARD_MOCK_TOKEN", 'With --uploads: the mocks need "X-Mock-Token: <token>"'],
    ],
    examples: [["apiward mock openapi.yaml", "On http://127.0.0.1:4010"], ["apiward mock openapi.yaml --drop create_order:1", "To test whether a client tries again safely"]],
    exit: RUNS,
    guide: "mock.md",
  },
  lsp: {
    short: "Language server for editors (LSP over stdin and stdout)",
    options: [["--stdio", "What editors pass; it is the only way, so it changes nothing"]],
    examples: [["apiward lsp", "An editor starts it"]],
    exit: RUNS,
    guide: "editors.md",
  },
  mcp: {
    takes: "[folder]",
    short: "Tools for AI agents (MCP over stdin and stdout)",
    about: "The tools check, diff and explain can read the files in the folder (default: the current one), and write nothing.",
    options: [["--context <name>", "Severity context for the tools (default: from config if it isn't dev, else ci)"]],
    examples: [["claude mcp add apiward -- npx apiward mcp", "For Claude Code"]],
    exit: RUNS,
    guide: "mcp.md",
  },
};

const GUIDES = "https://github.com/rahuljhs/apiward/blob/main/docs/";

/** Two columns; what doesn't fit in the first is on a line of its own. */
function columns(rows: readonly (readonly [string, string])[]): string {
  const width = Math.min(30, Math.max(...rows.map(([first]) => first.length)));
  return rows
    .map(([first, second]) => {
      const lines = second.split("\n");
      const rest = lines.map((l) => `${" ".repeat(width + 4)}${l}`);
      return first.length > width ? [`  ${first}`, ...rest].join("\n") : [`  ${first.padEnd(width)}  ${lines[0]}`, ...rest.slice(1)].join("\n");
    })
    .join("\n");
}

/** The command that these words start with: `rules test`, and also `rules`. */
export function commandIn(words: readonly string[]): string | undefined {
  const [first, second] = words;
  if (first === undefined) return undefined;
  const names = Object.keys(COMMANDS);
  return names.find((n) => n === first || n === `${first} ${second}`) ?? names.find((n) => n.startsWith(`${first} `));
}

export function helpFor(name: string): string {
  const { takes, short, about, options = [], examples, exit, guide } = COMMANDS[name] as CommandHelp;
  return [
    `apiward ${name}: ${short}`,
    ...(about !== undefined ? ["", about] : []),
    "",
    "Usage:",
    `  apiward ${name}${takes !== undefined ? ` ${takes}` : ""}${options.length > 0 ? " [options]" : ""}`,
    ...(options.length > 0 ? ["", "Options:", columns(options)] : []),
    "",
    `Example${examples.length === 1 ? "" : "s"}:`,
    ...examples.flatMap(([command, what]) => [`  ${command}`, `      ${what}`]),
    "",
    `Exit codes: ${exit}`,
    `Guide: ${GUIDES}${guide}`,
    "",
  ].join("\n");
}

export function helpForAll(version: string): string {
  return `apiward ${version}: API contract validator (Swagger 2.0, OpenAPI 3.0/3.1/3.2, GraphQL SDL)

Usage: apiward <command> [options]

Commands:
${columns(Object.entries(COMMANDS).map(([name, { short }]) => [name, short]))}

Each command has its own help, with its options and examples: apiward <command> --help
apiward --version prints the version.

Exit codes: 0 no errors · 1 rule violations · 2 breaking changes · 3 tool, input or config error
Guide: ${GUIDES}getting-started.md
`;
}
