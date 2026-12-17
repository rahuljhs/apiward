#!/usr/bin/env node
// NOTE: Node runs this TypeScript file directly (type stripping). Node refuses to
// strip types for files under node_modules, so publishing the CLI to npm needs a
// build step (bundle to JS or a single binary) — planned before the first release.
import { readFileSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import {
  check,
  exitCode,
  formatJson,
  formatSarif,
  formatText,
  type ApiSpec,
  type FormatPack,
  type RuleMeta,
} from "@apiward/engine";
import { openapiPack } from "@apiward/format-openapi";
import { NodeHost } from "./node-host.ts";

const packs: readonly FormatPack[] = [openapiPack];

const VERSION = (JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string }).version;

const HELP = `apiward ${VERSION}: API contract validator

Usage:
  apiward check <files...> [options]   Validate API description files
  apiward explain <rule-id>            Show what a rule checks and why
  apiward --version | --help

Options for check:
  --format <text|json|sarif>   Output format (default: text)
  --output <file>              Write the report to a file instead of stdout
  --context <name>             Severity context, e.g. dev or ci (default: dev)
  --no-color                   Disable colors (also: NO_COLOR environment variable)

Exit codes: 0 no errors · 1 rule violations · 3 tool or input error
`;

class UsageError extends Error {}

async function main(argv: string[]): Promise<number> {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        format: { type: "string", default: "text" },
        output: { type: "string" },
        context: { type: "string", default: "dev" },
        color: { type: "boolean" },
        "no-color": { type: "boolean" },
        help: { type: "boolean", short: "h" },
        version: { type: "boolean", short: "v" },
      },
    });
  } catch (err) {
    throw new UsageError((err as Error).message);
  }
  const { values, positionals } = parsed;

  if (values.version) {
    process.stdout.write(`${VERSION}\n`);
    return 0;
  }
  const [command, ...rest] = positionals;
  if (values.help || command === undefined || command === "help") {
    process.stdout.write(HELP);
    return values.help || command === "help" ? 0 : 3;
  }

  switch (command) {
    case "check":
      return runCheck(rest, values);
    case "explain":
      return runExplain(rest);
    default:
      throw new UsageError(`unknown command: ${command}`);
  }
}

async function runCheck(
  files: string[],
  opts: { format?: string; output?: string; context?: string; "no-color"?: boolean },
): Promise<number> {
  if (files.length === 0) throw new UsageError("check needs at least one file");
  const format = opts.format ?? "text";
  if (!["text", "json", "sarif"].includes(format)) throw new UsageError(`unknown format: ${format}`);

  const cwd = process.cwd();
  const root = pathToFileURL(cwd).href.replace(/\/?$/, "/");
  const apis: ApiSpec[] = files.map((f) => {
    const abs = resolve(cwd, f);
    return { id: relative(cwd, abs) || f, entry: pathToFileURL(abs).href };
  });

  const result = await check(apis, { host: new NodeHost(), packs, context: opts.context ?? "dev", root });

  const toFile = opts.output !== undefined;
  const color = !toFile && !opts["no-color"] && process.env["NO_COLOR"] === undefined && process.stdout.isTTY === true;
  const report =
    format === "json"
      ? formatJson(result)
      : format === "sarif"
        ? formatSarif(result, { toolVersion: VERSION, root })
        : formatText(result, {
            color,
            relativize: (uri) => (uri.startsWith("file:") ? relative(cwd, fileURLToPath(uri)) : uri),
          });

  if (toFile) await writeFile(resolve(cwd, opts.output as string), report);
  else process.stdout.write(report);
  return exitCode(result);
}

function runExplain(args: string[]): number {
  const [id] = args;
  if (id === undefined) throw new UsageError("explain needs a rule ID, e.g. apiward explain oas3.1/path-params-declared");
  const metas = new Map<string, RuleMeta>();
  for (const pack of packs) {
    for (const version of ["3.0.0", "3.1.0"]) {
      if (!pack.supports(version)) continue;
      for (const rule of pack.compliance(version)) metas.set(rule.meta.id, rule.meta);
    }
  }
  const meta = metas.get(id);
  if (meta === undefined) {
    process.stderr.write(`Unknown rule: ${id}\nKnown rules:\n${[...metas.keys()].sort().map((k) => `  ${k}`).join("\n")}\n`);
    return 3;
  }
  const severity = typeof meta.severity === "string" ? meta.severity : JSON.stringify(meta.severity);
  process.stdout.write(
    [
      meta.id,
      "",
      `  Category:  ${meta.category}${meta.locked ? " (locked: can be waived, not turned off)" : ""}`,
      `  Severity:  ${severity}`,
      ...(meta.formats ? [`  Formats:   ${meta.formats.join(", ")}`] : []),
      "",
      `  Why it matters: ${meta.why}`,
      ...(meta.docs ? ["", `  Docs: ${meta.docs}`] : []),
      "",
    ].join("\n"),
  );
  return 0;
}

main(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code;
  },
  (err: unknown) => {
    if (err instanceof UsageError) {
      process.stderr.write(`apiward: ${err.message}\nRun "apiward --help" for usage.\n`);
    } else {
      process.stderr.write(`apiward: internal error: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`);
    }
    process.exitCode = 3;
  },
);
