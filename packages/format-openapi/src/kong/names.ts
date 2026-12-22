/** Names that Kong's tools know. The fields are those of decK's schema for declarative configuration. */

const words = (s: string): ReadonlySet<string> => new Set(s.split(/\s+/).filter(Boolean));

export const PLUGIN_FIELDS = words("condition config consumer consumer_group created_at enabled expressions id instance_name model name ordering partials protocols route run_on service tags");

/** In a decK file, a plugin can also name shared settings. */
export const FILE_PLUGIN_FIELDS: ReadonlySet<string> = new Set([...PLUGIN_FIELDS, "_config"]);

/** What a decK file can have, from decK's schema. */
export const DECK_FIELDS = words(`
  _format_version _info _konnect _plugin_configs _transform _workspace ai_models ca_certificates certificates cloned_plugins consumer_groups consumers custom_entities custom_plugins
  filter_chains key_sets keys licenses partials plugins rbac_roles routes service_packages services upstreams vaults`);

export const DEFAULTS: Readonly<Record<string, ReadonlySet<string>>> = {
  "x-kong-service-defaults": words(
    "ca_certificates client_certificate connect_timeout created_at enabled filter_chains host id name path plugins port protocol read_timeout retries routes tags tls_sans tls_verify tls_verify_depth updated_at url write_timeout",
  ),
  "x-kong-route-defaults": words(
    "created_at destinations expression filter_chains headers hosts https_redirect_status_code id methods name path_handling paths plugins preserve_host priority protocols regex_priority request_buffering response_buffering service snis sources strip_path tags updated_at",
  ),
  "x-kong-upstream-defaults": words(
    "algorithm client_certificate created_at hash_fallback hash_fallback_header hash_fallback_query_arg hash_fallback_uri_capture hash_on hash_on_cookie hash_on_cookie_path hash_on_header hash_on_query_arg hash_on_uri_capture healthchecks host_header id name slots sticky_sessions_cookie sticky_sessions_cookie_path tags targets use_srv_name",
  ),
};

/** Kong's own plugins, of every edition. Others can be installed, so this only serves to recognize typos. */
export const PLUGINS = words(`
  acl acme ai-prompt-decorator ai-prompt-guard ai-prompt-template ai-proxy ai-proxy-advanced ai-rate-limiting-advanced ai-request-transformer ai-response-transformer
  ai-semantic-cache ai-semantic-prompt-guard aws-lambda azure-functions basic-auth bot-detection canary confluent correlation-id cors datadog degraphql exit-transformer
  file-log forward-proxy graphql-proxy-cache-advanced graphql-rate-limiting-advanced grpc-gateway grpc-web header-cert-auth hmac-auth http-log injection-protection
  ip-restriction jq json-threat-protection jwt jwt-signer kafka-log kafka-upstream key-auth key-auth-enc ldap-auth ldap-auth-advanced loggly mocking mtls-auth oauth2
  oauth2-introspection opa openid-connect opentelemetry post-function pre-function prometheus proxy-cache proxy-cache-advanced rate-limiting rate-limiting-advanced
  redirect request-size-limiting request-termination request-transformer request-transformer-advanced request-validator response-ratelimiting response-transformer
  response-transformer-advanced route-by-header route-transformer-advanced saml service-protection session standard-webhooks statsd syslog tcp-log tls-handshake-modifier
  tls-metadata-headers udp-log upstream-oauth upstream-timeout vault-auth websocket-size-limit websocket-validator xml-threat-protection zipkin`);

/** A plugin that asks clients to log in, by its name: custom ones are usually called the same way. */
export const isLogin = (plugin: string): boolean => plugin !== "upstream-oauth" && /auth|jwt|oidc|openid|saml|mtls|introspection/.test(plugin);

const LETTERS: Readonly<Record<string, string>> = { ß: "ss", æ: "ae", ø: "o", œ: "oe", đ: "d", ł: "l" };

/** How decK makes a name of a text: "List Orders!" → "list-orders". Other scripts than Latin, which it transliterates, stay. */
/**
 * Whether `slug` gives what decK does. decK writes other scripts and many symbols in Latin letters, such as
 * `tm` for ™. Compared for each character of these ranges: ASCII, letters with accents, and punctuation.
 */
export function isExact(text: string): boolean {
  if (!/^[\0-\x7f¡¦¨«¬¯´·¸»¿\xc0-\u024f\u0300-\u036f\u1e00-\u1eff\u2010-\u2027\u2032-\u2044]*$/.test(text)) return false;
  return !/[^\0-\x7f¡¦¨«¬¯´·¸»¿\u0300-\u036f\u2010-\u2027\u2032-\u2044ßẞæÆøØœŒđĐłŁ]/.test(text.normalize("NFD"));
}

export function slug(text: string, separator = "-"): string {
  return text
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[ßæøœđł]/g, (c) => LETTERS[c] as string)
    .replace(/[^\p{L}\p{N}]+/gu, separator)
    .replace(new RegExp(`^${separator}|${separator}$`, "g"), "");
}
