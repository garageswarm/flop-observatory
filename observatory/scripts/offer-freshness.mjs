// Compare saved capture directories. This reader never contacts an endpoint.
import { join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { pathToFileURL } from "node:url";
import { BOUNDED_JSON_REFUSAL, BoundedJsonRefusal, MAX_SAVED_JSON_BYTES, readBoundedText } from "./bounded-json.mjs";
import { parseExactJSON, hasUnparsed } from "./exact-integer-json.mjs";

const UNKNOWN = "UNKNOWN";
const files = [
  "mailbox.start", "mailbox.status", "mailbox.raw", "ad.status", "ad.raw",
  "proof.status", "proof.raw", "proof.request", "genesis.status", "genesis.raw",
];
const offerNames = [
  "capacityHint", "enclaveKey", "expiry", "feeProfile", "maxDuration", "maxTurns",
  "minEscrow", "miner", "modelHash", "nonce", "precision", "reattestEvery",
];
const rowNames = ["minerSignature", "offer", "onChainFacts", "publishedAt", "venue", "venueVerified"];
const adNames = ["account_id", "enclave_key", "endpoint", "genesis_hash", "issued_at_ms", "model_identity_hash", "signature"];
const proofNames = ["account_id", "enclave_key", "genesis_hash", "image", "model_identity", "ready", "signature"];
const paginationNames = ["hasMore", "limit", "offset", "total"];

export function readCapture(directory) {
  const bundle = Object.create(null);
  for (const file of files) {
    try {
      const content = readBoundedText(join(directory, file), { maxBytes: MAX_SAVED_JSON_BYTES, allowMissing: true });
      if (content !== undefined) bundle[file] = content;
    } catch (error) {
      if (error instanceof BoundedJsonRefusal) throw error;
      /* An unavailable input remains unknown; do not echo its path. */
    }
  }
  return bundle;
}

function record(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function body(bundle, file) {
  if (typeof bundle[file] !== "string") return undefined;
  try {
    return parseExactJSON(bundle[file]);
  } catch (error) {
    if (error instanceof BoundedJsonRefusal) throw error;
    return undefined;
  }
}

function captureText(bundle, file, format) {
  if (typeof bundle[file] !== "string") return UNKNOWN;
  const text = bundle[file].replace(/\r?\n$/, "");
  return format.test(text) ? text : UNKNOWN;
}

function rowArray(mailbox) {
  return record(mailbox) && Array.isArray(mailbox.data) ? mailbox.data : undefined;
}

function fields(lines, label, a, b, permitted) {
  if (!record(a) || !record(b)) {
    lines.push(`${label} changed: UNKNOWN`, `${label} matching: UNKNOWN`);
    return;
  }
  const all = [...new Set([...Object.keys(a), ...Object.keys(b)])].sort();
  const changed = [], matching = [], unparsed = [];
  for (const name of all) {
    // Unrecognized data keys can contain values themselves. Do not publish them.
    if (!permitted.includes(name)) continue;
    // A non-integer token is neither changed nor equal evidence.
    if (hasUnparsed(a[name]) || hasUnparsed(b[name])) {
      unparsed.push(name);
      continue;
    }
    const target = Object.hasOwn(a, name) && Object.hasOwn(b, name) &&
      isDeepStrictEqual(a[name], b[name]) ? matching : changed;
    target.push(name);
  }
  const summary = names => names.length ? names.join(", ") : "(none)";
  lines.push(`${label} changed: ${summary(changed)}`, `${label} matching: ${summary(matching)}`);
  if (unparsed.length) lines.push(`${label} UNPARSED: ${summary(unparsed)}`);
  if (all.some(name => !permitted.includes(name))) lines.push(`${label} unrecognized field names: UNKNOWN`);
}

function compareRow(lines, label, a, b) {
  fields(lines, label + " offer", record(a) ? a.offer : undefined, record(b) ? b.offer : undefined, offerNames);
  fields(lines, label + " row", a, b, rowNames);
}

export function renderOfferFreshness(earlier, later) {
  const lines = ["# Saved offer comparison", "", "Offline comparison of saved captures only."];
  const firstMailbox = body(earlier, "mailbox.raw"), lastMailbox = body(later, "mailbox.raw");
  const firstRows = rowArray(firstMailbox), lastRows = rowArray(lastMailbox);
  for (const [label, bundle, rows] of [["Earlier", earlier, firstRows], ["Later", later, lastRows]]) {
    lines.push("", `${label} mailbox.start: ${captureText(bundle, "mailbox.start", /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/)}`);
    for (const file of ["mailbox.status", "ad.status", "proof.status", "genesis.status"]) {
      lines.push(`${label} ${file}: ${captureText(bundle, file, /^\d{3}$/)}`);
    }
    lines.push(`${label} rows: ${rows === undefined ? UNKNOWN : rows.length}`);
    const genesis = body(bundle, "genesis.raw");
    const recorded = captureText(bundle, "genesis.status", /^\d{3}$/) === "200" &&
      record(genesis) && typeof genesis.result === "string" && /^0x[0-9a-fA-F]{64}$/.test(genesis.result);
    lines.push(`${label} genesis evidence: ${recorded ? "recorded response (not independently verified)" : UNKNOWN}`);
  }
  lines.push("");
  if (!firstRows || !lastRows) {
    lines.push("Offer comparison: UNKNOWN");
  } else {
    lines.push("Offer comparison: saved rows only (no row selected)");
    for (const [i, a] of firstRows.entries()) {
      for (const [j, b] of lastRows.entries()) compareRow(lines, `Earlier row ${i+1} / Later row ${j+1}`, a, b);
    }
    for (const [i, a] of lastRows.entries()) {
      for (const [j, b] of lastRows.entries()) if (j > i) compareRow(lines, `Later row ${i+1} / Later row ${j+1}`, a, b);
    }
  }
  const offers = firstRows && lastRows ? [...firstRows, ...lastRows].map(row => record(row) ? row.offer : undefined) : [];
  for (const field of ["endpoint", "price"]) {
    const absent = offers.length > 0 && offers.every(offer => record(offer) && !Object.hasOwn(offer, field));
    lines.push(`Offer ${field} field: ${absent ? "absent" : UNKNOWN}`);
  }
  fields(lines, "Pagination", firstMailbox?.pagination, lastMailbox?.pagination, paginationNames);
  lines.push("");
  const adBytes = typeof earlier["ad.raw"] === "string" && typeof later["ad.raw"] === "string"
    ? earlier["ad.raw"] === later["ad.raw"] ? "equal" : "different" : UNKNOWN;
  lines.push(`Advertisement bytes: ${adBytes}`);
  fields(lines, "Advertisement", body(earlier, "ad.raw"), body(later, "ad.raw"), adNames);
  fields(lines, "Proof", body(earlier, "proof.raw"), body(later, "proof.raw"), proofNames);
  fields(lines, "Proof request", body(earlier, "proof.request"), body(later, "proof.request"), ["challenge"]);
  lines.push("", "No acceptance window is established by these saved files.",
    "Matching readiness fields do not establish current readiness; saved challenges are not live challenges.",
    "The status files record responses, not body hashes. Missing evidence is not a zero value.");
  for (const label of ["Freshness", "Acceptance window", "Current readiness", "Fresh-challenge proof",
    "Nonce a later command would use", "Offer open now", "Endpoint reachable now", "Fee", "Tariff",
    "Settled cost", "Free balance"]) lines.push(`${label}: UNKNOWN`);
  return lines.join("\n") + "\n";
}

export function runOfferFreshnessCli(args, stdout, stderr) {
  const [earlier, later, ...extra] = args;
  if (!earlier || !later || extra.length) {
    stderr.write("Usage: node scripts/offer-freshness.mjs <earlier capture> <later capture>\n");
    return 2;
  }
  try {
    stdout.write(renderOfferFreshness(readCapture(earlier), readCapture(later)));
    return 0;
  } catch (error) {
    if (error instanceof BoundedJsonRefusal) {
      stderr.write(`${BOUNDED_JSON_REFUSAL}\n`);
      return 2;
    }
    throw error;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const status = runOfferFreshnessCli(process.argv.slice(2), process.stdout, process.stderr);
  if (status !== 0) process.exitCode = status;
}
