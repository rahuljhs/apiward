import type { MockRequest } from "@apiward/engine";
import { isObj, text, type Place, type Places } from "./place.ts";
import { pairsOf } from "./read.ts";

/** What is missing from a request, if it has none of the credentials that the operation takes. It can't tell whether they are right. */
export function missingCredentials(places: Places, operation: Place, request: MockRequest): { readonly names: readonly string[]; readonly challenge?: string } | undefined {
  const own = isObj(operation.value) ? operation.value["security"] : undefined;
  const list = own ?? (isObj(places.root.value) ? places.root.value["security"] : undefined);
  const either = Array.isArray(list) ? list.filter(isObj) : [];
  if (either.length === 0) return undefined;
  let first: { names: string[]; challenge?: string } | undefined;
  for (const requirement of either) {
    const missing = Object.keys(requirement).flatMap((name) => {
      const scheme = places.at(places.root, "components", "securitySchemes", name) ?? places.at(places.root, "securityDefinitions", name);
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
  const http = type === "basic" ? "basic" : type === "http" ? (text(scheme, "scheme") ?? "") : type === "oauth2" || type === "openIdConnect" ? "bearer" : undefined;
  if (http === undefined) return undefined; // such as mutualTLS, which happens before the request
  const [sent = "", value = ""] = (request.headers["authorization"] ?? "").trim().split(" ", 2);
  if (sent.toLowerCase() === http.toLowerCase() && value !== "") return undefined;
  const name = `${http.charAt(0).toUpperCase()}${http.slice(1)}`;
  return { what: `Authorization: ${name} …`, ...(/^[\w-]+$/.test(name) ? { challenge: name === "Basic" ? 'Basic realm="mock"' : name } : {}) };
}
