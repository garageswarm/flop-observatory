// Offline stuck-escrow reader and nested bundle verification for FLOP testnet Phase 1 recordings.
// Reads saved recordings only (zero network access, zero signing). Enforces RULES.md single-page
// key listing semantics ([prefix, count, null, F], count 1..1000, full count -> UNKNOWN), the
// Closed escrow trap, and strict fail-closed handling for incomplete or undecodable records.
// A listing shows the channels still in state. A channel removed from state leaves no trace in it, so
// what one page holds is reported apart from the totals, and the totals stay UNKNOWN.
import { createHash } from "node:crypto";
import { JsonNumberToken } from "./json-number.js";
import { heightFromText, isBoundedInteger } from "./height.js";
import { lstatSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { readRegularFile } from "./files.js";
import { TESTNET_RPC_URL } from "./network-profile.js";
import { own } from "./own.js";
import { readAnsweredRecording, type AnsweredCall } from "./recording-reader.js";
import {
  REVIEWED_CHANNEL_DECODERS,
  channelDecoderApproved,
  decodeConstantValue,
  decodeStorageValue,
  escrowAccountOf,
  isDigest,
  isHash32,
  runtimeOfBlock,
  sourceEntry,
  storageKeyOf,
  storagePrefixOf,
} from "./scale/block.js";
import { sumsOf } from "./sums.js";
import { strictJson } from "./transport.js";
import { UPGRADE_KEYS } from "./upgrade-watch.js";

const PKG_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));

export const STUCK_ESCROW_SCHEMA = "flop-observatory/stuck-escrow@1";
export const STUCK_ESCROW_BUNDLE_SCHEMA = "flop-observatory/stuck-escrow-bundle@0";

/** One reviewed population: every channel in state at one block, before any was removed. */
export type ReviewedPopulation = Readonly<{
  genesisHash: string;
  specName: string;
  specVersion: number;
  finalizedHash: string;
  /** The sha256 of the recording's top-level SHA256SUMS. */
  recordingSha256: string;
  /** One pair for each channel, in the order of the storage keys: the sha256 of the key and of the value. */
  preLoss: readonly (readonly [keySha256: string, valueSha256: string])[];
}>;

/** The reviewed populations. Empty: none has been reviewed, so every total stays UNKNOWN. */
export const REVIEWED_POPULATIONS: readonly ReviewedPopulation[] = Object.freeze([]);

const HASH32 = /^0x[0-9a-f]{64}$/;
const HEX_BYTES = /^0x(?:[0-9a-f]{2})*$/;
const DEC_UINT = /^(?:0|[1-9]\d*)$/;

export type BatchAnswer = { read: true; values: Map<string, Uint8Array | null> } | { read: false; refused: string };

const isRecord = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);

function hexToBytes(hex: string): Uint8Array {
  if (!HEX_BYTES.test(hex)) throw new Error("expected even lowercase 0x hex bytes");
  return Uint8Array.from(Buffer.from(hex.slice(2), "hex"));
}

function bytesToHex(bytes: Uint8Array): string {
  return "0x" + Buffer.from(bytes).toString("hex");
}

function readUtf8Regular(path: string): string {
  return readRegularFile(path).toString("utf8");
}

/** Verifies one state_queryStorageAt answer strictly: one set for blockHash with each asked key once. */
export function readBatchAnswer(result: unknown, asked: readonly string[], blockHash: string): BatchAnswer {
  const refuse = (why: string): BatchAnswer => ({ read: false, refused: `the batch at ${blockHash} is refused: ${why}` });
  if (new Set(asked).size !== asked.length) return refuse("the keys asked hold one twice");
  if (!Array.isArray(result)) return refuse("the answer is not a list of sets");
  if (result.length !== 1) return refuse(`the answer holds ${result.length} sets, not exactly one`);
  const set: unknown = result.at(0);
  if (!isRecord(set) || Object.keys(set).sort().join(",") !== "block,changes") return refuse("the set must hold exactly block and changes");
  if (set.block !== blockHash) return refuse(`the set is for block ${JSON.stringify(set.block)}, not the block asked`);
  if (!Array.isArray(set.changes)) return refuse("the changes are not a list");
  const wanted = new Set(asked);
  const values = new Map<string, Uint8Array | null>();
  for (const [idx, pair] of set.changes.entries()) {
    if (!Array.isArray(pair) || pair.length !== 2) return refuse(`change ${idx} is not a pair of a key and a value`);
    const key: unknown = pair.at(0);
    const val: unknown = pair.at(1);
    if (typeof key !== "string" || !wanted.has(key)) return refuse(`change ${idx} lists a key not asked`);
    if (values.has(key)) return refuse(`change ${idx} lists the key ${key} twice`);
    if (val !== null && (typeof val !== "string" || !HEX_BYTES.test(val))) return refuse(`change ${idx} has a value that is neither 0x hex nor null`);
    values.set(key, val === null ? null : hexToBytes(val));
  }
  for (const k of asked) if (!values.has(k)) return refuse(`the answer lacks the key asked ${k}`);
  return { read: true, values };
}

/** Collects sorted regular files in a nested stuck-escrow bundle folder for sumsOf. */
export function collectBundleFiles(dir: string): readonly (readonly [string, Uint8Array])[] {
  const root = resolve(dir);
  const rootStat = lstatSync(root);
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) throw new Error(`bundle folder ${dir} must be a real directory`);
  const entries: [string, Uint8Array][] = [];

  const pushFile = (rel: string): void => {
    const abs = join(root, rel);
    const st = lstatSync(abs);
    if (st.isSymbolicLink() || !st.isFile()) throw new Error(`bundle entry ${rel} must be a regular non-symlink file`);
    entries.push([rel, readRegularFile(abs)]);
  };

  const listsDir = join(root, "lists");
  const runsDir = join(root, "runs");
  const topNames = readdirSync(root).sort();
  for (const name of topNames) {
    if (name === "SHA256SUMS") continue;
    if (name === "bundle.json") {
      pushFile("bundle.json");
    } else if (name === "lists") {
      const st = lstatSync(listsDir);
      if (st.isSymbolicLink() || !st.isDirectory()) throw new Error("lists must be a real directory");
      for (const f of readdirSync(listsDir).sort()) {
        if (!f.endsWith(".json")) throw new Error(`unexpected file in lists/: ${f}`);
        pushFile(`lists/${f}`);
      }
    } else if (name === "runs") {
      const st = lstatSync(runsDir);
      if (st.isSymbolicLink() || !st.isDirectory()) throw new Error("runs must be a real directory");
      for (const stage of readdirSync(runsDir).sort()) {
        const stageDir = join(runsDir, stage);
        const sStat = lstatSync(stageDir);
        if (sStat.isSymbolicLink() || !sStat.isDirectory()) throw new Error(`runs/${stage} must be a real directory`);
        for (const f of readdirSync(stageDir).sort()) {
          pushFile(`runs/${stage}/${f}`);
        }
      }
    } else {
      throw new Error(`unexpected entry in stuck-escrow bundle: ${name}`);
    }
  }
  entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return entries;
}

/** Verifies top-level nested SHA256SUMS (written by sumsOf) and returns its text. */
export function verifyBundleSums(dir: string): string {
  const sumsPath = join(dir, "SHA256SUMS");
  const files = collectBundleFiles(dir);
  const actual = sumsOf(files);
  const expected = readUtf8Regular(sumsPath);
  if (actual !== expected) throw new Error("top-level SHA256SUMS mismatch in stuck-escrow bundle");
  return actual;
}

export interface StateBucketSummary {
  count: number | null;
  opening_deposit_raw: string | null;
  excluded_from_held?: true;
}

export interface ExpiryBucketSummary {
  count: number | null;
  opening_deposit_raw: string | null;
  rule_status: "deadline_field_in_state" | "observable_boundary_runtime_rule_unknown";
  rule_detail: string;
}

export interface ExpiredChannelDetail {
  channel_id: string;
  state: "PendingAck" | "Open" | "Settling";
  buckets: string[];
  opened_at: number;
  last_attested_at: number;
  deadline: number | null;
  opening_deposit_raw: string;
}

/** What this page of the listing holds for one state or bucket. Never a total. */
export interface ListingObservation {
  keys_listed: number | null;
  opening_deposits_sum_raw: string | null;
}

export interface ListingObservations {
  pending_ack: ListingObservation;
  open: ListingObservation;
  settling: ListingObservation;
  closed: ListingObservation;
  expiry_buckets: {
    pending_ack_past_deadline: ListingObservation;
    settling_past_challenge_end: ListingObservation;
    open_past_sla_max_duration: ListingObservation;
    open_past_reattest_every: ListingObservation;
    open_past_max_unconsented: ListingObservation;
  };
  expired_open_ids: string[] | null;
  note: typeof LISTING_NOTE;
}

const LISTING_NOTE = "Channels removed from state are not counted.";

export interface StuckEscrowReport {
  schema: typeof STUCK_ESCROW_SCHEMA;
  trust: "fixture";
  trust_note: string;
  network: "testnet";
  genesis: string;
  finalized_height: number;
  finalized_hash: string;
  parent_hash: string;
  runtime: { specName: string; specVersion: number };
  metadata_sha256: string;
  escrow_account: string;
  constants: {
    ack_window_blocks: number;
    max_unconsented_session_blocks: number;
  };
  scan: {
    complete: boolean;
    count_limit: number;
    keys_listed: number;
    keys_decoded: number;
    keys_absent: number;
    keys_undecodable: number;
    truncation_reason: string | null;
  };
  /** Whether the listing is known to hold every channel: "reviewed" only for a reviewed population. */
  retention: "unresolved" | "reviewed";
  by_state: {
    pending_ack: StateBucketSummary;
    open: StateBucketSummary;
    settling: StateBucketSummary;
    closed: StateBucketSummary;
    non_closed: StateBucketSummary;
  };
  expiry_buckets: {
    pending_ack_past_deadline: ExpiryBucketSummary;
    settling_past_challenge_end: ExpiryBucketSummary;
    open_past_sla_max_duration: ExpiryBucketSummary;
    open_past_reattest_every: ExpiryBucketSummary;
    open_past_max_unconsented: ExpiryBucketSummary;
  };
  listing_observations: ListingObservations;
  escrow_account_balance: {
    stored: boolean;
    free_raw: string | null;
    reserved_raw: string | null;
    frozen_raw: string | null;
    note: string;
  };
  totals: null;
  totals_reason: string;
  expired_channels?: ExpiredChannelDetail[];
}

function readStage(bundleDir: string, stage: string, rpc: string): AnsweredCall[] {
  const listPath = join(bundleDir, "lists", `${stage}.json`);
  const runDir = join(bundleDir, "runs", stage);
  const listText = readUtf8Regular(listPath);
  const files = {
    SHA256SUMS: readUtf8Regular(join(runDir, "SHA256SUMS")),
    "run.json": readUtf8Regular(join(runDir, "run.json")),
    "tape.jsonl": readUtf8Regular(join(runDir, "tape.jsonl")),
  };
  const judged = readAnsweredRecording(files, listText, `rpc ${rpc}`, stage);
  if (!judged.usable) throw new Error(`${stage}: ${judged.refused.join(", ")}`);
  return judged.calls;
}

function bundleInteger(v: unknown): number | null {
  return v instanceof JsonNumberToken ? heightFromText(v.text, "decimal") : null;
}

function readU32Field(obj: Record<string, unknown>, field: string): number | null {
  const v = own(obj, field);
  return isBoundedInteger(v, 0, 0xffffffff) ? v : null;
}

function readRawU128Field(obj: Record<string, unknown>, field: string): string | null {
  const v = own(obj, field);
  return typeof v === "string" && DEC_UINT.test(v) ? v : null;
}

const POPULATION_KEYS: readonly string[] = ["genesisHash", "specName", "specVersion", "finalizedHash", "recordingSha256", "preLoss"];

/** A preLoss list as pairs of digests, each read once, or null when any part of it is malformed. */
function digestPairs(value: unknown): [string, string][] | null {
  if (!Array.isArray(value)) return null;
  const pairs: [string, string][] = [];
  for (const item of value as unknown[]) {
    if (!Array.isArray(item) || item.length !== 2) return null;
    const [key, stored] = item as unknown[];
    if (!isDigest(key) || !isDigest(stored)) return null;
    pairs.push([key, stored]);
  }
  return pairs;
}

/**
 * Whether the list holds one reviewed population of exactly this recording, and that population is the
 * listing, key by key and value by value. One malformed entry spoils the whole list, and a well formed
 * entry of another recording point is passed over.
 */
function populationReviewed(
  populations: readonly ReviewedPopulation[],
  at: { genesisHash: string; specName: string; specVersion: number; finalizedHash: string; recordingSha256: string },
  listed: readonly (readonly [string, string])[],
): boolean {
  if (!Array.isArray(populations)) return false;
  let same = 0;
  let bound = false;
  for (const raw of populations as readonly unknown[]) {
    const entry = sourceEntry(raw, POPULATION_KEYS);
    if (entry === null || !isHash32(entry.get("finalizedHash")) || !isDigest(entry.get("recordingSha256"))) return false;
    const preLoss = digestPairs(entry.get("preLoss"));
    if (preLoss === null) return false;
    if (entry.get("genesisHash") !== at.genesisHash || entry.get("specName") !== at.specName ||
        entry.get("specVersion") !== at.specVersion || entry.get("finalizedHash") !== at.finalizedHash) continue;
    same++;
    bound = entry.get("recordingSha256") === at.recordingSha256 && preLoss.length === listed.length &&
      preLoss.every(([key, stored], i) => key === listed.at(i)?.[0] && stored === listed.at(i)?.[1]);
  }
  return same === 1 && bound;
}

const sha256 = (bytes: Uint8Array | string): string => createHash("sha256").update(bytes).digest("hex");

/**
 * Reads a saved Phase 1 stuck-escrow recording bundle and returns deterministic summary stats. The totals
 * have values only when reviewedPopulations holds the population of this exact recording. The command
 * passes REVIEWED_POPULATIONS and nothing else.
 */
export function checkStuckEscrow(
  recordingDir: string,
  reviewedPopulations: readonly ReviewedPopulation[],
  opts?: { listExpiredIds?: boolean },
): StuckEscrowReport {
  const recordingSha256 = sha256(verifyBundleSums(recordingDir));

  const bundleBytes = readRegularFile(join(recordingDir, "bundle.json"));
  const parsedBundle = strictJson(bundleBytes, true);
  if ("problem" in parsedBundle || !isRecord(parsedBundle.value)) {
    throw new Error(`bundle.json is invalid: ${"problem" in parsedBundle ? parsedBundle.problem : "not an object"}`);
  }
  const bundle = parsedBundle.value;
  if (own(bundle, "schema") !== STUCK_ESCROW_BUNDLE_SCHEMA) {
    throw new Error(`unexpected bundle.json schema: ${JSON.stringify(own(bundle, "schema"))}`);
  }
  const rpc = own(bundle, "rpc");
  if (rpc !== TESTNET_RPC_URL) throw new Error(`unexpected bundle rpc endpoint: ${JSON.stringify(rpc)}`);
  const runsVal = own(bundle, "runs");
  if (!Array.isArray(runsVal) || runsVal.some((x) => typeof x !== "string")) {
    throw new Error("bundle.json runs must be a list of stage names");
  }
  const listedStages = runsVal as string[];
  const listDirFiles = readdirSync(join(recordingDir, "lists")).filter((f) => f.endsWith(".json")).map((f) => f.slice(0, -5)).sort();
  const runDirs = readdirSync(join(recordingDir, "runs")).sort();
  const sortedStages = [...listedStages].sort();
  if (sortedStages.join(",") !== listDirFiles.join(",") || sortedStages.join(",") !== runDirs.join(",")) {
    throw new Error("bundle.json runs disagrees with lists/ or runs/ directory contents");
  }
  if (listedStages.some((n) => n !== "keys" && n.startsWith("keys"))) throw new Error("bundle.json lists more than one keys stage");

  const stagesRead = new Map<string, AnsweredCall[]>();
  const stageCalls = (stage: string): AnsweredCall[] => {
    const calls = stagesRead.get(stage) ?? readStage(recordingDir, stage, rpc);
    stagesRead.set(stage, calls);
    return calls;
  };

  // Validate required stages: anchor, head-header, head, parent-metadata, keys, escrow-account.
  const anchorCalls = stageCalls("anchor");
  if (anchorCalls.filter((c) => c.method === "chain_getBlockHash" && c.params.at(0) === 0).length > 1) {
    throw new Error("anchor stage holds more than one genesis answer");
  }
  if (anchorCalls.filter((c) => c.method === "chain_getFinalizedHead").length > 1) {
    throw new Error("anchor stage holds more than one finalized head");
  }
  const genesisCall = anchorCalls.find((c) => c.method === "chain_getBlockHash" && c.params.length === 1 && c.params.at(0) === 0);
  const finHeadCall = anchorCalls.find((c) => c.method === "chain_getFinalizedHead" && c.params.length === 0);
  const genesis = genesisCall?.result;
  const finalizedHash = finHeadCall?.result;
  if (typeof genesis !== "string" || !HASH32.test(genesis) || typeof finalizedHash !== "string" || !HASH32.test(finalizedHash)) {
    throw new Error("anchor stage missing valid genesis or finalized head hash");
  }

  const headerCalls = stageCalls("head-header");
  const headerCall = headerCalls.find((c) => c.method === "chain_getHeader" && c.params.at(0) === finalizedHash);
  if (!headerCall || !isRecord(headerCall.result)) throw new Error("head-header stage missing header for finalized hash");
  const headerNumRaw = own(headerCall.result, "number");
  const parentHash = own(headerCall.result, "parentHash");
  const finalizedHeight = heightFromText(headerNumRaw);
  if (finalizedHeight === null || typeof parentHash !== "string" || !HASH32.test(parentHash)) {
    throw new Error("head-header stage returned invalid block number or parentHash");
  }
  if (!isBoundedInteger(finalizedHeight, 1)) {
    throw new Error(`invalid finalized block height: ${finalizedHeight}`);
  }

  const headCalls = stageCalls("head");
  const heightHash = headCalls.find((c) => c.method === "chain_getBlockHash" && c.params.at(0) === finalizedHeight)?.result;
  if (heightHash !== finalizedHash) throw new Error(`head height ${finalizedHeight} hash disagrees with finalized head ${finalizedHash}`);
  const lruRes = headCalls.find((c) => c.method === "state_getStorage" && c.params.at(0) === UPGRADE_KEYS.lastRuntimeUpgrade && c.params.at(1) === finalizedHash)?.result;
  if (typeof lruRes !== "string" || !HEX_BYTES.test(lruRes) || lruRes === "0x") {
    throw new Error("head stage missing valid System.LastRuntimeUpgrade bytes");
  }
  const lruBytes = hexToBytes(lruRes);
  const execRuntime = runtimeOfBlock(lruBytes, genesis);
  if (!execRuntime.found) throw new Error(execRuntime.refused);
  if (execRuntime.reviewed.specName !== "flop-testnet" || execRuntime.reviewed.genesisHash !== genesis) {
    throw new Error("recorded block runtime is not reviewed for flop-testnet");
  }

  const metaCalls = stageCalls("parent-metadata");
  const metaHex = metaCalls.find((c) => c.method === "state_getMetadata" && c.params.at(0) === parentHash)?.result;
  if (typeof metaHex !== "string" || !HEX_BYTES.test(metaHex) || metaHex === "0x") {
    throw new Error("parent-metadata stage missing valid metadata bytes");
  }
  const metaBytes = hexToBytes(metaHex);
  const shapeText = readUtf8Regular(join(PKG_ROOT, execRuntime.reviewed.shapeFile));
  const pinInput = {
    specName: execRuntime.reviewed.specName,
    specVersion: execRuntime.reviewed.specVersion,
    genesisHash: genesis,
    metadata: metaBytes,
    lastRuntimeUpgrade: lruBytes,
    shapeText,
  };

  const prefixRes = storagePrefixOf({ ...pinInput, pallet: "ComputeChannel", entry: "Channels" });
  if (!prefixRes.derived) throw new Error(prefixRes.refused);
  if (prefixRes.hashers.length !== 1 || prefixRes.hashers.at(0) !== "Blake2_128Concat") {
    throw new Error(`unexpected ComputeChannel.Channels hashers: ${prefixRes.hashers.join(",")}`);
  }
  const expectedPrefixHex = bytesToHex(prefixRes.prefix);
  const escrowAccount = escrowAccountOf(pinInput);
  if (escrowAccount === null) throw new Error("unable to derive ComputeChannel.PalletId escrow account from pinned metadata");

  const ackConst = decodeConstantValue({ ...pinInput, constant: "AckWindow", pallet: "ComputeChannel" });
  if (!ackConst.decoded || typeof ackConst.value !== "number") throw new Error("failed to decode ComputeChannel.AckWindow");
  const maxUnconsentedConst = decodeConstantValue({ ...pinInput, constant: "MaxUnconsentedSessionBlocks", pallet: "ComputeChannel" });
  if (!maxUnconsentedConst.decoded || typeof maxUnconsentedConst.value !== "number") {
    throw new Error("failed to decode ComputeChannel.MaxUnconsentedSessionBlocks");
  }

  // Validate the single-page state_getKeysPaged call strictly against RULES.md 977-985.
  const keysCalls = stageCalls("keys");
  if (keysCalls.length !== 1) throw new Error(`keys stage must hold exactly 1 call, found ${keysCalls.length}`);
  const keysCall = keysCalls.at(0)!;
  if (keysCall.method !== "state_getKeysPaged" || keysCall.params.length !== 4) {
    throw new Error("keys stage call must be state_getKeysPaged([prefix, count, null, blockHash])");
  }
  const askedPrefix = keysCall.params.at(0);
  const countLimit = keysCall.params.at(1);
  const startKey = keysCall.params.at(2);
  const askedBlock = keysCall.params.at(3);
  if (askedPrefix !== expectedPrefixHex) throw new Error(`keys stage asked wrong prefix ${String(askedPrefix)}`);
  if (!isBoundedInteger(countLimit, 1, 1000)) {
    throw new Error(`keys stage count must be integer 1..1000, got ${String(countLimit)}`);
  }
  if (startKey !== null) throw new Error("keys stage start key must be null (RULES.md single-page listing)");
  if (askedBlock !== finalizedHash) throw new Error(`keys stage block hash disagrees with finalized head ${finalizedHash}`);
  if (!Array.isArray(keysCall.result)) throw new Error("keys stage result is not a list of storage keys");
  if (keysCall.result.length > countLimit) {
    throw new Error(`keys stage returned ${keysCall.result.length} keys, exceeding count asked ${countLimit}`);
  }

  const seenKeys = new Set<string>();
  const channelKeys: { keyHex: string; keyBytes: Uint8Array; channelIdBytes: Uint8Array; channelIdHex: string }[] = [];
  for (const rawKey of keysCall.result) {
    if (typeof rawKey !== "string" || !HEX_BYTES.test(rawKey)) throw new Error(`malformed listed key: ${String(rawKey)}`);
    const keyBytes = hexToBytes(rawKey);
    if (keyBytes.length !== 80) throw new Error(`listed ComputeChannel.Channels key has ${keyBytes.length} bytes, expected 80`);
    if (!rawKey.startsWith(expectedPrefixHex)) throw new Error(`listed key lacks ComputeChannel.Channels prefix: ${rawKey}`);
    if (seenKeys.has(rawKey)) throw new Error(`duplicate key in listing: ${rawKey}`);
    seenKeys.add(rawKey);
    // Both are lower case hex of one length, so the order of the text is the order of the bytes.
    if (rawKey < (channelKeys.at(-1)?.keyHex ?? "")) throw new Error(`keys stage keys are not in strictly increasing order: ${rawKey}`);
    const channelIdBytes = keyBytes.slice(48, 80);
    const rebuilt = storageKeyOf({
      ...pinInput,
      pallet: "ComputeChannel",
      entry: "Channels",
      keys: [channelIdBytes],
    });
    if (!rebuilt.derived || bytesToHex(rebuilt.key) !== rawKey) {
      throw new Error(`listed key failed byte-for-byte storageKeyOf rebuild: ${rawKey}`);
    }
    channelKeys.push({
      keyHex: rawKey,
      keyBytes,
      channelIdBytes,
      channelIdHex: bytesToHex(channelIdBytes),
    });
  }

  const complete = channelKeys.length < countLimit;
  if (own(bundle, "network") !== "testnet") {
    throw new Error(`bundle.json network disagrees with testnet: ${JSON.stringify(own(bundle, "network"))}`);
  }
  if (own(bundle, "genesis") !== genesis) {
    throw new Error("bundle.json genesis disagrees with anchor stage");
  }
  if (bundleInteger(own(bundle, "finalized_height")) !== finalizedHeight) {
    throw new Error("bundle.json finalized_height disagrees with head-header stage");
  }
  if (own(bundle, "finalized_hash") !== finalizedHash) {
    throw new Error("bundle.json finalized_hash disagrees with anchor stage");
  }
  if (own(bundle, "parent_hash") !== parentHash) {
    throw new Error("bundle.json parent_hash disagrees with head-header stage");
  }
  if (bundleInteger(own(bundle, "count_limit")) !== countLimit) {
    throw new Error("bundle.json count_limit disagrees with keys stage");
  }
  if (bundleInteger(own(bundle, "keys_returned")) !== channelKeys.length) {
    throw new Error("bundle.json keys_returned disagrees with keys stage");
  }
  if (own(bundle, "complete") !== complete) {
    throw new Error("bundle.json complete disagrees with keys stage");
  }
  const truncationReason = complete ? null : `key listing returned full count (${countLimit}); map may be cut`;

  // Decode batched channel values when listing is complete (or if channels stages were recorded).
  // Cut listings recorded with no channels stage stay UNKNOWN cleanly while still checking escrow-account.
  const valueByKey = new Map<string, Uint8Array | null>();
  const channelStageNames = listedStages.filter((n) => n === "channels" || n.startsWith("channels-")).sort();
  if (complete && channelKeys.length > 0 && channelStageNames.length === 0) {
    throw new Error("missing channels stage for non-empty keys listing");
  }
  const haveChannelStages = channelStageNames.length > 0;
  if (haveChannelStages) {
    for (const stName of channelStageNames) {
      const chCalls = stageCalls(stName);
      for (const c of chCalls) {
        if (c.method !== "state_queryStorageAt" || c.params.length !== 2 || !Array.isArray(c.params.at(0))) {
          throw new Error(`${stName}: expected state_queryStorageAt([keys, blockHash])`);
        }
        const asked = c.params.at(0) as unknown[];
        if (asked.some((x) => typeof x !== "string")) throw new Error(`${stName}: asked keys must be strings`);
        if (c.params.at(1) !== finalizedHash) throw new Error(`${stName}: asked block hash disagrees with finalized head ${finalizedHash}`);
        const batch = readBatchAnswer(c.result, asked as string[], finalizedHash);
        if (!batch.read) throw new Error(batch.refused);
        for (const [k, val] of batch.values.entries()) {
          if (valueByKey.has(k)) throw new Error(`duplicate key queried across batches: ${k}`);
          valueByKey.set(k, val);
        }
      }
    }
    if (valueByKey.size !== channelKeys.length) {
      throw new Error(`channels stage queried ${valueByKey.size} keys, expected ${channelKeys.length} listed keys`);
    }
    for (const ck of channelKeys) {
      if (!valueByKey.has(ck.keyHex)) throw new Error(`missing channel value read for listed key ${ck.keyHex}`);
    }
  }

  let keysDecoded = 0;
  let keysAbsent = 0;
  let keysUndecodable = 0;
  // Bytes nobody tried to decode, because this runtime's channel decoder has no approval. Part of keysUndecodable.
  let keysWithheld = 0;
  const decoderApproved = channelDecoderApproved(execRuntime.reviewed, REVIEWED_CHANNEL_DECODERS);

  let pendingAckCount = 0;
  let pendingAckRaw = 0n;
  let openCount = 0;
  let openRaw = 0n;
  let settlingCount = 0;
  let settlingRaw = 0n;
  let closedCount = 0;
  let closedRaw = 0n;

  let pastPendingAckCount = 0;
  let pastPendingAckRaw = 0n;
  let pastSettlingCount = 0;
  let pastSettlingRaw = 0n;
  let pastSlaDurationCount = 0;
  let pastSlaDurationRaw = 0n;
  let pastReattestCount = 0;
  let pastReattestRaw = 0n;
  let pastUnconsentedCount = 0;
  let pastUnconsentedRaw = 0n;

  const expiredDetails: ExpiredChannelDetail[] = [];
  const fHeight = BigInt(finalizedHeight);
  const maxUnconsented = BigInt(maxUnconsentedConst.value);

  if (haveChannelStages) {
    for (const ck of channelKeys) {
      const answer = valueByKey.get(ck.keyHex) ?? null;
      if (answer !== null && !decoderApproved) {
        keysUndecodable++;
        keysWithheld++;
        continue;
      }
    const dec = decodeStorageValue({
      ...pinInput,
      pallet: "ComputeChannel",
      entry: "Channels",
      keys: [ck.channelIdBytes],
      key: ck.keyBytes,
      answer,
    });
    if (!dec.decoded) {
      keysUndecodable++;
      continue;
    }
    if (!dec.stored) {
      keysAbsent++;
      continue;
    }
    if (!isRecord(dec.value)) {
      keysUndecodable++;
      continue;
    }
    const ch = dec.value;
    const escrowStr = readRawU128Field(ch, "escrow");
    const openedAt = readU32Field(ch, "opened_at");
    const lastAttestedAt = readU32Field(ch, "last_attested_at");
    const slaRaw = own(ch, "sla");
    const stateRaw = own(ch, "state");
    if (escrowStr === null || openedAt === null || lastAttestedAt === null || !isRecord(slaRaw) || !isRecord(stateRaw)) {
      keysUndecodable++;
      continue;
    }
    const maxDuration = readU32Field(slaRaw, "max_duration");
    const reattestEvery = readU32Field(slaRaw, "reattest_every");
    const variant = own(stateRaw, "variant");
    const fields = own(stateRaw, "fields");
    if (maxDuration === null || reattestEvery === null || typeof variant !== "string") {
      keysUndecodable++;
      continue;
    }
    const escrow = BigInt(escrowStr);
    keysDecoded++;

    if (variant === "Closed") {
      closedCount++;
      closedRaw += escrow;
      continue;
    }

    if (variant === "PendingAck") {
      const ackDeadline = isRecord(fields) ? readU32Field(fields, "ack_deadline") : null;
      if (ackDeadline === null) {
        keysUndecodable++;
        keysDecoded--;
        continue;
      }
      pendingAckCount++;
      pendingAckRaw += escrow;
      if (fHeight > BigInt(ackDeadline)) {
        pastPendingAckCount++;
        pastPendingAckRaw += escrow;
        expiredDetails.push({
          channel_id: ck.channelIdHex,
          state: "PendingAck",
          buckets: ["pending_ack_past_deadline"],
          opened_at: openedAt,
          last_attested_at: lastAttestedAt,
          deadline: ackDeadline,
          opening_deposit_raw: escrowStr,
        });
      }
    } else if (variant === "Settling") {
      const challengeEnd = isRecord(fields) ? readU32Field(fields, "challenge_end") : null;
      if (challengeEnd === null) {
        keysUndecodable++;
        keysDecoded--;
        continue;
      }
      settlingCount++;
      settlingRaw += escrow;
      if (fHeight > BigInt(challengeEnd)) {
        pastSettlingCount++;
        pastSettlingRaw += escrow;
        expiredDetails.push({
          channel_id: ck.channelIdHex,
          state: "Settling",
          buckets: ["settling_past_challenge_end"],
          opened_at: openedAt,
          last_attested_at: lastAttestedAt,
          deadline: challengeEnd,
          opening_deposit_raw: escrowStr,
        });
      }
    } else if (variant === "Open") {
      openCount++;
      openRaw += escrow;
      const openBuckets: string[] = [];
      if (maxDuration > 0 && fHeight > BigInt(openedAt) + BigInt(maxDuration)) {
        pastSlaDurationCount++;
        pastSlaDurationRaw += escrow;
        openBuckets.push("open_past_sla_max_duration");
      }
      if (reattestEvery > 0 && fHeight > BigInt(lastAttestedAt) + BigInt(reattestEvery)) {
        pastReattestCount++;
        pastReattestRaw += escrow;
        openBuckets.push("open_past_reattest_every");
      }
      if (fHeight > BigInt(openedAt) + maxUnconsented) {
        pastUnconsentedCount++;
        pastUnconsentedRaw += escrow;
        openBuckets.push("open_past_max_unconsented");
      }
      if (openBuckets.length > 0) {
        expiredDetails.push({
          channel_id: ck.channelIdHex,
          state: "Open",
          buckets: openBuckets,
          opened_at: openedAt,
          last_attested_at: lastAttestedAt,
          deadline: maxDuration > 0 ? openedAt + maxDuration : null,
          opening_deposit_raw: escrowStr,
        });
      }
    } else {
      keysUndecodable++;
      keysDecoded--;
    }
    }
  }

  // Decode System.Account for ComputeChannel.PalletId escrow module account.
  const acctKeyRes = storageKeyOf({
    ...pinInput,
    pallet: "System",
    entry: "Account",
    keys: [hexToBytes(escrowAccount)],
  });
  if (!acctKeyRes.derived) throw new Error(acctKeyRes.refused);
  const acctKeyHex = bytesToHex(acctKeyRes.key);
  const acctCalls = stageCalls("escrow-account");
  const acctCall = acctCalls.find((c) => c.method === "state_getStorage" && c.params.at(0) === acctKeyHex && c.params.at(1) === finalizedHash);
  if (!acctCall) throw new Error("escrow-account stage missing System.Account(escrowAccount) read");
  const acctAns = acctCall.result;
  if (acctAns !== null && (typeof acctAns !== "string" || !HEX_BYTES.test(acctAns))) {
    throw new Error("escrow-account stage returned invalid storage bytes");
  }
  const acctDec = decodeStorageValue({
    ...pinInput,
    pallet: "System",
    entry: "Account",
    keys: [hexToBytes(escrowAccount)],
    key: acctKeyRes.key,
    answer: acctAns === null ? null : hexToBytes(acctAns),
  });
  if (!acctDec.decoded || !isRecord(acctDec.value) || !isRecord(own(acctDec.value, "data"))) {
    throw new Error("failed to decode System.Account(escrowAccount)");
  }
  const acctData = own(acctDec.value, "data") as Record<string, unknown>;
  const freeRaw = readRawU128Field(acctData, "free");
  const reservedRaw = readRawU128Field(acctData, "reserved");
  const frozenRaw = readRawU128Field(acctData, "frozen");
  if (freeRaw === null || reservedRaw === null || frozenRaw === null) {
    throw new Error("System.Account(escrowAccount) missing balance fields");
  }

  // Two different answers to one request leave no answer, whatever stage of the bundle holds the second.
  const answers = new Map<string, string>();
  for (const stage of listedStages) {
    for (const call of stageCalls(stage)) {
      const request = JSON.stringify([call.method, call.params]);
      const result = JSON.stringify(call.result);
      if ((answers.get(request) ?? result) !== result) throw new Error(`${stage}: conflicting recorded answer for ${call.method}`);
      answers.set(request, result);
    }
  }

  const effectiveComplete = complete && keysUndecodable === 0 && keysAbsent === 0;
  const effectiveReason = !complete
    ? truncationReason
    : keysUndecodable > keysWithheld
      ? `${keysUndecodable - keysWithheld} channel record(s) failed decode`
      : keysWithheld > 0
        ? `${keysWithheld} channel record(s) withheld: unsupported record shape`
        : keysAbsent > 0
          ? `${keysAbsent} listed channel key(s) returned absent at the same finalized block`
          : null;

  const { genesisHash, specName, specVersion } = execRuntime.reviewed;
  const reviewed = decoderApproved && effectiveComplete && populationReviewed(
    reviewedPopulations,
    { genesisHash, specName, specVersion, finalizedHash, recordingSha256 },
    channelKeys.map((ck) => [sha256(ck.keyBytes), sha256(valueByKey.get(ck.keyHex) ?? new Uint8Array())] as const),
  );
  const maybeCount = (n: number): number | null => (reviewed ? n : null);
  const maybeRaw = (v: bigint): string | null => (reviewed ? v.toString() : null);

  // One row that is absent, withheld or undecodable could belong to any state, so it leaves every observation unknown.
  const classified = decoderApproved && keysDecoded === channelKeys.length;
  const observed = (n: number, sum: bigint): ListingObservation => ({
    keys_listed: classified ? n : null,
    opening_deposits_sum_raw: classified ? sum.toString() : null,
  });

  const report: StuckEscrowReport = {
    schema: STUCK_ESCROW_SCHEMA,
    trust: "fixture",
    trust_note: "Single-endpoint recorded RPC evidence from saved bundle; not consensus proof.",
    network: "testnet",
    genesis,
    finalized_height: finalizedHeight,
    finalized_hash: finalizedHash,
    parent_hash: parentHash,
    runtime: { specName: execRuntime.reviewed.specName, specVersion: execRuntime.reviewed.specVersion },
    metadata_sha256: execRuntime.reviewed.metadataSha256,
    escrow_account: escrowAccount,
    constants: {
      ack_window_blocks: ackConst.value,
      max_unconsented_session_blocks: maxUnconsentedConst.value,
    },
    scan: {
      complete: effectiveComplete,
      count_limit: countLimit,
      keys_listed: channelKeys.length,
      keys_decoded: keysDecoded,
      keys_absent: keysAbsent,
      keys_undecodable: keysUndecodable,
      truncation_reason: effectiveReason,
    },
    retention: reviewed ? "reviewed" : "unresolved",
    by_state: {
      pending_ack: { count: maybeCount(pendingAckCount), opening_deposit_raw: maybeRaw(pendingAckRaw) },
      open: { count: maybeCount(openCount), opening_deposit_raw: maybeRaw(openRaw) },
      settling: { count: maybeCount(settlingCount), opening_deposit_raw: maybeRaw(settlingRaw) },
      closed: { count: maybeCount(closedCount), opening_deposit_raw: maybeRaw(closedRaw), excluded_from_held: true },
      non_closed: {
        count: maybeCount(pendingAckCount + openCount + settlingCount),
        opening_deposit_raw: maybeRaw(pendingAckRaw + openRaw + settlingRaw),
      },
    },
    expiry_buckets: {
      pending_ack_past_deadline: {
        count: maybeCount(pastPendingAckCount),
        opening_deposit_raw: maybeRaw(pastPendingAckRaw),
        rule_status: "deadline_field_in_state",
        rule_detail: "finalized_height > state.ack_deadline",
      },
      settling_past_challenge_end: {
        count: maybeCount(pastSettlingCount),
        opening_deposit_raw: maybeRaw(pastSettlingRaw),
        rule_status: "deadline_field_in_state",
        rule_detail: "finalized_height > state.challenge_end",
      },
      open_past_sla_max_duration: {
        count: maybeCount(pastSlaDurationCount),
        opening_deposit_raw: maybeRaw(pastSlaDurationRaw),
        rule_status: "observable_boundary_runtime_rule_unknown",
        rule_detail: "sla.max_duration > 0 and finalized_height > opened_at + sla.max_duration",
      },
      open_past_reattest_every: {
        count: maybeCount(pastReattestCount),
        opening_deposit_raw: maybeRaw(pastReattestRaw),
        rule_status: "observable_boundary_runtime_rule_unknown",
        rule_detail: "sla.reattest_every > 0 and finalized_height > last_attested_at + sla.reattest_every",
      },
      open_past_max_unconsented: {
        count: maybeCount(pastUnconsentedCount),
        opening_deposit_raw: maybeRaw(pastUnconsentedRaw),
        rule_status: "observable_boundary_runtime_rule_unknown",
        rule_detail: "finalized_height > opened_at + ComputeChannel.MaxUnconsentedSessionBlocks",
      },
    },
    listing_observations: {
      pending_ack: observed(pendingAckCount, pendingAckRaw),
      open: observed(openCount, openRaw),
      settling: observed(settlingCount, settlingRaw),
      closed: observed(closedCount, closedRaw),
      expiry_buckets: {
        pending_ack_past_deadline: observed(pastPendingAckCount, pastPendingAckRaw),
        settling_past_challenge_end: observed(pastSettlingCount, pastSettlingRaw),
        open_past_sla_max_duration: observed(pastSlaDurationCount, pastSlaDurationRaw),
        open_past_reattest_every: observed(pastReattestCount, pastReattestRaw),
        open_past_max_unconsented: observed(pastUnconsentedCount, pastUnconsentedRaw),
      },
      expired_open_ids: classified ? expiredDetails.filter((d) => d.state === "Open").map((d) => d.channel_id).sort() : null,
      note: LISTING_NOTE,
    },
    escrow_account_balance: {
      stored: acctDec.stored,
      free_raw: freeRaw,
      reserved_raw: reservedRaw,
      frozen_raw: frozenRaw,
      note: "Sovereign module account balance may also hold non-channel funds such as forward bonds.",
    },
    totals: null,
    totals_reason: "UNKNOWN (Phase 1 does not read ComputeChannel.Total* counters)",
  };

  if (opts?.listExpiredIds === true && effectiveComplete && decoderApproved) {
    report.expired_channels = expiredDetails.sort((a, b) => (a.channel_id < b.channel_id ? -1 : a.channel_id > b.channel_id ? 1 : 0));
  }
  return report;
}

/** Renders a concise human-readable report while preserving UNKNOWN on missing/truncated aggregates. */
export function renderStuckEscrow(r: StuckEscrowReport): string {
  const why = r.scan.truncation_reason ?? (r.scan.complete ? "retention unresolved" : "incomplete scan");
  const fmtBucket = (label: string, b: { count: number | null; opening_deposit_raw: string | null }): string =>
    b.count === null || b.opening_deposit_raw === null
      ? `${label}: UNKNOWN (${why})`
      : `${label}: ${b.count} channels, ${b.opening_deposit_raw} raw`;
  const fmtListed = (label: string, o: ListingObservation): string =>
    `${label}: listed keys ${o.keys_listed ?? "UNKNOWN"}, sum of opening deposits ${o.opening_deposits_sum_raw === null ? "UNKNOWN" : `${o.opening_deposits_sum_raw} raw`}`;
  const seen = r.listing_observations;
  const account = r.escrow_account_balance;
  const buckets = {
    pending_ack_past_deadline: "Bucket pending_ack_past_deadline [deadline_field_in_state]",
    settling_past_challenge_end: "Bucket settling_past_challenge_end [deadline_field_in_state]",
    open_past_sla_max_duration: "Bucket open_past_sla_max_duration [runtime_rule_unknown]",
    open_past_reattest_every: "Bucket open_past_reattest_every [runtime_rule_unknown]",
    open_past_max_unconsented: "Bucket open_past_max_unconsented [runtime_rule_unknown]",
  };
  const lines = [
    `Stuck-escrow check (${r.network}, runtime ${r.runtime.specName} ${r.runtime.specVersion}, finalized #${r.finalized_height} ${r.finalized_hash})`,
    `Trust: ${r.trust} (${r.trust_note})`,
    `Scan: complete=${String(r.scan.complete)}, listed=${r.scan.keys_listed}/${r.scan.count_limit}, decoded=${r.scan.keys_decoded}, absent=${r.scan.keys_absent}, undecodable=${r.scan.keys_undecodable}`,
    `Observations of this listing at ${r.finalized_hash}`,
    fmtListed("PendingAck", seen.pending_ack),
    fmtListed("Open", seen.open),
    fmtListed("Settling", seen.settling),
    fmtListed("Closed", seen.closed),
    fmtListed(buckets.pending_ack_past_deadline, seen.expiry_buckets.pending_ack_past_deadline),
    fmtListed(buckets.settling_past_challenge_end, seen.expiry_buckets.settling_past_challenge_end),
    fmtListed(buckets.open_past_sla_max_duration, seen.expiry_buckets.open_past_sla_max_duration),
    fmtListed(buckets.open_past_reattest_every, seen.expiry_buckets.open_past_reattest_every),
    fmtListed(buckets.open_past_max_unconsented, seen.expiry_buckets.open_past_max_unconsented),
    `Open IDs (runtime_rule_unknown): ${seen.expired_open_ids === null ? "UNKNOWN" : JSON.stringify(seen.expired_open_ids)}`,
    seen.note,
    fmtBucket("PendingAck", r.by_state.pending_ack),
    fmtBucket("Open", r.by_state.open),
    fmtBucket("Settling", r.by_state.settling),
    fmtBucket("Non-Closed total", r.by_state.non_closed),
    // Only a reviewed population gives this line numbers, and they are the numbers of the reviewed listing.
    fmtBucket(r.by_state.closed.count === null ? "Closed (excluded from held sums)" : "Closed (listed keys, excluded from held sums)", r.by_state.closed),
    fmtBucket(buckets.pending_ack_past_deadline, r.expiry_buckets.pending_ack_past_deadline),
    fmtBucket(buckets.settling_past_challenge_end, r.expiry_buckets.settling_past_challenge_end),
    fmtBucket(buckets.open_past_sla_max_duration, r.expiry_buckets.open_past_sla_max_duration),
    fmtBucket(buckets.open_past_reattest_every, r.expiry_buckets.open_past_reattest_every),
    fmtBucket(buckets.open_past_max_unconsented, r.expiry_buckets.open_past_max_unconsented),
    `Escrow account (${r.escrow_account}): free=${account.free_raw ?? "UNKNOWN"} raw${account.stored ? "" : " (account not stored)"}, reserved=${account.reserved_raw ?? "UNKNOWN"} raw, frozen=${account.frozen_raw ?? "UNKNOWN"} raw`,
    `Cumulative Total* counters: ${r.totals_reason}`,
  ];
  return lines.join("\n");
}
