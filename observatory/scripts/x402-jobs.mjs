// Offline command for the x402 rail on job reconciliation schema version 2.
// It reads local files only and opens no network connection. Every run, success or refusal,
// writes the one replay warning line to standard error first: replay is checked inside one file only.
//
//   node scripts/x402-jobs.mjs --config <config.json> --evidence <x402-evidence.json>
//   node scripts/x402-jobs.mjs --config <config.json> --document <job-reconciliation-2.json>
//
// The evidence file and the document are bounded by MAX_TOOL_JSON_BYTES and the configuration by
// MAX_SAVED_JSON_BYTES. Each bound is passed to both the loader and the strict reader.

import {
  BOUNDED_JSON_REFUSAL,
  BoundedJsonRefusal,
  MAX_SAVED_JSON_BYTES,
  MAX_TOOL_JSON_BYTES,
  readBoundedText,
} from "./bounded-json.mjs";
import { isMain } from "./is-main.mjs";
import { readStrictJson } from "../dist/strict-json.js";
import { REPLAY_WARNING, adaptX402Evidence, reconcileX402Text } from "../dist/x402.js";

function usage(stderr) {
  stderr.write("Usage: node scripts/x402-jobs.mjs --config <config.json> --evidence <x402-evidence.json>\n");
  stderr.write("       node scripts/x402-jobs.mjs --config <config.json> --document <job-reconciliation-2.json>\n");
}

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

export function runX402Jobs(args, stdout, stderr) {
  stderr.write(REPLAY_WARNING + "\n");
  const options = parseArgs(args);
  if (options === null) {
    usage(stderr);
    return 2;
  }
  try {
    const configRead = readStrictJson(readBoundedText(options.config, { maxBytes: MAX_SAVED_JSON_BYTES }), MAX_SAVED_JSON_BYTES);
    if (!configRead.ok) {
      stderr.write("x402-jobs: config\n");
      return 2;
    }
    let text;
    if (options.evidence !== undefined) {
      const evidence = readBoundedText(options.evidence, { maxBytes: MAX_TOOL_JSON_BYTES });
      const adapted = adaptX402Evidence(evidence, configRead.value, MAX_TOOL_JSON_BYTES);
      if (!adapted.ok) {
        stderr.write("x402-jobs: " + adapted.problem + "\n");
        return 2;
      }
      text = JSON.stringify(adapted.document);
    } else {
      text = readBoundedText(options.document, { maxBytes: MAX_TOOL_JSON_BYTES });
    }
    const result = reconcileX402Text(text, configRead.value, MAX_TOOL_JSON_BYTES);
    if (!result.ok) {
      stderr.write("x402-jobs: " + result.problem + "\n");
      return 2;
    }
    stdout.write(JSON.stringify(result.report, null, 2) + "\n");
    return 0;
  } catch (error) {
    if (error instanceof BoundedJsonRefusal || (error && error.name === "BoundedJsonRefusal")) {
      stderr.write(BOUNDED_JSON_REFUSAL + "\n");
      return 2;
    }
    stderr.write("x402-jobs: schema\n");
    return 2;
  }
}

if (isMain(import.meta.url)) {
  process.exitCode = runX402Jobs(process.argv.slice(2), process.stdout, process.stderr);
}
