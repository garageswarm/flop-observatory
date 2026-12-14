import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { BOUNDED_JSON_REFUSAL, BoundedJsonRefusal, readBoundedText } from "./bounded-json.mjs";
import { parseExactJSON } from "./exact-integer-json.mjs";

const decimal = /^(0|[1-9][0-9]*)(?:\.([0-9]{1,18}))?(?![\s\S])/;
const spendRefusal = "Refused: expected spend as a non-negative display FLOP decimal.\n";
const grant = "GRANT UNKNOWN\n";

function parseDecimal(value) {
  if (typeof value !== "string") return undefined;
  const match = decimal.exec(value);
  if (match) return { whole: match[1], fraction: match[2] ?? "" };
}

function renderFloor(text, spend) {
  const minimum = parseExactJSON(text, { preserveStrings: true })?.faucet?.agent?.minimumRefillSpendFlop;
  if (minimum === undefined) return "UNKNOWN minimum missing\n" + grant;
  const floor = parseDecimal(minimum);
  if (!floor) return "UNKNOWN minimum unparsed\n" + grant;

  const scale = Math.max(floor.fraction.length, spend.fraction.length);
  const floorUnits = BigInt(floor.whole + floor.fraction.padEnd(scale, "0"));
  const spendUnits = BigInt(spend.whole + spend.fraction.padEnd(scale, "0"));
  if (spendUnits >= floorUnits) return "FLOOR MET\n" + grant;

  const digits = String(floorUnits - spendUnits).padStart(scale + 1, "0");
  const shortfall = scale === 0 ? digits : digits.slice(0, -scale) + "." + digits.slice(-scale);
  return "FLOOR SHORT\nSHORTFALL " + shortfall + "\n" + grant;
}

export function renderFaucetLimits(text, spendText) {
  const spend = parseDecimal(spendText);
  if (!spend) throw Error(spendRefusal.trimEnd());
  return renderFloor(text, spend);
}

export function runFaucetLimitsCli(args, stdout, stderr) {
  const [path, spendText, ...extra] = args;
  if (!path || spendText === undefined || extra.length) {
    stderr.write("Usage: node scripts/faucet-limits.mjs <saved limits JSON> <spend FLOP>\n");
    return 2;
  }
  const spend = parseDecimal(spendText);
  if (!spend) {
    stderr.write(spendRefusal);
    return 2;
  }
  let report;
  try {
    report = renderFloor(readBoundedText(path), spend);
  } catch (error) {
    stderr.write(error instanceof BoundedJsonRefusal ? `${BOUNDED_JSON_REFUSAL}\n` : "Refused: expected a readable saved limits JSON file.\n");
    return 2;
  }
  stdout.write(report);
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  process.exitCode = runFaucetLimitsCli(process.argv.slice(2), process.stdout, process.stderr);
}
