// Pure offline helper for DaRegistry.BlobRegistered + ComputeChannel.SessionEvidenceRegistered fees.
import { heightFromText } from "./height.js";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { SYSTEM_EVENTS_KEY } from "./channel-cost/recordings.js";
import { groupEventsByExtrinsic } from "./extrinsic-events.js";
import { readRegularFile } from "./files.js";
import { own } from "./own.js";
import { answerCall, paymentCalls } from "./payment-check.js";
import { decodeBlockEvents, reviewedGenesisOf, runtimeOfBlock, type BlockEvents } from "./scale/block.js";
import { units } from "./units.js";
import { UPGRADE_KEYS } from "./upgrade-watch.js";

const HASH32 = /^0x[0-9a-f]{64}$/;
const HEX_BYTES = /^0x(?:[0-9a-f]{2})+$/;
const DEC_UINT = /^(0|[1-9]\d{0,38})$/;
const PKG_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));

const BOOKKEEPING_EVENTS = new Set([
  "Balances.Withdraw",
  "Balances.Deposit",
  "TransactionPayment.TransactionFeePaid",
  "System.ExtrinsicSuccess",
]);

type BlockEvent = Extract<BlockEvents, { decoded: true }>["events"][number];
export type EvidenceEvent = Pick<BlockEvent, "index" | "pallet" | "event" | "phase" | "fields">;

export interface EvidenceFeeRow {
  extrinsic: number;
  actualFeeRaw: string;
  tipRaw: string;
  excludingTipRaw: string;
  excludingTipFlop: string;
  withdrawnRaw: string;
  refundedRaw: string;
  upfrontExcludingTipRaw: string;
  upfrontExcludingTipFlop: string;
}

export interface EvidenceFeeSummary {
  height: number | string;
  rows: EvidenceFeeRow[];
  uniqueFinalExcludingTipRaw: string | null;
  uniqueUpfrontExcludingTipRaw: string | null;
}

export interface EvidenceFeeBundleReport extends EvidenceFeeSummary {
  height: number;
  block: string;
  parent: string;
  genesis: string;
  specName: string;
  specVersion: number;
}

function asRecord(v: unknown, label: string): Record<string, unknown> {
  if (!v || typeof v !== "object" || Array.isArray(v)) throw Error(`expected object for ${label}`);
  return v as Record<string, unknown>;
}

function asHash(v: unknown, label: string): string {
  if (typeof v !== "string" || !HASH32.test(v)) throw Error(`invalid 32-byte hash for ${label}`);
  return v;
}

function asHexBytes(v: unknown, label: string): Buffer {
  if (typeof v !== "string" || !HEX_BYTES.test(v)) throw Error(`invalid hex bytes for ${label}`);
  return Buffer.from(v.slice(2), "hex");
}

function asUint128(v: unknown, label: string): bigint {
  if (typeof v !== "string" || !DEC_UINT.test(v) || BigInt(v) >= 1n << 128n) {
    throw Error(`expected unsigned u128 string for ${label}`);
  }
  return BigInt(v);
}

function eventName(e: EvidenceEvent): string {
  return `${e.pallet}.${e.event}`;
}

function isEvidenceExtrinsic(events: readonly EvidenceEvent[]): boolean {
  const domain = events.map(eventName).filter((n) => !BOOKKEEPING_EVENTS.has(n));
  return domain.length === 2 && domain.at(0) === "DaRegistry.BlobRegistered" && domain.at(1) === "ComputeChannel.SessionEvidenceRegistered";
}

function oneMatch(matches: readonly EvidenceEvent[], context: string, label: string): EvidenceEvent {
  if (matches.length !== 1) throw Error(`${context}: expected one ${label}, found ${matches.length}`);
  return matches.at(0)!;
}

/**
 * Classifies successful `DaRegistry.BlobRegistered + ComputeChannel.SessionEvidenceRegistered` extrinsics,
 * computing both post-refund final fee (`excludingTipRaw`) and upfront withdrawal (`upfrontExcludingTipRaw`).
 */
export function analyzeEvidenceFees(events: readonly EvidenceEvent[], height: number | string, callCount?: number): EvidenceFeeSummary {
  const groups = groupEventsByExtrinsic(events, height, undefined, callCount);
  const rows: EvidenceFeeRow[] = [];
  for (const [extrinsic, exEvents] of [...groups].sort(([a], [b]) => a - b)) {
    if (exEvents.some((e) => eventName(e) === "System.ExtrinsicFailed")) continue;
    if (!isEvidenceExtrinsic(exEvents)) continue;
    const context = `block ${height} extrinsic ${extrinsic}`;
    oneMatch(exEvents.filter((e) => eventName(e) === "System.ExtrinsicSuccess"), context, "System.ExtrinsicSuccess");
    const fee = oneMatch(
      exEvents.filter((e) => eventName(e) === "TransactionPayment.TransactionFeePaid"),
      context,
      "TransactionPayment.TransactionFeePaid",
    );
    const feeFields = asRecord(fee.fields, `${context} fee.fields`);
    const payer = own(feeFields, "who");
    if (typeof payer !== "string") throw Error(`${context}: missing fee payer`);
    const actual = asUint128(own(feeFields, "actual_fee"), `${context} actual_fee`);
    const tip = asUint128(own(feeFields, "tip"), `${context} tip`);
    if (actual < tip) throw Error(`${context}: actual fee below tip`);
    const ownCash = (e: EvidenceEvent, fullName: string) =>
      eventName(e) === fullName && own(asRecord(e.fields, `${context} cash.fields`), "who") === payer;
    const withdrawal = oneMatch(exEvents.filter((e) => ownCash(e, "Balances.Withdraw")), context, "payer Balances.Withdraw");
    const refund = oneMatch(exEvents.filter((e) => ownCash(e, "Balances.Deposit")), context, "payer Balances.Deposit");
    const withdrawn = asUint128(own(asRecord(withdrawal.fields, "withdraw.fields"), "amount"), `${context} withdrawn`);
    const refunded = asUint128(own(asRecord(refund.fields, "deposit.fields"), "amount"), `${context} refunded`);
    if (withdrawn - refunded !== actual) {
      throw Error(`${context}: withdrawal minus refund differs from actual fee`);
    }
    const excludingTip = actual - tip;
    const upfrontExcludingTip = withdrawn - tip;
    rows.push({
      extrinsic,
      actualFeeRaw: actual.toString(),
      tipRaw: tip.toString(),
      excludingTipRaw: excludingTip.toString(),
      excludingTipFlop: units(excludingTip),
      withdrawnRaw: withdrawn.toString(),
      refundedRaw: refunded.toString(),
      upfrontExcludingTipRaw: upfrontExcludingTip.toString(),
      upfrontExcludingTipFlop: units(upfrontExcludingTip),
    });
  }
  const uniqueFinal = new Set(rows.map((r) => r.excludingTipRaw));
  const uniqueUpfront = new Set(rows.map((r) => r.upfrontExcludingTipRaw));
  return {
    height,
    rows,
    uniqueFinalExcludingTipRaw: uniqueFinal.size === 1 ? [...uniqueFinal].at(0)! : null,
    uniqueUpfrontExcludingTipRaw: uniqueUpfront.size === 1 ? [...uniqueUpfront].at(0)! : null,
  };
}

/** Extracts SessionEvidenceRegistered fee summary from a verified testnet payment bundle. */
export function evidenceFeeFromBundle(dir: string): EvidenceFeeBundleReport {
  const { calls } = paymentCalls(dir);
  const vectors = calls.filter((c) => c.method === "state_getStorage" && c.params.at(0) === SYSTEM_EVENTS_KEY);
  const vector = vectors.at(0);
  if (vectors.length !== 1 || !vector) throw Error("expected one System.Events vector in evidence recording");
  const block = asHash(vector.params.at(1), "events block hash");
  const header = asRecord(answerCall(calls, "chain_getHeader", block)?.result, "chain_getHeader");
  const hdrNum = own(header, "number");
  const height = heightFromText(hdrNum);
  if (height === null) throw Error("invalid header height");
  const parent = asHash(own(header, "parentHash"), "header.parentHash");
  const anchor = answerCall(calls, "chain_getBlockHash", height);
  if (parent === block || (anchor && anchor.result !== block)) throw Error("block anchor mismatch");
  const previous = answerCall(calls, "chain_getBlockHash", height - 1);
  if (previous && previous.result !== parent) throw Error("parent anchor mismatch");
  const genesis = asHash(answerCall(calls, "chain_getBlockHash", 0)?.result, "genesis hash");
  if (genesis !== reviewedGenesisOf("flop-testnet")) throw Error("expected testnet genesis");
  const marker = asHexBytes(answerCall(calls, "state_getStorage", UPGRADE_KEYS.lastRuntimeUpgrade, block)?.result, "LastRuntimeUpgrade");
  const runtime = runtimeOfBlock(marker, genesis);
  if (!runtime.found) throw Error(runtime.refused);
  if (runtime.reviewed.specName !== "flop-testnet") throw Error("invalid testnet execution marker");
  const metadata = answerCall(calls, "state_getMetadata", parent);
  if (!metadata) throw Error("missing metadata at exact parent");
  const versionCall = answerCall(calls, "state_getRuntimeVersion", parent);
  if (versionCall) {
    const version = asRecord(versionCall.result, "state_getRuntimeVersion");
    if (own(version, "specName") !== runtime.reviewed.specName || own(version, "specVersion") !== runtime.reviewed.specVersion) {
      throw Error("parent runtime disagrees with execution marker");
    }
  }
  const bodyCall = answerCall(calls, "chain_getBlock", block);
  let callCount: number | undefined;
  if (bodyCall && bodyCall.result !== null) {
    const blk = asRecord(own(asRecord(bodyCall.result, "chain_getBlock"), "block"), "chain_getBlock.block");
    const exts = own(blk, "extrinsics");
    if (!Array.isArray(exts)) throw Error("invalid block extrinsics");
    callCount = exts.length;
  }
  const decoded = decodeBlockEvents({
    specName: runtime.reviewed.specName,
    specVersion: runtime.reviewed.specVersion,
    genesisHash: genesis,
    lastRuntimeUpgrade: marker,
    metadata: asHexBytes(metadata.result, "parent metadata"),
    shapeText: readRegularFile(join(PKG_ROOT, runtime.reviewed.shapeFile)).toString("utf8"),
    events: asHexBytes(vector.result, "System.Events"),
  });
  if (!decoded.decoded) throw Error(decoded.refused);
  const summary = analyzeEvidenceFees(decoded.events, height, callCount);
  return {
    ...summary,
    height,
    block,
    parent,
    genesis,
    specName: runtime.reviewed.specName,
    specVersion: runtime.reviewed.specVersion,
  };
}
