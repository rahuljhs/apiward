/** Node loads this before the command line (`--import`), for the tools of `apiward mcp`: they don't write files. */
import { neverWriteLock } from "../runner.ts";

neverWriteLock();
