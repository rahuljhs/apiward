/** Which data an answer gets: new, or the example of the description. */
import type { MockSent } from "./session.ts";

export type Data = "generated" | "example";
interface Reply {
  readonly sent?: MockSent;
  readonly error?: string;
}
/** Each number gives other data. Without one, an example answers if there is one. */
export interface Turn {
  readonly made?: number | undefined;
  /** The number for data that isn't the same as what is shown. */
  readonly next?: number | undefined;
}

/** `again`: the reader asked for it, so data that is generated is new. */
export async function answerWith(ask: (made: number | undefined) => Promise<Reply>, data: Data, { made, next }: Turn, again: boolean): Promise<Reply & { readonly turn: Turn }> {
  const wanted = again ? (next ?? made) : made;
  const reply = (r: Reply, number: number | undefined) => ({ ...r, turn: { made: number, next: r.sent?.answer.source === undefined ? next : r.sent.next } });
  // The description can have changed since this number gave data that fits
  const works = (r: Reply) => r.sent !== undefined && !(r.sent.answer.status === 500 && (r.sent.answer.reason !== undefined || r.sent.answer.issues !== undefined));
  if (data === "generated" && wanted !== undefined) {
    const r = await ask(wanted);
    if (works(r)) return reply(r, wanted);
  }
  const usual = await ask(undefined);
  const generated = usual.sent?.answer.source === "generated";
  // A mistake in the example has to be seen by those who ask for the example
  const number = data === "example" ? (generated ? wanted : undefined) : generated ? undefined : usual.sent?.next;
  if (number === undefined) return reply(usual, undefined);
  const r = await ask(number);
  return works(r) ? reply(r, number) : reply(usual, undefined);
}
