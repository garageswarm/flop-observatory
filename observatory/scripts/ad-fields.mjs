import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { BOUNDED_JSON_REFUSAL, BoundedJsonRefusal, readBoundedText } from "./bounded-json.mjs";
import { exactInteger, parseExactJSON } from "./exact-integer-json.mjs";

function presence(value) {
  return typeof value === "string" && value.length > 0 ? "PRESENT" : "MISSING";
}

function keepInteger(value) {
  return typeof value === "bigint" ? value : exactInteger(value);
}

function refuse(stderr) {
  stderr.write("Refused: expected one saved ad file.\n");
  return 2;
}

export function runAdFields(args, stdout, stderr) {
  const [path] = args;
  if (args.length !== 1 || !path) return refuse(stderr);

  let ad;
  try {
    ad = parseExactJSON(readBoundedText(path), { preserveStrings: true });
  } catch (error) {
    if (error instanceof BoundedJsonRefusal) {
      stderr.write(`${BOUNDED_JSON_REFUSAL}\n`);
      return 2;
    }
    return refuse(stderr);
  }
  if (ad === null || typeof ad !== "object" || Array.isArray(ad)) return refuse(stderr);

  const issued = typeof keepInteger(ad.issued_at_ms) === "bigint" ? "PARSED" : "UNKNOWN";
  const lines = [
    "account " + presence(ad.account_id),
    "genesis " + presence(ad.genesis_hash),
    "enclave " + presence(ad.enclave_key),
    "endpoint " + presence(ad.endpoint),
    "model " + presence(ad.model_identity_hash),
    "issued " + issued,
    "signature " + presence(ad.signature),
    "validity UNKNOWN",
    "match UNKNOWN",
    "fresh UNKNOWN",
  ];
  stdout.write(lines.join("\n") + "\n");
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  process.exitCode = runAdFields(process.argv.slice(2), process.stdout, process.stderr);
}
