import { getEntry, type Node, type PointerSegment } from "../model.ts";
import { compileSchema, Effort, type CompiledSchema, type Dialect } from "../schema/index.ts";
import { matches } from "../schema/match.ts";
import type { FunctionResult, FunctionTarget } from "./types.ts";

/**
 * Tier 1 built-in functions (docs/design/rules.md §3). Options are checked once when
 * the rule is compiled (`prepare`); `run` is called per selected value.
 * Names and options follow Spectral's core functions where they overlap, so
 * existing rulesets translate directly.
 */
export interface RuleFunction {
  /** Validate options; return a plain-language problem, or the prepared state. */
  prepare(options: Record<string, unknown>, baseUri: string): { error: string } | { state: unknown };
  run(target: FunctionTarget, state: unknown, agg: Aggregate): readonly FunctionResult[];
  /** Functions that compare across all selected values (`unique`) report at the end. */
  readonly aggregate?: boolean;
  /** Functions that look more than one level into the value get it with nested `$ref`s followed. */
  readonly deep?: boolean;
}

/** Per-rule-run storage for aggregating functions. */
export type Aggregate = Map<string, unknown>;

const OK: readonly FunctionResult[] = [];

function fail(message: string, path?: readonly PointerSegment[]): readonly FunctionResult[] {
  return [path === undefined ? { message } : { message, path }];
}

function describeTarget(t: FunctionTarget): string {
  if (t.key !== undefined) return JSON.stringify(t.key);
  const n = t.node;
  if (n === undefined) return "value";
  if (n.kind === "scalar") return JSON.stringify(n.value);
  return n.kind;
}

/** The string under test: the key for key selections, else a string scalar. */
function stringOf(t: FunctionTarget): string | undefined {
  if (t.key !== undefined) return String(t.key);
  return t.node?.kind === "scalar" && typeof t.node.value === "string" ? t.node.value : undefined;
}

function scalarOf(t: FunctionTarget): unknown {
  if (t.key !== undefined) return t.key;
  return t.node?.kind === "scalar" ? t.node.value : undefined;
}

function isTruthy(t: FunctionTarget): boolean {
  if (t.key !== undefined) return t.key !== "" && t.key !== 0;
  const n = t.node;
  if (n === undefined) return false;
  return n.kind !== "scalar" || Boolean(n.value);
}

/** Accepts `abc`, or `/abc/flags` like Spectral. Returns an error string on failure. */
export function toRegExp(source: unknown, name: string): RegExp | string {
  if (typeof source !== "string") return `"${name}" must be a regular expression string`;
  const slashed = /^\/(.+)\/([dgimsuvy]*)$/s.exec(source);
  try {
    return slashed ? new RegExp(slashed[1]!, slashed[2]!.replace(/[gy]/g, "")) : new RegExp(source);
  } catch (err) {
    return `"${name}" is not a valid regular expression: ${(err as Error).message}`;
  }
}

function stringList(v: unknown): readonly string[] | undefined {
  return Array.isArray(v) && v.every((x) => typeof x === "string") ? v : undefined;
}

const noOptions = (allowed: readonly string[]) => (options: Record<string, unknown>) => {
  const extra = Object.keys(options).filter((k) => !allowed.includes(k));
  return extra.length > 0 ? { error: `unknown option${extra.length > 1 ? "s" : ""} ${extra.map((k) => `"${k}"`).join(", ")}` } : { state: options };
};

/** For one value, and for all of a rule. The expressions and schemas of rule packs are others' work, and so are the values. */
const MOST_STEPS = 5_000_000;
const ALL_STEPS = 50_000_000;

/** Runs a part of the rule with its share of the steps. */
function limited<T>(agg: Aggregate, run: (effort: Effort) => T): T {
  const steps = (agg.get("steps") as Effort | undefined) ?? new Effort(ALL_STEPS);
  agg.set("steps", steps);
  return steps.part(MOST_STEPS, run);
}

const tooSlow = (text: string, re: RegExp): string => `"${text.length > 100 ? `${text.slice(0, 100)}…` : text}" can't be checked, because the regular expression ${String(re)} takes too long for it`;

const truthy: RuleFunction = {
  prepare: noOptions([]),
  run: (t) => (isTruthy(t) ? OK : fail(t.node === undefined && t.key === undefined ? "is missing" : `${describeTarget(t)} must be truthy`)),
};

const falsy: RuleFunction = {
  prepare: noOptions([]),
  run: (t) => (isTruthy(t) ? fail(`${describeTarget(t)} must be falsy`) : OK),
};

const defined: RuleFunction = {
  prepare: noOptions([]),
  run: (t) => (t.node === undefined && t.key === undefined ? fail("is missing") : OK),
};

const undefinedFn: RuleFunction = {
  prepare: noOptions([]),
  run: (t) => (t.node === undefined && t.key === undefined ? OK : fail(`must not be present`)),
};

const pattern: RuleFunction = {
  prepare: (o) => {
    const bad = noOptions(["match", "notMatch"])(o);
    if ("error" in bad) return bad;
    if (o["match"] === undefined && o["notMatch"] === undefined) return { error: 'needs "match" or "notMatch"' };
    const state: { match?: RegExp; notMatch?: RegExp; matchSrc?: string; notMatchSrc?: string } = {};
    for (const k of ["match", "notMatch"] as const) {
      if (o[k] === undefined) continue;
      const re = toRegExp(o[k], k);
      if (typeof re === "string") return { error: re };
      state[k] = re;
      state[`${k}Src`] = String(o[k]);
    }
    return { state };
  },
  run: (t, s, agg) => {
    const st = s as { match?: RegExp; notMatch?: RegExp; matchSrc?: string; notMatchSrc?: string };
    const v = stringOf(t);
    if (v === undefined) return OK;
    const [good, bad] = [st.match, st.notMatch].map((re) => re && limited(agg, (effort) => matches(re, v, effort)));
    if (st.match && good === false) return fail(`"${v}" must match the pattern "${st.matchSrc}"`);
    if (st.notMatch && bad === true) return fail(`"${v}" must not match the pattern "${st.notMatchSrc}"`);
    const unknown = st.match && good === undefined ? st.match : st.notMatch && bad === undefined ? st.notMatch : undefined;
    return unknown === undefined ? OK : [{ message: tooSlow(v, unknown), unchecked: true }];
  },
};

const CASES: Record<string, (d: string) => string> = {
  flat: (d) => `[a-z][a-z${d}]*`,
  camel: (d) => `[a-z][a-z${d}]*(?:[A-Z${d}](?:[a-z${d}]+|$))*`,
  pascal: (d) => `[A-Z][a-z${d}]*(?:[A-Z${d}](?:[a-z${d}]+|$))*`,
  kebab: (d) => `[a-z][a-z${d}]*(?:-[a-z${d}]+)*`,
  cobol: (d) => `[A-Z][A-Z${d}]*(?:-[A-Z${d}]+)*`,
  snake: (d) => `[a-z][a-z${d}]*(?:_[a-z${d}]+)*`,
  macro: (d) => `[A-Z][A-Z${d}]*(?:_[A-Z${d}]+)*`,
};

const casing: RuleFunction = {
  prepare: (o) => {
    const bad = noOptions(["type", "disallowDigits", "separator"])(o);
    if ("error" in bad) return bad;
    const type = o["type"];
    if (typeof type !== "string" || CASES[type] === undefined) {
      return { error: `"type" must be one of: ${Object.keys(CASES).join(", ")}` };
    }
    const body = CASES[type]!(o["disallowDigits"] === true ? "" : "0-9");
    let source = `^${body}$`;
    const sep = o["separator"];
    if (sep !== undefined) {
      if (typeof sep !== "object" || sep === null || typeof (sep as Record<string, unknown>)["char"] !== "string" || ((sep as Record<string, unknown>)["char"] as string).length !== 1) {
        return { error: '"separator" must be { char: "<one character>", allowLeading?: boolean }' };
      }
      const s = sep as { char: string; allowLeading?: boolean };
      const c = s.char.replace(/[\\^$.*+?()[\]{}|/-]/g, "\\$&");
      source = `^${s.allowLeading ? `${c}?` : ""}${body}(?:${c}${body})*$`;
    }
    return { state: { re: new RegExp(source), type } };
  },
  run: (t, s, agg) => {
    const { re, type } = s as { re: RegExp; type: string };
    const v = stringOf(t);
    const is = v === undefined ? true : limited(agg, (effort) => matches(re, v, effort));
    if (is === true) return OK;
    if (is === undefined) return [{ message: tooSlow(v as string, re), unchecked: true }];
    return fail(`"${v}" must be ${type} case`);
  },
};

const enumeration: RuleFunction = {
  prepare: (o) => {
    const bad = noOptions(["values"])(o);
    if ("error" in bad) return bad;
    if (!Array.isArray(o["values"])) return { error: '"values" must be a list' };
    return { state: o["values"] };
  },
  run: (t, s) => {
    const values = s as readonly unknown[];
    if (t.node === undefined && t.key === undefined) return OK;
    const v = scalarOf(t);
    if (v === undefined && t.node !== undefined) return OK; // objects/arrays: not applicable
    return values.includes(v) ? OK : fail(`${JSON.stringify(v)} must be one of: ${values.map((x) => JSON.stringify(x)).join(", ")}`);
  },
};

const length: RuleFunction = {
  prepare: (o) => {
    const bad = noOptions(["min", "max"])(o);
    if ("error" in bad) return bad;
    if (o["min"] === undefined && o["max"] === undefined) return { error: 'needs "min" or "max"' };
    for (const k of ["min", "max"]) if (o[k] !== undefined && typeof o[k] !== "number") return { error: `"${k}" must be a number` };
    return { state: o };
  },
  run: (t, s) => {
    const { min, max } = s as { min?: number; max?: number };
    let n: number | undefined;
    let unit = "characters";
    const str = stringOf(t);
    if (str !== undefined) n = [...str].length;
    else if (t.node?.kind === "array") ((n = t.node.items.length), (unit = "items"));
    else if (t.node?.kind === "object") ((n = t.node.entries.length), (unit = "properties"));
    else if (t.node?.kind === "scalar" && typeof t.node.value === "number") ((n = t.node.value), (unit = ""));
    if (n === undefined) return OK;
    const what = (k: number) => (unit === "" ? "" : ` ${k === 1 ? unit.replace(/(?:ies|s)$/, (m) => (m === "ies" ? "y" : "")) : unit}`);
    if (min !== undefined && n < min) return fail(unit === "" ? `must be at least ${min} (is ${n})` : `must have at least ${min}${what(min)} (has ${n})`);
    if (max !== undefined && n > max) return fail(unit === "" ? `must be at most ${max} (is ${n})` : `must have at most ${max}${what(max)} (has ${n})`);
    return OK;
  },
};

const hasKey: RuleFunction = {
  prepare: (o) => {
    const bad = noOptions(["key"])(o);
    if ("error" in bad) return bad;
    return typeof o["key"] === "string" ? { state: o["key"] } : { error: '"key" must be a string' };
  },
  run: (t, s) => {
    if (t.node?.kind !== "object") return OK;
    return getEntry(t.node, s as string) !== undefined ? OK : fail(`must have the key "${s as string}"`);
  },
};

const keys: RuleFunction = {
  prepare: (o) => {
    const bad = noOptions(["required", "allowed", "pattern"])(o);
    if ("error" in bad) return bad;
    const state: { required?: readonly string[]; allowed?: readonly string[]; pattern?: RegExp } = {};
    for (const k of ["required", "allowed"] as const) {
      if (o[k] === undefined) continue;
      const list = stringList(o[k]);
      if (list === undefined) return { error: `"${k}" must be a list of strings` };
      state[k] = list;
    }
    if (o["pattern"] !== undefined) {
      const re = toRegExp(o["pattern"], "pattern");
      if (typeof re === "string") return { error: re };
      state.pattern = re;
    }
    if (!state.required && !state.allowed && !state.pattern) return { error: 'needs "required", "allowed" or "pattern"' };
    return { state };
  },
  run: (t, s, agg) => {
    const st = s as { required?: readonly string[]; allowed?: readonly string[]; pattern?: RegExp };
    if (t.node?.kind !== "object") return OK;
    const out: FunctionResult[] = [];
    for (const k of st.required ?? []) if (getEntry(t.node, k) === undefined) out.push({ message: `must have the key "${k}"` });
    for (const e of t.node.entries) {
      if (st.allowed && !st.allowed.includes(e.key) && !e.key.startsWith("x-")) out.push({ message: `key "${e.key}" is not allowed`, path: [e.key] });
      else if (st.pattern) {
        const re = st.pattern;
        const is = limited(agg, (effort) => matches(re, e.key, effort));
        if (is === false) out.push({ message: `key "${e.key}" must match ${re.source}`, path: [e.key] });
        else if (is === undefined) out.push({ message: `key ${tooSlow(e.key, re)}`, path: [e.key], unchecked: true });
      }
    }
    return out;
  },
};

const DIALECTS: readonly Dialect[] = ["draft-04", "2020-12", "oas3.0"];

const schema: RuleFunction = {
  deep: true,
  prepare: (o, baseUri) => {
    const bad = noOptions(["schema", "dialect", "allErrors"])(o);
    if ("error" in bad) return bad;
    if (typeof o["schema"] !== "object" || o["schema"] === null) return { error: '"schema" must be a JSON Schema object' };
    const dialect = (o["dialect"] ?? "2020-12") as Dialect;
    if (!DIALECTS.includes(dialect)) return { error: `"dialect" must be one of: ${DIALECTS.join(", ")}` };
    let compiled: CompiledSchema;
    try {
      compiled = compileSchema(o["schema"], { dialect, baseUri });
    } catch (err) {
      return { error: `"schema" could not be compiled: ${(err as Error).message}` };
    }
    return { state: { compiled, all: o["allErrors"] === true } };
  },
  run: (t, s, agg) => {
    const { compiled, all } = s as { compiled: CompiledSchema; all: boolean };
    if (t.node === undefined) return OK;
    const { node } = t;
    const errors = limited(agg, (effort) => compiled.validate(node, { effort }));
    return (all ? errors : errors.slice(0, 1)).map((e) => ({
      message: e.instancePointer.length === 0 ? e.message : `${e.instancePointer.join(".")} ${e.message}`,
      path: e.instancePointer,
      ...(e.unchecked === true ? { unchecked: e.unchecked } : {}),
    }));
  },
};

const xor: RuleFunction = {
  prepare: (o) => {
    const bad = noOptions(["properties"])(o);
    if ("error" in bad) return bad;
    const p = stringList(o["properties"]);
    return p && p.length >= 2 ? { state: p } : { error: '"properties" must list at least two keys' };
  },
  run: (t, s) => {
    const props = s as readonly string[];
    if (t.node?.kind !== "object") return OK;
    const node = t.node;
    const present = props.filter((p) => getEntry(node, p) !== undefined);
    return present.length === 1 ? OK : fail(`must have exactly one of ${props.map((p) => `"${p}"`).join(", ")}${present.length > 1 ? ` (has ${present.map((p) => `"${p}"`).join(", ")})` : ""}`);
  },
};

const or: RuleFunction = {
  prepare: xor.prepare,
  run: (t, s) => {
    const props = s as readonly string[];
    if (t.node?.kind !== "object") return OK;
    const node = t.node;
    return props.some((p) => getEntry(node, p) !== undefined) ? OK : fail(`must have at least one of ${props.map((p) => `"${p}"`).join(", ")}`);
  },
};

function sortKey(n: Node | undefined): string | number | undefined {
  if (n?.kind !== "scalar") return undefined;
  return typeof n.value === "number" ? n.value : typeof n.value === "string" ? n.value : undefined;
}

const alphabetical: RuleFunction = {
  prepare: (o) => {
    const bad = noOptions(["keyedBy"])(o);
    if ("error" in bad) return bad;
    if (o["keyedBy"] !== undefined && typeof o["keyedBy"] !== "string") return { error: '"keyedBy" must be a string' };
    return { state: o["keyedBy"] };
  },
  run: (t, s) => {
    const keyedBy = s as string | undefined;
    const n = t.node;
    let keysInOrder: (string | number | undefined)[];
    if (n?.kind === "object") keysInOrder = n.entries.map((e) => e.key);
    else if (n?.kind === "array") keysInOrder = n.items.map((i) => sortKey(keyedBy === undefined ? i : getEntry(i, keyedBy)?.value));
    else return OK;
    for (let i = 1; i < keysInOrder.length; i++) {
      const a = keysInOrder[i - 1];
      const b = keysInOrder[i];
      if (a === undefined || b === undefined) continue;
      if (a > b) return fail(`must be in alphabetical order: ${JSON.stringify(b)} should come before ${JSON.stringify(a)}`, n.kind === "object" ? [String(b)] : [i]);
    }
    return OK;
  },
};

/** No duplicates: within an array target, or across every value the rule selects. */
const unique: RuleFunction = {
  aggregate: true,
  prepare: noOptions([]),
  run: (t, _s, agg) => {
    const n = t.node;
    if (t.key === undefined && n?.kind === "array") {
      const seen = new Map<string, number>();
      const out: FunctionResult[] = [];
      n.items.forEach((item, i) => {
        const k = JSON.stringify(sortKey(item) ?? null) + (item.kind === "scalar" ? "" : `#${i}`);
        if (item.kind === "scalar" && seen.has(k)) out.push({ message: `${JSON.stringify(item.value)} appears more than once`, path: [i] });
        else seen.set(k, i);
      });
      return out;
    }
    const v = scalarOf(t);
    if (v === undefined) return OK;
    const k = JSON.stringify(v);
    if (agg.has(k)) return fail(`${k} is not unique`);
    agg.set(k, true);
    return OK;
  },
};

const refTarget: RuleFunction = {
  prepare: (o) => {
    const bad = noOptions(["allow", "deny"])(o);
    if ("error" in bad) return bad;
    const allow = o["allow"] === undefined ? undefined : stringList(o["allow"]);
    const deny = o["deny"] === undefined ? undefined : stringList(o["deny"]);
    if ((o["allow"] !== undefined && !allow) || (o["deny"] !== undefined && !deny)) return { error: '"allow" and "deny" must be lists of $ref prefixes' };
    if (!allow && !deny) return { error: 'needs "allow" or "deny"' };
    return { state: { allow, deny } };
  },
  run: (t, s) => {
    const { allow, deny } = s as { allow?: readonly string[]; deny?: readonly string[] };
    const n = t.node;
    const refNode = n?.kind === "object" ? getEntry(n, "$ref")?.value : n;
    const str = refNode?.kind === "scalar" ? refNode.value : undefined;
    if (typeof str !== "string") return OK;
    if (allow && !allow.some((p) => str.startsWith(p))) return fail(`$ref "${str}" must point into ${allow.join(" or ")}`);
    if (deny && deny.some((p) => str.startsWith(p))) return fail(`$ref "${str}" must not point into ${deny.filter((p) => str.startsWith(p)).join(", ")}`);
    return OK;
  },
};

export const RULE_FUNCTIONS: Readonly<Record<string, RuleFunction>> = {
  truthy,
  falsy,
  defined,
  undefined: undefinedFn,
  pattern,
  casing,
  enumeration,
  length,
  hasKey,
  keys,
  schema,
  xor,
  or,
  alphabetical,
  unique,
  refTarget,
};
