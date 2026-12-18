import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import type { FixedFile } from "@apiward/engine";

/** Write a fixed file, unless it changed since it was read. */
export async function writeFixed(file: FixedFile): Promise<boolean> {
  const path = fileURLToPath(file.uri);
  const bytes = await readFile(path, "utf8"); // unlike the host, keeps a byte order mark
  const bom = bytes.startsWith("\uFEFF") ? "\uFEFF" : "";
  if (bytes.slice(bom.length) !== file.before) return false;
  await writeFile(path, bom + file.after);
  return true;
}
