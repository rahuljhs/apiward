import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { constants, createHmac, generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, beforeEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { oauth, OAuthProblem, type OAuth } from "../src/serve/oauth.ts";
import { RequestProblem } from "../src/serve/problem.ts";

type Json = Record<string, unknown>;
const b64 = (x: unknown) => Buffer.from(typeof x === "string" ? x : JSON.stringify(x)).toString("base64url");
const rsa = (bits = 2048) => generateKeyPairSync("rsa", { modulusLength: bits });
const jwk = (key: KeyObject, more: Json = {}) => ({ ...key.export({ format: "jwk" }), ...more });

/** An identity provider whose answers a test can change. */
const idp = { issuer: "", metadata: {} as Json, keys: [] as unknown[], status: 200, path: "/realms/acme/.well-known/openid-configuration", asked: [] as string[] };
const main = rsa();
const other = rsa();
let server: Server;
before(async () => {
  server = createServer((req, res) => {
    idp.asked.push(req.url as string);
    const body = req.url === idp.path ? idp.metadata : req.url === "/keys" ? { keys: idp.keys } : undefined;
    res.writeHead(idp.status !== 200 ? idp.status : body === undefined ? 404 : 200, { "content-type": "application/json" });
    res.end(JSON.stringify(body ?? {}));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
});
after(() => void (server.closeAllConnections(), server.close()));
beforeEach(() => {
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  idp.issuer = `${base}/realms/acme`;
  idp.metadata = { issuer: idp.issuer, jwks_uri: `${base}/keys`, token_endpoint: `${base}/token` };
  idp.keys = [jwk(main.publicKey, { kid: "k1", use: "sig", alg: "RS256" })];
  Object.assign(idp, { status: 200, path: "/realms/acme/.well-known/openid-configuration", asked: [] });
});

const NOW = Date.now();
const claims = (more: Json = {}): Json => ({ iss: idp.issuer, aud: "apiward", exp: NOW / 1000 + 300, scope: "openid apiward.check", client_id: "orders-team", ...more });
function token(c: Json = claims(), header: Json = {}, key: KeyObject = main.privateKey, how: Json = {}): string {
  const h = { alg: "RS256", kid: "k1", typ: "at+jwt", ...header };
  const data = `${b64(h)}.${b64(c)}`;
  const hash = /^Ed/.test(h.alg) ? null : `sha${h.alg.slice(2)}`;
  return `${data}.${sign(hash, Buffer.from(data), { key, dsaEncoding: "ieee-p1363", ...how }).toString("base64url")}`;
}

describe("OAuth 2 access tokens", () => {
  let time = NOW;
  let warnings: string[] = [];
  const make = (more: { audience?: string; scopes?: string[]; issuer?: string } = {}) => {
    time = NOW;
    warnings = [];
    return oauth({ issuer: idp.issuer, audience: "apiward", scopes: ["apiward.check"], ...more }, { warn: (m) => void warnings.push(m), now: () => time });
  };
  const refused = async (auth: OAuth, t: string | undefined, detail: RegExp, status = 401) => {
    const err = await auth.check(t === undefined ? undefined : `Bearer ${t}`).then((c) => assert.fail(`accepted: ${c}`), (e: unknown) => e as RequestProblem);
    assert.ok(err instanceof RequestProblem, String(err));
    assert.match(err.message, detail);
    assert.equal(err.status, status);
    return err.headers["www-authenticate"];
  };

  it("accepts a good token, and knows the client", async () => {
    const auth = await make();
    assert.equal(auth.tokenUrl, idp.metadata["token_endpoint"]);
    assert.equal(await auth.check(`bearer ${token()}`), "orders-team");
    assert.equal(await auth.check(`Bearer ${token(claims({ aud: ["x", "apiward"], client_id: undefined, azp: "a\nb c" }))}`), "a_b_c");
    // What Okta and Entra ID call scopes
    for (const c of [{ scp: ["apiward.check"] }, { scp: "a apiward.check" }, { roles: ["apiward.check"] }]) await auth.check(`Bearer ${token(claims({ scope: undefined, ...c }))}`);
    assert.equal(idp.asked.length, 2, "the keys are asked for once");
  });

  it("refuses a token that is not for this service, or not any more", async () => {
    const auth = await make();
    assert.match((await refused(auth, undefined, /send "Authorization/))!, /^Bearer scope="apiward\.check"$/);
    assert.match((await refused(auth, token(claims({ exp: NOW / 1000 - 61 })), /has expired/))!, /error="invalid_token", error_description="the token has expired"/);
    await auth.check(`Bearer ${token(claims({ exp: NOW / 1000 - 30 }))}`); // clocks differ
    await refused(auth, token(claims({ exp: undefined })), /no expiry/);
    await refused(auth, token(claims({ exp: "9999999999" })), /no expiry/);
    await refused(auth, token(claims({ nbf: NOW / 1000 + 100 })), /not valid yet/);
    await refused(auth, token(claims({ aud: "billing" })), /its audience is billing, and "apiward" is needed/);
    await refused(auth, token(claims({ aud: undefined })), /audience is missing/);
    const header = await refused(auth, token(claims({ iss: 'https://evil.test/"\r\nx: é' })), /another issuer/);
    assert.match(header!, /^[ -~]+$/);
    assert.match((await refused(auth, token(claims({ scope: "openid" })), /scope apiward\.check/, 403))!, /error="insufficient_scope", scope="apiward\.check"/);
    assert.equal(await (await make({ scopes: [] })).check(`Bearer ${token(claims({ scope: undefined }))}`), "orders-team");
  });

  it("refuses forged tokens", async () => {
    const auth = await make();
    await refused(auth, token(claims(), {}, other.privateKey), /signature of the token is wrong/);
    const [h, , s] = token().split(".");
    await refused(auth, `${h}.${b64(claims({ scope: "apiward.check admin" }))}.${s}`, /signature/);
    await refused(auth, `${b64({ alg: "none" })}.${b64(claims())}.`, /algorithm none is not accepted/);
    // The public key used as if it were a shared secret
    const data = `${b64({ alg: "HS256", kid: "k1" })}.${b64(claims())}`;
    const pem = main.publicKey.export({ type: "spki", format: "pem" });
    await refused(auth, `${data}.${createHmac("sha256", pem).update(data).digest("base64url")}`, /HS256 is not accepted/);
    // A key in the token itself counts for nothing
    await refused(auth, token(claims(), { jwk: jwk(other.publicKey), jku: "https://evil.test/keys" }, other.privateKey), /signature/);
    await refused(auth, token(claims(), { crit: ["b64"], b64: false }), /critical extension/);
    await refused(auth, token(claims(), { alg: "RS512" }), /doesn't list/); // the key is for RS256
    for (const t of ["opaque", "a.b.c", "..", `${b64([])}.${b64("1")}.x`, `${token()}.x`]) await refused(auth, t, /not a signed JWT/);
  });

  it("knows the algorithms that providers use", async () => {
    const ec = { ES256: "P-256", ES384: "P-384", ES512: "P-521" };
    const pss = { padding: constants.RSA_PKCS1_PSS_PADDING, saltLength: constants.RSA_PSS_SALTLEN_DIGEST };
    const all: [string, KeyObject, KeyObject, Json][] = [
      ...["RS256", "RS384", "RS512"].map((a): [string, KeyObject, KeyObject, Json] => [a, other.publicKey, other.privateKey, {}]),
      ...["PS256", "PS384", "PS512"].map((a): [string, KeyObject, KeyObject, Json] => [a, other.publicKey, other.privateKey, pss]),
      ...Object.entries(ec).map(([a, namedCurve]): [string, KeyObject, KeyObject, Json] => {
        const k = generateKeyPairSync("ec", { namedCurve });
        return [a, k.publicKey, k.privateKey, {}];
      }),
    ];
    const ed = generateKeyPairSync("ed25519");
    all.push(["EdDSA", ed.publicKey, ed.privateKey, {}]);
    idp.keys = [...all.map(([alg, pub]) => jwk(pub, { kid: alg })), jwk(rsa(1024).publicKey, { kid: "weak" }), { kty: "new" }, { kty: "oct", k: b64("x"), kid: "oct" }];
    const auth = await make();
    for (const [alg, , key, how] of all) assert.equal(await auth.check(`Bearer ${token(claims(), { alg, kid: alg }, key, how)}`), "orders-team", alg);
    await refused(auth, token(claims(), { kid: "weak" }), /doesn't list/);
    await refused(auth, token(claims(), { alg: "ES256", kid: "ES384" }, all[7]![2]), /doesn't list/);
  });

  it("follows the provider when it changes its keys, without a request for each bad token", async () => {
    const auth = await make();
    idp.keys = [jwk(other.publicKey, { kid: "k2" })];
    const fresh = token(claims(), { kid: "k2" }, other.privateKey);
    time += 11_000;
    const before = idp.asked.length;
    assert.deepEqual(await Promise.all([1, 2, 3].map(() => auth.check(`Bearer ${fresh}`))), ["orders-team", "orders-team", "orders-team"]);
    await Promise.all(["x", "y", "z"].map((kid) => refused(auth, token(claims(), { kid }, other.privateKey), /doesn't list/)));
    assert.equal(idp.asked.length, before + 1);
    await refused(auth, token(), /doesn't list/);
    // A key that is withdrawn stops working after a while, also if no token has a new key
    idp.keys = [jwk(main.publicKey, { kid: "k1" })];
    time += 11 * 60_000;
    await refused(auth, token({ ...claims(), exp: time / 1000 + 100 }, { kid: "k2" }, other.privateKey), /doesn't list/);
  });

  it("goes on while the provider is down, and starts without it", async () => {
    const auth = await make();
    idp.status = 503;
    time += 11 * 60_000;
    const later = token(claims({ exp: NOW / 1000 + 3600 }));
    assert.equal(await auth.check(`Bearer ${later}`), "orders-team");
    assert.match(warnings.join(), /answered 503; the keys it gave before stay in use/);

    const late = await make();
    assert.match(warnings.join(), /answered 503; requests are refused until that works/);
    await refused(late, token(), /can't be reached/, 503);
    idp.status = 200;
    time += 11_000;
    assert.equal(await late.check(`Bearer ${token()}`), "orders-team");
  });

  it("says what is wrong with the settings", async () => {
    const wrong = async (message: RegExp, more: Parameters<typeof make>[0] = {}) => assert.rejects(make(more), (e: unknown) => e instanceof OAuthProblem && message.test(e.message) || assert.fail(String(e)));
    await wrong(/must be an https:\/\/ address/, { issuer: "http://id.acme.io" });
    await wrong(/says that the issuer is http.*acme; they must be the same/, { issuer: `${idp.issuer}/` });
    await wrong(/no identity provider found/, { issuer: idp.issuer.replace("acme", "nope") });
    idp.keys = [{ kty: "oct", k: "x" }];
    await wrong(/no public keys that can be used/);
    idp.metadata = { ...idp.metadata, jwks_uri: "http://id.acme.io/keys" };
    await wrong(/no https:\/\/ address for the keys/);
  });

  it("finds providers that only have the OAuth 2 metadata", async () => {
    idp.path = "/.well-known/oauth-authorization-server/realms/acme";
    assert.equal(await (await make()).check(`Bearer ${token()}`), "orders-team");
  });
});

describe("apiward serve: OAuth 2", () => {
  const dir = mkdtempSync(join(tmpdir(), "apiward-oauth-"));
  const procs: ChildProcess[] = [];
  after(() => (procs.forEach((p) => p.kill("SIGKILL")), rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 })));
  let n = 0;
  const start = async (oauth2: string, env: Record<string, string> = {}) => {
    const at = join(dir, String(n++));
    mkdirSync(at);
    const config = join(at, ".apiward.yaml");
    writeFileSync(config, `extends: []\nservice:\n  oauth2: ${oauth2}\n`);
    const proc = spawn(process.execPath, [fileURLToPath(new URL("../src/main.ts", import.meta.url)), "serve", "--port", "0"], { cwd: at, env: { ...process.env, NO_COLOR: "1", ...env } });
    procs.push(proc);
    let out = "";
    for (const s of [proc.stdout, proc.stderr]) s.on("data", (d) => (out += d));
    const until = async (pattern: RegExp) => {
      for (let i = 0; i < 1000 && !pattern.test(out) && proc.exitCode === null; i++) await new Promise((r) => setTimeout(r, 20));
      assert.match(out, pattern);
      return pattern.exec(out)!;
    };
    return { config, until, output: () => out, proc };
  };
  const SPEC = 'openapi: 3.0.3\ninfo: { title: A, version: "1" }\npaths: {}\n';

  it("asks for an access token, describes that, and logs who it was", async () => {
    const s = await start(`{ issuer: "${idp.issuer}", audience: apiward, scopes: [apiward.check] }`);
    const url = (await s.until(/listening on (\S+)/))[1];
    const call = (authorization?: string) => fetch(`${url}/v1/precheck`, { method: "POST", headers: { "content-type": "application/yaml", ...(authorization ? { authorization } : {}) }, body: SPEC });
    assert.deepEqual([(await call()).status, (await call(`Bearer ${token(claims({ scope: "x" }))}`)).status], [401, 403]);
    const good = token();
    assert.deepEqual([(await call(`Bearer ${good}`)).status, (await fetch(`${url}/v1/rules`)).status, (await fetch(`${url}/healthz`)).status], [200, 401, 200]);
    const doc = (await (await fetch(`${url}/openapi.json`)).json()) as { security: unknown; components: { securitySchemes: { token: Json } } };
    assert.deepEqual(doc.security, [{ token: ["apiward.check"] }]);
    assert.deepEqual(doc.components.securitySchemes.token["flows"], { clientCredentials: { tokenUrl: idp.metadata["token_endpoint"], scopes: { "apiward.check": "Needed for every request" } } });
    await s.until(/precheck 200 pass \d+ ms orders-team\n/);
    assert.ok(!s.output().includes(good.split(".")[2] as string));
    // Turning it off needs a restart: a change of the rules never opens the service
    writeFileSync(s.config, "extends: []\n");
    await s.until(/needs a restart/);
    assert.equal((await call()).status, 401);
  });

  it("doesn't start with settings that can't work", async () => {
    const good = `{ issuer: "${idp.issuer}", audience: apiward }`;
    const fails = async (oauth2: string, message: RegExp, env = {}) => {
      const s = await start(oauth2, env);
      await s.until(message);
      if (s.proc.exitCode === null) await new Promise((r) => s.proc.on("exit", r));
      assert.equal(s.proc.exitCode, 3, s.output());
    };
    await Promise.all([
      fails(good, /use one of them/, { APIWARD_TOKEN: "x" }),
      fails(`{ issuer: "${idp.issuer}/x", audience: apiward }`, /no identity provider found/),
      fails(`{ issuer: "${idp.issuer}" }`, /audience/),
      fails("{ issuer: acme, audience: apiward }", /issuer/),
    ]);
  });
});
