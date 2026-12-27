// Offline static site generator CLI (no network calls, no wallet, no signing).
//
//   node dist/live-page-bin.js --recording <dir> --out <dir> --ours <accounts-file> --now <iso> [--network <testnet|devnet>] [--max-age <seconds>] [--board-recording <dir>] [--strict-finality <yes|no>]
import { buildPublicSite, parseLivePageArgs } from "./live-page.js";
import { readOurs } from "./miner-board.js";
import { EXIT, endCommand, readFlags } from "./run-command.js";
import { refuseStrict, thrownMessage } from "./strict-refusal.js";

/** The strict site's code and reason. A list of ours that cannot be read is named by its flag alone. */
function strictSite(argv: readonly string[]): { code: number; reason: string } {
  const asked = parseLivePageArgs(argv);
  if (typeof asked === "string") return { code: EXIT.usage, reason: asked };
  let withheld: Set<string>;
  try {
    withheld = readOurs(asked.ours);
  } catch {
    return { code: EXIT.usage, reason: "invalid --ours account list" };
  }
  return buildPublicSite({ ...asked, ours: withheld });
}

/** Builds the strict site and ends the command. An error nothing else caught keeps its exit code, 1. */
function strictLivePage(argv: readonly string[]): never {
  let built: { code: number; reason: string };
  try {
    built = strictSite(argv);
  } catch (e) {
    built = { code: EXIT.crashed, reason: thrownMessage(e) };
  }
  if (built.code !== EXIT.ok) refuseStrict(built.code, built.reason, "strict");
  process.exit(EXIT.ok);
}

const got = readFlags(process.argv.slice(2), ["--recording", "--out", "--ours", "--now", "--network", "--max-age", "--board-recording", "--strict-finality"], "live-page");
if (typeof got !== "string" && got.get("--strict-finality") === "yes") {
  strictLivePage(process.argv.slice(2));
}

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
  strictFinality: args.strictFinality,
});

endCommand("observatory live-page", r.code, null, r.reason);
