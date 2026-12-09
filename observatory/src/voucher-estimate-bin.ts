// Read-only hypothetical voucher view; stdout JSON, no network or output files.
import { readVoucherEstimate } from "./voucher-estimate.js";
import { EXIT, readFlags } from "./run-command.js";

const argv = process.argv.slice(2);
if (argv.length === 1 && argv[0] === "--help") {
  process.stdout.write("Usage: node dist/voucher-estimate-bin.js --recordings DIR [--cutoff HEIGHT] [--price-raw-per-gn NUMBER_OR_FRACTION]\nHypothetical scenario only, not an official voucher total; missing inputs are UNKNOWN (null in JSON).\n");
} else {
  const flags = readFlags(argv, ["--recordings", "--cutoff", "--price-raw-per-gn"], "voucher-estimate");
  if (typeof flags === "string") {
    process.stderr.write(flags + "\n");
    process.exit(EXIT.usage);
  } else {
    const dir = flags.get("--recordings");
    const h = flags.get("--cutoff");
    if (!dir || (h !== undefined && (!/^(0|[1-9]\d*)$/.test(h) || !Number.isSafeInteger(Number(h))))) {
      process.stderr.write("voucher-estimate: --recordings DIR required; --cutoff must be a whole block height\n");
      process.exit(EXIT.usage);
    } else {
      try {
        const result = readVoucherEstimate(dir, { cutoff: h === undefined ? null : Number(h), priceRawPerGn: flags.get("--price-raw-per-gn") ?? null });
        process.stdout.write(JSON.stringify(result, null, 2) + "\n");
      } catch {
        process.stderr.write("voucher-estimate: invalid scenario input or unusable recording\n");
        process.exit(EXIT.crashed);
      }
    }
  }
}
