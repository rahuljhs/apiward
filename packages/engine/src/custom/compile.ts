import type { Category } from "../issue.ts";
import { OWN_SECRET, ownSecretRule } from "../secrets/index.ts";
import { at, toValue, type Document, type Node, type PointerSegment } from "../model.ts";
import type { RuleContext, RuleMeta, RuleVisitors, SeveritySetting } from "../rules.ts";
import { patternProblems } from "../jsonpath/index.ts";
import { Effort } from "../schema/index.ts";
import { SELECT_STEPS } from "../schema/match.ts";
import { RULE_FUNCTIONS, toRegExp, type Aggregate, type RuleFunction } from "./functions.ts";
import { applyField, followedView, givenWarnings, parseField, parseGiven, passesFilters, resolveLocated, rootsOf, selectPath, type Field, type Given } from "./select.ts";
import type { RuleCompileOptions, RuleCompileResult, RuleDefinitionError, CustomRule, FunctionResult, Located, RuleTests } from "./types.ts";

const CATEGORIES: readonly Category[] = ["compliance", "security", "design", "naming", "docs", "governance", "lifecycle"];
const SEVERITIES = ["error", "warn", "info", "hint", "off"];
/** Namespaces of built-in rules; custom rules must use their own (docs/design/rules.md §9). */
const RESERVED = /^(?:oas\d(?:\.\d)?|swagger2|asyncapi\d|graphql|arazzo\d|proto|apiward|json|yaml|diff)\//;
const LOCKED = /^(?:oas\d(?:\.\d)?|swagger2|asyncapi\d|graphql|arazzo\d|proto)\//;
const ID = /^[a-z0-9][a-z0-9._-]*\/[A-Za-z0-9][A-Za-z0-9._-]*$/;

const RULE_KEYS = new Set([
  "category", "formats", "versions", "severity", "message", "why", "howToFix", "description", "docs", "given", "then", "resolved", "fix", "examples", "tests", "recommended", "secret",
]);
const THEN_KEYS = new Set(["field", "function", "args", "functionOptions"]);

interface Then {
  readonly field?: Field;
  readonly fn: RuleFunction;
  readonly state: unknown;
}

/** True for a parsed node (`{ kind, range }`), as opposed to a plain value. */
function isNode(x: unknown): x is Node {
  if (typeof x !== "object" || x === null) return false;
  const k = (x as { kind?: unknown }).kind;
  const r = (x as { range?: unknown }).range;
  return (k === "object" || k === "array" || k === "scalar") && typeof r === "object" && r !== null;
}

function isRecord(x: unknown): x is Record<string, unknown> {
  return typeof x === "object" && x !== null && !Array.isArray(x);
}

/** Severity-only entries are overrides, exactly as in project/config.ts `severityOverrides`. */
export function isOverride(value: unknown): boolean {
  return typeof value === "string" || (isRecord(value) && Object.keys(value).length > 0 && Object.keys(value).every((k) => k === "severity"));
}

function checkSeverity(v: unknown): string | undefined {
  if (typeof v === "string") return SEVERITIES.includes(v) ? undefined : `severity must be one of ${SEVERITIES.join(", ")} (got "${v}")`;
  if (isRecord(v)) {
    for (const [ctx, s] of Object.entries(v)) {
      if (typeof s !== "string" || !SEVERITIES.includes(s)) return `severity for context "${ctx}" must be one of ${SEVERITIES.join(", ")}`;
    }
    return Object.keys(v).length === 0 ? "severity per context needs at least one context, e.g. { dev: warn, ci: error }" : undefined;
  }
  return "severity must be a level (error, warn, info, hint, off) or one per context ({ dev: warn, ci: error })";
}

/**
 * Compile the `rules:` map of a config file or rule pack (docs/design/rules.md §2).
 *
 * `defs` is either the plain parsed value or the parsed `Node` of the map; with a
 * Node, errors carry the node so callers can print file positions. Entries that
 * only set a severity are returned in `overrides`; everything else must be a
 * full Tier 1 rule. Invalid rules are left out and explained in `errors`.
 */
export function compileRules(defs: Readonly<Record<string, unknown>> | Node, options: RuleCompileOptions): RuleCompileResult {
  const base = options.pointer ?? ["rules"];
  const rootNode = isNode(defs) ? defs : undefined;
  const plain = rootNode ? toValue(rootNode) : defs;
  const rules: CustomRule[] = [];
  const overrides = new Map<string, SeveritySetting>();
  const errors: RuleDefinitionError[] = [];
  const warnings: RuleDefinitionError[] = [];

  if (!isRecord(plain)) {
    errors.push({ ruleId: "", pointer: base, message: '"rules" must be a map of rule IDs to definitions', ...(rootNode ? { node: rootNode } : {}) });
    return { rules, overrides, errors, warnings };
  }

  for (const [id, value] of Object.entries(plain)) {
    const add = (to: RuleDefinitionError[]) => (path: readonly PointerSegment[], message: string): void => {
      const rel = [id, ...path];
      let node: Node | undefined;
      if (rootNode) {
        for (let n = rel.length; n >= 0 && node === undefined; n--) node = at(rootNode, rel.slice(0, n));
      }
      to.push({ ruleId: id, pointer: [...base, ...rel], message: `${id}: ${message}`, ...(node ? { node } : {}) });
    };
    const err = add(errors);

    if (isOverride(value)) {
      const sev = typeof value === "string" ? value : (value as Record<string, unknown>)["severity"];
      const bad = checkSeverity(sev);
      if (bad !== undefined) {
        err(typeof value === "string" ? [] : ["severity"], bad);
        continue;
      }
      if (LOCKED.test(id) && (sev === "off" || (isRecord(sev) && Object.values(sev).includes("off")))) {
        err([], "spec-compliance rules can't be turned off; waive a single issue instead (docs/configuration.md, Waivers)");
        continue;
      }
      overrides.set(id, sev as SeveritySetting);
      continue;
    }

    const rule = compileOne(id, value, options, err, add(warnings));
    if (rule !== undefined) rules.push(rule);
  }
  return { rules, overrides, errors, warnings };
}

function compileOne(
  id: string,
  value: unknown,
  options: RuleCompileOptions,
  err: (path: readonly PointerSegment[], message: string) => void,
  warn: (path: readonly PointerSegment[], message: string) => void,
): CustomRule | undefined {
  const before = { failed: false };
  const fail = (path: readonly PointerSegment[], message: string) => {
    before.failed = true;
    err(path, message);
  };

  if (!ID.test(id)) fail([], 'rule IDs look like "<namespace>/<name>", e.g. "acme/plural-paths" (lowercase namespace)');
  else if (RESERVED.test(id)) {
    fail([], `the "${id.split("/")[0]}/" namespace is reserved for built-in rules; use your own (e.g. "acme/${id.split("/")[1]}"), or set only a severity to override it`);
  }
  if (!isRecord(value)) {
    fail([], "a rule must be a severity (to override a built-in rule) or a definition with given, then and message");
    return undefined;
  }
  const d = value;

  for (const k of Object.keys(d)) {
    if (RULE_KEYS.has(k)) continue;
    if (k === "when" || k === "assert") fail([k], `Tier 2 expressions ("${k}") are not available yet; use given + then, or a Tier 3 rule`);
    else if (k === "function" || k === "scope") fail([k], `"${k}" (project/lineage-scoped rules) is not available yet`);
    else if (k === "documentationUrl") fail([k], 'use "docs" for the documentation URL');
    else fail([k], `unknown field "${k}"`);
  }

  // A credential of one's own takes the place of given and then: it is looked for in all values
  const secret = d["secret"] === undefined ? undefined : secretOf(d, fail);

  // given
  let given: Given | undefined;
  if (d["secret"] !== undefined) {
    // It has none
  } else if (d["given"] === undefined) fail([], 'missing "given" (what to check: a JSONPath such as $.paths[*], or { type: Operation })');
  else {
    const g = parseGiven(d["given"]);
    if (typeof g === "string") fail(["given"], g);
    else {
      given = g;
      for (const w of givenWarnings(g)) warn(["given"], w);
    }
  }

  // then
  const thens: Then[] = [];
  const rawThen = d["then"];
  if (d["secret"] !== undefined) {
    // It has none
  } else if (rawThen === undefined) fail([], 'missing "then" (which function to apply, e.g. { function: truthy })');
  else {
    const list = Array.isArray(rawThen) ? rawThen : [rawThen];
    if (list.length === 0) fail(["then"], '"then" must not be empty');
    list.forEach((t, i) => {
      const path: PointerSegment[] = Array.isArray(rawThen) ? ["then", i] : ["then"];
      if (!isRecord(t)) return fail(path, '"then" must be { function: …, field?: …, …options }');
      const fnName = t["function"];
      if (typeof fnName !== "string") return fail(path, 'missing "function"');
      const fn = RULE_FUNCTIONS[fnName];
      if (fn === undefined) {
        return fail([...path, "function"], `unknown function "${fnName}"; built-in functions are: ${Object.keys(RULE_FUNCTIONS).join(", ")}`);
      }
      // Options may be inline (`then: { function: pattern, match: … }`), in `args`, or in Spectral's `functionOptions`.
      const fnOptions: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(t)) if (!THEN_KEYS.has(k)) fnOptions[k] = v;
      for (const k of ["args", "functionOptions"] as const) {
        if (t[k] === undefined) continue;
        if (!isRecord(t[k])) return fail([...path, k], `"${k}" must be a map of options`);
        Object.assign(fnOptions, t[k]);
      }
      const prepared = fn.prepare(fnOptions, options.baseUri);
      if ("error" in prepared) return fail(path, `${fnName}: ${prepared.error}`);
      let field: Field | undefined;
      if (t["field"] !== undefined) {
        const f = parseField(t["field"]);
        if (typeof f === "string") return fail([...path, "field"], f);
        field = f;
        if (f.kind === "path") for (const p of patternProblems(f.ast)) warn([...path, "field"], `"field": ${p.message}`);
      }
      thens.push({ fn, state: prepared.state, ...(field ? { field } : {}) });
    });
  }

  // message and metadata
  const message = d["message"] ?? (secret !== undefined ? `This looks like a credential (${id})` : undefined);
  if (typeof message !== "string" || message.trim() === "") fail([], 'missing "message" (what the issue says, e.g. "{{property}} must be kebab-case")');

  const category = d["category"] ?? (d["secret"] !== undefined ? "security" : "design");
  if (typeof category !== "string" || !CATEGORIES.includes(category as Category)) {
    fail(["category"], `category must be one of ${CATEGORIES.join(", ")}${category === "syntax" ? " (syntax is reserved for parsers)" : ""}`);
  }
  const severity = d["severity"] ?? "warn";
  const sevErr = checkSeverity(severity);
  if (sevErr !== undefined) fail(["severity"], sevErr);

  let formats: readonly string[] | undefined = options.defaultFormats;
  if (d["formats"] !== undefined) {
    const f = d["formats"];
    if (!Array.isArray(f) || f.length === 0 || !f.every((x) => typeof x === "string")) fail(["formats"], '"formats" must be a list of format IDs, e.g. [openapi]');
    else {
      const unknown = options.formats ? f.filter((x) => !options.formats!.includes(x)) : [];
      if (unknown.length > 0) fail(["formats"], `unknown format${unknown.length > 1 ? "s" : ""} ${unknown.join(", ")} (known: ${options.formats!.join(", ")})`);
      formats = f as string[];
    }
  }
  const versions = d["versions"];
  if (versions !== undefined && !(Array.isArray(versions) && versions.length > 0 && versions.every((v) => typeof v === "string" && /^\d+(\.\d+)*$/.test(v)))) {
    fail(["versions"], '"versions" must be a list of versions in quotes, e.g. ["3.0", "3.1"], or ["3"] for all that start with 3');
  }
  for (const k of ["why", "howToFix", "description", "docs"] as const) {
    if (d[k] !== undefined && typeof d[k] !== "string") fail([k], `"${k}" must be a string`);
  }
  if (d["resolved"] !== undefined && typeof d["resolved"] !== "boolean") fail(["resolved"], '"resolved" must be true or false');

  const tests = parseTests(d["tests"], fail);
  if (before.failed || (given === undefined && secret === undefined)) return undefined;

  const description = typeof d["description"] === "string" ? d["description"] : "";
  const meta: RuleMeta = {
    id,
    category: category as Category,
    severity: severity as SeveritySetting,
    why: typeof d["why"] === "string" ? d["why"] : description !== "" || secret === undefined ? description : OWN_SECRET.why,
    ...(typeof d["howToFix"] === "string" ? { howToFix: d["howToFix"] } : secret !== undefined ? { howToFix: OWN_SECRET.howToFix } : {}),
    docs: typeof d["docs"] === "string" ? d["docs"] : secret !== undefined ? OWN_SECRET.docs : "",
    ...(formats ? { formats } : {}),
    ...(versions !== undefined ? { versions: versions as string[] } : {}),
  };
  const resolved = d["resolved"] !== false;
  const template = message as string;
  const g = given;
  const create = secret !== undefined ? ownSecretRule(meta, secret, template).create : (ctx: RuleContext) => buildVisitors(ctx, g as Given, thens, template, description, resolved);

  return {
    tier: 1,
    baseUri: options.baseUri,
    source: options.baseUri,
    ...(tests ? { tests } : {}),
    meta,
    ...(secret !== undefined ? { readsCompanions: true } : {}),
    create,
  };
}

/** The expression of `secret: "acme_[a-z0-9]{32}"`. */
function secretOf(d: Record<string, unknown>, fail: (path: readonly PointerSegment[], message: string) => void): RegExp | undefined {
  for (const k of ["given", "then", "resolved"]) if (d[k] !== undefined) fail([k], `"${k}" can't be used with "secret", which looks at every value`);
  // `{{value}}` would print what was found
  if (typeof d["message"] === "string" && /\{\{/.test(d["message"])) fail(["message"], 'the "message" of a rule with "secret" is shown as it is, so that it can\'t print the credential; leave out {{…}}');
  const re = toRegExp(d["secret"], "secret");
  if (typeof re === "string") fail(["secret"], re);
  else if (re.test("")) fail(["secret"], '"secret" matches an empty text, and so everything');
  else return re;
  return undefined;
}

function parseTests(raw: unknown, fail: (path: readonly PointerSegment[], message: string) => void): RuleTests | undefined {
  if (raw === undefined) return undefined;
  if (!isRecord(raw)) {
    fail(["tests"], '"tests" must be { pass: [files], fail: [{ file, expect: [{ pointer }] }] }');
    return undefined;
  }
  const pass = raw["pass"] ?? [];
  const failCases = raw["fail"] ?? [];
  if (!Array.isArray(pass) || !pass.every((p) => typeof p === "string")) {
    fail(["tests", "pass"], '"pass" must be a list of fixture files');
    return undefined;
  }
  if (!Array.isArray(failCases)) {
    fail(["tests", "fail"], '"fail" must be a list of { file, expect }');
    return undefined;
  }
  const out: { file: string; expect: { pointer: string; message?: string }[] }[] = [];
  for (let i = 0; i < failCases.length; i++) {
    const c = failCases[i];
    if (!isRecord(c) || typeof c["file"] !== "string" || !Array.isArray(c["expect"])) {
      fail(["tests", "fail", i], 'each failing case needs "file" and "expect: [{ pointer }]"');
      return undefined;
    }
    const expect: { pointer: string; message?: string }[] = [];
    for (const e of c["expect"]) {
      if (!isRecord(e) || typeof e["pointer"] !== "string" || (e["message"] !== undefined && typeof e["message"] !== "string")) {
        fail(["tests", "fail", i, "expect"], 'each expectation is { pointer: "/json/pointer", message?: "substring" }');
        return undefined;
      }
      expect.push({ pointer: e["pointer"], ...(typeof e["message"] === "string" ? { message: e["message"] } : {}) });
    }
    out.push({ file: c["file"], expect });
  }
  return { pass: pass as string[], fail: out };
}

// ---------------------------------------------------------------------------
// Running

function buildVisitors(ctx: RuleContext, given: Given, thens: readonly Then[], template: string, description: string, resolved: boolean): RuleVisitors {
  const aggregates: Aggregate[] = thens.map(() => new Map());
  const steps = new Effort(SELECT_STEPS);

  const evaluate = (loc0: Located): void => {
    const loc = resolved && loc0.key === undefined ? resolveLocated(ctx, loc0) : loc0;
    thens.forEach((then, i) => {
      const targets = then.field ? applyField(ctx, loc, then.field, resolved) : [loc];
      for (const t of targets) {
        const node = resolved && then.fn.deep === true && t.node !== undefined ? followedView(ctx, t.doc, t.node) : t.node;
        const results = then.fn.run(t.key !== undefined ? { node, key: t.key } : { node }, then.state, aggregates[i]!);
        for (const r of results) report(t, r);
      }
    });
  };

  const report = (t: Located, r: FunctionResult): void => {
    const message = r.unchecked === true ? r.message : render(template, t, r.message, description);
    if (t.key !== undefined) {
      const key = String(t.key);
      if (t.anchor.node.kind === "object") ctx.reportAt(t.doc, t.anchor.pointer, t.anchor.node, message, key);
      else ctx.reportAt(t.doc, t.pointer, t.node ?? t.anchor.node, message);
      return;
    }
    if (t.node === undefined) {
      ctx.reportAt(t.doc, t.anchor.pointer, t.anchor.node, message);
      return;
    }
    // The problem may be inside something the target refers to: report it where it is written
    let place: { doc: Document; pointer: readonly PointerSegment[]; node: Node } = { doc: t.doc, pointer: t.pointer, node: t.node };
    for (const seg of r.path ?? []) {
      const from = resolved && at(place.node, [seg]) === undefined ? resolveLocated(ctx, { ...place, anchor: place }) : place;
      const sub = at(from.node, [seg]);
      if (sub === undefined) break;
      place = { doc: from.doc, pointer: [...from.pointer, seg], node: sub };
    }
    if (resolved && r.path !== undefined && r.path.length > 0) {
      const end = resolveLocated(ctx, { ...place, anchor: place });
      if (end.node !== undefined) place = { doc: end.doc, pointer: end.pointer, node: end.node };
    }
    ctx.reportAt(place.doc, place.pointer, place.node, message);
  };

  if (given.kind === "type") {
    return {
      visit: {
        [given.type]: (node, visit) => {
          if (!passesFilters(given.filters, node, visit, steps)) return;
          evaluate({ doc: visit.doc, pointer: visit.pointer, node, anchor: { pointer: visit.pointer, node } });
        },
      },
    };
  }
  return {
    visit: {},
    end: () => {
      for (const doc of rootsOf(ctx)) for (const q of given.queries) for (const loc of selectPath(ctx, doc, q, resolved)) evaluate(loc);
    },
  };
}

/** `{{error}}`, `{{property}}`, `{{value}}`, `{{path}}`, `{{description}}`; unknown placeholders stay as written. */
function render(template: string, t: Located, error: string, description: string): string {
  return template.replace(/\{\{\s*([a-zA-Z]+)\s*\}\}/g, (whole, name: string) => {
    switch (name) {
      case "error":
        return error;
      case "property":
        return String(t.key ?? t.pointer.at(-1) ?? "");
      case "value":
        if (t.key !== undefined) return String(t.key);
        return t.node?.kind === "scalar" ? String(t.node.value) : t.node === undefined ? "undefined" : t.node.kind;
      case "path":
        return readable(t.pointer);
      case "description":
        return description;
      default:
        return whole;
    }
  });
}

function readable(path: readonly PointerSegment[]): string {
  let out = "";
  for (const seg of path) {
    if (typeof seg === "number") out += `[${seg}]`;
    else if (/^[A-Za-z_$][\w$-]*$/.test(seg)) out += out === "" ? seg : `.${seg}`;
    else out += `[${JSON.stringify(seg)}]`;
  }
  return out === "" ? "$" : out;
}
