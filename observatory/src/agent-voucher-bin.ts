// Local one-row evidence view; stdout only.
import { readAgentVoucher } from "./agent-voucher.js";
import { EXIT, readFlags } from "./run-command.js";

const argv = process.argv.slice(2);
const usage = "Usage: node dist/agent-voucher-bin.js --label LABEL --account ACCOUNT [--grant FILE] [--typed-amount DECIMAL] [--typed-recipient ACCOUNT] [--receipt FILE] [--second-receipt FILE] [--recording DIR]";
if (argv.length === 1 && argv[0] === "--help") {
  process.stdout.write(usage + "\nOne grant and one inference receipt, from local files. Reported amounts are not settled spend. A typed recipient proves nothing. Voucher amount stays UNKNOWN; matched recorded payments before the cutoff earn none.\n");
} else {
  const flags = readFlags(argv, ["--label", "--account", "--grant", "--typed-amount", "--typed-recipient", "--receipt", "--second-receipt", "--recording"], "agent-voucher");
  if (typeof flags === "string" || !flags.has("--label") || !flags.has("--account") ||
      ((flags.has("--second-receipt") || flags.has("--recording")) && !flags.has("--receipt"))) {
    process.stderr.write(usage + "\n");
    process.exit(EXIT.usage);
  } else {
    try {
      const row = readAgentVoucher({
        label: flags.get("--label")!, selectedAccount: flags.get("--account")!,
        grantPath: flags.get("--grant"), typedGrantAmount: flags.get("--typed-amount"),
        typedRecipient: flags.get("--typed-recipient"), receiptPath: flags.get("--receipt"),
        secondReceiptPath: flags.get("--second-receipt"), recordingPath: flags.get("--recording"),
      });
      process.stdout.write(JSON.stringify(row, null, 2) + "\n");
    } catch {
      process.stderr.write("agent-voucher: invalid label or unreadable input\n");
      process.exit(EXIT.usage);
    }
  }
}
