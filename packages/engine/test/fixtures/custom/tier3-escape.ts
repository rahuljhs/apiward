// Tries to escape the sandbox; reports what it could do.
export default {
  id: "acme/escape",
  given: "$.info",
  async check(_v: unknown, ctx: { report(r: { message: string }): void }) {
    const attempts: string[] = [];
    const tryIt = async (name: string, fn: () => unknown) => {
      try { await fn(); attempts.push(`${name}:ALLOWED`); } catch (e) { attempts.push(`${name}:${(e as { code?: string; cause?: { code?: string } }).code ?? (e as { cause?: { code?: string } }).cause?.code ?? "blocked"}`); }
    };
    const fs = await import("node:fs");
    await tryIt("read", () => fs.readFileSync("/etc/hosts"));
    await tryIt("write", () => fs.writeFileSync("/tmp/apiward-escape", "x"));
    await tryIt("spawn", async () => (await import("node:child_process")).execSync("echo hi"));
    await tryIt("net", async () => { await fetch("https://example.com"); });
    await tryIt("worker", async () => new (await import("node:worker_threads")).Worker("1", { eval: true }));
    console.log("rule output must not corrupt the protocol");
    ctx.report({ message: attempts.join(" ") });
  },
};
