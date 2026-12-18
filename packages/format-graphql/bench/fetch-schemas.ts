// Downloads the pinned schemas in schemas.json into bench/schemas/ and checks their sha256.
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";

const dir = new URL("./schemas/", import.meta.url);
const manifest = JSON.parse(await readFile(new URL("./schemas.json", import.meta.url), "utf8")) as {
  schemas: { id: string; url: string; sha256: string }[];
};
await mkdir(dir, { recursive: true });
for (const s of manifest.schemas) {
  const file = new URL(`${s.id}.graphql`, dir);
  try {
    const existing = await readFile(file);
    if (createHash("sha256").update(existing).digest("hex") === s.sha256) {
      console.log(`✔ ${s.id} (cached)`);
      continue;
    }
  } catch {}
  const res = await fetch(s.url);
  if (!res.ok) throw new Error(`${s.id}: HTTP ${res.status}`);
  const bytes = Buffer.from(await res.arrayBuffer());
  const hash = createHash("sha256").update(bytes).digest("hex");
  if (hash !== s.sha256) throw new Error(`${s.id}: sha256 mismatch (got ${hash})`);
  await writeFile(file, bytes);
  console.log(`✔ ${s.id} (${(bytes.length / 1e6).toFixed(2)} MB)`);
}
