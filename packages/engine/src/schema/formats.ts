/**
 * Format checks, used only when format assertion is enabled (formats are
 * annotations by default). ASCII-only where the RFCs are ASCII-only.
 * Formats not listed here (idn-email, idn-hostname) are treated as unknown,
 * which JSON Schema requires to pass.
 */
export type FormatCheck = (s: string) => boolean;

const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
const TIME = /^(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(?:([Zz])|([+-])(\d{2}):(\d{2}))$/;

function daysInMonth(year: number, month: number): number {
  if (month === 2) return year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0) ? 29 : 28;
  return [4, 6, 9, 11].includes(month) ? 30 : 31;
}

function isDate(s: string): boolean {
  const m = DATE.exec(s);
  if (m === null) return false;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  return mo >= 1 && mo <= 12 && d >= 1 && d <= daysInMonth(y, mo);
}

function isTime(s: string): boolean {
  const m = TIME.exec(s);
  if (m === null) return false;
  const h = Number(m[1]);
  const min = Number(m[2]);
  const sec = Number(m[3]);
  if (h > 23 || min > 59 || sec > 60) return false;
  let offH = 0;
  let offM = 0;
  if (m[4] === undefined) {
    offH = Number(m[6]);
    offM = Number(m[7]);
    if (offH > 23 || offM > 59) return false;
    if (m[5] === "-") {
      offH = -offH;
      offM = -offM;
    }
  }
  if (sec === 60) {
    // A leap second is only valid at 23:59:60 UTC.
    const utc = (((h - offH) * 60 + (min - offM)) % 1440 + 1440) % 1440;
    return utc === 23 * 60 + 59;
  }
  return true;
}

function isDateTime(s: string): boolean {
  const t = s.search(/[Tt]/);
  return t === 10 && isDate(s.slice(0, 10)) && isTime(s.slice(11));
}

const DURATION =
  /^P(?:(?:\d+D|\d+M(?:\d+D)?|\d+Y(?:\d+M(?:\d+D)?)?)(?:T(?:\d+H(?:\d+M(?:\d+S)?)?|\d+M(?:\d+S)?|\d+S))?|T(?:\d+H(?:\d+M(?:\d+S)?)?|\d+M(?:\d+S)?|\d+S)|\d+W)$/;

const IPV4 = /^(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(?:\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;

function isIpv6(s: string): boolean {
  if (!/^[0-9A-Fa-f:.]+$/.test(s)) return false;
  const halves = s.split("::");
  if (halves.length > 2) return false;
  const groups = (part: string): string[] | undefined => (part === "" ? [] : part.split(":"));
  const head = groups(halves[0] ?? "");
  const tail = halves.length === 2 ? groups(halves[1] ?? "") : [];
  if (head === undefined || tail === undefined) return false;
  const all = [...head, ...tail];
  let count = 0;
  for (let i = 0; i < all.length; i++) {
    const g = all[i] as string;
    if (i === all.length - 1 && g.includes(".")) {
      if (!IPV4.test(g)) return false;
      count += 2;
    } else {
      if (!/^[0-9A-Fa-f]{1,4}$/.test(g)) return false;
      count += 1;
    }
  }
  return halves.length === 2 ? count < 8 : count === 8;
}

function isHostname(s: string): boolean {
  if (s.length === 0 || s.length > 253) return false;
  for (const label of s.split(".")) {
    // RFC 1123 labels. IDNA2008 checks of A-labels ("xn--…") need Unicode tables and are not done.
    if (!/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/.test(label)) return false;
  }
  return true;
}

const ATEXT = /^[A-Za-z0-9!#$%&'*+\-/=?^_`{|}~]+$/;

function isEmail(s: string): boolean {
  let local: string;
  let rest: string;
  if (s.startsWith('"')) {
    // quoted-string local part: printable ASCII except " and \ unless escaped.
    let i = 1;
    for (; i < s.length; i++) {
      const c = s.charCodeAt(i);
      if (c === 0x5c) {
        const n = s.charCodeAt(i + 1);
        if (!(n >= 0x20 && n <= 0x7e)) return false;
        i++;
      } else if (c === 0x22) break;
      else if (!(c >= 0x20 && c <= 0x7e)) return false;
    }
    if (i >= s.length || s[i + 1] !== "@") return false;
    local = s.slice(0, i + 1);
    rest = s.slice(i + 2);
  } else {
    const at = s.lastIndexOf("@");
    if (at <= 0) return false;
    local = s.slice(0, at);
    rest = s.slice(at + 1);
    if (!local.split(".").every((atom) => ATEXT.test(atom))) return false;
  }
  if (local.length > 64 + 2 && !local.startsWith('"')) return false;
  if (rest.startsWith("[")) {
    if (!rest.endsWith("]")) return false;
    const lit = rest.slice(1, -1);
    if (/^ipv6:/i.test(lit)) return isIpv6(lit.slice(5));
    return IPV4.test(lit);
  }
  return isHostname(rest);
}

/** RFC 3986 URI / URI-reference; with `iri`, non-ASCII characters (RFC 3987 ucschar) are allowed. */
function uriCheck(s: string, requireScheme: boolean, iri: boolean): boolean {
  // Character set: unreserved, reserved, '%' (validated below); IRIs also allow non-ASCII.
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c === 0x25) {
      if (!/^[0-9A-Fa-f]{2}$/.test(s.slice(i + 1, i + 3))) return false;
      i += 2;
      continue;
    }
    if (c >= 0x80) {
      if (!iri || (c >= 0x80 && c < 0xa0)) return false;
      continue;
    }
    if (!/[A-Za-z0-9\-._~:/?#[\]@!$&'()*+,;=]/.test(s[i] as string)) return false;
  }
  const hash = s.indexOf("#");
  if (hash >= 0 && s.indexOf("#", hash + 1) >= 0) return false;
  const scheme = /^([A-Za-z][A-Za-z0-9+.-]*):/.exec(s);
  if (requireScheme && scheme === null) return false;
  let rest = scheme ? s.slice(scheme[0].length) : s;
  if (!scheme) {
    // relative-ref: the first segment of a relative path must not contain ':'
    const firstSeg = rest.split(/[/?#]/)[0] ?? "";
    if (!rest.startsWith("//") && firstSeg.includes(":")) return false;
  }
  if (rest.startsWith("//")) {
    rest = rest.slice(2);
    const end = rest.search(/[/?#]/);
    const authority = end < 0 ? rest : rest.slice(0, end);
    const at = authority.lastIndexOf("@");
    const userinfo = at >= 0 ? authority.slice(0, at) : "";
    if (/[[\]@]/.test(userinfo)) return false;
    let hostport = at >= 0 ? authority.slice(at + 1) : authority;
    if (hostport.startsWith("[")) {
      const close = hostport.indexOf("]");
      if (close < 0) return false;
      const ip = hostport.slice(1, close);
      if (!isIpv6(ip) && !/^v[0-9A-Fa-f]+\.[A-Za-z0-9\-._~!$&'()*+,;=:]+$/.test(ip)) return false;
      hostport = hostport.slice(close + 1);
      if (hostport !== "" && !/^:\d*$/.test(hostport)) return false;
    } else {
      const colon = hostport.lastIndexOf(":");
      const host = colon >= 0 ? hostport.slice(0, colon) : hostport;
      const port = colon >= 0 ? hostport.slice(colon + 1) : "";
      if (!/^\d*$/.test(port) || /[[\]:]/.test(host)) return false;
    }
    rest = end < 0 ? "" : rest.slice(end);
  }
  const pathAndMore = rest.search(/[?#]/);
  const path = pathAndMore < 0 ? rest : rest.slice(0, pathAndMore);
  if (/[[\]]/.test(path)) return false;
  return true;
}

function isRegex(s: string): boolean {
  try {
    new RegExp(s, "u");
    return true;
  } catch {
    return false;
  }
}

const UUID = /^[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}$/;
const JSON_POINTER = /^(?:\/(?:[^~/]|~[01])*)*$/;
const RELATIVE_JSON_POINTER = /^(?:0|[1-9][0-9]*)(?:#|(?:\/(?:[^~/]|~[01])*)*)$/;

function isUriTemplate(s: string): boolean {
  let i = 0;
  while (i < s.length) {
    const c = s[i] as string;
    if (c === "{") {
      const close = s.indexOf("}", i);
      if (close < 0) return false;
      const expr = s.slice(i + 1, close);
      if (!/^[+#./;?&]?(?:[A-Za-z0-9_]|%[0-9A-Fa-f]{2})(?:\.?(?:[A-Za-z0-9_]|%[0-9A-Fa-f]{2}))*(?::[1-9]\d{0,3}|\*)?(?:,(?:[A-Za-z0-9_]|%[0-9A-Fa-f]{2})(?:\.?(?:[A-Za-z0-9_]|%[0-9A-Fa-f]{2}))*(?::[1-9]\d{0,3}|\*)?)*$/.test(expr)) {
        return false;
      }
      i = close + 1;
      continue;
    }
    if (c === "}") return false;
    const code = c.charCodeAt(0);
    if (code <= 0x20 || code === 0x7f || `"<>\\^\`|`.includes(c)) return false;
    if (c === "%" && !/^%[0-9A-Fa-f]{2}$/.test(s.slice(i, i + 3))) return false;
    i++;
  }
  return true;
}

export const FORMATS: Readonly<Record<string, FormatCheck>> = {
  "date-time": isDateTime,
  date: isDate,
  time: isTime,
  duration: (s) => DURATION.test(s),
  email: isEmail,
  hostname: isHostname,
  ipv4: (s) => IPV4.test(s),
  ipv6: isIpv6,
  uri: (s) => uriCheck(s, true, false),
  "uri-reference": (s) => uriCheck(s, false, false),
  iri: (s) => uriCheck(s, true, true),
  "iri-reference": (s) => uriCheck(s, false, true),
  uuid: (s) => UUID.test(s),
  regex: isRegex,
  "json-pointer": (s) => JSON_POINTER.test(s),
  "relative-json-pointer": (s) => RELATIVE_JSON_POINTER.test(s),
  "uri-template": isUriTemplate,
};
