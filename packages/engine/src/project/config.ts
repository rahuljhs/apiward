import { resolveUri } from "../host.ts";
import { at, positionAt, toValue, type Document, type Node, type Position, type PointerSegment } from "../model.ts";
import type { ApiSpec } from "../engine.ts";
import type { Rule, SeveritySetting } from "../rules.ts";
import { compileSchema, type CompiledSchema } from "../schema/index.ts";
import { parseJson } from "../syntax/json.ts";
import { parseYaml } from "../syntax/yaml/index.ts";
import configSchema from "./config-v1.json" with { type: "json" };

/** File names searched for, in order, in the working directory and its parents. */
export const CONFIG_FILES = [".apiward.yaml", ".apiward.yml", ".apiward.json"] as const;

export type ApiStatus = "active" | "deprecated" | "retired";

/** What an API must fulfil to pass; everything else is only reported. */
export interface Gate {
  /** Rule IDs, `acme/*`, `specification` or `breaking-changes`. */
  readonly mandatory: readonly string[];
  /** Whether a request to the service may accept breaking changes with a reason. */
  readonly acceptBreaking: boolean;
  /** Whether a precheck without a `base` to compare with fails. */
  readonly requireBase: boolean;
}

/** Rules for one purpose, such as the descriptions that go to a gateway. Nothing of the project's own rules is in it. */
export interface RuleSet {
  readonly extends: readonly string[];
  readonly rules: Readonly<Record<string, unknown>>;
  readonly gate?: Gate;
  /** The APIs a request may ask for it with, such as `*-gateway`. Left out: all. */
  readonly onlyFor?: readonly string[];
}

/** Which access tokens `apiward serve` accepts. */
export interface OAuth2Settings {
  readonly issuer: string;
  readonly audience: string;
  readonly scopes: readonly string[];
}

export interface ApiConfig {
  readonly id: string;
  readonly format?: string;
  /** Absolute URI of the entry file (entry-plus-references formats). */
  readonly entry?: string;
  /** Globs, relative to the config file, for file-set formats (GraphQL). */
  readonly files?: readonly string[];
  /** Absolute URIs of decK files with the plugins for this API, which `apiward:kong` and the rules for leaked credentials read too. */
  readonly kong?: readonly string[];
  readonly status: ApiStatus;
  readonly sunset?: string;
  readonly supersedes?: string;
  /** Absolute URI of the baseline file. */
  readonly baseline: string;
  /** Raw per-API rule map (overrides or new rules). */
  readonly rules?: Readonly<Record<string, unknown>>;
  /** Replaces the project's gate for this API. */
  readonly gate?: Gate;
  /** The rule set that is used instead of the project's rules. */
  readonly ruleset?: string;
  /** The largest size for `apiward tools`. */
  readonly maxToolCharacters?: number;
  readonly generated: boolean;
}

export interface ProjectConfig {
  /** URI of the config file. */
  readonly uri: string;
  /** Directory URI that relative paths resolve against (ends with "/"). */
  readonly root: string;
  readonly engine?: string;
  readonly extends: readonly string[];
  readonly context: string;
  readonly apis: readonly ApiConfig[];
  readonly shared: readonly string[];
  /** Raw `rules:` map, compiled by the custom-rules compiler. */
  readonly rules: Readonly<Record<string, unknown>>;
  readonly gate?: Gate;
  readonly rulesets: Readonly<Record<string, RuleSet>>;
  /** Settings of `apiward serve`. */
  readonly service: { readonly oauth2?: OAuth2Settings };
  /** Set when this is the part of the config for one rule set (`viewsOf`). */
  readonly ruleset?: string;
  /** Absolute URI of the waivers file. */
  readonly waivers: string;
  readonly remote: { readonly allow: boolean; readonly hosts: readonly string[] };
  readonly output: Readonly<Record<string, readonly string[]>>;
  /** Parsed config document, so later stages can point errors at config positions. */
  readonly doc: Document;
  /** Fields that are set and do nothing yet, such as "mock". */
  readonly unused: readonly string[];
}

/** A problem in the config file itself (exit code 3). */
export interface ConfigError {
  readonly uri: string;
  readonly pointer: string;
  readonly message: string;
  readonly start?: Position;
}

let validator: CompiledSchema | undefined;

/**
 * Parse and validate `.apiward.yaml` / `.apiward.json` text (FR-IN-7, configuration.md). With `settingsOnly`, an
 * API needs no files: the service gets them with each request.
 */
export function loadConfig(text: string, uri: string, options: { readonly settingsOnly?: boolean } = {}): { config?: ProjectConfig; errors: ConfigError[] } {
  const parsed = /\.json$/i.test(uri) ? parseJson(text, uri) : parseYaml(text, uri);
  const doc = parsed.doc;
  const errors: ConfigError[] = parsed.diagnostics.map((d) => ({
    uri,
    pointer: "",
    message: d.message,
    ...(d.start !== undefined && doc ? { start: positionAt(doc, d.start) } : {}),
  }));
  if (doc === undefined || errors.length > 0) return { errors };

  if (doc.root.kind !== "object") {
    return { errors: [{ uri, pointer: "", message: "the config must be a mapping (key: value pairs)", start: positionAt(doc, doc.root.range.start) }] };
  }

  validator ??= compileSchema(configSchema, { dialect: "2020-12", baseUri: configSchema.$id });
  for (const err of validator.validate(doc.root)) {
    errors.push({
      uri,
      pointer: pointerOf(err.instancePointer),
      // `property "x" is not allowed` is reported on x itself; name the parent instead.
      message: `${readable(err.instancePointer.slice(0, err.message.startsWith(`property ${JSON.stringify(String(err.instancePointer.at(-1)))}`) ? -1 : undefined))}${err.message}`,
      start: positionAt(doc, err.instance.range.start),
    });
  }
  if (errors.length > 0) return { errors: dedupe(errors) };

  const raw = toValue(doc.root) as RawConfig;
  const root = uri.slice(0, uri.lastIndexOf("/") + 1);
  const apis: ApiConfig[] = [];
  const ids = new Set(Object.keys(raw.apis ?? {}));
  for (const [id, a] of Object.entries(raw.apis ?? {})) {
    if (a.entry === undefined && a.files === undefined && options.settingsOnly !== true) errors.push(errorAt(doc, ["apis", id], `apis.${id}: needs entry (the main file) or files`));
    if (a.kong !== undefined && a.files !== undefined) errors.push(errorAt(doc, ["apis", id, "kong"], `apis.${id}.kong: only for an API with an entry (OpenAPI)`));
    if (a.supersedes !== undefined && !ids.has(a.supersedes)) {
      errors.push(errorAt(doc, ["apis", id, "supersedes"], `apis.${id}.supersedes: unknown API "${a.supersedes}"`));
    }
    if (a.ruleset !== undefined && !Object.hasOwn(raw.rulesets ?? {}, a.ruleset)) {
      const names = Object.keys(raw.rulesets ?? {});
      errors.push(errorAt(doc, ["apis", id, "ruleset"], `apis.${id}.ruleset: there is no rule set "${a.ruleset}" (${names.length === 0 ? "add it under rulesets" : `there ${names.length === 1 ? "is" : "are"} ${names.join(", ")}`})`));
    }
    if (a.supersedes === id) errors.push(errorAt(doc, ["apis", id, "supersedes"], `apis.${id}: an API can't supersede itself`));
    apis.push({
      id,
      ...(a.format !== undefined ? { format: a.format } : {}),
      ...(a.entry !== undefined ? { entry: resolveUri(root, a.entry) } : {}),
      ...(a.files !== undefined ? { files: a.files } : {}),
      ...(a.kong !== undefined ? { kong: a.kong.map((path) => resolveUri(root, path)) } : {}),
      status: a.status ?? "active",
      ...(a.sunset !== undefined ? { sunset: a.sunset } : {}),
      ...(a.supersedes !== undefined ? { supersedes: a.supersedes } : {}),
      baseline: resolveUri(root, a.baseline ?? `.apiward/baselines/${id}.json`),
      ...(a.rules !== undefined ? { rules: a.rules } : {}),
      ...(a.gate !== undefined ? { gate: gateFrom(a.gate) } : {}),
      ...(a.ruleset !== undefined ? { ruleset: a.ruleset } : {}),
      ...(a.tools?.maxCharacters !== undefined ? { maxToolCharacters: a.tools.maxCharacters } : {}),
      generated: a.generated ?? false,
    });
  }
  const cycle = lineageCycle(apis);
  if (cycle !== undefined) errors.push(errorAt(doc, ["apis", cycle[0] as string, "supersedes"], `supersedes forms a cycle: ${cycle.join(" → ")}`));
  if (errors.length > 0) return { errors };

  return {
    errors: [],
    config: {
      uri,
      root,
      ...(raw.apiward !== undefined ? { engine: raw.apiward } : {}),
      extends: raw.extends ?? ["apiward:recommended"],
      context: raw.context ?? "dev",
      apis,
      shared: raw.shared ?? [],
      rules: raw.rules ?? {},
      ...(raw.gate !== undefined ? { gate: gateFrom(raw.gate) } : {}),
      rulesets: Object.fromEntries(
        Object.entries(raw.rulesets ?? {}).map(([name, s]) => [name, { extends: s.extends ?? [], rules: s.rules ?? {}, ...(s.gate !== undefined ? { gate: gateFrom(s.gate) } : {}), ...(s.onlyFor !== undefined ? { onlyFor: s.onlyFor } : {}) }]),
      ),
      service: raw.service?.oauth2 !== undefined ? { oauth2: { ...raw.service.oauth2, scopes: raw.service.oauth2.scopes ?? [] } } : {},
      waivers: resolveUri(root, raw.waivers ?? ".apiward/waivers.yaml"),
      remote: { allow: raw.remote?.allow ?? false, hosts: raw.remote?.hosts ?? [] },
      output: raw.output ?? {},
      doc,
      unused: [
        ...["formats", "shared", "remote", "output", "mock"].filter((f) => Object.hasOwn(raw, f)),
        ...Object.entries(raw.apis ?? {}).flatMap(([id, a]) => ["generated"].filter((f) => Object.hasOwn(a, f)).map((f) => `apis.${id}.${f}`)),
      ],
    },
  };
}

/**
 * The config once for the project's own rules, and once for each rule set: with its rules, and the APIs that use it.
 * Each of them can be prepared and checked like a config without rule sets.
 */
export function viewsOf(config: ProjectConfig): ProjectConfig[] {
  const { gate: _gate, ...shared } = config;
  return [
    { ...config, apis: config.apis.filter((a) => a.ruleset === undefined) },
    ...Object.entries(config.rulesets).map(([name, set]) => ({ ...shared, ...set, ruleset: name, apis: config.apis.filter((a) => a.ruleset === name) })),
  ];
}

/** Where the rules of a view are in the config file. */
export function viewPointer(view: ProjectConfig): string[] {
  return view.ruleset === undefined ? [] : ["rulesets", view.ruleset];
}

/** What to tell about fields that are accepted and do nothing yet. */
export function unusedFields(config: ProjectConfig): string[] {
  return config.unused.map((f) => `${f} in ${config.uri.replace(/^.*\//, "")} does nothing yet`);
}

/** The built-in packs whose rules look at the files that are deployed with an API. */
const READ_COMPANIONS: readonly string[] = ["kong", "secrets"];

/** Whether anything in use looks at the files that are deployed with an API: the decK files of `kong:`. `api`: with its own rules. */
export function readsCompanions(run: { readonly optional: readonly string[]; readonly rules: readonly Rule[]; readonly overrides: ReadonlyMap<string, SeveritySetting> }, api?: Pick<ApiSpec, "rules" | "overrides">): boolean {
  const isOn = ({ meta, readsCompanions }: Rule) => {
    const severity = api?.overrides?.get(meta.id) ?? run.overrides.get(meta.id) ?? meta.severity;
    // Only OpenAPI has such files
    return readsCompanions === true && meta.formats?.includes("openapi") !== false && !(typeof severity === "string" ? severity === "off" : Object.values(severity).every((s) => s === "off"));
  };
  return run.optional.some((name) => READ_COMPANIONS.includes(name)) || [...run.rules, ...(api?.rules ?? [])].some(isOn);
}

/** What to tell about `kong:` files that no rule looks at. `apis`: those that are checked. */
export function unusedCompanions(view: ProjectConfig, run: Parameters<typeof readsCompanions>[0], apis: readonly ApiSpec[]): string[] {
  return apis.filter((a) => a.companions !== undefined && !readsCompanions(run, a)).map((a) => `apis.${a.id}.kong does nothing without apiward:kong in ${view.ruleset === undefined ? "extends" : `rulesets.${view.ruleset}.extends`}`);
}

/** Severity overrides in a rules map: `id: warn` or `id: { severity: … }` with no rule body. */
export function severityOverrides(rules: Readonly<Record<string, unknown>>): Map<string, SeveritySetting> {
  const out = new Map<string, SeveritySetting>();
  for (const [id, value] of Object.entries(rules)) {
    if (typeof value === "string") out.set(id, value as SeveritySetting);
    else if (isRecord(value) && Object.keys(value).every((k) => k === "severity") && value["severity"] !== undefined) {
      out.set(id, value["severity"] as SeveritySetting);
    }
  }
  return out;
}

interface RawGate {
  mandatory: string[];
  acceptBreaking?: boolean;
  requireBase?: boolean;
}

function gateFrom(raw: RawGate): Gate {
  return { mandatory: raw.mandatory, acceptBreaking: raw.acceptBreaking ?? false, requireBase: raw.requireBase ?? false };
}

interface RawRuleSet {
  onlyFor?: string[];
  extends?: string[];
  rules?: Record<string, unknown>;
  gate?: RawGate;
}

interface RawApi {
  format?: string;
  entry?: string;
  files?: string[];
  kong?: string[];
  status?: ApiStatus;
  sunset?: string;
  supersedes?: string;
  baseline?: string;
  rules?: Record<string, unknown>;
  gate?: RawGate;
  ruleset?: string;
  tools?: { maxCharacters?: number };
  generated?: boolean;
}

interface RawConfig {
  apiward?: string;
  extends?: string[];
  context?: string;
  apis?: Record<string, RawApi>;
  shared?: string[];
  rules?: Record<string, unknown>;
  gate?: RawGate;
  rulesets?: Record<string, RawRuleSet>;
  service?: { oauth2?: { issuer: string; audience: string; scopes?: string[] } };
  waivers?: string;
  remote?: { allow?: boolean; hosts?: string[] };
  output?: Record<string, string[]>;
}

function lineageCycle(apis: readonly ApiConfig[]): string[] | undefined {
  const next = new Map(apis.map((a) => [a.id, a.supersedes]));
  for (const start of next.keys()) {
    const path = [start];
    let cur = next.get(start);
    while (cur !== undefined) {
      if (cur === start) return [...path, cur];
      if (path.includes(cur)) break;
      path.push(cur);
      cur = next.get(cur);
    }
  }
  return undefined;
}

function errorAt(doc: Document, path: readonly PointerSegment[], message: string): ConfigError {
  const node: Node | undefined = at(doc.root, path);
  return { uri: doc.uri, pointer: pointerOf(path), message, ...(node ? { start: positionAt(doc, node.range.start) } : {}) };
}

function pointerOf(path: readonly PointerSegment[]): string {
  return path.map((s) => `/${String(s).replaceAll("~", "~0").replaceAll("/", "~1")}`).join("");
}

function readable(path: readonly PointerSegment[]): string {
  if (path.length === 0) return "";
  return `${path.map((s) => (typeof s === "number" ? `[${s}]` : s)).join(".").replaceAll(".[", "[")}: `;
}

/** `oneOf` failures repeat each branch's errors; keep the first per location and message. */
function dedupe(errors: ConfigError[]): ConfigError[] {
  const seen = new Set<string>();
  return errors.filter((e) => {
    const k = `${e.pointer}\u0000${e.message}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}
