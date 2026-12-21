import { existsSync } from "node:fs";
import { dirname, join } from "node:path";

/** npm is a .cmd file on Windows, which can't be started without a shell; run its script with Node instead. */
export function npmCommand(): [string, string[]] {
  if (process.platform !== "win32") return ["npm", []];
  const bundled = join(dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js");
  return [process.execPath, [existsSync(bundled) ? bundled : (process.env["npm_execpath"] ?? bundled)]];
}
