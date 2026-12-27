// Offline command for the tempo rail on job reconciliation schema version 2.
// It reads local files only and opens no network connection. Every run, success or refusal,
// writes the one replay warning line to standard error first: replay is checked inside one file only.
//
//   node scripts/tempo-jobs.mjs --config <config.json> --evidence <tempo-evidence.json>
//   node scripts/tempo-jobs.mjs --config <config.json> --document <job-reconciliation-2.json>
//
// The evidence file and the document are bounded by MAX_TOOL_JSON_BYTES and the configuration by
// MAX_SAVED_JSON_BYTES. Each bound is passed to both the loader and the strict reader.
// Exit 0 means a report was written. Every refusal and every usage error exits 2 with no output.

import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  BOUNDED_JSON_REFUSAL,
  BoundedJsonRefusal,
  MAX_SAVED_JSON_BYTES,
  MAX_TOOL_JSON_BYTES,
  readBoundedText,
} from "./bounded-json.mjs";
import { readStrictJson } from "../dist/strict-json.js";
import { adaptTempoEvidence, reconcileTempoText } from "../dist/tempo.js";
import { REPLAY_WARNING } from "../dist/x402.js";

const USAGE =
  "Usage: node scripts/tempo-jobs.mjs --config <config.json> --evidence <tempo-evidence.json>\n" +
  "       node scripts/tempo-jobs.mjs --config <config.json> --document <job-reconciliation-2.json>\n";

function parseArgs(args) {
  const seen = new Map();
  for (let index = 0; index < args.length; index += 2) {
    const name = args[index];
    const value = args[index + 1];
    if (name !== "--config" && name !== "--evidence" && name !== "--document") return null;
    if (value === undefined || value.startsWith("--") || seen.has(name)) return null;
    seen.set(name, value);
  }
  if (!seen.has("--config") || seen.has("--evidence") === seen.has("--document")) return null;
  return { config: seen.get("--config"), evidence: seen.get("--evidence"), document: seen.get("--document") };
}

/** A refusal and the one fixed line it prints: never caller text, a path or a value. */
class Refused extends Error {
  constructor(line) {
    super(line);
    this.line = line;
  }
}

const refusal = (problem) => new Refused("tempo-jobs: " + problem);

/** The file's text. The loader's own refusal keeps its line; a file that cannot be opened is the named problem. */
function load(path, maxBytes, problem) {
  try {
    return readBoundedText(path, { maxBytes });
  } catch (error) {
    throw error instanceof BoundedJsonRefusal ? new Refused(BOUNDED_JSON_REFUSAL) : refusal(problem);
  }
}

function reportOf(options) {
  const config = readStrictJson(load(options.config, MAX_SAVED_JSON_BYTES, "config"), MAX_SAVED_JSON_BYTES, "unread");
  if (!config.ok) throw refusal("config");
  let text;
  if (options.evidence !== undefined) {
    const adapted = adaptTempoEvidence(load(options.evidence, MAX_TOOL_JSON_BYTES, "file"), config.value, MAX_TOOL_JSON_BYTES);
    if (!adapted.ok) throw refusal(adapted.problem);
    text = JSON.stringify(adapted.document);
  } else {
    text = load(options.document, MAX_TOOL_JSON_BYTES, "schema");
  }
  const result = reconcileTempoText(text, config.value, MAX_TOOL_JSON_BYTES);
  if (!result.ok) throw refusal(result.problem);
  return result.report;
}

export function runTempoJobs(args, stdout, stderr) {
  stderr.write(REPLAY_WARNING + "\n");
  const options = parseArgs(args);
  if (options === null) {
    stderr.write(USAGE);
    return 2;
  }
  let report;
  try {
    report = reportOf(options);
  } catch (error) {
    if (!(error instanceof Refused)) throw error;
    stderr.write(error.line + "\n");
    return 2;
  }
  stdout.write(JSON.stringify(report, null, 2) + "\n");
  return 0;
}

// Compared as real paths, so a run through a linked folder still runs.
if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  process.exitCode = runTempoJobs(process.argv.slice(2), process.stdout, process.stderr);
}
