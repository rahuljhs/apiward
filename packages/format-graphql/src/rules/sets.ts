/** The rules of `apiward:recommended` and `apiward:agents` for GraphQL. Those that mean the same as for OpenAPI have the same ID. */
import { FACTOR, FACTORS, isCurrencyName, isMoneyName, isUnitName, LIMITS, MEASURES, namesCurrency, namesUnit, saysCurrency, saysNotMoney, saysUnit, SIZES, words, type Category, type Rule, type RuleMeta, type Severity } from "@apiward/engine";
import { BUILTIN_SCALARS, isNonNull, KIND_WORD, namedType, type Field, type InputValue, type Loc, type SchemaModel, type TypeDef } from "../model.ts";
import { schemaRule, type Report } from "./meta.ts";

const REPO = "https://github.com/rahuljhs/apiward/blob/main";
const rule = (id: string, category: Category, severity: Severity, docs: string, why: string, howToFix: string, check: (m: SchemaModel, report: Report) => void): Rule => {
  const meta: RuleMeta = { id, category, severity, formats: ["graphql"], why, howToFix, docs: `${REPO}/${docs}#${id.replace("/", "")}` };
  return schemaRule(meta, check);
};
const RECOMMENDED = "packages/format-openapi/src/recommended/README.md";
const AGENTS = "docs/agents.md";

const has = (text: string | undefined): boolean => text !== undefined && text.trim() !== "";
const short = (text: string | undefined): string => (text ?? "").slice(0, 2000);
const typesOf = (m: SchemaModel) => [...m.types.values()].filter((t) => !t.builtin && t.loc !== undefined && !t.name.startsWith("__"));
const ROOTS = ["query", "mutation", "subscription"];
/** Federation adds these, and nobody writes them by hand. */
const isOurs = (name: string) => !name.startsWith("_");

/** The object types that operations start from. */
const rootsOf = (m: SchemaModel): TypeDef[] => [...new Set(ROOTS.flatMap((o) => m.types.get(m.operations.get(o)?.name ?? "") ?? []))];
const operationsOf = (m: SchemaModel) => rootsOf(m).flatMap((t) => [...t.fields.values()].filter((f) => isOurs(f.name)).map((f) => ({ field: f, label: `${t.name}.${f.name}` })));

const operationDescription = rule(
  "apiward/operation-description",
  "docs",
  "warn",
  RECOMMENDED,
  "Without a description, readers of the schema and generated clients only see a name; they have to guess what the operation does.",
  'Add a description above the field that says in a few words what it does, such as """The orders of a customer, the newest first""".',
  (m, report) => {
    for (const { field, label } of operationsOf(m)) if (!has(field.description)) report(field.loc, `${label} has no description`);
  },
);

const deprecationExplained = rule(
  "apiward/deprecated-operation-explained",
  "lifecycle",
  "warn",
  RECOMMENDED,
  "Deprecating something only helps if clients learn what to use instead: tools show them the reason, and without one only \"No longer supported\".",
  'Add what to use instead: `@deprecated(reason: "Use orderById")`.',
  (m, report) => {
    const look = (e: { readonly directives: Field["directives"]; readonly loc: Loc }, label: string) => {
      const found = e.directives.find((d) => d.name === "deprecated");
      if (found === undefined) return;
      const reason = found.args.get("reason")?.node;
      if (reason === undefined || (reason.kind === "scalar" && (reason.value === null || String(reason.value).trim() === ""))) report(e.loc, `${label} is deprecated without saying why or what replaces it`);
    };
    for (const t of typesOf(m)) {
      for (const f of t.fields.values()) {
        look(f, `${t.name}.${f.name}`);
        for (const a of f.args.values()) look(a, `Argument "${a.name}" of ${t.name}.${f.name}`);
      }
      for (const f of t.inputFields.values()) look(f, `${t.name}.${f.name}`);
      for (const v of t.values.values()) look(v, `${t.name}.${v.name}`);
    }
    for (const d of m.directives.values()) if (!d.builtin) for (const a of d.args.values()) look(a, `Argument "${a.name}" of @${d.name}`);
  },
);

/** Everybody knows these: the ID, and the arguments and types of pages in the Relay specification. */
const KNOWN = new Set(["id", "first", "last", "after", "before", "node", "nodes", "edges", "cursor", "pageInfo", "clientMutationId", "__typename"]);
/** By its shape too: a `DatabaseConnection` has a host. */
const isPaging = (t: TypeDef) => t.name === "PageInfo" || (t.name.endsWith("Connection") && ["edges", "nodes", "pageInfo"].some((f) => t.fields.has(f))) || (t.name.endsWith("Edge") && t.fields.has("node"));
const MOST_NAMED = 5;

const typeDescribed = rule(
  "agents/type-described",
  "docs",
  "info",
  AGENTS,
  "Agents learn a schema by introspection: names and descriptions are all they have to choose a field and to fill in an argument.",
  'Add descriptions in """ above the type, its fields and their arguments. Say what the name doesn\'t: units, formats, limits, and when the value is null.',
  (m, report) => {
    const roots = new Set(rootsOf(m));
    for (const t of typesOf(m)) {
      if (isPaging(t) || !isOurs(t.name) || BUILTIN_SCALARS.includes(t.name)) continue;
      const missing = [...t.fields.values(), ...t.inputFields.values()].flatMap((f) => [
        // Those of the root types have a rule of their own
        ...(has(f.description) || KNOWN.has(f.name) || roots.has(t) || !isOurs(f.name) ? [] : [f.name]),
        ...("args" in f && isOurs(f.name) ? [...f.args.values()].filter((a) => !has(a.description) && !KNOWN.has(a.name)).map((a) => `${f.name}(${a.name})`) : []),
      ]);
      const itself = !has(t.description) && !roots.has(t);
      if (!itself && missing.length === 0) continue;
      const list = `${missing.slice(0, MOST_NAMED).join(", ")}${missing.length > MOST_NAMED ? ` and ${missing.length - MOST_NAMED} more` : ""}`;
      // What is missing changes with each correction, and it stays the same problem
      const what = itself ? `it has no description${missing.length === 0 ? "" : `, and neither ${missing.length === 1 ? "has" : "have"} ${list}`}` : `there is no description of ${list}`;
      report(t.loc as Loc, `${KIND_WORD[t.kind]} ${t.name} isn't fully described`, undefined, `: ${what}`);
    }
  },
);

type Slot = Field | InputValue;
const simple = (name: string) => name.slice(0, 100).toLowerCase().replace(/[^a-z\d]/g, "");
/** `BigInt` and `Int64`, and not `Interval` or `Point`. */
const NUMBER = /^(?:big|u|unsigned)?(?:decimal|number|numeric|float|double|int|integer|long)\d{0,3}$/;
/** A number, also in a scalar of the schema's own such as `Decimal`. */
const isNumber = (m: SchemaModel, type: string) => {
  const name = namedType(type);
  return name === "Int" || name === "Float" || (m.types.get(name)?.kind === "SCALAR" && words(name).some((w) => NUMBER.test(w)));
};
const scalarSays = (m: SchemaModel, type: string) => short(m.types.get(namedType(type))?.description);

/** An `amount` of these is no money. */
const NOT_MONEY = new Set(["time", "period", "duration", "interval", "weight", "distance", "volume", "quantity", "unit", "ingredient"]);
/** Nor is a `total` of these. */
const NOT_A_SUM = new Set(["score", "scores", "rating", "ratings", "review", "rank", "weight", "distance", "volume", "duration", "time", "interval", "quantity", "count", "rate", "ratio", "percentage", "energy", "calories", "nutrition", "area", "length", "height", "width", "depth", "size", "usage", "progress"]);

/** What the total itself is, and not "including 19% VAT" or "of the last 30 days". */
const SAYS_NO_SUM = /(?:^|\b(?:is|as)\s)\W{0,5}(?:(?:the|a|total)\s){0,2}(?:number|count) of\b|\bin (?:(?:whole|full|decimal) )?(?:ms|(?:milli)?seconds|minutes|hours|days|weeks|months|years|percent|bytes|[kmgt]i?b|k?g|(?:kilo|milli)?gram(?:me)?s|tons|tonnes|(?:kilo|centi|milli)?met(?:er|re)s|[kcm]m|miles|feet|inches|(?:milli)?lit(?:er|re)s|gallons|pixels|points|units|shares|kwh|joules|(?:kilo)?calories)\b/i;

/** Next to a `total`, these say that it counts what is on all pages. Some tools make every number a `Float`. */
const OF_PAGES = new Set(["page", "pages", "pageinfo", "pagesize", "perpage", "limit", "offset", "cursor", "nextcursor", "hasmore", "hasnext", "hasnextpage", "nodes", "edges", "totalpages", "pagecount", "currentpage"]);
const isPage = (owner: string, beside: ReadonlyMap<string, Slot>) => /(?:Page|Pages|Paginated\w{0,100}|Connection|List|Results?)$/.test(owner) || [...beside.keys()].some((n) => OF_PAGES.has(simple(n)));

/** `owner` is the type that has it, or the field that takes it, and `beside` is all that it has. */
function isMoney(m: SchemaModel, s: Slot, owner: string, beside: ReadonlyMap<string, Slot>): boolean {
  const name = words(s.name);
  // `TimePeriod.amount`
  if ((s.name === "amount" || s.name === "balance") && words(owner).some((w) => NOT_MONEY.has(w)) && !words(owner).some(isMoneyName)) return false;
  const description = short(s.description);
  if (saysNotMoney(description)) return false;
  // A count is no `Float`, so this total is a sum
  if (namedType(s.type) === "Float" && name.at(-1) === "total" && ![...name, ...words(owner)].some((w) => NOT_A_SUM.has(w)) && !namesUnit(s.name) && (saysCurrency(description) || (!SAYS_NO_SUM.test(description) && !isPage(owner, beside)))) return true;
  if (!isMoneyName(s.name)) return false;
  if (isNumber(m, s.type)) return true;
  // A text named `price` is often the ID of one, and then nothing else is said about it
  return namedType(s.type) === "String" && (name.at(-1) !== "price" || has(s.description));
}

/**
 * The fields and arguments that at least one operation leads to without a field on the way that `explains` them, such as
 * `currency` next to `amount`. Each comes once, with the names next to it.
 */
function* unexplained(m: SchemaModel, explains: (name: string) => boolean): Generator<{ readonly slot: Slot; readonly label: string; readonly owner: string; readonly beside: ReadonlyMap<string, Slot> }> {
  const seen = new Set<string>();
  const open: string[] = [];
  const lead = (name: string) => {
    if (seen.has(name)) return;
    seen.add(name);
    open.push(name);
  };
  const roots = rootsOf(m);
  // A part of a schema, such as one service of many, can have none
  for (const t of roots.length > 0 ? roots : typesOf(m)) lead(t.name);
  const starts = new Set(roots);
  // `units: [Apartment!]` are none of measure
  const says = (s: Slot) => explains(s.name) && !(s.type.startsWith("[") && ["OBJECT", "INTERFACE", "UNION", "INPUT_OBJECT"].includes(m.types.get(namedType(s.type))?.kind ?? ""));
  const implementers = new Map<string, string[]>();
  for (const t of m.types.values()) for (const i of t.interfaces) {
    const known = implementers.get(i.name);
    if (known === undefined) implementers.set(i.name, [t.name]);
    else known.push(t.name);
  }
  for (let name = open.pop(); name !== undefined; name = open.pop()) {
    const t = m.types.get(name);
    if (t === undefined || t.builtin) continue;
    for (const x of t.members) lead(x.name);
    for (const x of implementers.get(name) ?? []) lead(x);
    const slots: ReadonlyMap<string, Slot> = t.kind === "INPUT_OBJECT" ? t.inputFields : t.fields;
    // The fields of `Query` are operations of their own, and don't explain each other
    const explained = !starts.has(t) && [...slots.values()].some(says);
    if (explained) continue;
    for (const s of slots.values()) {
      const args: ReadonlyMap<string, Slot> = "args" in s ? s.args : new Map<string, Slot>();
      // `weight(unit: WeightUnit = KG): Float`
      if ([...args.values()].some(says)) continue;
      yield { slot: s, label: `${t.name}.${s.name}`, owner: t.name, beside: slots };
      lead(namedType(s.type));
      for (const a of args.values()) {
        yield { slot: a, label: `${t.name}.${s.name}(${a.name})`, owner: s.name, beside: args };
        lead(namedType(a.type));
      }
    }
  }
}

const moneyHasCurrency = rule(
  "agents/money-has-currency",
  "design",
  "info",
  AGENTS,
  "Without a currency, an agent has to guess whether 1000 means dollars, cents or yen, and it guesses about somebody's money.",
  'Add a field `currency` next to the amount, with a code of ISO 4217 such as `EUR`. If it is always the same one, name it in the description, such as "In euro cents".',
  (m, report) => {
    for (const { slot, label, owner, beside } of unexplained(m, isCurrencyName)) {
      if (isMoney(m, slot, owner, beside) && !namesCurrency(slot.name) && !saysCurrency(short(slot.description)) && !saysCurrency(scalarSays(m, slot.type))) report(slot.loc, `Nothing says which currency ${label} is in`);
    }
  },
);

const moneyIsExact = rule(
  "agents/money-is-exact",
  "design",
  "info",
  AGENTS,
  "`Float` is a binary floating point number, which can't hold 0.1 exactly, so sums are off by a cent sooner or later.",
  "In a new schema, use an `Int` in the smallest unit, such as cents, or a scalar such as `Decimal` that is sent as text. Another type breaks the clients of an existing one, so turn this rule off there.",
  (m, report) => {
    // Not arguments: a filter isn't added up
    for (const t of typesOf(m)) for (const all of [t.fields, t.inputFields]) for (const f of all.values()) if (namedType(f.type) === "Float" && isMoney(m, f, t.name, all)) report(f.loc, `${t.name}.${f.name} is money as a floating point number, which can't hold every amount exactly`);
  },
);

const quantityHasUnit = rule(
  "agents/quantity-has-unit",
  "design",
  "info",
  AGENTS,
  "An agent that reads `duration: 30` can't tell seconds from milliseconds, and one that sends `timeout: 30` guesses.",
  'Name the unit in the description, such as "In seconds". In a new schema, put it in the name too: `timeoutMs`.',
  (m, report) => {
    /** `screen_width` isn't next to `color_depth`, but to `screen_depth`. */
    const lasts = new Map<ReadonlyMap<string, Slot>, Set<string>>();
    const isMeasure = (name: string, others: ReadonlyMap<string, Slot>) => {
      const all = words(name), last = all.pop() ?? "", before = all.join(" ");
      if (!SIZES.has(last) && last !== "interval") return MEASURES.has(last);
      const known = lasts.get(others) ?? new Set([...others.keys()].map((k) => words(k).join(" ")));
      lasts.set(others, known);
      const beside = (...names: string[]) => names.some((n) => known.has(before === "" ? n : `${before} ${n}`));
      if (SIZES.has(last)) return beside("weight", "depth");
      return !beside("frequency", "freq");
    };
    for (const { slot, label, beside } of unexplained(m, isUnitName)) {
      if (!isNumber(m, slot.type) || namesUnit(slot.name) || !isMeasure(slot.name, beside)) continue;
      const description = short(slot.description);
      if (saysUnit(description) || saysUnit(scalarSays(m, slot.type)) || (FACTORS.has(words(slot.name).at(-1) ?? "") && FACTOR.test(description))) continue;
      report(slot.loc, `Nothing says which unit ${label} has`);
    }
  },
);

const isLimit = (name: string) => LIMITS.has(simple(name)) || simple(name) === "last";
const LIMIT_IN_TEXT = /\b(?:at most|up to|no more than|max(?:imum)?(?: of)?|the (?:first|last|latest|top)) \d{1,9}(?:,\d{3}){0,3}(?!\d|[.,]\d)(?=([^.;:()\n]{0,80}))/gi;
const ENTRIES = ["items", "results", "entries", "elements", "records", "rows", "nodes", "objects", "ones"];
/** Words that end what is counted: "30 days of orders" */
const ENDS = new Set(["of", "in", "from", "with", "per", "for", "by", "that", "which", "are", "is", "and", "or", "at", "to", "on"]);
/** Roughly the same for one and many: "entry" and "entries" */
const stem = (word: string) => word.replace(/[iesy]+$/, "");

/** "At most 20 orders", and not "Orders of the last 30 days", "worth up to 100 euros" or "up to 2024-01-01". */
function saysLimit(f: Field): boolean {
  const counted = new Set([...words(f.name), ...words(namedType(f.type)), ...ENTRIES].map(stem));
  for (const [, rest = ""] of short(f.description).matchAll(LIMIT_IN_TEXT)) {
    if (/^\s*(?:$|,\s)/.test(rest)) return true;
    if (!rest.startsWith(" ")) continue;
    for (const word of words(rest).slice(0, 4)) {
      if (ENDS.has(word)) break;
      if (counted.has(stem(word))) return true;
    }
  }
  return false;
}
/** Names of arguments that say which ones to return. Other lists, such as `statuses`, filter. */
const KEYS = new Set(["id", "ids", "uuids", "guids", "keys", "names", "slugs", "codes", "skus", "emails", "urls", "handles", "numbers", "usernames", "logins", "isbns", "symbols"]);

const listHasLimit = rule(
  "agents/list-has-limit",
  "design",
  "info",
  AGENTS,
  "Everything that an operation answers goes into the context of an agent. A list without a limit can fill it, which is slow and expensive, or fails.",
  'Add an argument `first` or `limit` with a default, or return a connection. If the list is always short, say so in the description: "At most 20".',
  (m, report) => {
    /** `size: String` is one of a shirt. */
    const limits = (s: InputValue) => isLimit(s.name) && !s.type.startsWith("[") && !["String", "ID", "Boolean"].includes(namedType(s.type)) && !["ENUM", "INPUT_OBJECT"].includes(m.types.get(namedType(s.type))?.kind ?? "");
    const isLookup = (s: InputValue) => s.type.startsWith("[") && isNonNull(s.type) && m.types.get(namedType(s.type))?.kind !== "ENUM" && (namedType(s.type) === "ID" || KEYS.has(words(s.name).at(-1) ?? ""));
    /** The `size` in a filter is that of a shoe. */
    const aboutPages = (t: TypeDef) => /pag(?:e|ing|ination)/i.test(t.name) || [...t.inputFields.keys()].some((n) => /^(?:page|pagenumber|number|index|offset|from|skip|cursor|after|before)$/.test(simple(n)));
    /** Input types with a limit: `page: { limit: 10 }`, also a little deeper. */
    const limited = new Set<string>();
    for (let deep = 0; deep < 3; deep++) {
      const more = [...m.types.values()].filter((t) => !limited.has(t.name) && [...t.inputFields.values()].some((s) => (limits(s) && (!["size", "count", "top"].includes(simple(s.name)) || aboutPages(t))) || (!s.type.startsWith("[") && limited.has(namedType(s.type)))));
      for (const t of more) limited.add(t.name);
    }
    const query = m.types.get(m.operations.get("query")?.name ?? "");
    for (const f of query?.fields.values() ?? []) {
      if (!f.type.startsWith("[") || !isOurs(f.name) || saysLimit(f) || m.types.get(namedType(f.type))?.kind === "ENUM") continue;
      const args = [...f.args.values()];
      if (args.some((a) => limits(a) || limited.has(namedType(a.type)))) continue;
      // `nodes(ids: [ID!]!)` answers with as many as were asked for
      if (args.some(isLookup)) continue;
      report(f.loc, `${query?.name}.${f.name} answers with a list, and has no argument such as \`first\` or \`limit\``);
    }
  },
);

export const recommendedRules: readonly Rule[] = [operationDescription, deprecationExplained];
export const agentRules: readonly Rule[] = [listHasLimit, moneyHasCurrency, moneyIsExact, quantityHasUnit, typeDescribed];
