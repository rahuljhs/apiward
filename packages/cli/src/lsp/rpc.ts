import type { Readable, Writable } from "node:stream";

/** JSON-RPC 2.0 with the LSP base protocol: each message follows a Content-Length header. */
export interface Message {
  readonly id?: number | string | null;
  readonly method?: string;
  readonly params?: unknown;
  readonly result?: unknown;
  readonly error?: { readonly code: number; readonly message: string };
}

const HEADER_END = "\r\n\r\n";

export function readMessages(input: Readable, onMessage: (m: Message) => void, onError: (e: Error) => void): void {
  let buffer = Buffer.alloc(0);
  let chunks: Buffer[] = [];
  let size = 0;
  let need = 0; // bytes needed before it's worth looking again: a large file arrives in many pieces
  input.on("data", (chunk: Buffer) => {
    chunks.push(chunk);
    size += chunk.length;
    if (size < need) return;
    buffer = Buffer.concat(chunks, size);
    for (;;) {
      const end = buffer.indexOf(HEADER_END);
      if (end === -1) {
        need = 0;
        break;
      }
      const length = Number(/content-length:\s*(\d+)/i.exec(buffer.toString("ascii", 0, end))?.[1]);
      const start = end + HEADER_END.length;
      if (!Number.isInteger(length)) {
        onError(new Error("message without Content-Length"));
        buffer = buffer.subarray(start);
        continue;
      }
      need = start + length;
      if (buffer.length < need) break;
      const body = buffer.toString("utf8", start, need);
      buffer = buffer.subarray(need);
      let message: Message;
      try {
        message = JSON.parse(body) as Message;
      } catch (err) {
        onError(err as Error);
        continue;
      }
      onMessage(message);
    }
    chunks = [buffer];
    size = buffer.length;
  });
}

export function writeMessage(output: Writable, message: Message): void {
  const body = Buffer.from(JSON.stringify({ jsonrpc: "2.0", ...message }), "utf8");
  output.write(`Content-Length: ${body.length}${HEADER_END}`);
  output.write(body);
}
