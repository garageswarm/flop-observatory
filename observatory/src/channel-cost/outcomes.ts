// Channel outcomes side by side: for each saved recording folder, the outcome of the one channel its channel list
// reads, from the decoded events of the recorded block. The status is the event that names that channel, in that
// event's extrinsic. Another channel's event in the same block is not this row. The channel id stays internal.
// Asked for one role, a settled row also names the voucher instrument issued to that party: the descriptor source of
// the one issuance whose beneficiary is that party, read at the recorded block hash, as check-payment reads it.
// UNKNOWN is never 0.
import { existsSync } from "node:fs";
import { basename, join } from "node:path";
import { readRegularFile } from "../files.js";
import { blake2b } from "../hash/blake2b.js";
import { checkPayment } from "../payment-check.js";
import { readAnsweredRecording } from "../recording-reader.js";
import { readBlocks, type CostEvent } from "./recordings.js";
import { type HeadObservation, headLine, readFinalityWindow, strictDisclosure } from "./recordings.js";

const OUTCOMES: ReadonlyMap<string, Outcome> = new Map([
  ["ChannelOpened", "opened"],
  ["Settled", "settled"],
  ["TimedOutRefunded", "timed out"],
]);

export type Outcome = "opened" | "settled" | "timed out";
export type Role = "buyer" | "miner";

export interface OutcomeRow {
  bundle: string;
  height: number;
  runtime: string;
  channelStorage: "present" | "UNKNOWN";
  status: Outcome | "UNKNOWN";
  extrinsic: number | null;
  role?: Role;
  instrument?: string;
  reasons: string[];
}

const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString("hex");
/** The storage prefix of ComputeChannel.Channels: twox128("ComputeChannel") then twox128("Channels") (test/channel-outcomes.test.ts derives it). */
export const CHANNELS_PREFIX = "0x130ba67ef498736437f36679a246a7547759ccc18de172078306ca5973251a7b";

/** The channel a ComputeChannel.Channels storage key names, or null when the key is not one (Blake2_128Concat). */
export function channelOfKey(key: unknown): string | null {
  if (typeof key !== "string" || !/^0x[0-9a-f]{160}$/.test(key) || !key.startsWith(CHANNELS_PREFIX)) return null;
  const id = key.slice(98);
  return hex(blake2b(Buffer.from(id, "hex"), 16)) === key.slice(66, 98) ? "0x" + id : null;
}

/** The one outcome event that names this channel among the block's decoded events, in its extrinsic, or UNKNOWN. */
export function outcomeOf(events: readonly CostEvent[], channel: string) {
  const found = events.filter((e) => e.pallet === "ComputeChannel" && OUTCOMES.has(e.event) && e.fields.channel_id === channel);
  if (found.length === 0)
    return { status: "UNKNOWN" as const, extrinsic: null, reason: "no opened, settled or timed out event names the recorded channel in this block" };
  if (found.length > 1)
    return { status: "UNKNOWN" as const, extrinsic: null, reason: `${found.length} outcome events name the recorded channel in this block` };
  const e = found[0]!;
  const n = e.phase.fields;
  if (e.phase.variant !== "ApplyExtrinsic" || typeof n !== "number" || !Number.isSafeInteger(n))
    return { status: "UNKNOWN" as const, extrinsic: null, reason: `the ${e.event} event is outside an extrinsic` };
  return { status: OUTCOMES.get(e.event)!, extrinsic: n, reason: null };
}

function channelReads(dir: string) {
  const read = (path: string) => readRegularFile(path).toString("utf8");
  const files = Object.fromEntries(["SHA256SUMS", "tape.jsonl", "run.json"].map((f) => [f, read(join(dir, "runs", "channel", f))]));
  const result = readAnsweredRecording(files, read(join(dir, "lists", "channel.json")), "rpc wss://testnet.flop.network", "channel");
  if (!result.usable) throw Error("channel: " + result.refused.join(", "));
  return result.calls.filter((c) => c.method === "state_getStorage" && c.params.length === 2);
}

// The descriptor source of the one issuance to this role in the channel's settlement, from check-payment's voucher
// join: that issuance's instrument, read in Ledger.Instruments at the recorded block hash. Anything else is UNKNOWN.
function instrumentOf(dir: string, channel: string, status: OutcomeRow["status"], role: Role) {
  if (status !== "settled") return { label: "UNKNOWN", reason: "no settlement of the recorded channel in this block" };
  if (!existsSync(join(dir, "lists", "voucher-instruments.json"))) return { label: "UNKNOWN", reason: "no voucher instrument reads recorded" };
  const voucher = checkPayment(dir, channel).voucher;
  const issuance = role === "buyer" ? voucher?.buyerIssuance : voucher?.minerIssuance;
  if (!issuance) return { label: "UNKNOWN", reason: "no voucher check for this settlement" };
  if (issuance.earningSource === null)
    return { label: "UNKNOWN", reason: `no ${role} instrument descriptor read at the recorded block (issuance ${issuance.status})` };
  return { label: issuance.earningSource, reason: null };
}

/** One row: the recorded block of the folder and the outcome of the channel its channel list reads. */
export function readChannelOutcome(dir: string, role?: Role): OutcomeRow {
  if (role !== undefined && role !== "buyer" && role !== "miner") throw Error("role must be buyer or miner");
  const blocks = readBlocks(dir);
  if (blocks.length !== 1) throw Error(`${basename(dir)}: expected one recorded block, found ${blocks.length}`);
  const block = blocks[0]!;
  const reasons: string[] = [];
  const reads = channelReads(dir);
  const nulls = reads.filter((c) => typeof c.result !== "string").map((c) => `channel tape seq ${c.seq} answered null`);
  reasons.push(...nulls);
  const channelStorage = reads.length > 0 && nulls.length === 0 ? "present" as const : "UNKNOWN" as const;
  if (reads.length === 0) reasons.push("no channel storage read recorded");
  const channels = new Set(reads.map((c) => channelOfKey(c.params[0])));
  let outcome: ReturnType<typeof outcomeOf> | { status: "UNKNOWN"; extrinsic: null; reason: string };
  if (channels.size !== 1 || channels.has(null))
    outcome = { status: "UNKNOWN", extrinsic: null, reason: "the channel reads do not name exactly one ComputeChannel.Channels key" };
  else if (!reads.some((c) => c.params[1] === block.hash))
    outcome = { status: "UNKNOWN", extrinsic: null, reason: "the channel was not read at the recorded block" };
  else outcome = outcomeOf(block.events, [...channels][0]!);
  if (outcome.reason) reasons.push(outcome.reason);
  let instrument: { role: Role; instrument: string } | object = {};
  if (role !== undefined) {
    const known = channels.size === 1 && !channels.has(null);
    const cell = known ? instrumentOf(dir, [...channels][0]!, outcome.status, role) : { label: "UNKNOWN", reason: "no recorded channel" };
    if (cell.reason) reasons.push("instrument: " + cell.reason);
    instrument = { role, instrument: cell.label };
  }
  return {
    bundle: basename(dir),
    height: block.height,
    runtime: `${block.specName} ${block.specVersion}`,
    channelStorage,
    status: outcome.status,
    extrinsic: outcome.extrinsic,
    ...instrument,
    reasons,
  };
}

/** The rows as one table, in the order given, then what each row could not know and where liveness lives. */
export function renderOutcomes(rows: readonly OutcomeRow[]): string {
  const roles = new Set(rows.map((r) => r.role));
  if (roles.size > 1) throw Error("every row of one view names the same role, or none");
  const role = rows[0]?.role;
  const lines = [
    "| recording | height | runtime | channel storage | status |" + (role ? ` instrument (${role}) |` : ""),
    "|---|---|---|---|---|" + (role ? "---|" : ""),
    ...rows.map((r) => `| ${r.bundle} | ${r.height} | ${r.runtime} | ${r.channelStorage} | ${r.status === "UNKNOWN" ? "UNKNOWN" : `${r.status} at extrinsic ${r.extrinsic}`} |` +
      (role ? ` ${r.instrument ?? "UNKNOWN"} |` : "")),
    "",
    ...rows.flatMap((r) => r.reasons.map((why) => `${r.bundle}: UNKNOWN because ${why}.`)),
    "Each status is the event that names the channel in that folder's recorded storage key, in that event's extrinsic. Another channel's event in the same block is not that row. Channel ids are not printed.",
    "Which miners are online now is not in these recordings: see https://testnet.flopscan.io/ for that.",
    "UNKNOWN is never 0.",
  ];
  return lines.join("\n");
}

// Strict finality: no status from one endpoint's report. The event the block holds, the header match
// and the head as reported stand beside an UNKNOWN status as three separate facts.

export interface StrictOutcomeRow {
  bundle: string;
  height: number;
  runtime: string;
  channelStorage: "present" | "UNKNOWN";
  status: "UNKNOWN";
  recordedEvent: string;
  atOrUnderFinalizedHead: boolean | null;
  finality: HeadObservation;
  role?: Role;
  instrument?: "UNKNOWN";
  reasons: string[];
}

/** The raw name of the one channel event that names this channel in the block, or UNKNOWN. */
export function recordedEventOf(events: readonly Pick<CostEvent, "pallet" | "event" | "fields">[], channel: string): string {
  const found = events.filter((e) => e.pallet === "ComputeChannel" && OUTCOMES.has(e.event) && e.fields.channel_id === channel);
  return found.length === 1 ? found[0]!.event : "UNKNOWN";
}

export function readStrictOutcome(dir: string, role?: Role, position = 1): StrictOutcomeRow {
  if (role !== undefined && role !== "buyer" && role !== "miner") throw Error("role must be buyer or miner");
  const read = readFinalityWindow(dir);
  if (read.blocks.length !== 1) throw Error(`recording ${position}: expected one recorded block, found ${read.blocks.length}`);
  const block = read.blocks[0]!;
  const reads = channelReads(dir);
  const nulls = reads.filter((c) => typeof c.result !== "string").map((c) => `channel tape seq ${c.seq} answered null`);
  const channels = new Set(reads.map((c) => channelOfKey(c.params[0])));
  const channel = channels.size === 1 ? [...channels][0]! : null;
  const readAtBlock = reads.some((c) => c.params[1] === block.hash);
  const reasons = [...nulls];
  if (reads.length === 0) reasons.push("no channel storage read recorded");
  if (channel === null) reasons.push("the channel reads do not name exactly one ComputeChannel.Channels key");
  else if (!readAtBlock) reasons.push("the channel was not read at the recorded block");
  if (block.reason) reasons.push(block.reason);
  reasons.push("strict finality takes no status from one endpoint's report");
  return {
    // A folder name is the caller's text and could word an outcome, so a strict row is numbered instead.
    bundle: String(position),
    height: block.height,
    runtime: `${block.specName} ${block.specVersion}`,
    channelStorage: reads.length > 0 && nulls.length === 0 ? "present" : "UNKNOWN",
    status: "UNKNOWN",
    recordedEvent: channel === null || !readAtBlock ? "UNKNOWN" : recordedEventOf(block.events, channel),
    atOrUnderFinalizedHead: block.atOrUnderFinalizedHead,
    finality: read.observation,
    ...(role === undefined ? {} : { role, instrument: "UNKNOWN" as const }),
    reasons,
  };
}

export function strictOutcomeReport(dirs: readonly string[], role?: Role) {
  return {
    schema: "flop-observatory/channel-outcomes-strict@1",
    disclosure: strictDisclosure(),
    outcomes: dirs.map((dir, i) => readStrictOutcome(dir, role, i + 1)),
  };
}

export function renderStrictOutcomes(report: { disclosure: string; outcomes: readonly StrictOutcomeRow[] }): string {
  const rows = report.outcomes;
  if (new Set(rows.map((r) => r.role)).size > 1) throw Error("every row of one view names the same role, or none");
  const role = rows[0]?.role;
  return [
    "| recording | height | runtime | channel storage | status | finality: at or under the reported finalized head |" + (role ? ` instrument (${role}) |` : ""),
    "|---|---|---|---|---|---|" + (role ? "---|" : ""),
    ...rows.map((r) => `| ${r.bundle} | ${r.height} | ${r.runtime} | ${r.channelStorage} | UNKNOWN | ${r.atOrUnderFinalizedHead} |` +
      (role ? " UNKNOWN |" : "")),
    "",
    ...rows.flatMap((r) => [`recording: ${r.bundle}`, `recorded event: ${r.recordedEvent}`, headLine(r.finality)]),
    "",
    ...rows.flatMap((r) => r.reasons.map((why) => `recording ${r.bundle}: UNKNOWN because ${why}.`)),
    report.disclosure,
  ].join("\n");
}
