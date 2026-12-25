/** Properties that repeat the `Retry-After` header in a body: the rules of `apiward:agents` accept them, and the mock gives them its value. */
const RETRY_AFTER = /^retryafter(?:in)?(?:(s|secs?|seconds?)|(ms|millis|milliseconds?))?$/;

/** How many of its unit a second has, or undefined if the property is something else, such as `retryAfterMinutes`. */
export function perSecond(name: string): 1 | 1000 | undefined {
  const found = RETRY_AFTER.exec(name.slice(0, 100).toLowerCase().replace(/[^a-z\d]/g, ""));
  return found === null ? undefined : found[2] !== undefined ? 1000 : 1;
}
