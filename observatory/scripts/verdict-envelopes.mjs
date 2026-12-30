// Offline command: could a retry of a saved job pay twice? One saved file of one rail in, and one
// evidence-envelope line per job out: evidence-envelope/3 for a job-reconciliation/3 file, and
// evidence-envelope/2 for every other. It reads the files it is given and nothing else, and a
// verdict is a warning, not advice.
//
//   node scripts/verdict-envelopes.mjs --input <saved.json> [--config <config.json>]
//
// An x402 or tempo file needs --config, and a flop file takes none. All lines go to standard output
// first, then the one replay warning to standard error. Only exit 0 makes the lines valid. A refusal
// prints one line with a fixed reason to standard error and exits 2 for the arguments, 4 for a file
// and 1 for anything unexpected.

import { MAX_SAVED_JSON_BYTES, MAX_TOOL_JSON_BYTES, readBoundedText } from "./bounded-json.mjs";
import { isMain } from "./is-main.mjs";
import { refuseStrict, writeWhole } from "../dist/strict-refusal.js";
import { checkVerdictEnvelope, pairConfig, readVerdictInput, refused, verdictLines } from "../dist/verdict-envelopes.js";
import { REPLAY_WARNING } from "../dist/x402.js";

/** The value of each flag, or null for any other argument, a flag given twice or one with no value. */
function parseArgs(args) {
  const seen = new Map();
  for (let index = 0; index < args.length; index += 2) {
    const name = args[index];
    const value = args[index + 1];
    if (name !== "--input" && name !== "--config") return null;
    if (value === undefined || value.startsWith("--") || seen.has(name)) return null;
    seen.set(name, value);
  }
  return seen.has("--input") ? { input: seen.get("--input"), config: seen.get("--config") } : null;
}

/** The file's text with the bound it was read with, or null when it cannot be opened or read for any reason. */
function load(path, maxBytes) {
  try {
    return { text: readBoundedText(path, { maxBytes }), maxBytes };
  } catch {
    return null;
  }
}

/** The lines of a run, or its first refusal. */
function linesOf(args) {
  const paths = parseArgs(args);
  if (paths === null) return refused("usage");
  const file = load(paths.input, MAX_TOOL_JSON_BYTES);
  if (file === null) return refused("loader");
  const read = readVerdictInput(file);
  if (!read.ok) return read;
  const unpaired = pairConfig(read.input, paths.config !== undefined);
  if (unpaired !== null) return unpaired;
  if (paths.config === undefined) return verdictLines(read.input);
  const config = load(paths.config, MAX_SAVED_JSON_BYTES);
  return config === null ? refused("loader") : verdictLines(read.input, config);
}

/** Runs the command and returns its exit code. A refusal ends the process itself, after its one line. */
export function runVerdictEnvelopes(args) {
  let result;
  try {
    result = linesOf(args);
    if (result.ok) writeWhole(1, result.lines.map((line) => line + "\n").join(""));
  } catch {
    result = refused("internal");
  }
  if (!result.ok) refuseStrict(result.code, result.reason, "verdict");
  try {
    writeWhole(2, REPLAY_WARNING + "\n");
  } catch {
    // Standard error is closed: the exit code alone says it.
    return 1;
  }
  return 0;
}

/**
 * Checks one stored evidence-envelope/2 or evidence-envelope/3 file, and its digest when one is given. A refusal names its
 * first problem: loader, file, digest_mismatch or schema. It never throws, prints or exits.
 */
export function validateVerdictEnvelopeFile(filePath, expectedDigest) {
  const file = load(filePath, MAX_TOOL_JSON_BYTES);
  return file === null ? { ok: false, problem: "loader" } : checkVerdictEnvelope(file, expectedDigest);
}

if (isMain(import.meta.url)) process.exitCode = runVerdictEnvelopes(process.argv.slice(2));
