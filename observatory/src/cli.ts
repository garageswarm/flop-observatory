#!/usr/bin/env node
// FLOP Observatory command line. M0 reads saved fixtures only: there is no live mode.
//
//   flop-observatory status   --fixtures <dir> [--now <iso>]
//   flop-observatory escrow   --fixtures <dir> [--id <0x..>]... [--now <iso>]
//   flop-observatory census   --fixtures <dir> [--genesis <0x..>] [--from <n> --to <n>] [--now <iso>]
//   flop-observatory drift    --fixtures <dir> [--spec <yaml>] [--now <iso>]
//   flop-observatory snapshot --status <dir> [--escrows <dir>] [--census <dir>] [--drift <dir>]
//                             [--upgrade <dir>] --out <dir> [--log <file>] [--now <iso>] [--source-sha <sha>]
//
// JSON goes to stdout. Errors go to stderr with exit 2 for bad usage or input.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep, win32 } from "node:path";
import { fileURLToPath } from "node:url";
import { CensusRefused, census, checkRequest } from "./census.js";
import { renderWallet, walletAmount } from "./channel-cost/wallet.js";
import { readFeeTarget } from "./channel-cost/recordings.js";
import { feeInventory, projectWallet, renderProjection } from "./channel-cost/fee-projection.js";
import { readBlocks, readJoinedWalletBlocks, render, view } from "./channel-cost/index.js";
import { readChannelOutcome, renderOutcomes } from "./channel-cost/outcomes.js";
import { DriftSpecError, drift } from "./drift.js";
import { escrowStates, isHash32 } from "./escrow.js";
import { feedText, writeFeeds } from "./feed.js";
import { endpointReport } from "./endpoint-ad.js";
import { readRegularFile } from "./files.js";
import { type Earlier, earlierOf } from "./history.js";
import { own } from "./own.js";
import { renderPage } from "./page.js";
import type { Answer } from "./rpc-head.js";
import { buildSnapshot } from "./snapshot.js";
import { type FixtureMeta, FixtureSource } from "./source.js";
import { DEVNET_GENESIS, networkStatus } from "./status.js";
import { appendSnapshot, hashSnapshot, readSnapshots, verifyChain } from "./store.js";
import { parseZoned } from "./strict.js";
import { strictJson } from "./transport.js";
import type { RpcHead, Snapshot } from "./types.js";
import type { UpgradeReading } from "./upgrade-watch.js";

import { checkPayment, renderPayment } from "./payment-check.js";
import { FACTS, factSourcesFor, minerBoard, readOurs, renderBoard, renderSources, sourcesFor } from "./miner-board.js";
import { renderStrictBoard, renderStrictSources, strictBoard, strictSources } from "./miner-board.js";
import { renderStrictOutcomes, strictOutcomeReport } from "./channel-cost/outcomes.js";
import { realTransport } from "./net-root.js";
import { FEE_BASELINE } from "./fee-split.js";
import { feeLevel, renderFeeLevel } from "./fee-level.js";
import { parseRecordPaymentArgs, runRecordPayment, TESTNET_RPC_URL, VOUCHER_CHOICES } from "./record-payment.js";
import {
  parseRecordStuckEscrowArgs,
  runRecordStuckEscrow,
  STUCK_ESCROW_EVENTS_CHOICES,
} from "./record-stuck-escrow.js";
import { RECORD_ANSWER_LIMITS, RECORD_TIME_LIMITS } from "./record-run.js";
import { REVIEWED_POPULATIONS, checkStuckEscrow, renderStuckEscrow } from "./stuck-escrow.js";
import { EXIT } from "./run-command.js";
import { refuseStrict, thrownMessage, writeWhole } from "./strict-refusal.js";

const PKG = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const CLI_INVOCATION = "node dist/cli.js";
const HELP_GROUPS = ["Testnet", "Devnet"] as const;

type Description = { group: typeof HELP_GROUPS[number]; summary: string; helpText: string };
type FlagLists<F extends string> = { one: readonly F[]; many: readonly F[] };
type OptionDetail = { choices?: readonly string[]; note?: string };
type Command = Description & FlagLists<string> & { required: readonly string[]; details: ReadonlyMap<string, OptionDetail> };

function command<const F extends string>(
  [name, flags]: [string, FlagLists<F>],
  help: Description & { required: readonly NoInfer<F>[]; details?: ReadonlyArray<readonly [NoInfer<F>, OptionDetail]> },
): [string, Command] {
  return [name, { ...flags, ...help, details: new Map(help.details) }];
}

const FORMATS = ["text", "json"] as const;
const PAYMENT_FORMATS = [...FORMATS, "human"] as const;
const TESTNET = "testnet";
const ROLES = ["buyer", "miner"] as const;
const PAYMENT_CHANNEL_OPTION = ["--channel", {
  note: "Job's channel ID: 0x plus 64 lowercase hex digits. In justweight-receipt/1, use flopSettlement.channelId. If missing, ask the service that ran the job.",
}] as const;
const NETWORK_OPTION = ["--network", { choices: [TESTNET], note: "default: testnet" }] as const;

function isFormat<F extends string>(value: string, formats: readonly F[]): value is F {
  return formats.some(format => format === value);
}

/** The parser reads one/many; help annotates those same flags. */
const COMMANDS = new Map<string, Command>([
  command(["verify-endpoint-ad", { one: ["--offer", "--endpoint", "--ad", "--genesis", "--proof"], many: [] }], {
    group: "Testnet", summary: "Compare a candidate endpoint with saved evidence.",
    helpText: "Read local JSON files. Matching fields do not authenticate a miner or establish current availability.",
    required: ["--offer", "--endpoint"],
  }),
  command(["self-check", { one: [], many: [] }], {
    group: "Testnet", summary: "Check the two shipped payment receipts offline.",
    helpText: "Check the two shipped payment receipts offline. PASS means both saved examples matched; it does not check a live service or your own payment.",
    required: [],
  }),
  command(["channel-cost", { one: ["--recordings", "--channel", "--format", "--network", "--wallet", "--join-recordings", "--fee-at"], many: [] }], {
    group: "Testnet", summary: "Show what one compute channel cost from saved recordings.",
    helpText: "Show costs from saved channel evidence, not a current fee quote or proof of delivery.",
    required: ["--recordings", "--channel"],
    details: [PAYMENT_CHANNEL_OPTION, ["--recordings", { note: "local recorded block window folder containing lists and runs" }],
      ["--format", { choices: FORMATS, note: "default: text" }], NETWORK_OPTION, ["--wallet", { note: "starting balance in raw units at recorded levels" }],
      ["--join-recordings", { note: "second original recording directory for --wallet" }],
      ["--fee-at", { note: "target recording for --wallet; capped or refunded fees and unreviewed fee rules give UNKNOWN" }]],
  }),
  command(["channel-outcomes", { one: ["--role", "--format", "--network", "--strict-finality"], many: ["--recordings"] }], {
    group: "Testnet", summary: "Show recorded channel outcomes side by side.",
    helpText: "Show, side by side, the recorded outcome of the channel in each saved recording folder: opened, settled or timed out, at its extrinsic. Which miners are online now is not in the recordings.",
    required: ["--recordings"],
    details: [["--recordings", { note: "local saved recording folder whose channel list reads one channel; give it once per folder" }],
      ["--role", { choices: ROLES, note: "add the voucher instrument issued to that party in a settled row; without it there is no instrument column" }],
      ["--format", { choices: FORMATS, note: "default: text" }], NETWORK_OPTION, ["--strict-finality", { choices: ["yes", "no"], note: "default: no" }]],
  }),
  command(["check-payment", { one: ["--recording","--channel","--amount","--format","--network","--receipt","--fee-split"], many: [] }], {
    group: "Testnet", summary: "Check a channel payment against a saved block.",
    helpText: "Read one saved payment block. Missing evidence can give UNKNOWN, with a reason. See PAYMENT-REFUSALS.md and PAYMENT-JSON.md in observatory for refusal reasons and answer fields.",
    required: ["--recording", "--channel"],
    details: [PAYMENT_CHANNEL_OPTION,
      ["--recording", { note: "local folder created by record-payment --out for this job" }],
      ["--amount", { note: "expected miner payout in exact decimal FLOP, not gross cost or fees. Omit to skip the amount comparison." }],
      ["--receipt", { note: "local justweight-receipt/1 file; compare receipt claims with the recorded block. This does not look up a height or channel ID" }],
      ["--format", { choices: PAYMENT_FORMATS, note: "default: json" }], NETWORK_OPTION,
      ["--fee-split", { choices: [FEE_BASELINE], note: "compare the recorded distribution with the historical 85% miner, 14% validator, 1% audit and 0% burn split; transaction fee separate" }]],
  }),
  command(["fee-level", { one: ["--recording"], many: [] }], {
    group: "Testnet", summary: "Show observed fees and the recorded fee multiplier when available.",
    helpText: "Show recorded transaction fees and the fee multiplier at the block's parent when available. Missing multiplier evidence is UNKNOWN. This is not a quote for a new job.",
    required: ["--recording"],
    details: [["--recording", { note: "local saved payment bundle folder; recorded multiplier only; fee estimates for capped or refunded calls are UNKNOWN" }]],
  }),
  command(["record-payment", { one: ["--height", "--out", "--channel", "--rpc", "--source-sha", "--voucher"], many: [] }], {
    group: "Testnet", summary: "Read a testnet node and save one block's payment evidence.",
    helpText: "Save payment evidence from a public testnet node to disk. No wallet or signing is needed; this does not make a payment.",
    required: ["--height", "--out"],
    details: [["--channel", { note: "Job's channel ID: 0x plus 64 lowercase hex digits. In justweight-receipt/1, use flopSettlement.channelId. If missing, ask the service that ran the job. Required for the later check-payment command." }], ["--out", { note: "new local recording folder; use a new folder when retrying" }], ["--source-sha", { note: "source revision label recorded as provenance" }],
      ["--height", { note: "Decimal testnet settlement block number. In justweight-receipt/1, use flopSettlement.settledBlock. If null or missing, ask the service that ran the job." }],
      ["--voucher", { choices: VOUCHER_CHOICES, note: "default: no, yes requests voucher evidence on supported runtimes; it does not claim rewards" }], ["--rpc", { choices: [TESTNET_RPC_URL], note: "default: wss://testnet.flop.network" }]],
  }),
  command(["miner-board", { one: ["--recordings", "--ours", "--format", "--sources", "--fact-sources", "--network", "--strict-finality"], many: [] }], {
    group: "Testnet", summary: "Summarize miner activity across a recorded block window.",
    helpText: "Summarize recorded miner activity, not live miner availability or a recommendation.",
    required: ["--recordings", "--ours"],
    details: [["--recordings", { note: "saved block window folder containing lists and runs" }], ["--ours", { note: "local text file of public miner accounts, one per line; no keys or wallet credentials" }],
      ["--format", { choices: FORMATS, note: "default: text" }], NETWORK_OPTION,
      ["--sources", { note: "show recorded source references for a miner account; give --sources or --fact-sources, not both" }],
      ["--fact-sources", { choices: FACTS, note: "show recorded source references for the selected fact; give --sources or --fact-sources, not both" }],
      ["--strict-finality", { choices: ["yes", "no"], note: "default: no" }]],
  }),
  command(["record-stuck-escrow", { one: ["--out", "--rpc", "--count", "--chunk-size", "--events", "--source-sha"], many: [] }], {
    group: "Testnet", summary: "Read a testnet node and save a single-page channel escrow snapshot.",
    helpText: "Save finalized ComputeChannel.Channels keys (single page, max 1000) and records from a public testnet node to disk. No wallet or signing is needed.",
    required: ["--out"],
    details: [
      ["--out", { note: "new local recording bundle folder; use a new folder when retrying" }],
      ["--rpc", { choices: [TESTNET_RPC_URL], note: "default: wss://testnet.flop.network" }],
      ["--count", { note: "default: 1000, maximum keys requested in the single-page listing (1..1000; full count marks scan truncated)" }],
      ["--chunk-size", { note: "default: 32, keys per state_queryStorageAt batch (1..64)" }],
      ["--events", { choices: STUCK_ESCROW_EVENTS_CHOICES, note: "default: no, yes records System.Events at the finalized head" }],
      ["--source-sha", { note: "source revision label recorded as provenance" }],
    ],
  }),
  command(["check-stuck-escrow", { one: ["--recording", "--format", "--network"], many: [] }], {
    group: "Testnet", summary: "Summarize unrefunded channel escrow buckets from a saved recording bundle.",
    helpText: "Read one saved stuck-escrow recording bundle offline. Excludes Closed channels from held sums and leaves truncated or unproven aggregates UNKNOWN.",
    required: ["--recording"],
    details: [
      ["--recording", { note: "local bundle folder created by record-stuck-escrow --out" }],
      ["--format", { choices: FORMATS, note: "default: json" }],
      NETWORK_OPTION,
    ],
  }),
  command(["status", { one: ["--fixtures", "--now"], many: [] }], {
    group: "Devnet", summary: "Show network health from saved readings.",
    helpText: "Read saved network status, not current live health.",
    required: ["--fixtures"],
    details: [["--fixtures", { note: "saved network-status fixture folder" }], ["--now", { note: "ISO 8601 time with a zone; defaults to meta.json now" }]],
  }),
  command(["escrow", { one: ["--fixtures", "--now"], many: ["--id"] }], {
    group: "Devnet", summary: "Reconstruct escrow states from recorded finalized events.",
    helpText: "Reconstruct escrow states from the events present in saved readings.",
    required: ["--fixtures"],
    details: [["--fixtures", { note: "saved escrow-event fixture folder" }], ["--now", { note: "ISO 8601 time with a zone; defaults to meta.json now" }], ["--id", { note: "escrow identifier, not a testnet payment channel ID; defaults to the fixture's escrow IDs in meta.json" }]],
  }),
  command(["census", { one: ["--fixtures", "--genesis", "--from", "--to", "--now"], many: [] }], {
    group: "Devnet", summary: "Count escrow and channel events over a saved block range.",
    helpText: "Count events in a saved block range, not a live scan.",
    required: ["--fixtures"],
    details: [["--fixtures", { note: "saved event-range fixture folder" }], ["--genesis", { note: "chain genesis hash; defaults to the fixture's pin, then the devnet pin" }], ["--from", { note: "starting block height; defaults to meta.json census_request.from_block" }], ["--to", { note: "ending block height; defaults to meta.json census_request.to_block" }], ["--now", { note: "ISO 8601 time with a zone; defaults to meta.json now" }]],
  }),
  command(["drift", { one: ["--fixtures", "--spec", "--now"], many: [] }], {
    group: "Devnet", summary: "Compare recorded runtime constants with protocol parameters.",
    helpText: "Compare saved runtime constants with protocol parameters, not a live upgrade check.",
    required: ["--fixtures"],
    details: [["--fixtures", { note: "saved runtime-constants fixture folder" }], ["--spec", { note: "protocol parameter file, not a runtime version; defaults to the file named by meta.json params_spec relative to the fixture" }], ["--now", { note: "ISO 8601 time with a zone; defaults to meta.json now" }]],
  }),
  command(["snapshot", { one: ["--status", "--escrows", "--census", "--drift", "--upgrade", "--out", "--log", "--now", "--source-sha"], many: [] }], {
    group: "Devnet", summary: "Write a snapshot from saved readings and optionally append it to a log.",
    helpText: "Build a snapshot from saved readings for one chain. This command writes local output files.",
    required: ["--status", "--out"],
    details: [["--status", { note: "saved network-status fixture folder" }], ["--escrows", { note: "saved escrow-event fixture folder" }], ["--census", { note: "saved census fixture folder with census_request in meta.json" }], ["--drift", { note: "saved runtime-constants fixture folder with params_spec in meta.json" }], ["--upgrade", { note: "saved upgrade fixture folder" }], ["--out", { note: "local output folder for feeds and page" }], ["--log", { note: "local snapshot history file; append after checking the existing history" }], ["--now", { note: "ISO 8601 time with a zone; defaults to the status fixture's meta.json now" }], ["--source-sha", { note: "source revision label recorded as provenance" }]],
  }),
]);

type Args = { cmd: string; flags: Map<string, string[]> };

/**
 * The command and its flags. Every flag is --name followed by its value as the next argument, so
 * --name=value, a name the command does not read, a flag given twice, a flag with no value (none
 * given, an empty one, or another flag) and an argument that is no flag's value are each refused,
 * for census as a refusal of the request. An empty value is refused because an unset shell
 * variable gives one, and it would read as the flag left out. --now must be a
 * time with a zone. tools/recount.py reads its flags by the same rules (RULES.md 3.1 clause 16).
 */
function parse(argv: readonly string[]): Args {
  const rest = [...argv];
  const cmd = rest.shift();
  const known = cmd === undefined ? undefined : COMMANDS.get(cmd);
  if (cmd === undefined || known === undefined) fail("usage: node dist/cli.js <status|escrow|census|drift|snapshot|channel-cost|check-payment|fee-level|record-payment|miner-board|self-check> ...");
  const refuse = (why: string): never => fail(cmd === "census" ? `census refused (request): ${why}` : why);
  const flags = new Map<string, string[]>();
  while (rest.length > 0) {
    const a = rest.shift() as string;
    if (!a.startsWith("--")) refuse(`${JSON.stringify(a)} is no flag's value; every argument is --name followed by its value`);
    if (a.includes("=")) refuse(`${JSON.stringify(a)}: give a flag's value as the next argument, not after =`);
    if (!known.one.includes(a) && !known.many.includes(a)) refuse(`${a} is not a flag ${cmd} reads`);
    if (flags.has(a) && !known.many.includes(a)) refuse(`${a} is given twice`);
    const v = rest.shift();
    if (v === undefined || v === "" || v.startsWith("--")) refuse(`${a} needs a value`);
    if (a === "--now" && parseZoned(v) === null) refuse(`--now must be an ISO 8601 time with a zone, such as 2026-11-09T23:47:41Z`);
    flags.set(a, [...(flags.get(a) ?? []), v as string]);
  }
  return { cmd, flags };
}

function fail(msg: string): never {
  process.stderr.write(`flop-observatory: ${msg}\n`);
  process.exit(2);
}

const one = (a: Args, k: string): string | undefined => a.flags.get(k)?.at(-1);
const need = (a: Args, k: string): string => one(a, k) ?? fail(`missing ${k}`);

function strictFinality(a: Args): boolean {
  const value = a.flags.get("--strict-finality")?.at(0) ?? "no";
  if (value !== "yes" && value !== "no") fail("--strict-finality takes yes or no");
  return value === "yes";
}

/** Runs a strict command. Whatever it throws, a bad argument too, is its one refusal. */
function strictly(command: (a: Args) => void, a: Args): void {
  try {
    command(a);
  } catch (e) {
    refuseStrict(EXIT.usage, thrownMessage(e), "strict");
  }
}

/** A flag a strict command cannot do without. */
function strictNeed(a: Args, k: string): string {
  const value = one(a, k);
  if (value === undefined) throw new Error(`missing ${k}`);
  return value;
}

/** The format of a strict view, over a testnet recording as in the default view. */
function strictFormat(a: Args, cmd: string): (typeof FORMATS)[number] {
  if ((one(a, "--network") ?? TESTNET) !== TESTNET) throw new Error(`${cmd} reads testnet recordings only`);
  const format = one(a, "--format") ?? "text";
  if (!isFormat(format, FORMATS)) throw new Error("expected text or json output");
  return format;
}

/** Prints a strict view as text or JSON. A closed stdout is thrown, so it too ends in a refusal. */
function printStrict<T>(format: (typeof FORMATS)[number], view: T, render: (view: T) => string): void {
  writeWhole(1, (format === "json" ? JSON.stringify(view, null, 2) : render(view)) + "\n");
}

function strictOutcomesCommand(a: Args): void {
  const format = strictFormat(a, "channel-outcomes");
  strictNeed(a, "--recordings");
  const role = one(a, "--role");
  if (role !== undefined && !isFormat(role, ROLES)) throw new Error("--role takes buyer or miner");
  printStrict(format, strictOutcomeReport(a.flags.get("--recordings") ?? [], role), renderStrictOutcomes);
}

function strictBoardCommand(a: Args): void {
  const format = strictFormat(a, "miner-board");
  const asked = one(a, "--sources"), fact = one(a, "--fact-sources");
  if (asked !== undefined && fact !== undefined) throw new Error("give --sources or --fact-sources, not both");
  const dir = strictNeed(a, "--recordings");
  readOurs(strictNeed(a, "--ours"));
  if (asked !== undefined || fact !== undefined) printStrict(format, strictSources(dir, asked, fact), renderStrictSources);
  else printStrict(format, strictBoard(dir), renderStrictBoard);
}

/**
 * The time every command reads its fixtures at: --now, or else the scenario's meta.json now, which
 * must then be a time with a zone too (RULES.md 1.1). Every command takes its time here, so none
 * prints a reading time that is missing or is no time (third IMD audit J3). --now was checked as
 * the flags were read.
 */
function readingTime(a: Args, meta: FixtureMeta, refuse: (why: string) => never = fail): string {
  const flagged = one(a, "--now");
  if (flagged !== undefined) return flagged;
  const now: unknown = meta.now;
  if (typeof now !== "string" || parseZoned(now) === null) refuse("meta.json now must be an ISO 8601 time with a zone, such as 2026-11-09T23:47:41Z, or --now must give one");
  return now as string;
}

const print = (v: unknown) => process.stdout.write(JSON.stringify(v, null, 2) + "\n");
const int = (s: string | undefined, k: string): number | undefined => {
  if (s === undefined) return undefined;
  // ASCII digits only, the recount's reading too (RULES.md 3.1 clause 16): a refusal of the request.
  if (!/^[0-9]+$/.test(s)) fail(`census refused (request): ${k} must be a non-negative integer`);
  return Number(s);
};

/**
 * Escrow ids to look up, each once and each 0x plus 64 hex, the one form get_escrow_state answers
 * for, so the page, the feeds and the MCP server hold the same ids. Ids compare
 * in lower case, as escrow results show them, so the same escrow listed twice (in either case)
 * refuses rather than giving two cards with one key.
 */
function distinctIds(ids: unknown, where: string): string[] {
  if (!Array.isArray(ids) || ids.length === 0) fail(`${where}: escrow ids must be a non-empty list`);
  const seen = new Set<string>();
  for (const id of ids) {
    if (!isHash32(id)) fail(`${where}: escrow id ${JSON.stringify(id)} is not 0x plus 64 hex`);
    const k = id.toLowerCase();
    if (seen.has(k)) fail(`${where}: escrow id ${id} is listed twice`);
    seen.add(k);
  }
  return ids as string[];
}

/**
 * The two reads of the upgrade watch saved in <dir>/storage.json (RULES.md 7.2): an object of
 * exactly "System.LastRuntimeUpgrade" and "System.AuthorizedUpgrade", each a call's answer as a
 * tape keeps it, {"result": ...} or {"error": "..."}. They count as read at the status fixture's
 * finalized head, which must be there: a watch is always at a block.
 */
async function savedUpgrade(dir: string, trust: UpgradeReading["trust"], head: RpcHead, now: string): Promise<UpgradeReading> {
  const where = `${dir}/storage.json`;
  let bytes: Uint8Array;
  try {
    bytes = readRegularFile(join(dir, "storage.json"));
  } catch {
    fail(`${where} cannot be read as a regular file`);
  }
  const read = strictJson(bytes);
  if ("problem" in read) fail(`${where} is ${read.problem}`);
  const v = read.value;
  const NAMES = ["System.AuthorizedUpgrade", "System.LastRuntimeUpgrade"];
  if (v === null || typeof v !== "object" || Array.isArray(v) || JSON.stringify(Object.keys(v).sort()) !== JSON.stringify(NAMES)) fail(`${where} must hold exactly ${NAMES.join(" and ")}`);
  const answer = (name: string): Answer => {
    const x = own(v as object, name);
    const keys = x !== null && typeof x === "object" && !Array.isArray(x) ? Object.keys(x) : [];
    if (keys.length === 1 && keys[0] === "result") return { result: own(x as object, "result") };
    if (keys.length === 1 && keys[0] === "error" && typeof own(x as object, "error") === "string") return { error: own(x as object, "error") as string };
    return fail(`${where}: ${name} must be {"result": ...} or {"error": "..."}`);
  };
  if (head.finalized === null) fail(`--upgrade needs a status fixture with a finalized head to read at; ${dir} has none to count as read at`);
  return { hash: head.finalized.hash, number: head.finalized.number, observedAt: head.observed_at ?? now, trust, lastRuntimeUpgrade: answer("System.LastRuntimeUpgrade"), authorizedUpgrade: answer("System.AuthorizedUpgrade") };
}

function helpPage([command, firstOption]: readonly string[]): string | undefined {
  if (command === "--help" || command === "-h") {
    const width = Math.max(...Array.from(COMMANDS.keys(), name => name.length));
    const lines = [`Usage: ${CLI_INVOCATION} <command> [options]`];
    for (const group of HELP_GROUPS) {
      lines.push("", group);
      for (const [name, entry] of COMMANDS) {
        if (entry.group === group) lines.push(`  ${name.padEnd(width)}  ${entry.summary}`);
      }
    }
    lines.push("", "Run these commands from observatory after the build.\nStart with node dist/cli.js self-check to check the two saved examples offline.\nTestnet payment commands read recorded payment evidence; they cannot explain why an inference failed.\nDevnet commands work with saved monitoring readings, not your testnet payment.\nRun node dist/cli.js check-payment --help to see its options.");
    return lines.join("\n");
  }
  if (command === undefined || (firstOption !== "--help" && firstOption !== "-h")) return;
  const options = COMMANDS.get(command);
  if (options === undefined) return;
  const lines = [...options.one, ...options.many].map(flag => {
    const labels = [options.required.includes(flag) ? "required" : "optional"];
    if (options.many.includes(flag)) labels.push("repeatable");
    const detail = options.details.get(flag);
    if (detail?.choices) labels.push("choices: " + detail.choices.join(" | "));
    if (detail?.note) labels.push(detail.note);
    return `  ${flag} <value> (${labels.join(", ")})`;
  });
  return [
    `Usage: ${CLI_INVOCATION} ${command}${lines.length > 0 ? " [options]" : ""}`,
    "",
    options.helpText,
    "",
    lines.length === 0 ? "Options: none." : "Options (use a space before the value):",
    ...lines,
  ].join("\n");
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  if (argv.length === 0) {
    process.stderr.write(`Run ${CLI_INVOCATION} --help to list commands.\n`);
    process.exit(2);
    return;
  }
  const help = helpPage(argv);
  if (help !== undefined) {
    process.stdout.write(help + "\n");
    return;
  }
  const a = parse(argv);
  const cmd = a.cmd;

  if (cmd === "verify-endpoint-ad") {
    print(endpointReport(need(a, "--offer"), need(a, "--endpoint"), one(a, "--ad"), one(a, "--genesis"), one(a, "--proof")));
    return;
  }

  if (cmd === "self-check") {
    const golden = "fixtures/brief-goldens.json";
    let bytes: Buffer;
    try {
      bytes = readRegularFile(join(PKG, golden));
    } catch (error) {
      return fail(`${golden}: ${(error as Error).message}`);
    }
    const parsed = strictJson(bytes);
    if ("problem" in parsed) return fail(`${golden}: ${parsed.problem}`);
    const doc = parsed.value;
    if (doc === null || typeof doc !== "object" || own(doc, "schema") !== "observatory-brief-goldens@1") {
      return fail(`${golden}: expected schema observatory-brief-goldens@1`);
    }
    const digests = own(doc, "receipt_text_sha256");
    if (digests === null || typeof digests !== "object" || Array.isArray(digests)) {
      return fail(`${golden}: expected a receipt_text_sha256 object`);
    }
    const examples = [
      { fixture: "payment-456258-with-channel", channel: "0xb9cf90c5cbe33c93aa50e8d97bb270efb78a38e130cfa8ff4095f572aea7f6ba", amount: "2.975" },
      { fixture: "payment-318078", channel: "0xf7baf1ba6dbcedc32cf3a67e370c2260d295bc2a59539487811065c52f638179", amount: "0.085" },
    ];
    for (const { fixture, channel, amount } of examples) {
      const expected = own(digests, fixture);
      if (typeof expected !== "string" || !/^[0-9a-f]{64}$/.test(expected)) {
        return fail(`${golden}: expected a 64-character lowercase SHA-256 digest for ${fixture}`);
      }
      let receipt: string;
      try {
        const payment = checkPayment(join(PKG, "fixtures", fixture), channel, amount);
        receipt = renderPayment(payment, "text") + "\n";
      } catch (error) {
        return fail(`${fixture}: ${(error as Error).message}`);
      }
      if (createHash("sha256").update(receipt).digest("hex") !== expected) {
        return fail(`${fixture}: receipt digest mismatch against ${golden}`);
      }
    }
    process.stdout.write("PASS: 2 offline payment examples matched (blocks 456258 and 318078).\n");
    return;
  }

  if (cmd === "channel-cost") {
    if ((a.flags.get("--network")?.at(0) ?? TESTNET) !== TESTNET) fail("channel-cost requires a testnet recording");
    const format = a.flags.get("--format")?.at(0) ?? "text";
    if (!isFormat(format, FORMATS)) fail("expected text or json output");
    const rawWallet = a.flags.get("--wallet")?.at(0);
    const wallet = rawWallet === undefined ? undefined : walletAmount(rawWallet);
    const first = need(a, "--recordings"), second = a.flags.get("--join-recordings")?.at(0);
    if (second !== undefined && wallet === undefined) fail("--join-recordings needs --wallet");
    const feeAt = one(a, "--fee-at");
    if (feeAt !== undefined && wallet === undefined) fail("--fee-at needs --wallet");
    const blocks = second === undefined ? readBlocks(first, wallet !== undefined, feeAt !== undefined) :
      readJoinedWalletBlocks(first, second, feeAt !== undefined);
    const result = view(blocks, need(a, "--channel"), wallet);
    const scope = "The decision covers only the supplied steps at their recorded costs. Across gaps, ancestry and intervening activity are unproved. Finality is unproved.";
    if (feeAt !== undefined && wallet !== undefined && result.wallet) {
      const projection = projectWallet(wallet, result.wallet.steps, readFeeTarget(feeAt), feeInventory(blocks));
      if (format === "json") print({ ...result, wallet: { ...result.wallet, ...(second === undefined ? {} : { scope }) }, projection });
      else process.stdout.write(renderWallet(result.channel, result.wallet) + (second === undefined ? "" : "\n" + scope) +
        "\n" + renderProjection(projection) + "\n");
      return;
    }
    if (format === "json") print(second === undefined ? result : { ...result, wallet: { ...result.wallet, scope } });
    else if (second !== undefined && result.wallet) process.stdout.write(renderWallet(result.channel, result.wallet) + "\n" + scope + "\n");
    else process.stdout.write((result.wallet ? renderWallet(result.channel, result.wallet) : render(result)) + "\n");
    return;
  }
  if (cmd === "channel-outcomes") {
    const strict = strictFinality(a);
    if (strict) {
      strictly(strictOutcomesCommand, a);
      return;
    }
    if ((a.flags.get("--network")?.at(0) ?? TESTNET) !== TESTNET) fail("channel-outcomes reads testnet recordings only");
    const format = a.flags.get("--format")?.at(0) ?? "text";
    if (!isFormat(format, FORMATS)) fail("expected text or json output");
    need(a, "--recordings");
    const role = one(a, "--role");
    if (role !== undefined && !isFormat(role, ROLES)) fail("--role takes buyer or miner");
    const rows = (a.flags.get("--recordings") ?? []).map((dir) => readChannelOutcome(dir, role));
    if (format === "json") print(rows);
    else process.stdout.write(renderOutcomes(rows) + "\n");
    return;
  }
  if (cmd === "miner-board") {
    const strict = strictFinality(a);
    if (strict) {
      strictly(strictBoardCommand, a);
      return;
    }
    if ((a.flags.get("--network")?.at(0) ?? TESTNET) !== TESTNET) fail("miner-board reads testnet recordings only");
    const format = a.flags.get("--format")?.at(0) ?? "text";
    if (!isFormat(format, FORMATS)) fail("expected text or json output");
    const asked = a.flags.get("--sources")?.at(0), fact = a.flags.get("--fact-sources")?.at(0);
    if (asked !== undefined && fact !== undefined) fail("give --sources or --fact-sources, not both");
    const dir = need(a, "--recordings"), ours = readOurs(need(a, "--ours"));
    const board = minerBoard(dir, ours);
    if (asked !== undefined || fact !== undefined) {
      const sources = asked !== undefined ? sourcesFor(board, asked) : factSourcesFor(board, fact!);
      if (format === "json") print(sources);
      else process.stdout.write(renderSources(sources) + "\n");
      return;
    }
    if (format === "json") print({ ...board, rows: board.rows.map(({ sources: omitted, ...r }) => r), facts: { ...board.facts, sources: undefined } });
    else process.stdout.write(renderBoard(board) + "\n");
    return;
  }
  if (cmd === "fee-level") {
    process.stdout.write(renderFeeLevel(feeLevel(need(a, "--recording"))) + "\n");
    return;
  }
  if (cmd === "check-payment") {
    const network=a.flags.get("--network")?.at(0)??TESTNET;
    if(network!==TESTNET)fail("check-payment requires a testnet recording");
    const format=a.flags.get("--format")?.at(0)??"json";
    if(!isFormat(format, PAYMENT_FORMATS))fail("expected text, json or human output");
    const payment=checkPayment(need(a,"--recording"),need(a,"--channel"),a.flags.get("--amount")?.at(0),one(a,"--receipt"),one(a,"--fee-split"));
    if(format==="json")print(payment);
    else process.stdout.write(renderPayment(payment, format)+"\n");
    return;
  }
  if (cmd === "record-payment") {
    const parsed = parseRecordPaymentArgs(process.argv.slice(3));
    if (typeof parsed === "string") fail(parsed);
    const res = await runRecordPayment(
      (rpcUrl) => realTransport(RECORD_ANSWER_LIMITS, RECORD_TIME_LIMITS, rpcUrl),
      { ...parsed, clock: () => new Date().toISOString() },
    );
    if (res.code !== EXIT.ok) {
      process.stderr.write(`flop-observatory: ${res.reason}\n`);
      process.exit(res.code);
    }
    print(res.summary);
    return;
  }
  if (cmd === "record-stuck-escrow") {
    const parsed = parseRecordStuckEscrowArgs(process.argv.slice(3));
    if (typeof parsed === "string") fail(parsed);
    const res = await runRecordStuckEscrow(
      (rpcUrl) => realTransport(RECORD_ANSWER_LIMITS, RECORD_TIME_LIMITS, rpcUrl),
      { ...parsed, clock: () => new Date().toISOString() },
    );
    if (res.code !== EXIT.ok) {
      process.stderr.write(`flop-observatory: ${res.reason}\n`);
      process.exit(res.code);
    }
    print(res.summary);
    return;
  }
  if (cmd === "check-stuck-escrow") {
    const network = a.flags.get("--network")?.at(0) ?? TESTNET;
    if (network !== TESTNET) fail("check-stuck-escrow requires a testnet recording");
    const format = a.flags.get("--format")?.at(0) ?? "json";
    if (!isFormat(format, FORMATS)) fail("expected text or json output");
    const report = checkStuckEscrow(need(a, "--recording"), REVIEWED_POPULATIONS);
    if (format === "json") print(report);
    else process.stdout.write(renderStuckEscrow(report) + "\n");
    return;
  }
  if (cmd === "status") {
    const src = FixtureSource.fromDir(need(a, "--fixtures"));
    print(await networkStatus(src, { pinnedGenesis: src.data.meta.pinned_genesis ?? DEVNET_GENESIS, now: readingTime(a, src.data.meta) }));
    return;
  }

  if (cmd === "escrow") {
    const src = FixtureSource.fromDir(need(a, "--fixtures"));
    const flagged = a.flags.get("--id");
    const ids = distinctIds(flagged ?? src.data.meta.escrow_ids ?? fail("no --id and no escrow_ids in meta.json"), flagged ? "--id" : "meta.json");
    print(
      escrowStates(ids, await src.eventPages(), {
        pinnedGenesis: src.data.meta.pinned_genesis ?? DEVNET_GENESIS,
        finalizedHeight: null,
        observedAt: readingTime(a, src.data.meta),
        trust: src.trust,
        unreadablePages: await src.eventPageErrors(),
      }),
    );
    return;
  }

  if (cmd === "census") {
    // RULES.md 3.1 clause 16: a request problem is named first, so a range given on the command
    // line is checked before the scenario folder is read. A folder that cannot be read, or holds no
    // readable meta.json, is an input problem, as in the recount.
    const fromFlag = int(one(a, "--from"), "--from");
    const toFlag = int(one(a, "--to"), "--to");
    if (fromFlag !== undefined && toFlag !== undefined) {
      try {
        checkRequest({ from_block: fromFlag, to_block: toFlag });
      } catch (e) {
        if (e instanceof CensusRefused) fail(e.message);
        throw e;
      }
    }
    // The folder flag left out is a request problem, as the recount's missing --dir is (clause 16).
    const dir = one(a, "--fixtures") ?? fail("census refused (request): missing --fixtures");
    let src: FixtureSource;
    try {
      src = FixtureSource.fromDir(dir);
    } catch (e) {
      fail(`census refused (input): ${(e as Error).message}`);
    }
    const meta = src.data.meta;
    const from = fromFlag ?? meta.census_request?.from_block;
    const to = toFlag ?? meta.census_request?.to_block;
    // No range at all is a request problem, named as one (clause 16, 6-U8).
    if (from === undefined || to === undefined) fail("census refused (request): no --from/--to and no census_request in meta.json");
    // No time is an input problem, after any request problem, and the command's alone: the recount
    // reads no clock (RULES.md 3.1 clause 16).
    const observedAt = readingTime(a, meta, (why) => fail(`census refused (input): ${why}`));
    print(
      runCensus(await src.eventPages(), {
        pinnedGenesis: one(a, "--genesis") ?? meta.pinned_genesis ?? DEVNET_GENESIS,
        requested: { from_block: from, to_block: to },
        observedAt,
        trust: src.trust,
        unreadablePages: await src.eventPageErrors(),
      }),
    );
    return;
  }

  if (cmd === "drift") {
    const dir = need(a, "--fixtures");
    const src = FixtureSource.fromDir(dir);
    print(await driftFor(src, dir, one(a, "--spec"), readingTime(a, src.data.meta)));
    return;
  }

  if (cmd === "snapshot") {
    const status = FixtureSource.fromDir(need(a, "--status"));
    const out = need(a, "--out");
    const now = readingTime(a, status.data.meta);
    const pinned = status.data.meta.pinned_genesis ?? DEVNET_GENESIS;
    const escrowDir = one(a, "--escrows");
    const censusDir = one(a, "--census");
    const driftDir = one(a, "--drift");
    const upgradeDir = one(a, "--upgrade");
    // A snapshot describes one chain: every part must be pinned to the snapshot's genesis.
    const samePin = (src: FixtureSource, dir: string): FixtureSource => {
      const g = src.data.meta.pinned_genesis;
      if (g !== undefined && g !== pinned) fail(`${dir} is pinned to genesis ${g}, but the snapshot is pinned to ${pinned}`);
      return src;
    };
    let escrows = null;
    if (escrowDir) {
      const src = samePin(FixtureSource.fromDir(escrowDir), escrowDir);
      escrows = { source: src, ids: distinctIds(src.data.meta.escrow_ids ?? fail(`${escrowDir}/meta.json has no escrow_ids`), `${escrowDir}/meta.json`) };
    }
    let censusPart = null;
    if (censusDir) {
      const src = samePin(FixtureSource.fromDir(censusDir), censusDir);
      const req = src.data.meta.census_request ?? fail(`${censusDir}/meta.json has no census_request`);
      censusPart = {
        label: src.label,
        report: runCensus(await src.eventPages(), {
          pinnedGenesis: pinned,
          requested: req,
          observedAt: now,
          trust: src.trust,
          unreadablePages: await src.eventPageErrors(),
        }),
      };
    }
    let driftPart = null;
    if (driftDir) {
      const src = samePin(FixtureSource.fromDir(driftDir), driftDir);
      driftPart = { label: `fixture:${src.data.meta.scenario}`, report: await driftFor(src, driftDir, one(a, "--spec"), now) };
    }
    let upgradePart = null;
    if (upgradeDir) {
      const src = samePin(FixtureSource.fromDir(upgradeDir), upgradeDir);
      upgradePart = { label: src.label, reading: await savedUpgrade(upgradeDir, src.trust, await status.rpcHead(), now) };
    }
    const log = one(a, "--log");
    // RULES.md 1.1: the rollback, changed hash and stuck height checks need the earlier snapshots.
    // They come from the log, and only after the log's whole hash chain verifies (src/history.ts).
    let earlier: Earlier = { previous: [], earlierTimes: [], earlierBest: [], earlierSpec: [], anchor: null, earlierUpgrades: [] };
    if (log && existsSync(log)) {
      const broken = verifyChain(log);
      if (broken !== null) fail(`snapshot log ${log} is broken at line ${broken}; it is never extended or trusted`);
      earlier = earlierOf(readSnapshots(log), pinned);
    }
    const fresh = await buildSnapshot(
      { status, escrows, census: censusPart, drift: driftPart, upgrade: upgradePart },
      { pinnedGenesis: pinned, now, sourceSha: one(a, "--source-sha") ?? null, ...earlier },
    );
    let snap: Snapshot;
    if (log) {
      mkdirSync(dirname(log), { recursive: true });
      snap = appendSnapshot(log, fresh);
    } else {
      const unhashed = { ...fresh, seq: 0, prev_hash: null };
      snap = { ...unhashed, hash: hashSnapshot(unhashed) };
    }
    mkdirSync(out, { recursive: true });
    writeFeeds(out, snap);
    writeFileSync(join(out, "index.html"), renderPage(snap));
    // The feed format, keys sorted, so pin.json has one spelling the output check can hold it to.
    writeFileSync(join(out, "pin.json"), feedText(snap.pin));
    print({ hash: snap.hash, seq: snap.seq, observed_at: snap.observed_at, trust: snap.trust, pin: snap.pin, out });
    return;
  }

  fail(`unknown command ${cmd}`);
}

function runCensus(pages: unknown[], opts: Parameters<typeof census>[1]) {
  try {
    return census(pages, opts);
  } catch (e) {
    if (e instanceof CensusRefused) fail(e.message);
    throw e;
  }
}

function insideFixture(root: string, path: string): boolean {
  const child = relative(root, path);
  return child !== "" && child !== ".." && !child.startsWith(".." + sep) && !isAbsolute(child);
}

function fixtureSpecPath(dir: string, name: string): string {
  const root = resolve(dir);
  const path = resolve(root, name);
  if (isAbsolute(name) || win32.isAbsolute(name) || !insideFixture(root, path)) {
    fail("params_spec must name a file inside the fixture directory");
  }

  let physicalRoot: string;
  let physicalPath: string;
  try {
    physicalRoot = realpathSync(root);
    physicalPath = realpathSync(path);
  } catch (error) {
    fail(`cannot read fixture params_spec: ${(error as Error).message}`);
  }
  if (!insideFixture(physicalRoot, physicalPath)) {
    fail("params_spec must name a file inside the fixture directory");
  }
  return physicalPath;
}

/**
 * Drift for one fixture directory at the time given. The spec is --spec, or meta.params_spec
 * relative to the directory, read only when it is a regular file (src/files.ts).
 */
async function driftFor(src: FixtureSource, dir: string, specPath: string | undefined, now: string) {
  const name = src.data.meta.params_spec;
  if (specPath === undefined && !name) fail(`no --spec and no params_spec in ${dir}/meta.json`);
  const rel = specPath ?? fixtureSpecPath(dir, name!);
  let bytes: Buffer;
  try {
    bytes = readRegularFile(rel);
  } catch (e) {
    fail(`cannot read spec ${rel}: ${(e as Error).message}`);
  }
  try {
    // Only the bundled, byte-identical copies retain the original report label.
    // The label is never a read path. Overrides always identify their actual file.
    const file = "flop-protocol-params.excerpt.yaml";
    const bundled = specPath === undefined && name === file && rel === resolve(dir, file)
      && (rel === join(PKG, "fixtures", "drift-seeded", file)
        || rel === join(PKG, "fixtures", "drift-all-match", file))
      && createHash("sha256").update(bytes).digest("hex") === "43286e74dd313d47a88d32c8c4033685d784d65d0dd00cf5ef818136167c0cf7";
    return drift(bytes.toString("utf8"), await src.runtimeConstants(), {
      observedAt: now,
      trust: src.trust,
      // Relative to the package, so the report is the same in any clone.
      specSource: bundled ? "fixtures/params/" + file : relative(PKG, resolve(rel)),
    });
  } catch (e) {
    if (e instanceof DriftSpecError) fail(e.message);
    throw e;
  }
}

main().catch((e) => fail((e as Error).message));
