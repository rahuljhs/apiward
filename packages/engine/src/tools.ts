/** How large an API is when each operation is a tool of an AI agent, in characters of JSON. */
export interface ToolSize {
  /** The `operationId`, or the method and path without one. */
  readonly name: string;
  /** Such as "GET /orders". */
  readonly operation: string;
  readonly characters: number;
}

export interface ApiTools {
  readonly characters: number;
  /** The largest first. */
  readonly tools: readonly ToolSize[];
  /** How many references lead nowhere: what is behind them isn't in the size. */
  readonly missing?: number;
}

/** Both sizes, when two versions are compared; undefined for one that is too large to measure. */
export interface ToolsChange {
  readonly before?: { readonly operations: number; readonly characters: number };
  readonly after?: { readonly operations: number; readonly characters: number };
}

const number = (n: number) => n.toLocaleString("en-US");
export const operationsText = (n: number): string => `${number(n)} operation${n === 1 ? "" : "s"}`;
export const charactersText = (n: number): string => `${number(n)} character${n === 1 ? "" : "s"}`;

/** Such as "9 → 11 operations, 12,345 → 13,900 characters (+13%)"; undefined if nothing changed. */
export function toolsChangeText({ before, after }: ToolsChange): string | undefined {
  if (before === undefined || after === undefined) return "too large to measure";
  if (before.characters === after.characters && before.operations === after.operations) return undefined;
  const part = (after.characters - before.characters) / before.characters;
  const percent = before.characters === 0 ? "" : Math.abs(part) < 0.01 ? " (less than 1%)" : ` (${part < 0 ? "-" : "+"}${Math.round(Math.abs(part) * 100)}%)`;
  const operations = before.operations === after.operations ? operationsText(after.operations) : `${number(before.operations)} → ${operationsText(after.operations)}`;
  return `${operations}, ${number(before.characters)} → ${charactersText(after.characters)}${before.characters === after.characters ? "" : percent}`;
}
