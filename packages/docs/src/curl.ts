import type { MockPart } from "@apiward/engine";

/** The command for a request. A description can have any text, so everything is in quotes, in which a shell runs nothing. */
export function curlOf(method: string, url: string, headers: Readonly<Record<string, string>>, body: string, parts?: readonly MockPart[]): string {
  const quoted = (text: string) => `'${text.replaceAll("'", `'\\''`)}'`;
  const head = method === "HEAD";
  const file = parts?.length === 1 && parts[0]?.name === "";
  // curl makes the header of a form itself, because it has the boundary between the parts
  const sent = Object.entries(headers).filter(([name]) => !(name === "content-type" && parts !== undefined && !file));
  const data = head ? [] : file ? ["--data-binary '@file'"] : parts !== undefined ? parts.map((p) => (p.value === undefined ? `-F ${quoted(`${p.name}=@file`)}` : `--form-string ${quoted(`${p.name}=${p.value}`)}`)) : body === "" ? [] : [`--data-raw ${quoted(body)}`];
  // With data, curl would make a POST of it. And with -X HEAD, it would wait for a body
  const how = head ? "--head " : method === "GET" && data.length === 0 ? "" : `-X ${quoted(method)} `;
  // curl makes several addresses of "{a,b}" and "[1-3]", which could lead anywhere
  const plain = /[{}[\]]/.test(url) ? "--globoff " : "";
  return [`curl ${plain}${how}--url ${quoted(url)}`, ...sent.map(([name, value]) => `-H ${quoted(`${name}: ${value}`)}`), ...data].join(" \\\n  ");
}
