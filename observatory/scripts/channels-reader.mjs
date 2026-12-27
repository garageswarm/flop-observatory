import { BOUNDED_JSON_REFUSAL, BoundedJsonRefusal, readBoundedText } from "./bounded-json.mjs";
import { exactInteger, parseExactJSON, UNPARSED } from "./exact-integer-json.mjs";
import { isMain } from "./is-main.mjs";

const RAW_PER_FLOP = 1000000000000000000n;
const explorerSchema = {
  statusKey: "status",
  settled: "settled",
  notSettled: ["open"],
  escrowScaleConfirmed: true,
};

function integerField(value) {
  if (value === undefined || value === null || value === "") return undefined;
  return typeof value === "bigint" ? value : exactInteger(value);
}

function renderRow(row, label, price, schema) {
  if (row === null || typeof row !== "object" || Array.isArray(row)) return label + "refused";
  // A bare array has no explorer envelope. A caller may supply a synthetic schema in tests.
  if (!schema) return label + "UNKNOWN";
  const status = row[schema.statusKey];
  if (status !== schema.settled) {
    return label + (schema.notSettled.includes(status) ? "not counted" : "UNKNOWN");
  }

  const escrow = integerField(row.escrow);
  const work = integerField(row.aggregateGn);
  if (escrow === UNPARSED || (escrow !== undefined && escrow <= 0n) ||
      work === UNPARSED || (work !== undefined && work < 0n)) return label + "refused";

  const figures = label + "settled | escrow: " + (escrow ?? "UNKNOWN") + " | aggregateGn: " + (work ?? "missing");
  if (work === undefined) return figures + " | G_n per FLOP: missing | count: missing";
  if (escrow === undefined) return figures + " | G_n per FLOP: UNKNOWN | count: UNKNOWN";

  const scaledWork = schema.escrowScaleConfirmed ? work * RAW_PER_FLOP : undefined;
  const rate = scaledWork === undefined ? "UNKNOWN" : (scaledWork % escrow === 0n ? scaledWork / escrow : "refused");
  const product = work * price;
  return figures + " | G_n per FLOP: " + rate + " | count: " + (product < escrow ? product : escrow);
}

function renderRows(text, price, schema) {
  const decoded = parseExactJSON(text, { allowMissingIntegerField: "escrow" });
  const bare = Array.isArray(decoded);
  const rows = bare ? decoded : decoded?.data;
  if (!Array.isArray(rows)) throw Error("saved channels must be a JSON array or a data envelope");
  const rowSchema = bare ? schema : explorerSchema;
  // An empty answer is what the saved response holds, not proof that no channel exists.
  if (rows.length === 0) return ["UNKNOWN (no rows in saved response)"];
  return rows.map((row, index) => renderRow(row, `Row ${index + 1}: `, price, rowSchema));
}

function parsePrice(text) {
  const value = exactInteger(text);
  if (value === UNPARSED || value < 0n) throw Error("price must be a non-negative canonical integer");
  return value;
}

/** @typedef {{statusKey: string, settled: string, notSettled: string[], escrowScaleConfirmed: boolean}} ChannelSchema */
/**
 * @param {string} text
 * @param {string} priceText
 * @param {ChannelSchema} [schema]
 */
export function renderSavedChannels(text, priceText, schema) {
  return renderRows(text, parsePrice(priceText), schema);
}

export function runChannelsReader(args, stdout, stderr) {
  const [path, price, ...extra] = args;
  if (!path || price === undefined || extra.length) {
    stderr.write("Refused: expected a saved file path and price.\n");
    return 2;
  }
  let parsedPrice;
  try {
    parsedPrice = parsePrice(price);
  } catch {
    stderr.write("Refused: price must be a non-negative canonical integer.\n");
    return 2;
  }

  let lines;
  try {
    lines = renderRows(readBoundedText(path), parsedPrice, undefined);
  } catch (error) {
    stderr.write(error instanceof BoundedJsonRefusal ? `${BOUNDED_JSON_REFUSAL}\n` : "Refused: expected a readable saved channels body.\n");
    return 2;
  }
  stdout.write(lines.join("\n") + "\n");
  return 0;
}

if (isMain(import.meta.url)) {
  process.exitCode = runChannelsReader(process.argv.slice(2), process.stdout, process.stderr);
}
