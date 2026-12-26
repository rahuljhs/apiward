/** `apiward explain --api`: what `check` uses for an API of the project, and where each part of it is set. */
import { existsSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { at, positionAt, similarRules, TRAFFIC_RULES, viewPointer, visible, type ApiPlan, type ApiSpec, type PlannedRule, type ProjectConfig, type Severity, type SeveritySetting } from "@apiward/engine";
import { asksFor, BREAKING_CHANGES, gateFor, trafficRulesFor, trafficRulesIn, verifyGates } from "./gate.ts";
import type { RuleLayer } from "./packs.ts";
import { displayPath } from "./project.ts";
import { builtInRules, host, notesOf, packs, planView, prepare, whyMissing, type Missing, type View } from "./runner.ts";

/** A file, and the line if it is known. */
interface Place {
  readonly file: string;
  readonly line?: number;
}

type SourceKind = "specification" | "built-in" | "tools-limit" | "pack" | "spectral" | "config" | "api";

interface Source extends Partial<Place> {
  readonly kind: SourceKind;
  /** Of a pack, such as "apiward:recommended". */
  readonly name?: string;
}

interface ShownRule {
  readonly id: string;
  readonly category: string;
  readonly severity: Severity | "off";
  /** What defines the rule. */
  readonly from: Source;
  /** What sets the severity; "rule" if nothing changes the rule's own. */
  readonly severityFrom: Omit<Source, "kind"> & { readonly kind: SourceKind | "rule" };
  /** If the severity depends on the context. */
  readonly byContext?: Readonly<Record<string, string>>;
  readonly locked: boolean;
  /** The config turns it off, and that has no effect. */
  readonly keptOn?: true;
  /** Undefined without a gate. */
  readonly mandatory?: boolean;
}

interface ShownPack extends Partial<Place> {
  readonly name: string;
  readonly kind: "built-in" | "local" | "npm" | "spectral";
  readonly version?: string;
  /** How many of its rules run, and how many severities it decides. Null if the description can't be read. */
  readonly rules: number | null;
  readonly severities: number | null;
  /** False if nothing in it is for the format and version of this API. */
  readonly applies: boolean | null;
}

interface ShownGate extends Place {
  readonly acceptBreaking: boolean;
  readonly requireBase: boolean;
  readonly mandatory: readonly {
    readonly entry: string;
    /** The command that looks at it. */
    readonly checkedBy: "check" | "diff" | "verify";
    /** Those that it stands for here. */
    readonly rules: readonly string[] | null;
    /** False if there is nothing in it for this API. */
    readonly applies: boolean | null;
  }[];
}

interface ShownApi {
  readonly api: string;
  readonly format: string | null;
  readonly version: string | null;
  /** Why no rule can run. */
  readonly problems: readonly (Partial<Place> & { readonly message: string })[];
  readonly entry?: string;
  readonly files?: readonly string[];
  readonly kong?: readonly string[];
  readonly ruleset: string | null;
  readonly packs: readonly ShownPack[];
  /** Those that run. Null if the description can't be read. */
  readonly rules: readonly ShownRule[] | null;
  readonly off: readonly ShownRule[] | null;
  /** Rules of the project, and rules that it sets a severity for, that aren't for this API. */
  readonly notApplicable: readonly (Missing & { readonly id: string })[] | null;
  readonly gate: ShownGate | null;
  readonly baseline: { readonly file: string; readonly exists: boolean };
  readonly waivers: { readonly file: string; readonly exists: boolean };
}

export interface ExplainOptions {
  readonly names: readonly string[];
  readonly format: "text" | "json";
  readonly context: string;
  /** In text: also list the built-in rules as they are. */
  readonly all: boolean;
  /** Only what becomes of this rule. */
  readonly rule?: string;
}

export async function explainApis(config: ProjectConfig, options: ExplainOptions): Promise<{ report: string; errors: string; code: 0 | 3 }> {
  const base = options.format === "json" ? fileURLToPath(config.root) : process.cwd();
  const path = (uri: string): string => {
    try {
      return displayPath(uri, base);
    } catch {
      return uri; // a `%` in a name of the config isn't always a code
    }
  };
  // Nothing is written: this only reads
  const views = await prepare(config, options.names, { readOnly: true, context: options.context });
  const found = new Map<string, ShownApi>();
  for (const view of views) {
    const plans = await planView(view, { host, context: options.context }, (v, rules) => verifyGates(v.config, v.run, rules, { context: options.context, recommended: v.run.recommended }));
    view.run.apis.forEach((spec, i) => found.set(spec.id, shownApi(view, spec, plans[i] as ApiPlan, path)));
  }
  let apis = [...new Set(options.names)].flatMap((name) => found.get(name) ?? []);
  let code: 0 | 3 = apis.some((a) => a.problems.length > 0) ? 3 : 0;
  let errors = "";
  const { rule } = options;
  if (rule !== undefined) {
    apis = apis.map((a) => only(a, rule));
    for (const a of apis) {
      if (a.rules === null || [a.rules, a.off, a.notApplicable].some((list) => list !== null && list.length > 0)) continue;
      const known = [...(found.get(a.api)?.rules ?? []), ...(found.get(a.api)?.off ?? [])].map((r) => r.id);
      const near = similarRules(rule, [...new Set([...known, ...builtInRules().keys()])]);
      errors += `${visible(`apiward: ${a.api} has no rule ${rule}${near.length > 0 ? `; did you mean ${near.join(" or ")}?` : ""}`)}\n`;
      code = 3;
    }
  }
  const notes = notesOf(views);
  const report =
    options.format === "json"
      ? // JSON leaves some control characters as they are
        `${JSON.stringify({ version: 1, root: config.root, config: path(config.uri), context: options.context, ...(rule !== undefined ? { rule } : {}), apis, notes }, null, 2).replace(/[\u007f-\u009f\u2028\u2029]/g, visible)}\n`
      : [...apis.flatMap((a) => (rule === undefined ? apiText(a, options) : ruleText(a, options.context))), ...(rule === undefined ? notesText(notes) : [])].map((l) => `${visible(l)}\n`).join("");
  return { report, errors, code };
}

function only(api: ShownApi, id: string): ShownApi {
  if (api.rules === null || api.off === null || api.notApplicable === null || api.format === null || api.version === null) return api;
  const is = (r: { readonly id: string }) => r.id === id;
  const [rules, off, notApplicable] = [api.rules.filter(is), api.off.filter(is), api.notApplicable.filter(is)];
  const missing = rules.length + off.length + notApplicable.length > 0 ? undefined : whyMissing(id, api.format, api.version);
  return { ...api, rules, off, notApplicable: missing === undefined ? notApplicable : [{ id, ...missing }] };
}

function placeIn(doc: ProjectConfig["doc"], pointer: readonly string[], path: (uri: string) => string): Place {
  for (let n = pointer.length; n > 0; n--) {
    const node = at(doc.root, pointer.slice(0, n));
    if (node !== undefined) return { file: path(doc.uri), line: positionAt(doc, node.range.start).line };
  }
  return { file: path(doc.uri) };
}

const byId = (a: { readonly id: string }, b: { readonly id: string }) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

function shownApi(view: View, spec: ApiSpec, plan: ApiPlan, path: (uri: string) => string): ShownApi {
  const { config, run } = view;
  const api = config.apis.find((a) => a.id === spec.id) as ProjectConfig["apis"][number];
  const packOf = new Map(view.packs.flatMap((p) => p.hashed.map((file) => [pathToFileURL(file).href, p.manifest.name] as const)));
  const sourceOf = (uri: string): Source => {
    const pack = packOf.get(uri);
    return pack !== undefined ? { kind: "pack", name: pack, file: path(uri) } : { kind: view.rulesets.includes(uri) ? "spectral" : "config", file: path(uri) };
  };
  const from = ({ origin, rule }: PlannedRule): Source => {
    if (origin.kind === "specification") return { kind: "specification" };
    if (origin.kind === "built-in") return { kind: "built-in", name: `apiward:${origin.pack}` };
    if (origin.kind === "tools-limit") return { kind: "tools-limit", ...placeIn(config.doc, ["apis", api.id, "tools"], path) };
    // A pack can name a module in its rules: the rule is the pack's, wherever the code is
    const declared = run.modules.find((m) => m.id === rule.meta.id && m.module === rule.source)?.declaredIn;
    const uri = (declared !== config.uri ? declared : undefined) ?? rule.source ?? config.uri;
    const at = origin.kind === "api" ? ["apis", api.id] : viewPointer(config);
    const source = { ...sourceOf(uri), ...(uri === config.uri ? placeIn(config.doc, [...at, "rules", rule.meta.id], path) : {}) };
    return origin.kind === "api" ? { ...source, kind: "api" } : source;
  };
  const severityFrom = ({ setBy, rule }: PlannedRule): ShownRule["severityFrom"] => {
    if (setBy === "api") return { kind: "api", ...placeIn(config.doc, ["apis", api.id, "rules", rule.meta.id], path) };
    const layer: RuleLayer | undefined = setBy === "project" ? run.overridesFrom.get(rule.meta.id) : undefined;
    return layer === undefined ? { kind: "rule" } : { ...sourceOf(layer.uri), ...placeIn(layer.doc, [...layer.pointer, rule.meta.id], path) };
  };
  const gate = gateFor(config, api.id);
  const shownRule = (p: PlannedRule): ShownRule => ({
    id: p.rule.meta.id,
    category: p.rule.meta.category,
    severity: p.severity,
    from: from(p),
    severityFrom: severityFrom(p),
    ...(typeof p.setting === "string" ? {} : { byContext: p.setting }),
    locked: p.rule.meta.locked === true,
    ...(p.keptOn ? { keptOn: true } : {}),
    ...(gate !== undefined && p.severity !== "off" ? { mandatory: gate.mandatory.some((m) => asksFor(m, p.rule.meta.id, p.severity)) } : {}),
  });

  const usable = plan.rules?.filter((p) => p.notFor === undefined).map(shownRule).sort(byId);
  const rules = usable?.filter((r) => r.severity !== "off") ?? null;
  const pack = packs.find((p) => p.id === plan.format);
  const shownPack = (about: Pick<ShownPack, "name" | "kind" | "version" | "file">, owns: (s: ShownRule["severityFrom"]) => boolean): ShownPack => {
    if (usable === undefined) return { ...about, rules: null, severities: null, applies: null };
    const severities = usable.filter((r) => owns(r.severityFrom)).length;
    return { ...about, rules: usable.filter((r) => r.severity !== "off" && owns(r.from)).length, severities, applies: severities > 0 || usable.some((r) => owns(r.from)) };
  };
  return {
    api: spec.id,
    format: plan.format ?? spec.format ?? null,
    version: plan.version ?? null,
    problems: plan.stopped === undefined ? [] : problemsOf(plan.stopped, spec, path),
    ...(spec.entry !== undefined ? { entry: path(spec.entry) } : {}),
    ...(spec.files !== undefined ? { files: spec.files.map(path) } : {}),
    ...(spec.companions !== undefined ? { kong: spec.companions.map(path) } : {}),
    ruleset: config.ruleset ?? null,
    packs: [
      ...[...(run.recommended ? ["recommended"] : []), ...run.optional].map((name) => shownPack({ name: `apiward:${name}`, kind: "built-in" }, (s) => s.kind === "built-in" && s.name === `apiward:${name}`)),
      ...view.packs.map((p) => {
        const files = new Set(p.hashed.map((file) => path(pathToFileURL(file).href)));
        const [manifest = p.dir] = p.hashed;
        return shownPack({ name: p.manifest.name, kind: p.source, version: p.manifest.version, file: path(pathToFileURL(manifest).href) }, (s) => s.kind === "pack" && s.file !== undefined && files.has(s.file));
      }),
      ...view.rulesets.map((uri) => shownPack({ name: path(uri), kind: "spectral", file: path(uri) }, (s) => s.kind === "spectral" && s.file === path(uri))),
    ],
    rules,
    off: usable?.filter((r) => r.severity === "off") ?? null,
    notApplicable: plan.rules === undefined || plan.format === undefined || plan.version === undefined ? null : notApplicable(plan.rules, plan.format, plan.version, [run.overrides, spec.overrides ?? new Map()]),
    gate:
      gate === undefined
        ? null
        : {
            ...placeIn(config.doc, api.gate !== undefined ? ["apis", api.id, "gate"] : [...viewPointer(config), "gate"], path),
            acceptBreaking: gate.acceptBreaking,
            requireBase: gate.requireBase,
            mandatory: gate.mandatory.map((entry) => {
              const known = pack !== undefined && plan.rules !== undefined;
              if (entry === BREAKING_CHANGES) return { entry, checkedBy: "diff", rules: [], applies: known ? pack.diff !== undefined : null };
              if (trafficRulesIn({ ...gate, mandatory: [entry] }).length > 0) {
                const mine = trafficRulesFor(entry, known ? pack : undefined);
                return { entry, checkedBy: "verify", rules: mine, applies: known ? mine.length > 0 : null };
              }
              const mine = rules && [...new Set(rules.filter((r) => asksFor(entry, r.id, r.severity)).map((r) => r.id))];
              return { entry, checkedBy: "check", rules: mine, applies: mine && mine.length > 0 };
            }),
          },
    baseline: fileAt(api.baseline, path),
    waivers: fileAt(config.waivers, path),
  };
}

function fileAt(uri: string, path: (uri: string) => string): ShownApi["baseline"] {
  let exists = false;
  try {
    exists = existsSync(fileURLToPath(uri));
  } catch {
    // Not a name that a file can have, and `check` finds none either
  }
  return { file: path(uri), exists };
}

function problemsOf(stopped: NonNullable<ApiPlan["stopped"]>, spec: ApiSpec, path: (uri: string) => string): ShownApi["problems"] {
  const uris = [...(spec.entry !== undefined ? [spec.entry] : []), ...(spec.files ?? []), ...(spec.companions ?? [])];
  const readable = (message: string) => uris.reduce((m, uri) => m.replaceAll(uri, () => path(uri)), message);
  const found = [
    ...stopped.toolErrors.map((e) => ({ message: readable(e) })),
    ...stopped.issues.filter((i) => i.severity === "error").map((i) => ({ message: i.message, file: path(i.location.uri), line: i.location.range.start.line })),
  ];
  return found.length > 0 ? found : [{ message: "the description can't be read; apiward check says more" }];
}

/** Rules of the project for other formats, and severities for rules that don't run here. What is misspelled is in the notes. */
function notApplicable(planned: readonly PlannedRule[], format: string, version: string, settings: readonly ReadonlyMap<string, SeveritySetting>[]): NonNullable<ShownApi["notApplicable"]> {
  const out = new Map<string, Missing & { readonly id: string }>();
  const runs = new Set(planned.filter((p) => p.notFor === undefined).map((p) => p.rule.meta.id));
  for (const { rule, notFor } of planned) {
    const { id, formats, versions } = rule.meta;
    if (notFor !== undefined && !runs.has(id)) out.set(id, { id, why: notFor, needs: (notFor === "format" ? formats : versions) ?? [] });
  }
  for (const id of settings.flatMap((s) => [...s].flatMap(([id, setting]) => (setting === "off" ? [] : [id])))) {
    const missing = runs.has(id) || out.has(id) ? undefined : whyMissing(id, format, version);
    if (missing !== undefined) out.set(id, { id, ...missing });
  }
  return [...out.values()].sort(byId);
}

// ---------------------------------------------------------------------------
// Text

const FORMATS: Readonly<Record<string, string>> = { openapi: "OpenAPI", graphql: "GraphQL" };
const formatName = (id: string) => FORMATS[id] ?? id;
const SEVERITIES: readonly Severity[] = ["error", "warn", "info", "hint"];
const MOST_FILES = 5;

const count = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;
const placeText = (p: Partial<Place>) => `${p.file ?? ""}${p.line !== undefined ? `:${p.line}` : ""}`;
const nameOf = (a: ShownApi) => (a.format === null ? "this API" : `${formatName(a.format)}${a.version !== null ? ` ${a.version}` : ""}`);

function sourceText(s: Source): string {
  if (s.kind === "specification") return "specification";
  if (s.kind === "built-in") return s.name ?? "";
  if (s.kind === "tools-limit") return `tools.maxCharacters in ${placeText(s)}`;
  return s.name !== undefined ? `${s.name} (${placeText(s)})` : placeText(s);
}

const severities = (rules: readonly ShownRule[]) => SEVERITIES.flatMap((s) => {
  const n = rules.filter((r) => r.severity === s).length;
  return n === 0 ? [] : [`${n} ${s}`];
}).join(", ");

const contexts = (r: ShownRule) => (r.byContext === undefined ? "" : ` (${Object.entries(r.byContext).map(([context, s]) => `${context}: ${s}`).join(", ")})`);

/** Where the severity is set, unless the rule has its own. */
function severityText(r: ShownRule): string | undefined {
  if (r.severityFrom.kind === "rule") return r.byContext === undefined ? undefined : `its own severities${contexts(r)}`;
  return `${r.keptOn ? "it can't be turned off, which it is in" : "severity from"} ${placeText(r.severityFrom)}${contexts(r)}`;
}

function missingText({ why, needs }: Missing): string {
  if (why === "format") return `only for ${needs.map(formatName).join(" and ")}`;
  if (why === "version") return `only for version ${needs.join(", ")}`;
  if (why === "verify") return "only apiward verify looks at it";
  return why === "pack" ? `needs ${needs.join(" or ")} in extends` : `needs ${needs.join(" or ")} in this API`;
}

/** Columns with two spaces between them. */
function table(rows: readonly (readonly string[])[], indent: string): string[] {
  const widths: number[] = [];
  for (const row of rows) row.forEach((cell, i) => void (widths[i] = Math.max(widths[i] ?? 0, cell.length)));
  return rows.map((row) => `${indent}${row.map((cell, i) => cell.padEnd(widths[i] ?? 0)).join("  ")}`.trimEnd());
}

function packText(p: ShownPack, api: ShownApi): readonly string[] {
  const name = `${p.name}${p.version !== undefined ? ` ${p.version}` : ""}`;
  const where = p.file !== undefined && p.file !== p.name ? ` (${p.file})` : "";
  if (p.rules === null || p.severities === null) return [name, where.trim()];
  if (p.applies === false) return [name, `${p.kind === "built-in" ? "no rules" : "nothing of its own"} for ${nameOf(api)}${where}`];
  return [name, `${[...(p.rules > 0 || p.severities === 0 ? [count(p.rules, "rule")] : []), ...(p.severities > 0 ? [`${p.severities} ${p.severities === 1 ? "severity" : "severities"}`] : [])].join(", ")}${where}`];
}

function gateText(api: ShownApi): string[] {
  const { gate } = api;
  if (gate === null) return ["  Gate: none, so errors and breaking changes fail"];
  const what = (m: ShownGate["mandatory"][number]): string => {
    if (m.applies === false && m.checkedBy === "verify") return `apiward verify can't check it for ${nameOf(api)}, so it fails there`;
    if (m.applies === false) return m.checkedBy === "check" ? "none of these rules runs for this API" : `apiward ${m.checkedBy} can't look at ${nameOf(api)}`;
    if (m.checkedBy === "diff") return `not known here: needs an earlier version (apiward diff --base <git-ref>)${gate.requireBase ? "; without one, a precheck of the service fails" : ""}`;
    if (m.checkedBy === "verify") return "not known here: needs recorded traffic (apiward verify)";
    return m.rules === null || (m.rules.length === 1 && m.rules[0] === m.entry) ? "" : `${count(m.rules.length, "rule")}${m.entry === "specification" ? " with the severity error" : ""}`;
  };
  return [`  Gate: only these fail (${placeText(gate)})`, ...table(gate.mandatory.map((m) => [m.entry, what(m)]), "    ")];
}

function apiText(api: ShownApi, options: ExplainOptions): string[] {
  const { rules, off, notApplicable } = api;
  const files = api.files ?? (api.entry !== undefined ? [api.entry] : []);
  const about: (readonly [string, readonly string[]])[] = [
    ["Description", [...files.slice(0, MOST_FILES), ...(files.length > MOST_FILES ? [`and ${files.length - MOST_FILES} more`] : [])]],
    ["Kong files", api.kong ?? []],
    ["Rule set", [api.ruleset ?? "none: the rules of the project"]],
    ["Extends", api.packs.length === 0 ? ["nothing"] : table(api.packs.map((p) => packText(p, api)), "")],
    ["Baseline", [`${api.baseline.file}${api.baseline.exists ? "" : " (no such file)"}`]],
    ["Waivers", [`${api.waivers.file}${api.waivers.exists ? "" : " (no such file)"}`]],
  ];
  const lines = [`${api.api}${api.format === null ? "" : `: ${nameOf(api)}`}`, ...about.flatMap(([title, values]) => values.map((v, i) => `  ${(i === 0 ? `${title}:` : "").padEnd(13)}${v}`)), ""];
  if (rules === null || off === null || notApplicable === null) {
    lines.push("  ✖ No rule can run:", ...problemLines(api), "");
  } else {
    lines.push(`  ${count(rules.length, "rule")} ${rules.length === 1 ? "runs" : "run"} with the context ${options.context}: ${severities(rules)}`);
    const groups = new Map<string, ShownRule[]>();
    for (const r of rules) {
      const { line, ...file } = r.from;
      const key = sourceText(r.from.kind === "tools-limit" ? r.from : file);
      groups.set(key, [...(groups.get(key) ?? []), r]);
    }
    const own = (r: ShownRule) => r.from.kind !== "specification" && r.from.kind !== "built-in";
    // The built-in ones first, and then those of the project
    const order = (rs: readonly ShownRule[]) => (rs[0]?.from.kind === "specification" ? 0 : rs[0] !== undefined && own(rs[0]) ? 2 : 1);
    lines.push(...table([...groups].sort((a, b) => order(a[1]) - order(b[1])).map(([name, rs]) => [String(rs.length).padStart(3), name, severities(rs)]), "    "), "");
    const listed = (options.all ? [...rules] : rules.filter((r) => own(r) || r.severityFrom.kind !== "rule")).sort((a, b) => SEVERITIES.indexOf(a.severity as Severity) - SEVERITIES.indexOf(b.severity as Severity));
    const row = (r: ShownRule) => [r.severity, r.id, [sourceText(r.from), severityText(r)].filter((t) => t !== undefined).join("; ")];
    if (listed.length > 0) lines.push(options.all ? "  Rules:" : "  Rules of the project, and those with a severity that it sets:", ...table(listed.map(row), "    "), "");
    if (off.length > 0) lines.push("  Turned off:", ...table(off.map((r) => [r.id, `${sourceText(r.from)}; ${severityText(r) ?? "off unless the project sets a severity"}`]), "    "), "");
    if (notApplicable.length > 0) lines.push("  Not for this API:", ...table(notApplicable.map((r) => [r.id, missingText(r)]), "    "), "");
    if (listed.length < rules.length) lines.push(`  ${listed.length === 0 ? "These" : `The other ${rules.length - listed.length}`} are built-in rules as they are; --all lists them`, "");
  }
  return [...lines, ...gateText(api), ""];
}

const problemLines = (api: ShownApi) => [
  ...api.problems.slice(0, MOST_FILES).map((p) => `    ${p.file !== undefined ? `${placeText(p)}: ` : ""}${p.message}`),
  ...(api.problems.length > MOST_FILES ? [`    and ${api.problems.length - MOST_FILES} more; apiward check lists them`] : []),
];

function ruleText(api: ShownApi, context: string): string[] {
  if (api.rules === null) return [`${api.api}: no rule can run`, ...problemLines(api)];
  return [
    ...[...api.rules, ...(api.off ?? [])].flatMap((r) => [
      `${api.api}: ${r.id} ${r.severity === "off" ? "is turned off" : `runs as ${r.severity}`} with the context ${context}`,
      `  Rule:      ${sourceText(r.from)}`,
      `  Severity:  ${severityText(r)?.replace(/^severity /, "") ?? "its own"}`,
      ...(r.mandatory !== undefined ? [`  Mandatory: ${r.mandatory ? "yes" : "no"}`] : []),
    ]),
    ...(api.notApplicable ?? []).map((r) => `${api.api}: ${r.id} doesn't run: ${missingText(r)}`),
  ];
}

const notesText = (notes: readonly string[]) => (notes.length === 0 ? [] : ["Notes about the config:", ...notes.map((n) => `  ${n}`)]);
