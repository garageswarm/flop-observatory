// Offline static site generator CLI (no network calls, no wallet, no signing).
//
//   node dist/live-page-bin.js --recording <dir> --out <dir> --ours <accounts-file> --now <iso> [--network <testnet|devnet>] [--max-age <seconds>] [--board-recording <dir>]
import { buildPublicSite, parseLivePageArgs } from "./live-page.js";
import { readOurs } from "./miner-board.js";
import { EXIT, endCommand } from "./run-command.js";

const args = parseLivePageArgs(process.argv.slice(2));
if (typeof args === "string") {
  process.stderr.write(`flop-observatory-live-page: ${args}\n`);
  process.exit(EXIT.usage);
}

let ours: Set<string>;
try {
  ours = readOurs(args.ours);
} catch {
  // Never echo file paths or raw account strings to stdout/stderr.
  process.stderr.write("flop-observatory-live-page: invalid --ours account list\n");
  process.exit(EXIT.usage);
}

const r = buildPublicSite({
  recording: args.recording,
  out: args.out,
  ours,
  now: args.now,
  network: args.network,
  maxAgeSeconds: args.maxAgeSeconds,
  boardRecording: args.boardRecording,
});

endCommand("observatory live-page", r.code, null, r.reason);
