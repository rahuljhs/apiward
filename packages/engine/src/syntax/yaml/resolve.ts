import type { ScalarValue } from "../../model.ts";

/** YAML 1.2 core schema tags. */
export const CORE = "tag:yaml.org,2002:";

const INT = /^[-+]?[0-9]+$/;
const OCT = /^0o[0-7]+$/;
const HEX = /^0x[0-9a-fA-F]+$/;
const FLOAT = /^[-+]?(?:\.[0-9]+|[0-9]+(?:\.[0-9]*)?)(?:[eE][-+]?[0-9]+)?$/;
const INF = /^[-+]?\.(?:inf|Inf|INF)$/;
const NAN = /^\.(?:nan|NaN|NAN)$/;

/** Resolve an untagged plain scalar with the YAML 1.2 core schema. */
export function resolvePlain(s: string): ScalarValue {
  if (s.length === 0) return null;
  const c = s.charCodeAt(0);
  switch (c) {
    case 126: // ~
      return s === "~" ? null : s;
    case 110: // n
    case 78: // N
      return s === "null" || s === "Null" || s === "NULL" ? null : s;
    case 116: // t
    case 84: // T
      return s === "true" || s === "True" || s === "TRUE" ? true : s;
    case 102: // f
    case 70: // F
      return s === "false" || s === "False" || s === "FALSE" ? false : s;
  }
  if ((c >= 48 && c <= 57) || c === 45 || c === 43 || c === 46) {
    return resolveNumber(s) ?? s;
  }
  return s;
}

export function resolveNumber(s: string): number | undefined {
  if (INT.test(s)) return Number(s);
  if (OCT.test(s)) return parseInt(s.slice(2), 8);
  if (HEX.test(s)) return parseInt(s.slice(2), 16);
  if (FLOAT.test(s)) return Number(s);
  if (INF.test(s)) return s.charCodeAt(0) === 45 ? -Infinity : Infinity;
  if (NAN.test(s)) return NaN;
  return undefined;
}

export function resolveInt(s: string): number | undefined {
  if (INT.test(s)) return Number(s);
  if (OCT.test(s)) return parseInt(s.slice(2), 8);
  if (HEX.test(s)) return parseInt(s.slice(2), 16);
  return undefined;
}

export function resolveBool(s: string): boolean | undefined {
  if (s === "true" || s === "True" || s === "TRUE") return true;
  if (s === "false" || s === "False" || s === "FALSE") return false;
  return undefined;
}

export function isNull(s: string): boolean {
  return s === "" || s === "~" || s === "null" || s === "Null" || s === "NULL";
}
