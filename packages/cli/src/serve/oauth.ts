/**
 * OAuth 2 for the service: it accepts the access tokens that the company's identity provider
 * gives out. The tokens are JWTs (RFC 9068), checked here with the provider's public keys.
 */
import { constants, createPublicKey, verify, type KeyObject } from "node:crypto";
import type { OAuth2Settings } from "@apiward/engine";

/** Printable ASCII without " and \, which RFC 6750 allows in error_description; anything else becomes '. */
const quotable = (s: string) => Array.from(s, (c) => (c >= " " && c <= "~" && c !== '"' && c !== "\\" ? c : "'")).join("");
import { RequestProblem } from "./problem.ts";

/** The provider answered, and what it said can't work. */
export class OAuthProblem extends Error {}

export interface OAuth {
  /** The client that the token was given to, or why the request isn't allowed. */
  check(authorization: string | undefined): Promise<string | undefined>;
  /** Where clients get a token, once the provider has told. */
  readonly tokenUrl: string | undefined;
}

type Json = Record<string, unknown>;
interface Key {
  readonly id?: string;
  readonly alg?: string;
  readonly key: KeyObject;
}
interface Algorithm {
  readonly hash: string | null;
  readonly type: string;
  readonly curve?: string;
  readonly pss?: true;
}

/** Only signatures with a private key: "none" and the HMAC ones would let anyone make a token. */
const ALGORITHMS: ReadonlyMap<string, Algorithm> = new Map<string, Algorithm>([
  ...["256", "384", "512"].flatMap((n): [string, Algorithm][] => [
    [`RS${n}`, { hash: `sha${n}`, type: "rsa" }],
    [`PS${n}`, { hash: `sha${n}`, type: "rsa", pss: true }],
  ]),
  ["ES256", { hash: "sha256", type: "ec", curve: "prime256v1" }],
  ["ES384", { hash: "sha384", type: "ec", curve: "secp384r1" }],
  ["ES512", { hash: "sha512", type: "ec", curve: "secp521r1" }],
  ["EdDSA", { hash: null, type: "ed25519" }],
  ["Ed25519", { hash: null, type: "ed25519" }],
]);

/** Clocks differ a little. */
const LEEWAY_S = 60;
/** A key that the provider no longer lists is no longer accepted after this. */
const KEYS_FOR_MS = 10 * 60_000;
/** Tokens with unknown keys, or a provider that is down, must not cause a request each. */
const RETRY_MS = 10_000;
const FETCH_MS = 10_000;
const LOOPBACK = /^(?:localhost|127(?:\.\d+){3}|\[::1\])$/i;

const isMap = (x: unknown): x is Json => typeof x === "object" && x !== null && !Array.isArray(x);
const secure = (url: string): boolean => {
  if (!URL.canParse(url)) return false;
  const { protocol, hostname } = new URL(url);
  return protocol === "https:" || (protocol === "http:" && LOOPBACK.test(hostname));
};

export interface OAuthOptions {
  readonly warn: (message: string) => void;
  readonly now?: () => number;
}

/** Asks the provider for its keys. If it can't be reached, that is tried again with the next requests. */
export async function oauth(settings: OAuth2Settings, options: OAuthOptions): Promise<OAuth> {
  const { issuer, audience, scopes } = settings;
  const now = options.now ?? Date.now;
  if (!secure(issuer)) throw new OAuthProblem(`service.oauth2.issuer must be an https:// address (http:// only works for localhost): ${issuer}`);

  let provider: { readonly keysUrl: string; readonly tokenUrl?: string } | undefined;
  let keys: readonly Key[] | undefined;
  let keysFrom = -Infinity;
  let tried = -Infinity;
  let trying: Promise<void> | undefined;

  const getJson = async (url: string): Promise<Json | undefined> => {
    let res: Response;
    try {
      res = await fetch(url, { headers: { accept: "application/json" }, redirect: "error", signal: AbortSignal.timeout(FETCH_MS) });
    } catch (err) {
      throw new Error(`${url} can't be reached: ${reason(err)}`);
    }
    if (res.status >= 500 || res.status === 429) throw new Error(`${url} answered ${res.status}`);
    const body: unknown = res.ok ? await res.json().catch(() => undefined) : void (await res.body?.cancel());
    return isMap(body) ? body : undefined;
  };

  const discover = async () => {
    const at = new URL(issuer);
    const path = at.pathname.replace(/\/$/, "");
    const urls = [`${at.origin}${path}/.well-known/openid-configuration`, `${at.origin}/.well-known/oauth-authorization-server${path}`];
    for (const url of urls) {
      const found = await getJson(url);
      if (found === undefined) continue;
      if (found["issuer"] !== issuer) throw new OAuthProblem(`service.oauth2.issuer is ${issuer}, but ${url} says that the issuer is ${String(found["issuer"])}; they must be the same`);
      const { jwks_uri: keysUrl, token_endpoint: tokenUrl } = found;
      if (typeof keysUrl !== "string" || !secure(keysUrl)) throw new OAuthProblem(`${url} names no https:// address for the keys (jwks_uri)`);
      return { keysUrl, ...(typeof tokenUrl === "string" && secure(tokenUrl) ? { tokenUrl } : {}) };
    }
    throw new OAuthProblem(`no identity provider found for service.oauth2.issuer: neither ${urls.join(" nor ")} exists`);
  };

  const refresh = (): Promise<void> =>
    (trying ??= (async () => {
      tried = now();
      try {
        provider ??= await discover();
        const set = await getJson(provider.keysUrl);
        const found = keysOf(set?.["keys"]);
        if (found.length === 0) throw new OAuthProblem(`${provider.keysUrl} has no public keys that can be used`);
        keys = found;
        keysFrom = now();
      } finally {
        trying = undefined;
      }
    })());
  const refreshOrWarn = () => refresh().catch((err: unknown) => options.warn(`${(err as Error).message}${keys === undefined ? "; requests are refused until that works" : "; the keys it gave before stay in use"}`));

  try {
    await refresh();
  } catch (err) {
    if (err instanceof OAuthProblem) throw err;
    options.warn(`${(err as Error).message}; requests are refused until that works`);
  }

  const refuse = (detail: string) => new RequestProblem(401, "TOKEN_INVALID", detail, { "www-authenticate": `Bearer error="invalid_token", error_description="${quotable(detail).slice(0, 300)}"`, connection: "close" });

  const check = async (authorization: string | undefined): Promise<string | undefined> => {
    const token = /^Bearer +(\S+) *$/i.exec(authorization ?? "")?.[1];
    if (token === undefined) {
      throw new RequestProblem(401, "TOKEN_REQUIRED", `send "Authorization: Bearer <access token>" with a token from ${issuer}`, { "www-authenticate": `Bearer${scopes.length > 0 ? ` scope="${scopes.join(" ")}"` : ""}`, connection: "close" });
    }
    const parts = token.split(".");
    const [header, claims] = [part(parts[0]), part(parts[1])];
    if (parts.length !== 3 || header === undefined || claims === undefined) throw refuse("the token is not a signed JWT; the identity provider must be set to give out JWT access tokens");
    const name = String(header["alg"]);
    const algorithm = ALGORITHMS.get(name);
    if (algorithm === undefined) throw refuse(`the signature algorithm ${name.slice(0, 20)} is not accepted`);
    if (header["crit"] !== undefined) throw refuse("the token has a critical extension that is not known");
    if (claims["iss"] !== issuer) throw refuse(`the token is from another issuer (${String(claims["iss"]).slice(0, 200)})`);

    const id = typeof header["kid"] === "string" ? header["kid"] : undefined;
    const fitting = () => (keys ?? []).filter((k) => (id === undefined || k.id === undefined || k.id === id) && (k.alg === undefined || k.alg === name) && k.key.asymmetricKeyType === algorithm.type && (algorithm.curve === undefined || k.key.asymmetricKeyDetails?.namedCurve === algorithm.curve));
    const mayAsk = () => now() - tried >= RETRY_MS;
    if (trying !== undefined && fitting().length === 0) await trying.catch(() => {});
    if ((now() - keysFrom >= KEYS_FOR_MS || fitting().length === 0) && mayAsk()) await refreshOrWarn();
    if (keys === undefined) throw new RequestProblem(503, "IDENTITY_PROVIDER_UNREACHABLE", "the identity provider can't be reached, so the token can't be checked; try again soon", { "retry-after": "10", connection: "close" });
    const data = Buffer.from(`${parts[0]}.${parts[1]}`);
    const signature = Buffer.from(parts[2] as string, "base64url");
    if (!fitting().some((k) => signed(algorithm, k.key, data, signature))) throw refuse(fitting().length === 0 ? "the token is signed with a key that the identity provider doesn't list" : "the signature of the token is wrong");

    const seconds = now() / 1000;
    if (typeof claims["exp"] !== "number") throw refuse("the token has no expiry");
    if (seconds >= claims["exp"] + LEEWAY_S) throw refuse("the token has expired");
    if (claims["nbf"] !== undefined && !(typeof claims["nbf"] === "number" && seconds >= claims["nbf"] - LEEWAY_S)) throw refuse("the token is not valid yet");
    const audiences = [claims["aud"]].flat().filter((a) => typeof a === "string");
    if (!audiences.includes(audience)) throw refuse(`the token is not for this service: its audience is ${audiences.length === 0 ? "missing" : audiences.join(", ").slice(0, 200)}, and "${audience}" is needed`);
    const granted = grants(claims);
    const missing = scopes.filter((s) => !granted.has(s));
    if (missing.length > 0) throw new RequestProblem(403, "SCOPE_MISSING", `the token doesn't have the scope ${missing.join(" ")}`, { "www-authenticate": `Bearer error="insufficient_scope", scope="${scopes.join(" ")}"`, connection: "close" });
    return clientOf(claims);
  };

  return {
    check,
    get tokenUrl() {
      return provider?.tokenUrl;
    },
  };
}

function part(text: string | undefined): Json | undefined {
  try {
    const value: unknown = JSON.parse(Buffer.from(text ?? "", "base64url").toString("utf8"));
    return isMap(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

function keysOf(list: unknown): Key[] {
  const out: Key[] = [];
  for (const jwk of Array.isArray(list) ? list : []) {
    if (!isMap(jwk) || jwk["use"] === "enc" || jwk["kty"] === "oct") continue;
    try {
      const key = createPublicKey({ key: jwk as never, format: "jwk" });
      if (key.asymmetricKeyType === "rsa" && (key.asymmetricKeyDetails?.modulusLength ?? 0) < 2048) continue;
      out.push({ key, ...(typeof jwk["kid"] === "string" ? { id: jwk["kid"] } : {}), ...(typeof jwk["alg"] === "string" ? { alg: jwk["alg"] } : {}) });
    } catch {
      // A kind of key that Node doesn't know; a token that needs it is refused
    }
  }
  return out;
}

function signed(algorithm: Algorithm, key: KeyObject, data: Buffer, signature: Buffer): boolean {
  try {
    return verify(algorithm.hash, data, { key, dsaEncoding: "ieee-p1363", ...(algorithm.pss ? { padding: constants.RSA_PKCS1_PSS_PADDING, saltLength: constants.RSA_PSS_SALTLEN_DIGEST } : {}) }, signature);
  } catch {
    return false;
  }
}

/** `scope` is the standard. Okta and Entra ID write `scp`, and Entra ID gives applications `roles`. */
function grants(claims: Json): Set<string> {
  return new Set(["scope", "scp", "roles"].flatMap((name) => [claims[name]].flat()).flatMap((v) => (typeof v === "string" ? v.split(" ") : [])));
}

/** For the log, so nothing that could look like another line or field. */
function clientOf(claims: Json): string | undefined {
  const id = ["client_id", "azp", "cid", "appid", "sub"].map((name) => claims[name]).find((v) => typeof v === "string" && v !== "") as string | undefined;
  return id?.replace(/[^\w.@:/-]/g, "_").slice(0, 80);
}

function reason(err: unknown): string {
  const cause = err instanceof Error && err.cause instanceof Error ? err.cause : err;
  const code = (cause as { code?: unknown }).code;
  const text = typeof code === "string" ? code : cause instanceof Error ? cause.message : String(cause);
  return /CERT|SELF_SIGNED|ISSUER/.test(text) ? `${text} (for a certificate of your own, set NODE_EXTRA_CA_CERTS to its file)` : text;
}
