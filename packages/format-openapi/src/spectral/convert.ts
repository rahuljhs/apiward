/**
 * `apiward import spectral`: a Spectral ruleset → an Apiward rule pack.
 *
 * A rule is either converted with the same meaning or listed with the reason it
 * wasn't; every converted rule has been compiled, so the pack always loads.
 */
import { compileRules, parseYaml, positionAt, resolveUri, toValue, type Document } from "@apiward/engine";
import { ALIASES, BUILT_IN, type Severity } from "./builtin.ts";
import { translatePath, Unsupported } from "./jsonpath.ts";

export class RulesetError extends Error {}

export interface Conversion {
  /** Pack rules in order: definitions and severities. */
  readonly rules: ReadonlyMap<string, unknown>;
  /** Ids in `rules` that come from the ruleset's own rules, by Spectral name. */
  readonly converted: ReadonlyMap<string, string>;
  /** Spectral built-ins that Apiward checks itself, or that were written out. */
  readonly builtIn: readonly string[];
  readonly skipped: readonly { readonly rule: string; readonly reason: string }[];
  readonly notes: readonly string[];
  /** Whether the pack needs `apiward:recommended`. */
  readonly recommended: boolean;
  /** Recommended rules without a Spectral counterpart, turned off to keep the same checks. */
  readonly extra: readonly string[];
  /** Every file that was read. */
  readonly files: readonly string[];
}

/** Names that Apiward's own rules have, or that would look like it. */
const RESERVED = /^(?:oas\d*|swagger2|asyncapi\d*|graphql|arazzo\d*|proto|apiward|kong|json|yaml|diff)$/;

export const isNamespace = (name: string): boolean => /^[a-z][a-z0-9-]*$/.test(name) && !RESERVED.test(name);

/** What comes before the names of a ruleset's rules: "payments" for payments.spectral.yaml, "spectral" for .spectral.yaml. */
export function namespaceOf(file: string): string {
  const name = basename(file)
    .replace(/\.[^.]+$/, "")
    .toLowerCase()
    .replace(/(^|[^a-z0-9])spectral(?=[^a-z0-9]|$)/g, "$1")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
  return isNamespace(name) ? name : "spectral";
}

/** Where rulesets come from: a disk, or the files in a browser. */
export interface RulesetFiles {
  /** The text of a file, or undefined if there is none. */
  readonly read: (uri: string) => string | undefined;
  /** How messages call a file. */
  readonly name: (uri: string) => string;
}

const basename = (uri: string): string => uri.replace(/^.*[\\/]/, "");

type Json = Record<string, unknown>;
type Mode = "recommended" | "all" | "off";

interface Loaded {
  readonly definition: Json;
  severity: Severity;
  /** Severity it has when another ruleset turns it on. */
  readonly onSeverity: Severity;
  readonly aliases: Json;
  readonly functions: ReadonlySet<string>;
}

interface State {
  readonly rules: Map<string, Loaded>;
  /** Severity per Spectral built-in; set when the ruleset extends spectral:oas. */
  readonly builtIn: Map<string, Severity>;
  oas: boolean;
  readonly skipped: Map<string, string>;
  readonly notes: Set<string>;
  readonly files: Set<string>;
  readonly from: RulesetFiles;
}

const SEVERITIES: readonly Severity[] = ["error", "warn", "info", "hint"];

function isMap(x: unknown): x is Json {
  return typeof x === "object" && x !== null && !Array.isArray(x);
}

function list(x: unknown): unknown[] {
  return x === undefined ? [] : Array.isArray(x) ? x : [x];
}

function severityOf(x: unknown): Severity | undefined {
  if (typeof x === "number") return SEVERITIES[x] ?? (x === -1 ? "off" : undefined);
  if (x === false) return "off";
  if (typeof x === "string" && (x === "off" || (SEVERITIES as readonly string[]).includes(x))) return x as Severity;
  return undefined;
}

export function convertRuleset(uri: string, from: RulesetFiles, options: { readonly namespace: string; readonly recommendedRules: readonly string[] }): Conversion {
  const state: State = { rules: new Map(), builtIn: new Map(), oas: false, skipped: new Map(), notes: new Set(), files: new Set(), from };
  load(uri, "recommended", state, [], {});

  const rules = new Map<string, unknown>();
  const converted = new Map<string, string>();
  const skipped: { rule: string; reason: string }[] = [...state.skipped].map(([rule, reason]) => ({ rule, reason }));
  const notes = new Set(state.notes);
  const skip = (rule: string, reason: string) => void skipped.push({ rule, reason });

  // Built-in rules
  const builtIn: string[] = [];
  const wanted = new Map<string, Severity>(); // apiward/<rule>
  if (state.builtIn.size > 0) {
    for (const [name, severity] of state.builtIn) {
      const b = BUILT_IN[name];
      if (b === undefined) continue;
      if (b.compliance !== undefined) {
        if (severity !== "off") builtIn.push(name);
        else notes.add(`${name} is off in the ruleset, but the specification check that covers it (${b.compliance}) always runs; waive single issues instead`);
      } else if (b.recommended !== undefined) {
        for (const rule of typeof b.recommended === "string" ? [b.recommended] : b.recommended) wanted.set(`apiward/${rule}`, severity);
        if (severity !== "off") builtIn.push(name);
      } else if (severity !== "off") {
        if (b.definition !== undefined) {
          rules.set(`${options.namespace}/${name}`, { ...b.definition, severity, formats: ["openapi"], ...(name.startsWith("oas3") ? { versions: ["3"] } : {}) });
          builtIn.push(name);
        } else skip(name, b.missing ?? "no equivalent");
      }
    }
  }
  const recommended = [...wanted.values()].some((s) => s !== "off");
  const extra = recommended ? options.recommendedRules.filter((id) => !wanted.has(id)) : [];
  const severities = new Map<string, unknown>(recommended ? [...wanted, ...extra.map((id) => [id, "off"] as const)] : []);

  // The ruleset's own rules
  for (const [name, rule] of state.rules) {
    try {
      const made = convertRule(name, rule, options.namespace, uri, notes);
      for (const [id, def] of made) {
        let unique = id;
        for (let n = 2; rules.has(unique); n++) unique = `${id}-${n}`;
        rules.set(unique, def);
        converted.set(unique, name);
      }
    } catch (err) {
      if (!(err instanceof Unsupported)) throw err;
      skip(name, err.message);
    }
  }
  return { rules: new Map([...severities, ...rules]), converted, builtIn, skipped, notes: [...notes], recommended, extra, files: [...state.files] };
}

// ---------------------------------------------------------------------------
// Loading

function load(uri: string, mode: Mode, state: State, from: readonly string[], inherited: Json): Json {
  if (from.includes(uri)) throw new RulesetError(`rulesets extend each other in a cycle: ${[...from, uri].map(basename).join(" → ")}`);
  if (/\.(?:[cm]?[jt]s)$/.test(uri)) throw new RulesetError(`${basename(uri)} is a program, not data, and the importer never runs a ruleset's code; import a YAML or JSON version of it`);
  const name = state.from.name(uri);
  const text = state.from.read(uri);
  if (text === undefined) throw new RulesetError(`ruleset not found: ${name}`);
  state.files.add(uri);
  const parsed = parseYaml(text, uri);
  const [problem] = parsed.diagnostics;
  if (parsed.doc === undefined || problem !== undefined) {
    const at = problem?.start !== undefined ? positionAt({ uri, text, root: { kind: "scalar", value: null, range: { file: uri, start: 0, end: 0 } } }, problem.start) : undefined;
    throw new RulesetError(`${name}${at ? `:${at.line}:${at.column}` : ""}: ${problem?.message ?? "can't be read"}`);
  }
  const ruleset = toValue(parsed.doc.root);
  if (!isMap(ruleset)) throw new RulesetError(`${name} is not a ruleset (a map with rules: or extends:)`);

  const aliases: Json = { ...inherited };
  const ext = ruleset["extends"];
  const entries = Array.isArray(ext) && ext.length === 2 && typeof ext[0] === "string" && ["off", "all", "recommended"].includes(ext[1] as string) ? [ext] : list(ext);
  for (const entry of entries) {
    const [ref, as] = Array.isArray(entry) ? entry : [entry, "recommended"];
    const sub: Mode = as === "all" || as === "off" ? as : "recommended";
    if (typeof ref !== "string") continue;
    if (ref === "spectral:oas") {
      state.oas = true;
      Object.assign(aliases, ALIASES);
      for (const [name, b] of Object.entries(BUILT_IN)) {
        state.builtIn.set(name, sub === "off" || (b.optional && sub !== "all") ? "off" : (b.severity ?? "warn"));
      }
    } else if (ref.startsWith("spectral:")) {
      state.notes.add(`${ref} was left out: Apiward doesn't check that format yet`);
    } else if (/^\.{0,2}\//.test(ref) || state.from.read(resolveUri(uri, ref)) !== undefined) {
      Object.assign(aliases, load(resolveUri(uri, ref), sub, state, [...from, uri], {}));
    } else {
      state.skipped.set(`extends: ${ref}`, "rulesets from npm or a URL are not downloaded; save it next to this one and extend the file");
    }
  }
  if (isMap(ruleset["aliases"])) Object.assign(aliases, ruleset["aliases"]);
  const functions = new Set(list(ruleset["functions"]).map((f) => String(Array.isArray(f) ? f[0] : f)));

  for (const key of ["overrides", "except"]) {
    const n = isMap(ruleset[key]) ? Object.keys(ruleset[key]).length : list(ruleset[key]).length;
    if (n > 0) state.skipped.set(key, `${n} ${n === 1 ? "entry" : "entries"} for single files or places; use rules: under an API, or waivers, in .apiward.yaml`);
  }

  for (const [name, value] of Object.entries(isMap(ruleset["rules"]) ? ruleset["rules"] : {})) {
    if (isMap(value) && (value["given"] !== undefined || value["then"] !== undefined)) {
      const own = severityOf(value["severity"]) ?? "warn";
      const on = own === "off" ? "warn" : own;
      const enabled = mode === "all" || (mode === "recommended" && value["recommended"] !== false);
      state.rules.delete(name);
      state.rules.set(name, { definition: value, severity: enabled ? own : "off", onSeverity: on, aliases, functions });
      state.builtIn.delete(name);
      continue;
    }
    const raw = isMap(value) ? value["severity"] : value;
    const known = state.rules.get(name);
    const severity = raw === true || raw === "on" ? (known?.onSeverity ?? BUILT_IN[name]?.severity ?? "warn") : severityOf(raw);
    if (severity === undefined) state.skipped.set(name, "not a severity or a rule with given and then");
    else if (known !== undefined) known.severity = severity;
    else if (BUILT_IN[name] !== undefined) state.builtIn.set(name, severity);
    else if (severity === "off") continue;
    else if (name.startsWith("oas2-") || name.startsWith("asyncapi-") || name.startsWith("arazzo-")) state.skipped.set(name, "for a format Apiward doesn't check yet");
    else state.skipped.set(name, "only a severity; the ruleset that defines it wasn't imported");
  }
  return aliases;
}

// ---------------------------------------------------------------------------
// One rule

const CORE = new Set(["truthy", "falsy", "defined", "undefined", "pattern", "casing", "enumeration", "length", "schema", "xor", "or", "alphabetical"]);

function convertRule(name: string, rule: Loaded, namespace: string, baseUri: string, notes: Set<string>): Map<string, unknown> {
  const d = rule.definition;
  const formats = list(d["formats"]).map((f) => String(f).replace(/[._-]/g, ""));
  const openapi = formats.filter((f) => /^oas[23]/.test(f));
  if (formats.length > 0 && openapi.length === 0) throw new Unsupported(`for ${formats.join(", ")}, which Apiward doesn't check yet`);
  let versions = [...new Set(openapi.map((f) => ({ oas2: "2.0", oas3: "3" })[f] ?? f.slice(3).split("").join(".")))].sort();
  if (versions.includes("2.0") && versions.includes("3")) versions = [];
  const family = versions.length === 1 && versions[0] === "2.0" ? 2 : 3;

  const thens = list(d["then"]).filter(isMap);
  if (thens.length === 0) throw new Unsupported('no "then"');
  const places = list(d["given"]).flatMap((g) => expand(String(g), rule.aliases, family, []));
  if (places.length === 0) throw new Unsupported('no "given"');
  const paths = places.map((p) => translatePath(p));
  for (const p of paths) for (const n of p.notes) notes.add(`${name}: ${n}`);
  const given = (suffix = ""): string | string[] => {
    const all = [...new Set(paths.map((p) => `${p.path}${suffix}${p.keys ? "~" : ""}`))];
    return all.length === 1 ? (all[0] as string) : all;
  };

  // In Spectral `field: "@key"` checks every key of the selected object; here that is a selector.
  const onKeys = thens.filter((t) => t["field"] === "@key");
  const onValues = thens.filter((t) => t["field"] !== "@key");
  if (onKeys.length > 0 && paths.some((p) => p.keys)) throw new Unsupported("@key on a path that selects keys");

  const description = typeof d["description"] === "string" && d["description"].trim() !== "" ? d["description"].trim() : undefined;
  const common = {
    message: typeof d["message"] === "string" && d["message"].trim() !== "" ? d["message"] : (description ?? "{{property}}: {{error}}"),
    ...(description !== undefined ? { description } : {}),
    severity: rule.severity,
    formats: ["openapi"],
    ...(versions.length > 0 ? { versions } : {}),
    ...(typeof d["documentationUrl"] === "string" ? { docs: d["documentationUrl"] } : {}),
    ...(d["resolved"] === false ? { resolved: false } : {}),
  };
  const safe = name.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^[^A-Za-z0-9]+/, "") || "rule";
  const out = new Map<string, unknown>();
  const add = (id: string, g: string | string[], then: unknown[]) => {
    const def = { ...common, given: g, then: then.length === 1 ? then[0] : then };
    const { errors } = compileRules({ [id]: def }, { baseUri, formats: ["openapi"] });
    if (errors.length > 0) throw new Unsupported((errors[0] as { message: string }).message.replace(`${id}: `, ""));
    out.set(id, def);
  };
  const id = `${namespace}/${safe}`;
  if (onValues.length > 0) add(id, given(), onValues.flatMap((t) => withPresence(convertThen(t, rule.functions))));
  if (onKeys.length > 0) {
    const keyed = paths.map((p) => `${p.path}[*]~`);
    add(onValues.length > 0 ? `${id}-keys` : id, keyed.length === 1 ? (keyed[0] as string) : keyed, onKeys.map(({ field: _field, ...t }) => convertThen(t, rule.functions)));
  }
  return out;
}

/** Replace a leading `#Alias` with its paths. */
function expand(given: string, aliases: Json, family: 2 | 3, inside: readonly string[]): string[] {
  const m = /^#([A-Za-z][\w-]*)(.*)$/s.exec(given.trim());
  if (m === null) return [given];
  const [, name, rest] = m as unknown as [string, string, string];
  if (inside.includes(name)) throw new Unsupported(`alias #${name} refers to itself`);
  let target = aliases[name];
  if (target === undefined) throw new Unsupported(`unknown alias #${name}`);
  if (isMap(target)) {
    const variants = list(target["targets"]).filter(isMap);
    const pick = variants.filter((v) => list(v["formats"]).some((f) => String(f).startsWith(`oas${family}`)));
    if (pick.length === 0) throw new Unsupported(`alias #${name} has no ${family === 2 ? "Swagger 2.0" : "OpenAPI 3"} variant`);
    target = pick.flatMap((v) => list(v["given"]));
  }
  return list(target).flatMap((t) => expand(`${String(t)}${rest}`, aliases, family, [...inside, name]));
}

function convertThen(t: Json, custom: ReadonlySet<string>): Json {
  const fn = String(t["function"]);
  if (custom.has(fn) || !CORE.has(fn)) {
    if (fn === "typedEnum" || fn === "unreferencedReusableObject") {
      throw new Unsupported(fn === "typedEnum" ? "uses typedEnum, which has no equivalent" : "uses unreferencedReusableObject; apiward/unused-components checks this");
    }
    throw new Unsupported(`uses the JavaScript function ${fn}; write it as a JavaScript rule (docs/rules.md, Tier 3)`);
  }
  const options = isMap(t["functionOptions"]) ? t["functionOptions"] : undefined;
  const field = t["field"];
  return {
    ...(typeof field === "string" ? { field: convertField(field) } : {}),
    function: fn,
    ...(options !== undefined ? { functionOptions: fn === "schema" ? convertSchema(options) : options } : {}),
  };
}

/** Spectral's `schema` also fails on a missing field; Apiward's checks only what is there. */
function withPresence(then: Json): Json[] {
  return then["function"] === "schema" && then["field"] !== undefined ? [{ field: then["field"], function: "defined" }, then] : [then];
}

function convertField(field: string): string {
  if (/^\$(?:$|[.[])/.test(field)) {
    const p = translatePath(field);
    if (p.keys) throw new Unsupported(`the field ${field} selects keys`);
    return p.path;
  }
  return field.replace(/\[(\d+)\]/g, ".$1").replace(/\[(["'])(.+?)\1\]/g, ".$2").replace(/^\./, "");
}

/** Keywords that mean something else in draft 7 and earlier than in 2020-12, which Apiward validates with. */
function convertSchema(options: Json): Json {
  const { dialect, ...rest } = options;
  const schema = options["schema"];
  const declared = isMap(schema) && typeof schema["$schema"] === "string" ? schema["$schema"] : "";
  const old = dialect === "draft4" || (dialect === undefined || dialect === "auto" ? declared.includes("draft-04") : false);
  const walk = (s: unknown): void => {
    if (Array.isArray(s)) return s.forEach(walk);
    if (!isMap(s)) return;
    if (typeof s["$ref"] === "string" && !s["$ref"].startsWith("#")) throw new Unsupported(`its schema refers to ${s["$ref"]}; copy that schema into the rule`);
    if (!old) {
      for (const k of ["dependencies", "additionalItems", "$recursiveRef"]) if (s[k] !== undefined && !Array.isArray(s[k])) throw new Unsupported(`its schema uses ${k}, which JSON Schema 2020-12 doesn't have`);
      if (Array.isArray(s["items"])) throw new Unsupported("its schema uses a list of items, which is prefixItems in JSON Schema 2020-12");
    }
    Object.values(s).forEach(walk);
  };
  walk(schema);
  if (!isMap(schema)) return rest;
  const { $schema: _dialect, ...plain } = schema;
  return { ...rest, schema: plain, ...(old ? { dialect: "draft-04" } : {}) };
}

// ---------------------------------------------------------------------------
// Writing the pack

export function renderPack(c: Conversion, options: { readonly source: string; readonly name: string }): string {
  const lines = [
    `# Rules imported from ${options.source} by "apiward import spectral".`,
    "# Yours to edit: https://github.com/rahuljhs/apiward/blob/main/docs/rules.md",
    `name: ${JSON.stringify(options.name)}`,
    "version: 1.0.0",
  ];
  if (c.recommended) lines.push("extends:", "  - apiward:recommended");
  if (c.skipped.length > 0) {
    lines.push("", "# Not imported:");
    for (const s of c.skipped) lines.push(`#   ${s.rule}: ${s.reason}`.split("\n").map((l) => l.trim()).filter((l) => l !== "").join(" "));
  }
  lines.push("", c.rules.size === 0 ? "rules: {}" : "rules:");
  const extra = new Set(c.extra);
  let saidExtra = false;
  for (const [id, def] of c.rules) {
    if (!isMap(def)) {
      if (extra.has(id) && !saidExtra) {
        saidExtra = true;
        lines.push("", "  # Apiward checks that Spectral doesn't have: delete a line to turn the rule on");
      }
      lines.push(`  ${id}: ${String(def)}`);
      continue;
    }
    lines.push("", `  ${JSON.stringify(id)}:`);
    for (const [k, v] of Object.entries(def)) {
      if (Array.isArray(v) && k !== "formats" && k !== "versions") lines.push(`    ${k}:`, ...v.map((x) => `      - ${JSON.stringify(x)}`));
      else lines.push(`    ${k}: ${typeof v === "string" && /^[a-z]+$/.test(v) ? v : JSON.stringify(v)}`);
    }
  }
  return `${lines.join("\n")}\n`;
}

// ---------------------------------------------------------------------------
// Using a ruleset as it is

export interface RulesetInUse {
  /** Rules for `compileRules`, with the positions of `doc`. */
  readonly defs: Readonly<Record<string, unknown>>;
  readonly doc: Document;
  /** Whether `apiward:recommended` is needed too. */
  readonly recommended: boolean;
  readonly notes: readonly string[];
  readonly files: readonly string[];
}

/** Throws RulesetError. `recommended`: the recommended rules that Spectral doesn't have are wanted as well. */
export function useRuleset(uri: string, from: RulesetFiles, options: { readonly namespace: string; readonly recommended: boolean; readonly recommendedRules: readonly string[] }): RulesetInUse {
  const found = convertRuleset(uri, from, options);
  const name = from.name(uri);
  // Off for the same result as in Spectral, unless they are asked for
  const off = new Set(options.recommended ? found.extra : []);
  const theirs = found.skipped.filter((s) => Object.hasOwn(BUILT_IN, s.rule)).map((s) => s.rule);
  return {
    defs: Object.fromEntries([...found.rules].filter(([id]) => !off.has(id))),
    doc: parseYaml(from.read(uri) as string, uri).doc as Document,
    recommended: found.recommended,
    files: found.files,
    notes: [
      ...(theirs.length > 0 ? [`${name}: Apiward has no equivalent for ${theirs.length} of Spectral's own rules: ${theirs.join(", ")}`] : []),
      ...found.skipped.filter((s) => !theirs.includes(s.rule)).map((s) => `${name}: ${s.rule} is not checked: ${s.reason}`),
      ...found.notes.map((n) => `${name}: ${n}`),
    ],
  };
}

/** Rules with a namespace are Apiward's, such as acme/summary. */
export function hasApiwardRules(doc: Document | undefined): boolean {
  const rules = doc?.root.kind === "object" ? doc.root.entries.find((e) => e.key === "rules")?.value : undefined;
  return rules?.kind === "object" && rules.entries.length > 0 && rules.entries.every((e) => e.key.includes("/"));
}
