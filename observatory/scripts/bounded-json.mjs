// Shared bounded loader for every script that reads a caller's saved JSON file (RULES.md section 12).
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from "node:fs";
import { dirname } from "node:path";

export const MAX_SAVED_JSON_BYTES = 65_536;
export const MAX_TOOL_JSON_BYTES = 4_194_304;
export const MAX_JSON_DEPTH = 64;
export const BOUNDED_JSON_REFUSAL = "Refused: saved JSON file rejected by bounded loader.";

export class BoundedJsonRefusal extends Error {
  constructor() {
    super(BOUNDED_JSON_REFUSAL);
    this.name = "BoundedJsonRefusal";
  }
}

function sameFile(first, second) {
  return first?.dev === second.dev && first.ino === second.ino;
}

function scanNestingDepth(text, maxDepth = Number.MAX_SAFE_INTEGER) {
  if (typeof text !== "string") throw new BoundedJsonRefusal();
  let depth = 0;
  let max = 0;
  let inString = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (ch === "\\") {
        i++;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === "{" || ch === "[") {
      depth++;
      if (depth > max) max = depth;
      if (max > maxDepth) throw new BoundedJsonRefusal();
    } else if (ch === "}" || ch === "]") {
      if (depth > 0) depth--;
    }
  }
  return max;
}

export function jsonNestingDepth(text) {
  return scanNestingDepth(text);
}

function isJsonWs(ch) {
  return ch === " " || ch === "\t" || ch === "\r" || ch === "\n";
}

function hasTrailingNonWs(text, from) {
  for (let i = from; i < text.length; i++) {
    if (!isJsonWs(text[i])) return true;
  }
  return false;
}

function assertNoTrailingGarbage(text) {
  let i = 0;
  while (i < text.length && isJsonWs(text[i])) i++;
  if (i >= text.length) return;
  const first = text[i];
  if (first === "{" || first === "[") {
    let depth = 0;
    let inString = false;
    for (let k = i; k < text.length; k++) {
      const ch = text[k];
      if (inString) {
        if (ch === "\\") k++;
        else if (ch === '"') inString = false;
        continue;
      }
      if (ch === '"') {
        inString = true;
      } else if (ch === "{" || ch === "[") {
        depth++;
      } else if (ch === "}" || ch === "]") {
        depth--;
        if (depth === 0) {
          if (hasTrailingNonWs(text, k + 1)) throw new BoundedJsonRefusal();
          return;
        }
      }
    }
    return;
  }
  if (first === '"') {
    for (let k = i + 1; k < text.length; k++) {
      const ch = text[k];
      if (ch === "\\") {
        k++;
      } else if (ch === '"') {
        if (hasTrailingNonWs(text, k + 1)) throw new BoundedJsonRefusal();
        return;
      }
    }
    return;
  }
  const m = /^(?:true|false|null|-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?)/.exec(
    text.slice(i),
  );
  if (m) {
    const end = i + m[0].length;
    if (end < text.length && hasTrailingNonWs(text, end)) {
      throw new BoundedJsonRefusal();
    }
  }
}

export function assertBoundedJsonText(
  text,
  { maxBytes = MAX_SAVED_JSON_BYTES, maxDepth = MAX_JSON_DEPTH } = {},
) {
  if (
    typeof text !== "string" ||
    !Number.isSafeInteger(maxBytes) ||
    maxBytes < 0 ||
    !Number.isSafeInteger(maxDepth) ||
    maxDepth < 0
  ) {
    throw new BoundedJsonRefusal();
  }
  if (text.charCodeAt(0) === 0xfeff) throw new BoundedJsonRefusal();
  if (Buffer.byteLength(text, "utf8") > maxBytes) throw new BoundedJsonRefusal();
  scanNestingDepth(text, maxDepth);
  assertNoTrailingGarbage(text);
}

export function readBoundedText(
  path,
  { maxBytes = MAX_SAVED_JSON_BYTES, requireSingleLink = false, requireRealDir = false, allowMissing = false, keepMark = false } = {},
) {
  if (typeof path !== "string" || path.length === 0 || !Number.isSafeInteger(maxBytes) || maxBytes < 0) {
    throw new BoundedJsonRefusal();
  }
  const entry = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (!entry) {
    if (allowMissing) return undefined;
    throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
  }

  const parent = dirname(path);
  if (requireRealDir) {
    let realParent;
    try {
      realParent = realpathSync(parent);
    } catch {
      throw new BoundedJsonRefusal();
    }
    if (realParent !== parent) throw new BoundedJsonRefusal();
  }

  const cap = BigInt(maxBytes);
  if (!entry.isFile() || entry.size > cap || (requireSingleLink && entry.nlink !== 1n)) {
    throw new BoundedJsonRefusal();
  }

  let fd;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | (constants.O_NONBLOCK ?? 0));
  } catch (error) {
    if (error?.code === "ENOENT") {
      if (allowMissing) return undefined;
      throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    }
    throw new BoundedJsonRefusal();
  }

  try {
    const actual = fstatSync(fd, { bigint: true });
    if (!actual.isFile() || !sameFile(entry, actual) || actual.size > cap) {
      throw new BoundedJsonRefusal();
    }
    if (requireSingleLink) {
      const current = lstatSync(path, { bigint: true, throwIfNoEntry: false });
      if (
        actual.nlink !== 1n ||
        !current ||
        !current.isFile() ||
        current.nlink !== 1n ||
        !sameFile(current, actual)
      ) {
        throw new BoundedJsonRefusal();
      }
      if (requireRealDir && realpathSync(parent) !== parent) {
        throw new BoundedJsonRefusal();
      }
    }

    const allocSize = maxBytes <= MAX_SAVED_JSON_BYTES
      ? maxBytes
      : Math.min(maxBytes, Math.max(Number(actual.size) + 1, MAX_SAVED_JSON_BYTES));
    const bytes = Buffer.alloc(allocSize);
    let used = 0;
    while (used < bytes.length) {
      const read = readSync(fd, bytes, used, bytes.length - used, used);
      if (read === 0) break;
      used += read;
    }

    const after = fstatSync(fd, { bigint: true });
    if (after.size !== BigInt(used) || after.size !== actual.size) {
      throw new BoundedJsonRefusal();
    }
    // With keepMark the text starts with the mark, and the caller's own reader refuses it.
    if (!keepMark && used >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
      throw new BoundedJsonRefusal();
    }

    try {
      return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes.subarray(0, used));
    } catch {
      throw new BoundedJsonRefusal();
    }
  } finally {
    closeSync(fd);
  }
}

export function parseBoundedJson(
  text,
  { maxBytes = MAX_SAVED_JSON_BYTES, maxDepth = MAX_JSON_DEPTH, parse = JSON.parse } = {},
) {
  assertBoundedJsonText(text, { maxBytes, maxDepth });
  return parse(text);
}

export function loadBoundedJson(
  path,
  {
    maxBytes = MAX_SAVED_JSON_BYTES,
    maxDepth = MAX_JSON_DEPTH,
    requireSingleLink = false,
    requireRealDir = false,
    allowMissing = false,
    parse = JSON.parse,
  } = {},
) {
  const text = readBoundedText(path, { maxBytes, requireSingleLink, requireRealDir, allowMissing });
  if (text === undefined) return undefined;
  return parseBoundedJson(text, { maxBytes, maxDepth, parse });
}
