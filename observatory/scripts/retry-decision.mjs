// Offline command: may a purchase be tried again? The host's inventory of every prior payment attempt
// in, with one stored evidence-envelope/2 or /3 line for each attempt that has one, and one gs-retry/0-draft
// line out. It reads the files it is given and nothing else. ELIGIBLE_FOR_OWNER_REVIEW is a question
// for the owner, never a permission to pay.
//
//   node scripts/retry-decision.mjs --inventory <inventory.json> [--envelope <line.json> ...]
//
// An inventory has these keys and no others, and at most 64 attempts, in the order they were made:
//
//   {"v":"gs-retry-inventory/1","invocationId":"order-7","sealed":true,"reserved":false,"attempts":[
//    {"attemptId":"first","rail":"flop","envelopeDigest":"<64 lower case hex digits>"},
//    {"attemptId":"second","rail":"x402","envelopeDigest":null}]}
//
// invocationId is the host's one name for the purchase, the same across timeouts, new quotes and other
// rails. sealed says that the list is complete, and reserved that a retry or a review of one is already
// under way. An attempt on a rail that is not flop, x402 or tempo cannot be listed: leave sealed false.
//
// scripts/verdict-envelopes.mjs prints one line for each job of a saved file. Save the line of each
// attempt in a file of its own, as it was printed. Its envelopeDigest is the SHA-256 of the line without
// the line feed at its end. Give each such file once with --envelope, in any order. An attempt with no
// saved line has null there, and the purchase then holds.
//
// The line goes to standard output first, then one warning to standard error. Only exit 0 makes the line
// valid, and it is the exit of both answers: read decision. A refusal prints one line with a fixed reason
// to standard error and exits 2 for the arguments, 4 for a file and 1 for anything unexpected.

import { MAX_TOOL_JSON_BYTES, readBoundedText } from "./bounded-json.mjs";
import { isMain } from "./is-main.mjs";
import { validateVerdictEnvelopeFile } from "./verdict-envelopes.mjs";
import { MAX_ATTEMPTS, RETRY_WARNING, readInventory, refused, retryLine } from "../dist/retry-decision.js";
import { refuseStrict, writeWhole } from "../dist/strict-refusal.js";

/** The paths given, or null for any other argument, no inventory or two, too many envelopes or a flag with no value. */
function parseArgs(args) {
  const envelopes = [];
  let inventory;
  for (let index = 0; index < args.length; index += 2) {
    const name = args[index];
    const value = args[index + 1];
    if (value === undefined || value.startsWith("--")) return null;
    if (name === "--envelope") envelopes.push(value);
    else if (name === "--inventory" && inventory === undefined) inventory = value;
    else return null;
  }
  return inventory === undefined || envelopes.length > MAX_ATTEMPTS ? null : { inventory, envelopes };
}

/** The inventory's text with the bound it was read with, or null when it cannot be opened or read for any reason. */
function load(path) {
  try {
    return { text: readBoundedText(path, { maxBytes: MAX_TOOL_JSON_BYTES }), maxBytes: MAX_TOOL_JSON_BYTES };
  } catch {
    return null;
  }
}

/** The line of a run, or its first refusal. Every envelope is checked, in the order given, before any is matched. */
function lineOf(args) {
  const paths = parseArgs(args);
  if (paths === null) return refused("usage");
  const file = load(paths.inventory);
  if (file === null) return refused("loader");
  const read = readInventory(file);
  if (!read.ok) return read;
  const envelopes = [];
  for (const path of paths.envelopes) {
    const checked = validateVerdictEnvelopeFile(path);
    if (!checked.ok) return refused(checked.problem === "loader" || checked.problem === "file" ? checked.problem : "schema");
    envelopes.push(checked);
  }
  return retryLine(read.inventory, envelopes);
}

/** Runs the command and returns its exit code. A refusal ends the process itself, after its one line. */
export function runRetryDecision(args) {
  let result;
  try {
    result = lineOf(args);
    if (result.ok) writeWhole(1, result.line + "\n");
  } catch {
    result = refused("internal");
  }
  if (!result.ok) refuseStrict(result.code, result.reason, "retry");
  try {
    writeWhole(2, RETRY_WARNING + "\n");
  } catch {
    // Standard error is closed: the exit code alone says it.
    return 1;
  }
  return 0;
}

if (isMain(import.meta.url)) process.exitCode = runRetryDecision(process.argv.slice(2));
