import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseExactJSON } from "./exact-integer-json.mjs";

const maxBytes = 65_536;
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
  const entry = lstatSync(path, { bigint: true });
  if (!entry.isFile() || entry.size > BigInt(maxBytes)) return false;
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const actual = fstatSync(fd, { bigint: true });
    if (!actual.isFile() || actual.dev !== entry.dev || actual.ino !== entry.ino || actual.size > BigInt(maxBytes)) {
      return false;
    }

    const bytes = Buffer.alloc(maxBytes);
    let used = 0;
    while (used < bytes.length) {
      const read = readSync(fd, bytes, used, bytes.length - used, used);
      if (read === 0) break;
      used += read;
    }
    if (fstatSync(fd, { bigint: true }).size !== BigInt(used)) return false;

    const decoded = parseExactJSON(bytes.toString("utf8", 0, used), { preserveNumberText: true });
    return decoded !== null && typeof decoded === "object" && !Array.isArray(decoded);
  } finally {
    closeSync(fd);
  }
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
