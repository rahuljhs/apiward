import type { Document, Node, PointerSegment } from "../model.ts";
import type { Rule, SeveritySetting } from "../rules.ts";

/**
 * A problem in a rule definition. `pointer` is relative to the config document
 * (prefixed with `RuleCompileOptions.pointer`, e.g. ["rules", "acme/x", "then", "function"]).
 * `node` is set when the definitions were given as a Node, so callers can show a position.
 */
export interface RuleDefinitionError {
  readonly ruleId: string;
  readonly pointer: readonly PointerSegment[];
  readonly message: string;
  readonly node?: Node;
}

/** `tests:` block of a rule (docs/design/rules.md §2, §7). Paths are relative to `RuleCompileOptions.baseUri`. */
export interface RuleTests {
  readonly pass: readonly string[];
  readonly fail: readonly { readonly file: string; readonly expect: readonly { readonly pointer: string; readonly message?: string }[] }[];
}

/** A rule compiled from a Tier 1 definition. Usable anywhere a `Rule` is. */
export interface CustomRule extends Rule {
  readonly tier: 1;
  /** URI the definition's relative paths (tests, fixtures) resolve against. */
  readonly baseUri: string;
  readonly tests?: RuleTests;
}

export interface RuleCompileOptions {
  /** URI of the config (or rule pack) file; test fixture paths resolve against it. */
  readonly baseUri: string;
  /** Known format pack IDs; `formats:` entries are checked against them. */
  readonly formats?: readonly string[];
  /** Formats a rule applies to when it declares none (e.g. a pack's default). */
  readonly defaultFormats?: readonly string[];
  /** Pointer of the `rules` map inside its file, prefixed to error pointers. Default ["rules"]. */
  readonly pointer?: readonly PointerSegment[];
}

export interface RuleCompileResult {
  readonly rules: CustomRule[];
  /** Severity-only entries (`id: warn`, `id: { severity: … }`): same shape as `severityOverrides` in project/config.ts. */
  readonly overrides: Map<string, SeveritySetting>;
  readonly errors: RuleDefinitionError[];
  /** Rules that work, but probably don't do what was meant. */
  readonly warnings: RuleDefinitionError[];
}

/** What a rule function looks at: one selected (and possibly missing) value. */
export interface FunctionTarget {
  /** The node; undefined when `field` names something absent. */
  readonly node: Node | undefined;
  /** For key selections (`~`, `field: "@key"`): the key itself. */
  readonly key?: PointerSegment;
}

export interface FunctionResult {
  /** Becomes `{{error}}` in the rule's message. */
  readonly message: string;
  /** Path below the target to point at. */
  readonly path?: readonly PointerSegment[];
  /** Nothing is known to be wrong, only that it takes too long to find out: the rule's own message would be false. */
  readonly unchecked?: true;
}

/** Where a target sits, physically, for reporting. */
export interface Located {
  readonly doc: Document;
  readonly pointer: readonly PointerSegment[];
  readonly node: Node | undefined;
  /** Key selection: report on the key of `pointer`'s last segment in `parent`. */
  readonly key?: PointerSegment;
  /** Nearest existing node at or above the target (for missing fields and keys). */
  readonly anchor: { readonly pointer: readonly PointerSegment[]; readonly node: Node };
}
