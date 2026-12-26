/** Whether an answer is one that GraphQL has, and whether its data is what the request asked for (spec §6.3, §6.4, §7). */
import type { Deviation, Exchange, TrafficPlace } from "@apiward/engine";
import type { Field, TypeDef } from "../model.ts";
import type { Directive, Fragment, Selections, Variable } from "../syntax/query.ts";
import type { TypeRef } from "../typeref.ts";
import type { Budget } from "./budget.ts";
import { some } from "./names.ts";
import { isJson, isRecord, mediaType, parsed, type Asked, type Record_ } from "./request.ts";
import type { Schema } from "./schema.ts";

/** Where errors say that something went wrong: the parts of their paths. */
type Paths = Map<string | number, Paths>;

export interface Answer {
  readonly deviations: readonly Deviation[];
  readonly unchecked?: string;
  /** Undefined if it has none, or none that can be compared. */
  readonly data?: Record_;
  readonly errors: Paths;
  /** An error doesn't say where it was, so it can be the reason for any null. */
  readonly unplaced?: boolean;
  /** It says that something went wrong, as GraphQL does. */
  readonly failed: boolean;
}

export function readAnswer({ status, answerHeaders, answerBody: body }: Exchange, budget: Budget, place: TrafficPlace): Answer {
  const none = { deviations: [], errors: new Map(), failed: false };
  const elsewhere = { ...none, unchecked: status < 400 ? "answers without a result, such as redirects" : "errors that don't come from GraphQL" };
  const wrong = (rule: Deviation["rule"], message: string): Answer => ({ ...none, deviations: [{ rule, place, message: `An answer ${message}` }] });
  const type = mediaType(answerHeaders["content-type"]);
  // Any other error can come from a gateway, and not from GraphQL
  const sure = (status >= 200 && status < 300) || (type !== undefined && /^application\/graphql(?:-response)?\+json$/.test(type));
  if (status < 200 || (status >= 300 && status < 400)) return elsewhere;
  if (body === undefined) return sure ? { ...none, unchecked: "bodies that the recording leaves out" } : elsewhere;
  if (body === "") return sure ? wrong("body-valid", "has no body") : elsewhere;
  if (type !== undefined && !isJson(type)) {
    if (!sure) return elsewhere;
    // Several answers to one request, one after the other
    if (type === "multipart/mixed" || type === "text/event-stream") return { ...none, unchecked: `bodies in ${type}` };
    return wrong("media-type-documented", `is ${type}, and GraphQL answers in application/json or application/graphql-response+json`);
  }
  const read = parsed(body);
  if (read === undefined) return sure ? wrong("body-valid", "is not valid JSON") : elsewhere;
  const { value } = read;
  if (!isRecord(value) || !(Object.hasOwn(value, "data") || Object.hasOwn(value, "errors"))) return sure ? wrong("body-valid", isRecord(value) ? 'has neither "data" nor "errors"' : "is not a JSON object") : elsewhere;
  if (Object.hasOwn(value, "hasNext")) return { ...none, unchecked: "answers in several parts" };
  const { data, errors: listed } = value;
  if (!sure && !isRecord(data) && !(Array.isArray(listed) && listed.length > 0)) return elsewhere;
  const deviations: Deviation[] = [];
  const say = (message: string) => void (sure && deviations.push({ rule: "body-valid", place, message: `An answer ${message}` }));
  const errors: Paths = new Map();
  let unplaced = false;
  if (Object.hasOwn(value, "errors")) {
    if (!Array.isArray(listed)) say('has "errors" that aren\'t a list');
    else if (listed.length === 0) say('has "errors" without an error in it');
    else {
      budget.spend(listed.length);
      for (const e of listed) {
        if (!isRecord(e) || typeof e["message"] !== "string") say('has an error without a "message"');
        const path = isRecord(e) ? e["path"] : undefined;
        if (path === undefined || path === null) unplaced = true;
        else if (!Array.isArray(path) || !path.every((p) => typeof p === "string" || Number.isInteger(p))) {
          unplaced = true;
          say('has an error whose "path" isn\'t a list of names and numbers');
        } else {
          budget.spend(path.length);
          let at = errors;
          for (const p of path as (string | number)[]) {
            const below: Paths = at.get(p) ?? new Map();
            at.set(p, below);
            at = below;
          }
        }
      }
    }
  }
  const some = Array.isArray(listed) && listed.length > 0;
  if (data !== undefined && data !== null && !isRecord(data)) say('has "data" that isn\'t an object');
  else if (data === null && !some) say('has null as "data", and no error that explains it');
  return { deviations, errors, unplaced, failed: status >= 400 || some, ...(isRecord(data) ? { data } : {}) };
}

/** One name in an answer, with everything that the request asks for below it. */
interface Part {
  readonly name: string;
  /** Undefined for what the schema doesn't have. */
  readonly field: Field | undefined;
  /** The type that has it. */
  readonly owner: string;
  /** It must be there. Not so if it depends on a type or a variable that isn't known. */
  sure: boolean;
  /** Which of several fields it is depends on a type that isn't known. */
  unclear: boolean;
  /** Undefined without anything below it. */
  group: Group | undefined;
}

/** For the memory that one takes. */
const STEPS_OF_PART = 20;
/** For following a fragment: it is remembered in several places. */
const STEPS_OF_FRAGMENT = 10;

/** Selections that apply together. Each fragment is in it once, however often it is spread. */
class Group {
  readonly selections = new Map<Selections, boolean>();
  readonly parts = new Map<string, ReadonlyMap<string, Part>>();

  add(selections: Selections, sure: boolean): void {
    if (sure || !this.selections.has(selections)) this.selections.set(selections, sure);
  }
}

interface Value {
  readonly value: unknown;
  readonly type: TypeRef;
  readonly group: Group | undefined;
  readonly errors: Paths | undefined;
  /** Such as `Order.total`. */
  readonly label: string;
  readonly place: TrafficPlace;
  readonly item: boolean;
}

const isInt = (v: unknown) => Number.isInteger(v) && (v as number) >= -2147483648 && (v as number) <= 2147483647;
const SCALARS: Readonly<Record<string, (value: unknown) => boolean>> = {
  Int: isInt,
  Float: (v) => typeof v === "number",
  String: (v) => typeof v === "string",
  Boolean: (v) => typeof v === "boolean",
  ID: (v) => typeof v === "string",
};

/** What it is, without saying it. */
function kindOf(value: unknown): string {
  if (Array.isArray(value)) return "a list";
  if (typeof value === "number") return Number.isInteger(value) ? "a whole number" : "a number with a fraction";
  return typeof value === "string" ? "a text" : typeof value === "boolean" ? "a boolean" : "an object";
}

export class DataCheck {
  readonly deviations: Deviation[] = [];
  readonly unchecked = new Set<string>();
  /** The fields of the root type that the answer has, without those that an error took the place of. `_entities` counts, too. */
  readonly answered = new Set<Field>();
  private readonly schema: Schema;
  private readonly budget: Budget;
  private readonly fragments: ReadonlyMap<string, Fragment>;
  private readonly declared: ReadonlyMap<string, Variable>;
  private readonly given: Record_;

  constructor(schema: Schema, budget: Budget, { document, operation, variables }: Extract<Asked, { document: unknown }>) {
    this.schema = schema;
    this.budget = budget;
    this.fragments = document.fragments;
    this.declared = new Map(operation.variables.map((v) => [v.name, v]));
    this.given = variables;
  }

  /** A list of work and not a function that calls itself: fragments can make an answer as deep as someone likes. */
  run(data: Record_, root: TypeDef, selections: Selections, { errors, unplaced }: Pick<Answer, "errors" | "unplaced">): void {
    const group = new Group();
    group.add(selections, true);
    const work: Value[] = [];
    for (const [key, { name, field }] of this.object(data, root, group, errors, work)) {
      if (field === undefined || (data[key] === null && (unplaced === true || errors.has(key)))) continue;
      if (root.fields.get(name) === field || (name === "_entities" && this.schema.isAdded(field))) this.answered.add(field);
    }
    for (let next = work.pop(); next !== undefined; next = work.pop()) this.value(next, work);
  }

  private report(deviation: Deviation): void {
    this.budget.spendOn(deviation.message);
    this.deviations.push(deviation);
  }

  private say(v: Value, what: string): void {
    this.report({ rule: "body-valid", place: v.place, message: `${v.item ? "An item of " : ""}${v.label} ${what}` });
  }

  private value(v: Value, work: Value[]): void {
    this.budget.spend(1);
    const { value, type } = v;
    if (type.kind === "nonnull") {
      if (value !== null) work.push({ ...v, type: type.of });
      // An error for it, or for something in it
      else if (v.errors === undefined) this.say(v, `must be ${this.schema.print(type)}, and an answer has null without an error that explains it`);
      return;
    }
    if (value === null) return;
    if (type.kind === "list") {
      if (!Array.isArray(value)) return this.say(v, `must be ${this.schema.print(type)}, and an answer has ${kindOf(value)}`);
      value.forEach((item, i) => work.push({ ...v, value: item, type: type.of, errors: v.errors?.get(i), item: true }));
      return;
    }
    const def = this.schema.type(type.name);
    if (def?.kind === "SCALAR") {
      const accepts = Object.hasOwn(SCALARS, type.name) ? SCALARS[type.name] : undefined;
      if (accepts?.(value) === false) this.say(v, `must be ${type.name}, and an answer has ${type.name === "Int" && Number.isInteger(value) ? "a number that is out of its range" : kindOf(value)}`);
    } else if (def?.kind === "ENUM") {
      if (typeof value !== "string" || !def.values.has(value)) this.say(v, `must be ${type.name}, which is one of ${some(def.values.keys())}, and an answer has ${typeof value === "string" ? "another value" : kindOf(value)}`);
    } else if (def !== undefined && def.kind !== "INPUT_OBJECT") {
      if (!isRecord(value)) this.say(v, `must be ${type.name}, and an answer has ${kindOf(value)}`);
      else if (v.group !== undefined) this.object(value, def, v.group, v.errors, work, v);
    }
  }

  /** The parts that it has. What is in them is put on the list of work. */
  private object(value: Record_, def: TypeDef, group: Group, errors: Paths | undefined, work: Value[], from?: Value): [key: string, part: Part][] {
    const { schema } = this;
    const type = def.kind === "OBJECT" ? def : this.typeOf(value, def, group, from);
    if (type === undefined) return [];
    const parts = this.parts(group, type);
    const keys = Object.keys(value);
    this.budget.spend(parts.size + keys.length);
    const there: [string, Part][] = [];
    for (const [key, part] of parts) {
      const { field, name } = part;
      const below = errors?.get(key);
      if (!Object.hasOwn(value, key)) {
        if (part.sure && !part.unclear && below === undefined && (field !== undefined || name === "__typename")) this.report({ rule: "body-valid", place: schema.at(field?.loc ?? type.loc), message: `An answer has no ${part.owner}.${name}, which the request asks for` });
        continue;
      }
      there.push([key, part]);
      if (part.unclear) continue;
      const own = value[key];
      if (name === "__typename") {
        if (type.kind === "OBJECT" && own !== type.name) this.report({ rule: "body-valid", place: schema.at(type.loc), message: `${type.name}.__typename must be the name of the type, and an answer has something else` });
      } else if (field !== undefined) work.push({ value: own, type: schema.ref(field.type), group: part.group, errors: below, label: `${part.owner}.${name}`, place: schema.typeOf(field.loc), item: false });
    }
    for (const key of keys) {
      if (parts.has(key)) continue;
      const field = type.fields.get(key);
      // The name can be anything if the schema doesn't have it, so it isn't shown
      this.report({ rule: "body-valid", place: schema.at(field?.loc ?? type.loc), message: field !== undefined ? `An answer has ${type.name}.${key}, which the request doesn't ask for` : `An answer has a field in ${type.name} that the request doesn't ask for, and that the contract doesn't have` });
    }
    return there;
  }

  /** The type of an object of an interface or a union, or the interface or union itself if nothing says it. Undefined if what it says is wrong. */
  private typeOf(value: Record_, def: TypeDef, group: Group, from: Value | undefined): TypeDef | undefined {
    const possible = this.schema.possibleTypes(def.name);
    if (possible.size === 1) return this.schema.type([...possible][0] as string) ?? def;
    for (const [key, part] of this.parts(group, def)) {
      this.budget.spend(1);
      const name = value[key];
      if (part.name !== "__typename" || part.unclear || !Object.hasOwn(value, key)) continue;
      const type = typeof name === "string" && possible.has(name) ? this.schema.type(name) : undefined;
      if (type !== undefined) return type;
      this.report({ rule: "body-valid", place: from?.place ?? this.schema.at(def.loc), message: `${from?.item === true ? "An item of " : ""}${from?.label ?? def.name} is ${def.name}, and the __typename in an answer isn't one of its types` });
      return undefined;
    }
    return def;
  }

  /** What the selections are for a type (spec §6.3.2 "CollectFields"). For an interface or a union, also what may be. */
  private parts(group: Group, type: TypeDef): ReadonlyMap<string, Part> {
    const made = group.parts.get(type.name);
    if (made !== undefined) return made;
    const { schema } = this;
    const parts = new Map<string, Part>();
    group.parts.set(type.name, parts);
    const visited = new Map<string, boolean>();
    const known = type.kind === "OBJECT";
    const work = [...group.selections].map(([selections, sure]) => ({ selections, sure, on: type as TypeDef | undefined }));
    for (let next = work.pop(); next !== undefined; next = work.pop()) {
      for (const s of next.selections) {
        this.budget.spend(1);
        const included = this.included(s.directives);
        if (included === false) continue;
        const sure = next.sure && included === true;
        if (s.kind === "field") {
          const field = next.on && schema.field(next.on, s.name);
          let part = parts.get(s.key);
          if (part === undefined) {
            this.budget.spend(STEPS_OF_PART);
            parts.set(s.key, (part = { name: s.name, field, owner: next.on?.name ?? type.name, sure, unclear: false, group: undefined }));
          }
          else if (part.name !== s.name || part.field?.type !== field?.type) {
            // For one type, it is a mistake that the API should have found
            if (known && part.name !== s.name) this.unchecked.add("answers in which one name is for several fields");
            part.unclear = true;
          }
          part.sure ||= sure;
          if (s.selections !== undefined) (part.group ??= new Group()).add(s.selections, sure);
          continue;
        }
        const fragment = s.kind === "spread" ? this.fragments.get(s.name) : undefined;
        if (s.kind === "spread" && fragment === undefined) continue;
        const on = fragment?.on ?? (s.kind === "inline" ? s.on : undefined);
        const selections = fragment?.selections ?? (s.kind === "inline" ? s.selections : []);
        const below = { selections, sure, on: next.on };
        if (on !== undefined && on !== next.on?.name) {
          const target = schema.type(on);
          if (known) {
            if (target !== undefined && !schema.applies(on, type.name)) continue;
            below.sure &&= target !== undefined;
            below.on = type;
          } else {
            below.sure &&= next.on !== undefined && schema.implements(next.on.name, on);
            below.on = target;
          }
        }
        if (s.kind === "spread") {
          // Once more if it is only now for certain
          const before = visited.get(s.name);
          if (before === true || (before === false && !below.sure)) continue;
          visited.set(s.name, below.sure);
          this.budget.spend(STEPS_OF_FRAGMENT);
        }
        work.push(below);
      }
    }
    return parts;
  }

  /** What @skip and @include say; undefined if that isn't known. */
  private included(directives: readonly Directive[]): boolean | undefined {
    let result: boolean | undefined = true;
    this.budget.spend(directives.length);
    for (const { name, args } of directives) {
      if (name !== "skip" && name !== "include") continue;
      this.budget.spend(args.length);
      const value = args.find(([n]) => n === "if")?.[1];
      const read = value?.kind === "variable" ? this.variable(value.name) : value?.kind === "boolean" ? value.value : undefined;
      if (read === undefined) result = result === false ? false : undefined;
      else if (read === (name === "skip")) return false;
    }
    return result;
  }

  private variable(name: string): boolean | undefined {
    const preset = this.declared.get(name)?.default;
    const value = Object.hasOwn(this.given, name) ? this.given[name] : preset?.kind === "boolean" ? preset.value : undefined;
    return this.declared.has(name) && typeof value === "boolean" ? value : undefined;
  }
}
