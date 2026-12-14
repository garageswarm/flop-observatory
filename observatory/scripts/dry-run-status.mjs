import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { MAX_SAVED_JSON_BYTES, readBoundedText } from "./bounded-json.mjs";
import { parseExactJSON } from "./exact-integer-json.mjs";

const accepted = { blocked: " --file", done: " --file --ask", error: "" };

function parseArgs(args) {
  let path;
  let ask = false;
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === "--ask" && !ask) {
      ask = true;
    } else if (arg === "--file" && path === undefined) {
      path = args[++index];
      if (!path || path.startsWith("--")) return undefined;
    } else {
      return undefined;
    }
  }
  return path === undefined ? undefined : { path, ask };
}

function readObject(path) {
  const decoded = parseExactJSON(readBoundedText(path, { maxBytes: MAX_SAVED_JSON_BYTES }), { preserveNumberText: true });
  return decoded !== null && typeof decoded === "object" && !Array.isArray(decoded);
}

export function runDryRunStatus(args, stdout) {
  const options = parseArgs(args);
  let status = "error";
  if (options && !options.ask) status = "blocked";
  if (options?.ask) {
    try {
      if (readObject(options.path)) status = "done";
    } catch {
      // Invalid inputs all use the same value-free error lines.
    }
  }
  stdout.write(`status: ${status}\naudit: dry-run-status${accepted[status]}\n`);
  return status === "error" ? 2 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  process.exitCode = runDryRunStatus(process.argv.slice(2), process.stdout);
}
