import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { BOUNDED_JSON_REFUSAL, BoundedJsonRefusal, readBoundedText } from "./bounded-json.mjs";
import { exactInteger, parseExactJSON } from "./exact-integer-json.mjs";

const FLOP_DECIMALS = 18;
const displayMinimum = /^(0|[1-9][0-9]*)(?:\.([0-9]{1,18}))? FLOP(?![\s\S])/;
const callerRefusal = "Refused: expected positive raw escrow, positive duration, and unit blocks or seconds.\n";
const fileRefusal = "Refused: expected a supported saved offers file.\n";

function positiveInteger(value) {
  const integer = typeof value === "bigint" ? value : exactInteger(value);
  if (typeof integer === "bigint" && integer > 0n) return integer;
}

function minimumRaw(value) {
  const raw = positiveInteger(value);
  if (raw !== undefined) return raw;
  if (typeof value !== "string") return undefined;
  const display = displayMinimum.exec(value);
  if (!display) return undefined;
  const digits = display[1] + (display[2] ?? "").padEnd(FLOP_DECIMALS, "0");
  return positiveInteger(BigInt(digits));
}

function callerTerms(escrowText, durationText, unit) {
  const escrow = positiveInteger(escrowText);
  const duration = positiveInteger(durationText);
  if (escrow === undefined || duration === undefined || (unit !== "blocks" && unit !== "seconds")) {
    throw Error(callerRefusal.trimEnd());
  }
  return escrow;
}

function record(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function offerFit(offer, escrow) {
  const minimum = minimumRaw(offer.minEscrow);
  if (minimum === undefined) return "UNKNOWN minimum unparsed";
  if (escrow < minimum) return "STOP escrow below minimum";

  if (positiveInteger(offer.maxDuration) === undefined) return "UNKNOWN duration unparsed";
  // The saved feed supplies a duration but no unit for it.
  return "UNKNOWN unit missing";
}

function savedPage(body) {
  if (!record(body) || Object.keys(body).length !== 2 || !Array.isArray(body.data) || !record(body.pagination)) {
    return false;
  }
  const { total, limit, offset, hasMore } = body.pagination;
  return Object.keys(body.pagination).length === 4 && typeof hasMore === "boolean" &&
    [total, limit, offset].every(value => typeof value === "bigint" && value >= 0n);
}

function savedRow(row) {
  return record(row) && Object.keys(row).length === 6 &&
    record(row.offer) && record(row.onChainFacts) &&
    typeof row.minerSignature === "string" && typeof row.publishedAt === "bigint" &&
    Object.hasOwn(row, "venue") && typeof row.venueVerified === "boolean";
}

function renderRows(text, escrow) {
  const body = parseExactJSON(text, { preserveStrings: true });
  if (!savedPage(body) || !body.data.every(savedRow)) throw Error(fileRefusal.trimEnd());
  return body.data.map(row => offerFit(row.offer, escrow));
}

export function renderSavedOffers(text, escrowText, durationText, unit) {
  return renderRows(text, callerTerms(escrowText, durationText, unit));
}

export function runOffersReader(args, stdout, stderr) {
  const [path, escrowText, durationText, unit, ...extra] = args;
  if (!path || escrowText === undefined || durationText === undefined || unit === undefined || extra.length) {
    stderr.write("Usage: node scripts/offers-reader.mjs <saved offers JSON> <raw escrow> <duration> <blocks|seconds>\n");
    return 2;
  }

  let escrow;
  try {
    escrow = callerTerms(escrowText, durationText, unit);
  } catch {
    stderr.write(callerRefusal);
    return 2;
  }
  let lines;
  try {
    lines = renderRows(readBoundedText(path), escrow);
  } catch (error) {
    stderr.write(error instanceof BoundedJsonRefusal ? `${BOUNDED_JSON_REFUSAL}\n` : fileRefusal);
    return 2;
  }
  if (lines.length) stdout.write(lines.join("\n") + "\n");
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  process.exitCode = runOffersReader(process.argv.slice(2), process.stdout, process.stderr);
}
