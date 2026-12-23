import type { MockRequest } from "@apiward/engine";
import { isObj, text, type Obj, type Place, type Places } from "./place.ts";
import { pairsOf } from "./read.ts";

/** By its name or, from 3.2, by its address. */
export function schemeOf(places: Places, name: string): Place | undefined {
  const { root } = places;
  return places.at(root, "components", "securitySchemes", name) ?? places.at(root, "securityDefinitions", name) ?? (name.includes("/") ? places.at(places.resolve(root.uri, name)) : undefined);
}

/** Names of security schemes that don't exist: nobody can tell what a request needs. */
export function unknownSchemes(places: Places, owner: Place): string[] {
  const list = isObj(owner.value) ? owner.value["security"] : undefined;
  return (Array.isArray(list) ? list.filter(isObj) : []).flatMap((r) => Object.keys(r)).filter((name) => schemeOf(places, name) === undefined);
}

/** Credentials for the first way to have them. The mock takes any. */
export function schemesFor(places: Places, operation: Place): { readonly in: string; readonly name: string; readonly value: string }[] {
  const [first] = requirementsOf(places, operation);
  return Object.keys(first ?? {}).flatMap((name) => {
    const scheme = schemeOf(places, name);
    if (scheme === undefined) return [];
    if (text(scheme, "type") === "apiKey") return [{ in: text(scheme, "in") ?? "header", name: text(scheme, "name") ?? "", value: "mock-key" }];
    const http = httpScheme(scheme);
    return http === undefined ? [] : [{ in: "header", name: "Authorization", value: http.toLowerCase() === "basic" ? "Basic bW9jazptb2Nr" : `${titled(http)} mock-token` }];
  });
}

export function requirementsOf(places: Places, operation: Place): Obj[] {
  const own = isObj(operation.value) ? operation.value["security"] : undefined;
  const list = own ?? (isObj(places.root.value) ? places.root.value["security"] : undefined);
  return Array.isArray(list) ? list.filter(isObj) : [];
}

const titled = (name: string) => `${name.charAt(0).toUpperCase()}${name.slice(1)}`;

function httpScheme(scheme: Place): string | undefined {
  const type = text(scheme, "type");
  return type === "basic" ? "basic" : type === "http" ? (text(scheme, "scheme") ?? "") : type === "oauth2" || type === "openIdConnect" ? "bearer" : undefined;
}

/** What is missing from a request, if it has none of the credentials that the operation takes. It can't tell whether they are right. */
export function missingCredentials(places: Places, operation: Place, request: MockRequest): { readonly names: readonly string[]; readonly challenge?: string } | undefined {
  const either = requirementsOf(places, operation);
  if (either.length === 0) return undefined;
  let first: { names: string[]; challenge?: string } | undefined;
  for (const requirement of either) {
    const missing = Object.keys(requirement).flatMap((name) => {
      const scheme = schemeOf(places, name);
      const wants = scheme === undefined ? undefined : lacks(scheme, request);
      return wants === undefined ? [] : [{ name, ...wants }];
    });
    if (missing.length === 0) return undefined;
    const challenge = missing.find((m) => m.challenge !== undefined)?.challenge;
    first ??= { names: missing.map((m) => `${m.name} (${m.what})`), ...(challenge !== undefined ? { challenge } : {}) };
  }
  return first;
}

function lacks(scheme: Place, request: MockRequest): { readonly what: string; readonly challenge?: string } | undefined {
  const type = text(scheme, "type");
  if (type === "apiKey") {
    const name = text(scheme, "name") ?? "";
    const where = text(scheme, "in");
    const has =
      where === "header" ? (request.headers[name.toLowerCase()] ?? "") !== "" : pairsOf(where === "cookie" ? (request.headers["cookie"] ?? "") : request.query, where === "cookie" ? ";" : "&").some(([n, v]) => n === name && v !== "");
    return has ? undefined : { what: `${where} "${name}"` };
  }
  const http = httpScheme(scheme);
  if (http === undefined) return undefined; // such as mutualTLS, which happens before the request
  const [sent = "", value = ""] = (request.headers["authorization"] ?? "").trim().split(" ", 2);
  if (sent.toLowerCase() === http.toLowerCase() && value !== "") return undefined;
  const name = titled(http);
  return { what: `Authorization: ${name} …`, ...(/^[\w-]+$/.test(name) ? { challenge: name === "Basic" ? 'Basic realm="mock"' : name } : {}) };
}
