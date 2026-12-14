import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { BOUNDED_JSON_REFUSAL, BoundedJsonRefusal, readBoundedText } from "./bounded-json.mjs";
import { exactInteger, parseExactJSON, UNPARSED } from "./exact-integer-json.mjs";

function keepInteger(value) {
  if (value === undefined || value === null || value === "") return undefined;
  return typeof value === "bigint" ? value : exactInteger(value);
}

function renderRow(row, index, price) {
  const label = `Row ${index + 1}: `;
  if (row === null || typeof row !== "object" || Array.isArray(row)) return label + "refused";
  if (row.status === "open") return label + "not counted";
  if (row.status !== "settled") return label + "UNKNOWN";

  const escrow = keepInteger(row.escrow);
  const work = keepInteger(row.aggregateGn);
  if (escrow === UNPARSED || (escrow !== undefined && escrow <= 0n) ||
      work === UNPARSED || (work !== undefined && work < 0n)) return label + "refused";

  let parties = "UNKNOWN";
  if (typeof row.agent === "string" && row.agent && typeof row.miner === "string" && row.miner) {
    parties = row.agent === row.miner ? "SAME" : "DIFFERENT";
  }

  let side = "UNKNOWN";
  if (escrow !== undefined && work !== undefined) {
    const delivered = work * price;
    side = delivered < escrow ? "WORK" : delivered > escrow ? "ESCROW" : "TIE";
  }
  return label + `parties ${parties} | side ${side} | free UNKNOWN`;
}

function refuse(stderr, reason) {
  stderr.write(`Refused: ${reason}.\n`);
  return 2;
}

export function runRecognitionGate(args, stdout, stderr) {
  const [path, priceText] = args;
  if (args.length !== 2 || !path) {
    return refuse(stderr, "expected a saved file path and a price");
  }
  const price = exactInteger(priceText);
  if (price === UNPARSED || price <= 0n) {
    return refuse(stderr, "price must be a positive canonical integer");
  }

  let decoded;
  try {
    decoded = parseExactJSON(readBoundedText(path));
  } catch (error) {
    if (error instanceof BoundedJsonRefusal) {
      stderr.write(`${BOUNDED_JSON_REFUSAL}\n`);
      return 2;
    }
    return refuse(stderr, "expected a saved channels envelope");
  }
  if (decoded === null || typeof decoded !== "object" || Array.isArray(decoded) || !Array.isArray(decoded.data)) {
    return refuse(stderr, "expected a saved channels envelope");
  }

  const lines = decoded.data.map((row, index) => renderRow(row, index, price));
  if (lines.length) stdout.write(lines.join("\n") + "\n");
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  process.exitCode = runRecognitionGate(process.argv.slice(2), process.stdout, process.stderr);
}
