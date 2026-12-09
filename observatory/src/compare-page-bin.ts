// Offline comparison reader CLI (no network calls, no wallet, no signing).
//
//   node dist/compare-page-bin.js --dashboard-snapshot <dir> --ours <accounts-file> --out <dir>
//     [--fee-recording <dir>] [--evidence-recording <dir>] [--refund-recording <dir>]
//     [--board-recording <dir>] [--escrow-recording <dir>]
import { buildCompareDashboard, parseCompareDashboardArgs } from "./compare-dashboard.js";
import { readOurs } from "./miner-board.js";
import { EXIT, endCommand } from "./run-command.js";

const args = parseCompareDashboardArgs(process.argv.slice(2));
if (typeof args === "string") {
  process.stderr.write(`flop-observatory-compare-page: ${args}\n`);
  process.exit(EXIT.usage);
}

let ours: Set<string>;
try {
  ours = readOurs(args.ours);
} catch {
  // Never echo file paths or raw account strings to stdout/stderr.
  process.stderr.write("flop-observatory-compare-page: invalid --ours account list\n");
  process.exit(EXIT.usage);
}

const r = buildCompareDashboard({
  dashboardSnapshot: args.dashboardSnapshot,
  ours,
  out: args.out,
  feeRecording: args.feeRecording,
  evidenceRecording: args.evidenceRecording,
  refundRecording: args.refundRecording,
  boardRecording: args.boardRecording,
  escrowRecording: args.escrowRecording,
});

endCommand("observatory compare-page", r.code, null, r.reason);
