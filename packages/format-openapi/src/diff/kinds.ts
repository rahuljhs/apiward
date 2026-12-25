import type { ChangeKind } from "@apiward/engine";
import { INSTEAD } from "./advice.ts";

const LIMITS = ["minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum", "minLength", "maxLength", "minItems", "maxItems", "minProperties", "maxProperties", "minContains", "maxContains", "multipleOf", "uniqueItems"];

/** The kinds with `details`, and their fields. docs/breaking-changes.md has the same list. */
const DETAILS: Readonly<Record<string, readonly string[]>> = {
  "constraint-tightened": LIMITS,
  "constraint-loosened": LIMITS,
  "constraint-changed": ["multipleOf"],
  "pattern-added": ["pattern"],
  "pattern-changed": ["pattern"],
  "pattern-removed": ["pattern"],
  "format-added": ["format"],
  "format-changed": ["format"],
  "format-removed": ["format"],
  "number-format-widened": ["format"],
  "number-format-narrowed": ["format"],
  "number-format-described": ["format"],
  "default-changed": ["default"],
  "enum-value-added": ["enum"],
  "enum-value-removed": ["enum", "x-extensible-enum"],
  "enum-added": ["enum"],
  "enum-removed": ["enum"],
  "request-parameter-style-changed": ["serialization"],
  "form-field-style-changed": ["serialization"],
  "request-parameter-encoding-changed": ["allowReserved"],
  "response-success-status-removed": ["status"],
  "response-status-removed": ["status"],
  "response-status-added": ["status"],
  "receiver-status-removed": ["status"],
  "receiver-status-added": ["status"],
  "media-type-removed": ["mediaType"],
  "media-type-added": ["mediaType"],
  "media-type-parameters-changed": ["mediaType"],
};

/**
 * The OpenAPI change catalog (FR-BC-2). Schema kinds are classified by
 * direction: requests (input) may widen but not narrow; responses (output)
 * may narrow but not widen.
 */
const k = (id: string, classify: ChangeKind["classify"], description: string, why: string): ChangeKind => ({
  id,
  classify,
  description,
  why,
  ...(INSTEAD[id] !== undefined ? { instead: INSTEAD[id] } : {}),
  ...(DETAILS[id] !== undefined ? { details: DETAILS[id] } : {}),
});

const IN_BREAKS = { input: "breaking", output: "safe", both: "breaking" } as const;
const OUT_BREAKS = { input: "safe", output: "breaking", both: "breaking" } as const;
const IN_SAFE_OUT_RISKY = { input: "safe", output: "risky", both: "risky" } as const;
const IN_RISKY_OUT_SAFE = { input: "risky", output: "safe", both: "risky" } as const;

export const OPENAPI_CHANGE_KINDS: readonly ChangeKind[] = [
  // Operations
  k("operation-removed", "breaking", "An operation (path + method) was removed", "Clients calling it now get 404 or 405."),
  k("deprecated-operation-removed", "risky", "A deprecated operation was removed", "Clients were warned, but any that still call it will fail."),
  k("webhook-removed", "breaking", "A webhook was removed", "Subscribers stop receiving events they rely on."),
  k("webhook-added", "safe", "A webhook was added", "Existing subscribers are unaffected."),
  k("operation-added", "safe", "An operation was added", "Existing clients are unaffected."),
  k("operation-deprecated", "safe", "An operation was marked deprecated", "Nothing breaks yet; clients are told to move away."),
  k("operation-undeprecated", "safe", "An operation is no longer deprecated", "Existing clients are unaffected."),
  k("operation-id-changed", "risky", "An operationId changed", "Generated SDKs name methods after operationIds; regenerating renames them."),
  k("description-changed", "risky", "A summary or description changed (only with `--descriptions` or `apiward:agents`)", "AI agents choose an operation and fill in its fields by these texts, so they may call another one, or call it in another way."),
  k("path-parameter-renamed", "safe", "A path parameter was renamed (same position)", "The URL clients send is unchanged."),

  k("deprecated-callback-removed", "risky", "A deprecated callback was removed from an operation", "Clients were warned, but any that still wait for its requests won't get them."),
  k("callback-removed", "breaking", "A callback was removed from an operation", "Clients stop receiving the requests they wait for."),
  k("callback-added", "safe", "A callback was added to an operation", "Existing clients are unaffected."),
  k("payload-removed", "breaking", "The payload of a webhook or callback was removed", "Subscribers get a request without the data they read."),
  k("payload-added", "safe", "A webhook or callback has a payload now", "Existing subscribers can ignore it."),
  k("receiver-status-removed", "breaking", "A status that receivers of a webhook or callback can answer with was removed", "Receivers that still answer with it count as failed: they may get the request again, or no more requests."),
  k("receiver-status-undescribed", "risky", "What a status from receivers of a webhook or callback means isn't described any more", "The API may treat receivers that answer with it in another way, for example send the request again."),
  k("receiver-status-added", "safe", "Receivers of a webhook or callback can answer with one more status", "Receivers can keep answering as they do."),
  k("receiver-body-added", "risky", "The answer of receivers of a webhook or callback has a body now", "Receivers answer without one, which the API may not accept."),
  k("receiver-body-removed", "risky", "The answer of receivers of a webhook or callback has no body any more", "The API may ignore what receivers say in it."),
  k("receiver-header-required", "breaking", "Receivers of a webhook or callback have to answer with a header", "Receivers don't send it yet, so their answers will be rejected."),
  k("receiver-header-added", "safe", "Receivers of a webhook or callback can answer with one more header", "Answers without it remain valid."),
  k("receiver-header-became-optional", "safe", "Receivers of a webhook or callback no longer have to answer with a header", "Answers that have it remain valid."),
  k("receiver-header-removed", "risky", "A header in the answer of receivers of a webhook or callback was removed", "The API may ignore what receivers say with it."),

  // Servers
  k("server-removed", "risky", "The address of a server was removed or changed", "Clients that have the address, or were generated with it, can't reach the API there."),
  k("server-added", "safe", "The address of a server was added", "Existing clients keep using the one they know."),

  // Parameters
  k("request-parameter-required-added", "breaking", "A required request parameter was added", "Existing requests don't send it and will be rejected."),
  k("request-parameter-added", "safe", "An optional request parameter was added", "Existing requests remain valid."),
  k("request-parameter-removed", "risky", "A request parameter was removed", "Clients that still send it may see it ignored or rejected."),
  k("request-parameter-became-required", "breaking", "A request parameter became required", "Requests that omit it will be rejected."),
  k("request-parameter-became-optional", "safe", "A request parameter became optional", "Existing requests remain valid."),
  k("request-parameter-style-changed", "breaking", "The way a parameter's value is written changed (style, explode, collectionFormat or content)", "Clients write it the old way, so the server reads the list or object wrongly or rejects it."),
  k("request-parameter-encoding-changed", "risky", "A query parameter no longer takes reserved characters as they are (allowReserved)", "Clients that don't encode characters such as & and + send another value than they mean."),
  k("request-parameter-deprecated", "safe", "A request parameter was marked deprecated", "Nothing breaks yet."),

  // Request bodies
  k("request-body-required-added", "breaking", "A required request body was added", "Existing requests have no body and will be rejected."),
  k("request-body-added", "safe", "An optional request body was added", "Existing requests remain valid."),
  k("request-body-removed", "breaking", "The request body was removed", "Clients still sending a body may have it rejected."),
  k("request-body-became-required", "breaking", "The request body became required", "Requests without a body will be rejected."),
  k("request-body-became-optional", "safe", "The request body became optional", "Existing requests remain valid."),

  k("form-field-style-changed", "breaking", "The way a list or object in a form is written changed (encoding or collectionFormat)", "Senders write it the old way, so the receiver reads the list or object wrongly or rejects it."),

  // Media types, responses, headers
  k("media-type-removed", "breaking", "A media type was removed from a request or response", "Clients sending or expecting that content type break."),
  k("media-type-parameters-changed", "risky", "A media type's parameters changed (e.g. charset, profile)", "Clients that match on the full media type may not recognize it."),
  k("media-type-added", "safe", "A media type was added", "Existing clients keep using the ones they know."),
  k("response-success-status-removed", "breaking", "A success (2xx) response was removed", "Clients expecting that response now get a different one."),
  k("response-status-removed", "safe", "A non-success response was removed", "Clients that handled that status simply no longer see it."),
  k("response-status-added", "safe", "A response status was added", "Documents a response clients may already receive."),
  k("response-required-header-removed", "breaking", "A required response header was removed", "Clients reading it (e.g. Location) break."),
  k("response-header-removed", "risky", "An optional response header was removed", "Clients reading it may break."),
  k("response-header-became-optional", "breaking", "A response header is no longer always sent", "Clients that rely on it may break."),
  k("response-header-added", "safe", "A response header was added", "Existing clients ignore unknown headers."),

  // Security
  k("security-added", "breaking", "Authentication is now required where it wasn't", "Anonymous requests will be rejected."),
  k("security-requirement-removed", "breaking", "An accepted security requirement was removed", "Clients authenticating that way will be rejected."),
  k("security-requirement-added", "safe", "An alternative security requirement was added", "Existing clients keep authenticating the old way."),
  k("security-removed", "safe", "Authentication is no longer required", "Existing authenticated requests still work."),
  k("security-scopes-added", "breaking", "A security requirement needs more scopes", "Existing tokens without the new scopes will be rejected."),
  k("security-scopes-reduced", "safe", "A security requirement needs fewer scopes", "Existing tokens still have every scope required."),
  k("security-scheme-changed", "breaking", "A security scheme's type, location, name or HTTP scheme changed", "Clients send credentials the old way and will be rejected."),
  k("security-scheme-url-changed", "risky", "A security scheme's OAuth or OpenID Connect URL changed", "Clients with the old URL configured fetch tokens from the wrong place."),

  // Schemas (direction-dependent)
  k("reference-lost", "breaking", "A `$ref` no longer leads anywhere", "Nothing describes this part of the API any more, so changes in it can't be found."),
  k("reference-unresolved", "risky", "A reference can't be followed", "What is behind it wasn't compared, so changes there would be missed."),
  k("type-changed", "breaking", "A schema's type changed", "Values of the old type are no longer valid, and clients receive a different type."),
  k("type-narrowed", IN_BREAKS, "A schema accepts fewer types", "Requests may send a type that's no longer accepted; responses only get stricter."),
  k("type-widened", OUT_BREAKS, "A schema allows more types", "Responses may now contain a type clients don't handle; requests only get more lenient."),
  k("nullable-added", OUT_BREAKS, "A value can now be null", "Clients may receive null where they didn't before."),
  k("nullable-removed", IN_BREAKS, "A value can no longer be null", "Requests sending null will be rejected."),
  k("enum-value-removed", IN_BREAKS, "An enum value was removed", "Requests using that value will be rejected."),
  k("enum-value-added", IN_SAFE_OUT_RISKY, "An enum value was added", "Clients may receive a value they don't handle."),
  k("enum-added", IN_BREAKS, "A value is now restricted to an enum", "Requests sending other values will be rejected."),
  k("enum-removed", OUT_BREAKS, "A value is no longer restricted to an enum", "Clients may receive values outside the old list."),
  k("required-property-removed", { input: "risky", output: "breaking", both: "breaking" }, "A required property was removed", "Clients reading it from responses break."),
  k("optional-property-removed", { input: "risky", output: "risky", both: "risky" }, "An optional property was removed", "Clients reading it may break; clients sending it may see it ignored or rejected."),
  k("property-no-longer-accepted", IN_BREAKS, "A property was removed from a request that allows no others", "Requests that still have it will be rejected."),
  k("deprecated-property-removed", "risky", "A deprecated property was removed", "Clients were warned, but any that still use it will break."),
  k("required-property-added", IN_BREAKS, "A required property was added", "Existing requests don't send it and will be rejected."),
  k("optional-property-added", "safe", "An optional property was added", "Existing requests remain valid; clients ignore unknown response fields."),
  k("property-became-required", IN_BREAKS, "A property became required", "Requests that omit it will be rejected."),
  k("property-became-optional", OUT_BREAKS, "A property is no longer always present", "Clients that expect it in responses may break."),
  k("property-became-read-only", IN_RISKY_OUT_SAFE, "A property became readOnly", "Clients that send it will have it ignored or rejected."),
  k("property-became-write-only", { input: "safe", output: "breaking", both: "breaking" }, "A property became writeOnly", "Responses no longer include it."),
  k("property-became-not-read-only", IN_RISKY_OUT_SAFE, "A required property is no longer readOnly", "Requests must now send a property clients used to leave out."),
  k("additional-properties-restricted", IN_BREAKS, "Additional properties are no longer allowed", "Requests with extra fields will be rejected."),
  k("additional-properties-allowed", IN_SAFE_OUT_RISKY, "Additional properties are now allowed", "Responses may contain fields clients don't expect."),
  k("constraint-tightened", IN_BREAKS, "A validation constraint got stricter (length, range, items, uniqueItems, multipleOf)", "Requests valid before may now be rejected."),
  k("constraint-loosened", OUT_BREAKS, "A validation constraint got looser", "Responses may contain values outside the old limits that clients don't handle."),
  k("constraint-changed", "breaking", "A validation keyword changed (not, if/then/else, patternProperties, dependentRequired, …)", "Values valid before may not be valid now, in either direction."),
  k("pattern-added", IN_BREAKS, "A pattern was added", "Requests that don't match will be rejected."),
  k("pattern-changed", { input: "risky", output: "risky", both: "risky" }, "A pattern changed", "Values valid before may not match the new pattern."),
  k("pattern-removed", OUT_BREAKS, "A pattern was removed", "Responses may contain values the old pattern excluded."),
  k("format-changed", "breaking", "A format changed", "Clients that produce or parse the value (dates, UUIDs) break."),
  k("number-format-widened", OUT_BREAKS, "A number format allows a larger range (e.g. int32 to int64)", "Clients that store the value in the smaller type overflow or fail to parse it."),
  k("number-format-narrowed", IN_BREAKS, "A number format allows a smaller range (e.g. int64 to int32)", "Requests with larger numbers will be rejected."),
  k("number-format-described", "safe", "The largest number format was written down or left out (int64, double)", "It allows the same numbers as no format does."),
  k("format-added", IN_BREAKS, "A format was added", "Requests whose values don't have that format will be rejected."),
  k("format-removed", OUT_BREAKS, "A format was removed", "Responses may contain values clients can't parse as the old format."),
  k("variant-removed", IN_BREAKS, "A oneOf/anyOf variant was removed", "Requests using that variant will be rejected."),
  k("variant-added", OUT_BREAKS, "A oneOf/anyOf variant was added", "Clients may receive a shape they don't handle."),
  k("discriminator-changed", "risky", "A discriminator changed", "Clients choose variants by the discriminator property and mapping."),
  k("default-changed", IN_RISKY_OUT_SAFE, "A default value changed", "Requests that omit the value now get different behaviour."),
  k("schema-deprecated", "safe", "A schema or property was marked deprecated", "Nothing breaks yet."),
];
