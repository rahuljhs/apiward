import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { HostError, type Host } from "@apiward/engine";

/** Host for Node (and Bun/Deno's Node compatibility): reads file:// URIs from disk. */
export class NodeHost implements Host {
  private readonly decoder = new TextDecoder("utf-8", { fatal: true });

  async readText(uri: string): Promise<string> {
    if (!uri.startsWith("file:")) throw new HostError("denied", uri, `only local files can be read: ${uri}`);
    let bytes: Uint8Array;
    try {
      bytes = await readFile(fileURLToPath(uri));
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ENOTDIR" || code === "EISDIR") throw new HostError("not-found", uri);
      if (code === "EACCES" || code === "EPERM") throw new HostError("denied", uri, `permission denied: ${uri}`);
      throw new HostError("io", uri, `could not read ${uri}: ${String(err)}`);
    }
    try {
      return this.decoder.decode(bytes);
    } catch {
      throw new HostError("io", uri, "file is not valid UTF-8");
    }
  }
}
