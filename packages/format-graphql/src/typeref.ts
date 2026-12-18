/** Structured view of a type reference such as "[User!]!". */
export type TypeRef =
  | { readonly kind: "named"; readonly name: string }
  | { readonly kind: "list"; readonly of: TypeRef }
  | { readonly kind: "nonnull"; readonly of: TypeRef };

export function parseTypeRef(text: string): TypeRef {
  if (text.endsWith("!")) return { kind: "nonnull", of: parseTypeRef(text.slice(0, -1)) };
  if (text.startsWith("[") && text.endsWith("]")) return { kind: "list", of: parseTypeRef(text.slice(1, -1)) };
  return { kind: "named", name: text };
}

export function printTypeRef(t: TypeRef): string {
  if (t.kind === "named") return t.name;
  if (t.kind === "list") return `[${printTypeRef(t.of)}]`;
  return `${printTypeRef(t.of)}!`;
}

export function unwrapNonNull(t: TypeRef): TypeRef {
  return t.kind === "nonnull" ? t.of : t;
}

/**
 * True when every value of `sub` is also a value of `sup` (covariance, as
 * IsValidImplementationFieldType in the spec). `isNamedSubtype` decides
 * named-type subtyping (object implements interface, member of union).
 */
export function isSubtype(sub: TypeRef, sup: TypeRef, isNamedSubtype: (sub: string, sup: string) => boolean): boolean {
  if (sub.kind === "nonnull") {
    return isSubtype(sub.of, sup.kind === "nonnull" ? sup.of : sup, isNamedSubtype);
  }
  if (sup.kind === "nonnull") return false;
  if (sub.kind === "list") return sup.kind === "list" && isSubtype(sub.of, sup.of, isNamedSubtype);
  if (sup.kind === "list") return false;
  return sub.name === sup.name || isNamedSubtype(sub.name, sup.name);
}
