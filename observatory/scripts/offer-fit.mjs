import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { BOUNDED_JSON_REFUSAL, BoundedJsonRefusal, readBoundedText } from "./bounded-json.mjs";
import { exactInteger, parseExactJSON, UNPARSED } from "./exact-integer-json.mjs";

function record(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function keepInteger(value) {
  return typeof value === "bigint" ? value : exactInteger(value);
}

function savedPage(body) {
  if (!record(body) || Object.keys(body).length !== 2 || !Array.isArray(body.data) || !record(body.pagination)) {
    return false;
  }
  const { total, limit, offset, hasMore } = body.pagination;
  return Object.keys(body.pagination).length === 4 && typeof hasMore === "boolean" &&
    [total, limit, offset].every(value => typeof value === "bigint" && value >= 0n);
}

function renderRow(row, index, bound) {
  const label = `Offer ${index + 1}: `;
  if (!record(row) || !record(row.offer)) return label + "refused";
  const value = row.offer.minEscrow;
  let escrow = "UNKNOWN";
  if (value !== undefined) {
    const minimum = keepInteger(value);
    if (minimum === UNPARSED || minimum < 0n) return label + "refused";
    escrow = bound < minimum ? "STOP" : "PASS";
  }
  return label + `escrow ${escrow} | duration UNKNOWN | fit UNKNOWN`;
}

function refuse(stderr, reason) {
  stderr.write(`Refused: ${reason}.\n`);
  return 2;
}

export function runOfferFit(args, stdout, stderr) {
  const [path, boundText] = args;
  if (args.length !== 2 || !path || path.startsWith("-")) {
    return refuse(stderr, "expected a saved file path and a caller bound");
  }
  const bound = exactInteger(boundText);
  if (bound === UNPARSED || bound < 0n) {
    return refuse(stderr, "caller bound must be a canonical integer of zero or above");
  }

  let body;
  try {
    body = parseExactJSON(readBoundedText(path), { preserveStrings: true });
  } catch (error) {
    if (error instanceof BoundedJsonRefusal) {
      stderr.write(`${BOUNDED_JSON_REFUSAL}\n`);
      return 2;
    }
    return refuse(stderr, "expected a saved offer envelope");
  }
  if (!savedPage(body)) return refuse(stderr, "expected a saved offer envelope");

  const lines = body.data.map((row, index) => renderRow(row, index, bound));
  if (lines.length) stdout.write(lines.join("\n") + "\n");
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  process.exitCode = runOfferFit(process.argv.slice(2), process.stdout, process.stderr);
}
