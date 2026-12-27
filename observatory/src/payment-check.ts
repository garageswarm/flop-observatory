import { heightFromText } from "./height.js";
import { eventsInBlock } from "./extrinsic-events.js";
import { compareFeeSplit, FEE_BASELINE, renderFeeSplit } from "./fee-split.js";
// All assertions here describe answers in one recorded RPC exchange.
import { createHash } from "node:crypto";
import { existsSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { readRegularFile } from "./files.js";
import { NATIVE_TOKEN_DECIMALS, units } from "./units.js";
import { parseZoned } from "./strict.js";
import { NEXT_FEE_MULTIPLIER_KEY, SYSTEM_EVENTS_KEY } from "./channel-cost/recordings.js";
import { readAnsweredRecording, type AnsweredCall, type RecordRun } from "./recording-reader.js";
import { REVIEWED_CHANNEL_DECODERS, STATE_CLEANUP_VERSION, channelDecoderApproved, decodeBlockEvents, escrowAccountOf, reviewedGenesisOf, runtimeOfBlock } from "./scale/block.js";
import { UPGRADE_KEYS } from "./upgrade-watch.js";
import {
  checkPaymentVoucher,
  matchStorageReadAt,
  renderVoucherLines,
  type PaymentVoucherReport,
  type VoucherAccountStatus,
  type VoucherAssetStatus,
  type VoucherCampaignReport,
  type VoucherCampaignState,
  type VoucherCloseReason,
  type VoucherConversionMode,
  type VoucherEarningSource,
  type VoucherEnvironment,
  type VoucherIndependenceReport,
  type VoucherIndependenceStatus,
  type VoucherIssuanceStatus,
  type VoucherPauseReport,
  type VoucherRoleIssuanceReport,
} from "./payment-voucher.js";
import {
  checkPaymentReceipt,
  type PaymentReceiptReport,
  type ReceiptClaim,
  type ReceiptClaimStatus,
} from "./payment-receipt.js";
export type {
  PaymentReceiptReport,
  PaymentVoucherReport,
  ReceiptClaim,
  ReceiptClaimStatus,
  VoucherAccountStatus,
  VoucherAssetStatus,
  VoucherCampaignReport,
  VoucherCampaignState,
  VoucherCloseReason,
  VoucherConversionMode,
  VoucherEarningSource,
  VoucherEnvironment,
  VoucherIndependenceReport,
  VoucherIndependenceStatus,
  VoucherIssuanceStatus,
  VoucherPauseReport,
  VoucherRoleIssuanceReport,
};

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const hashPattern = /^0x[0-9a-f]{64}$/;
export type PartyRole = "buyer" | "miner" | "another account";
export type ChannelStateVariant = "Open" | "Settling" | "Closed" | "PendingAck";
export interface PaymentChannelAfter {
  recordPresent: boolean | null;
  state: ChannelStateVariant | null;
  openingDepositRaw: string | null;
  stillReserved: null;
  stillReservedReason: string;
  summary: string;
  evidence: string;
}
export type TranscriptRetention = "Ephemeral" | "Leased";
export interface PaymentTranscriptCommitment {
  present: boolean | null;
  commitment: string | null;
  retention: TranscriptRetention | null;
  evidence: string;
}
export type DeliveryLinkStatus = "unlinked";
export interface PaymentDeliveryLink {
  status: DeliveryLinkStatus;
  reason: string;
  leastEvidence: string;
}
function channelStateVariant(value: unknown): ChannelStateVariant | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const v = (value as Record<string, unknown>).variant;
  if (v === "Open" || v === "Settling" || v === "Closed" || v === "PendingAck") return v;
  return null;
}
function parseTranscriptRef(
  value: unknown,
):
  | { ok: true; present: false; commitment: null; retention: null }
  | { ok: true; present: true; commitment: string; retention: TranscriptRetention }
  | { ok: false } {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return { ok: false };
  const outer = value as Record<string, unknown>;
  if (outer.variant === "None" && outer.fields === null) {
    return { ok: true, present: false, commitment: null, retention: null };
  }
  if (outer.variant !== "Some" || typeof outer.fields !== "object" || outer.fields === null || Array.isArray(outer.fields)) {
    return { ok: false };
  }
  const data = outer.fields as Record<string, unknown>;
  if (typeof data.commitment !== "string" || !hashPattern.test(data.commitment)) return { ok: false };
  if (typeof data.retention !== "object" || data.retention === null || Array.isArray(data.retention)) return { ok: false };
  const ret = data.retention as Record<string, unknown>;
  if ((ret.variant !== "Ephemeral" && ret.variant !== "Leased") || ret.fields !== null) return { ok: false };
  return { ok: true, present: true, commitment: data.commitment, retention: ret.variant };
}
export interface PaymentIssuance {
  asset: string;
  beneficiary: string;
  beneficiaryRole: PartyRole | null;
  beneficiaryRoleEvidence: string;
  unitsRaw: string;
  paired: boolean;
  pallets: readonly ("Assets" | "Ledger")[];
  events: readonly number[];
  evidence: string;
}
interface EventItem {
  index: number;
  phase: unknown;
  pallet: string;
  event: string;
  fields: unknown;
}
interface FeeEntry {
  kind: string;
  raw: string;
  event: number;
  payer?: unknown;
  payerRole?: PartyRole | null;
  payerRoleEvidence?: string;
}
export function classifyParty(account: unknown, parentRecord: { agent: string; miner: string } | null): PartyRole | null {
  if (parentRecord === null) return null;
  if (typeof account !== "string" || !hashPattern.test(account)) return null;
  if (parentRecord.agent === parentRecord.miner && account === parentRecord.agent) return null;
  if (account === parentRecord.agent) return "buyer";
  if (account === parentRecord.miner) return "miner";
  return "another account";
}
/** The parent block a party's role is read at, and why its channel record gives no party when it does not. */
interface RoleContext {
  parentHash: string;
  noRecord: string | null;
}
function roleEvidence(
  role: PartyRole | null,
  beneficiary: string,
  parentRecord: { agent: string; miner: string; seq?: number } | null,
  roleContext?: RoleContext,
): string {
  if (role !== null) {
    return roleContext && parentRecord?.seq !== undefined
      ? "ComputeChannel.Channels seq " + parentRecord.seq + " at " + roleContext.parentHash
      : "parent channel record";
  }
  if (parentRecord === null) return roleContext?.noRecord ?? "no parent channel record";
  if (parentRecord.agent === parentRecord.miner && beneficiary === parentRecord.agent) {
    return "ambiguous beneficiary identity: parent channel record names one account as both agent and miner";
  }
  return "invalid beneficiary account";
}
function eventIndices(events: readonly EventItem[], block: number | string) {
  const indices = new Map<EventItem, number | null>();
  for (const { event, index } of eventsInBlock(events, block)) indices.set(event, index);
  return indices;
}

export function pairIssuances(
  events: readonly EventItem[],
  sourceSeq: number,
  parentRecord: { agent: string; miner: string; seq?: number } | null,
  roleContext?: RoleContext,
): PaymentIssuance[] {
  return pairIndexedIssuances(events, eventIndices(events, "unknown"), sourceSeq, parentRecord, roleContext);
}

function pairIndexedIssuances(
  events: readonly EventItem[],
  indices: ReadonlyMap<EventItem, number | null>,
  sourceSeq: number,
  parentRecord: { agent: string; miner: string; seq?: number } | null,
  roleContext?: RoleContext,
): PaymentIssuance[] {
  function parseIssued(e: EventItem) {
    if (e.event !== "Issued" || (e.pallet !== "Assets" && e.pallet !== "Ledger")) return null;
    const f = record(e.fields);
    const asset = e.pallet === "Assets" ? f.asset_id : f.instrument;
    const beneficiary = e.pallet === "Assets" ? f.owner : f.beneficiary;
    const units = e.pallet === "Assets" ? f.amount : f.units;
    if (typeof asset !== "string" || !hashPattern.test(asset) || typeof beneficiary !== "string" || !hashPattern.test(beneficiary)) {
      throw Error("invalid issuance event");
    }
    return {
      pallet: e.pallet as "Assets" | "Ledger",
      index: e.index,
      ext: indices.get(e) ?? null,
      asset,
      beneficiary,
      unitsRaw: raw(units),
    };
  }
  const buildRow = (
    cur: NonNullable<ReturnType<typeof parseIssued>>,
    paired: boolean,
    pallets: readonly ("Assets" | "Ledger")[],
    evIndexes: readonly number[],
    evidence: string,
  ): PaymentIssuance => {
    const beneficiaryRole = classifyParty(cur.beneficiary, parentRecord);
    return {
      asset: cur.asset,
      beneficiary: cur.beneficiary,
      beneficiaryRole,
      beneficiaryRoleEvidence: roleEvidence(beneficiaryRole, cur.beneficiary, parentRecord, roleContext),
      unitsRaw: cur.unitsRaw,
      paired,
      pallets,
      events: evIndexes,
      evidence,
    };
  };
  const rows: PaymentIssuance[] = [];
  for (let i = 0; i < events.length; ) {
    const cur = parseIssued(events.at(i)!);
    if (!cur) {
      i += 1;
      continue;
    }
    const next = i + 1 < events.length ? parseIssued(events.at(i + 1)!) : null;
    if (
      next !== null &&
      cur.pallet !== next.pallet &&
      cur.ext !== null &&
      next.ext === cur.ext &&
      next.index === cur.index + 1 &&
      cur.asset === next.asset &&
      cur.beneficiary === next.beneficiary &&
      cur.unitsRaw === next.unitsRaw
    ) {
      rows.push(
        buildRow(
          cur,
          true,
          [cur.pallet, next.pallet],
          [cur.index, next.index],
          "System.Events seq " +
            sourceSeq +
            ", events " +
            cur.index +
            " and " +
            next.index +
            ", " +
            cur.pallet +
            ".Issued and " +
            next.pallet +
            ".Issued (paired)",
        ),
      );
      i += 2;
      continue;
    }
    rows.push(
      buildRow(
        cur,
        false,
        [cur.pallet],
        [cur.index],
        "System.Events seq " + sourceSeq + ", event " + cur.index + ", " + cur.pallet + ".Issued (unpaired)",
      ),
    );
    i += 1;
  }
  return rows;
}
function hex(value: unknown): Buffer {
  if (typeof value !== "string" || !/^0x(?:[0-9a-f]{2})+$/.test(value)) throw Error("invalid recorded bytes");
  return Buffer.from(value.slice(2), "hex");
}
function record(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw Error("expected a recorded object");
  return value as Record<string, unknown>;
}
const read = (file: string) => readRegularFile(file).toString("utf8");
function answered(dir: string, list: string, name = "recording"): { run: RecordRun; calls: AnsweredCall[] } {
  const files = Object.fromEntries(["SHA256SUMS","run.json","tape.jsonl"].map(file => [file, read(join(dir,file))]));
  const result = readAnsweredRecording(files,read(list),"rpc wss://testnet.flop.network",name);
  if (!result.usable) throw Error(result.refused.join(", "));
  return { run: result.run, calls: result.calls };
}
// A bundle preserves each recorder run and its original request list and checksums.
// Each run's start and end, as its run.json records them. A time that cannot be read stays unknown (null), never 0.
type RunTimes = { started: number | null; ended: number | null };
function runTimes(run: RecordRun): RunTimes {
  return { started: parseZoned(run.started_at), ended: parseZoned(run.ended_at) };
}
export function paymentCalls(dir: string): { calls: AnsweredCall[]; endpoints: Map<string, string>; times: Map<string, RunTimes> } {
  const endpoints = new Map<string, string>();
  const times = new Map<string, RunTimes>();
  if (!existsSync(join(dir, "runs"))) {
    const single = answered(dir, join(dir, "requests.json"));
    endpoints.set("recording", single.run.endpoint);
    times.set("recording", runTimes(single.run));
    return { calls: single.calls, endpoints, times };
  }
  if (existsSync(join(dir, "requests.json"))) throw Error("ambiguous payment recording format");
  const runs = readdirSync(join(dir, "runs"), { withFileTypes: true });
  const lists = new Set(readdirSync(join(dir, "lists")));
  if (!runs.length || lists.size !== runs.length) throw Error("payment bundle needs one list per run");
  const calls = runs.flatMap(run => {
    if (!run.isDirectory() || !lists.has(run.name + ".json")) throw Error("payment run missing its original list");
    const one = answered(join(dir, "runs", run.name), join(dir, "lists", run.name + ".json"), run.name);
    endpoints.set(run.name, one.run.endpoint);
    times.set(run.name, runTimes(one.run));
    return one.calls;
  });
  return { calls, endpoints, times };
}
export function answerCall(calls: AnsweredCall[], method: string, ...params: unknown[]): AnsweredCall | undefined {
  const rows = calls.filter(c => c.method === method && JSON.stringify(c.params) === JSON.stringify(params));
  if (rows.length > 1) throw Error("ambiguous recorded answer for " + method);
  return rows[0];
}
function answer(calls: AnsweredCall[], method: string, ...params: unknown[]) {
  return answerCall(calls, method, ...params)?.result;
}
/** The calls in groups of one key, groups and calls in their recorded order. */
function grouped(calls: readonly AnsweredCall[], keyOf: (c: AnsweredCall) => string): AnsweredCall[][] {
  const groups = new Map<string, AnsweredCall[]>();
  for (const c of calls) {
    const group = groups.get(keyOf(c));
    if (group === undefined) groups.set(keyOf(c), [c]);
    else group.push(c);
  }
  return [...groups.values()];
}

/** Whether one run answered a request more than once. */
const twiceInOneRun = (calls: readonly AnsweredCall[]): boolean => new Set(calls.map((c) => c.attemptName)).size !== calls.length;

/**
 * The calls of the runs on testnet. A run whose own genesis answer names another chain is left out whole,
 * so it can neither fill a gap nor cause a conflict here. A run without a genesis answer belongs to
 * testnet's, and testnet's own answer counts once. An answer that is no genesis hash (null, upper case,
 * no 0x) names no chain, so it proves no run foreign: that run stays with all its calls, and its answer
 * beside testnet's is a second one, which the check refuses. With no run that names testnet nothing is
 * left out, and the checks that follow refuse.
 */
function testnetCalls(calls: readonly AnsweredCall[]): AnsweredCall[] {
  const testnet = reviewedGenesisOf("flop-testnet");
  const genesis = calls.filter((c) => c.method === "chain_getBlockHash" && c.params.length === 1 && c.params[0] === 0);
  const ours = genesis.filter((c) => c.result === testnet);
  if (ours.length === 0) return [...calls];
  const namesAnother = (c: AnsweredCall): boolean => typeof c.result === "string" && hashPattern.test(c.result) && c.result !== testnet;
  const kept = new Set(genesis.filter((c) => !namesAnother(c)).map((c) => c.attemptName));
  const elsewhere = new Set(genesis.map((c) => c.attemptName).filter((run) => !kept.has(run)));
  return calls.filter((c) => !elsewhere.has(c.attemptName) && (c === ours[0] || !ours.includes(c)));
}

/**
 * The calls with equal answers of separate runs to one request counted once, and the runs that hold each
 * call kept. Different answers of separate runs all stay, and so does every answer to a request that one
 * run holds twice.
 */
function countedOnce(calls: readonly AnsweredCall[]): { calls: AnsweredCall[]; runsOf: Map<AnsweredCall, string[]> } {
  const runsOf = new Map<AnsweredCall, string[]>();
  for (const rows of grouped(calls, (c) => JSON.stringify([c.method, c.params]))) {
    const same = twiceInOneRun(rows) ? rows.map((c) => [c]) : grouped(rows, (c) => JSON.stringify(c.result));
    for (const equal of same) runsOf.set(equal[0]!, equal.map((c) => c.attemptName));
  }
  return { calls: calls.filter((c) => runsOf.has(c)), runsOf };
}

function height(value: unknown) {
  const n = record(value).number;
  const parsed = heightFromText(n);
  if (parsed === null) throw Error("invalid header height");
  return parsed;
}
export function compareFinalizedHeight(blockHash: string, blockHeight: number, head: unknown, header: unknown) {
  if (head === undefined || head === null) return null;
  if (typeof head !== "string" || !hashPattern.test(head)) throw Error("invalid finalized head");
  if (head === blockHash) return true;
  if (header === undefined || header === null) return null;
  const h=height(header);
  if(h<=blockHeight)return false;
  if(h===blockHeight+1 && record(header).parentHash===blockHash)return true;
  return null;
}
function raw(value: unknown) {
  if (typeof value !== "string" || !/^(0|[1-9]\d*)$/.test(value)) throw Error("invalid event amount");
  return value;
}
const exactFlopAmount = new RegExp(`^(0|[1-9][0-9]{0,38})([.][0-9]{1,${NATIVE_TOKEN_DECIMALS}})?$`);

function expectedRaw(amount: string | undefined) {
  if (amount === undefined) return null;
  if (!exactFlopAmount.test(amount)) throw Error("expected an exact FLOP amount");
  const [whole, fraction = ""] = amount.split(".");
  const expected = BigInt(whole! + fraction.padEnd(NATIVE_TOKEN_DECIMALS, "0"));
  if (expected >= 1n << 128n) throw Error("amount exceeds u128");
  return expected;
}
export const NO_AMOUNT = "No --amount given, so nothing is compared.";
export function checkPayment(dir: string, channel: string, amount?: string, receiptPath?: string, feeBaseline?: string) {
  if (feeBaseline !== undefined && feeBaseline !== FEE_BASELINE) throw Error("unknown fee split baseline");
  if (!hashPattern.test(channel)) throw Error("expected a 32-byte channel ID");
  const expected = expectedRaw(amount);
  const recording = paymentCalls(dir);
  const { endpoints, times } = recording;
  const { calls, runsOf } = countedOnce(testnetCalls(recording.calls));
  const vectors = calls.filter(c => c.method === "state_getStorage" && c.params[0] === SYSTEM_EVENTS_KEY);
  if (vectors.length !== 1) throw Error("expected a single recorded block event vector");
  const vector = vectors[0]!, hash = vector.params[1];
  if (typeof hash !== "string" || !hashPattern.test(hash)) throw Error("event vector needs a block hash");
  const headerCall = answerCall(calls,"chain_getHeader",hash);
  const header = headerCall?.result, number = height(header);
  const genesisCall = answerCall(calls,"chain_getBlockHash",0);
  const genesis = genesisCall?.result;
  const marker = hex(answer(calls,"state_getStorage",UPGRADE_KEYS.lastRuntimeUpgrade,hash));
  const markerSeq = calls.find(c=>c.method==="state_getStorage" && c.params[0]===UPGRADE_KEYS.lastRuntimeUpgrade && c.params[1]===hash)!.seq;
  if (typeof genesis !== "string") throw Error("missing genesis");
  const execution = runtimeOfBlock(marker,genesis);
  if (!execution.found) throw Error(execution.refused);
  const {specName,specVersion,shapeFile} = execution.reviewed;
  if(specName!=="flop-testnet" || execution.reviewed.genesisHash!==genesis)throw Error("check-payment requires a testnet recording matching its reviewed genesis");
  const parent = record(header).parentHash;
  if (typeof parent !== "string" || !hashPattern.test(parent)) throw Error("invalid parent hash");
  const metadata = answer(calls,"state_getMetadata",parent);
  if(metadata===undefined)throw Error("missing recorded parent metadata at "+parent);
  const metadataSource="parent metadata at "+parent;
  const input = {specName,specVersion,genesisHash:genesis,metadata:hex(metadata),
    lastRuntimeUpgrade:marker,shapeText:read(join(root,shapeFile)),events:hex(vector.result)};
  const decoded=decodeBlockEvents(input);
  if (!decoded.decoded) throw Error(decoded.refused);
  const indices = eventIndices(decoded.events, number);
  const settlements = decoded.events.filter(e => e.pallet === "ComputeChannel" && e.event === "Settled" && record(e.fields).channel_id === channel);
  if (settlements.length > 1) throw Error("ambiguous settlements");
  const settled = settlements[0];
  const fees: FeeEntry[] = [];
  let settledGroup: EventItem[] = [];
  let settledMixed = false;
  let settledExtrinsic: number | null = null;
  if (settled) {
    settledExtrinsic = indices.get(settled) ?? null;
    if (settledExtrinsic === null) throw Error("settlement phase unknown");
    const group = decoded.events.filter(e => indices.get(e) === settledExtrinsic);
    settledGroup = group;
    const mixed = group.some(e => e.pallet === "ComputeChannel" && record(e.fields).channel_id !== channel);
    settledMixed = mixed;
    for (const e of group) {
      if (e.pallet === "ComputeChannel" && record(e.fields).channel_id === channel) {
        if (e.event === "ValidatorFeeAccrued" || e.event === "AuditFeeEarmarked")
          fees.push({kind:e.event === "ValidatorFeeAccrued" ? "validator" : "audit earmark",raw:raw(record(e.fields).amount),event:e.index});
      } else if (!mixed && e.pallet === "TransactionPayment" && e.event === "TransactionFeePaid") {
        fees.push({kind:"transaction",raw:raw(record(e.fields).actual_fee),event:e.index,payer:record(e.fields).who});
      }
    }
  }
  const reportedMinerRaw = settled ? raw(record(settled.fields).miner_paid) : null;
  const settledBurnedRaw =
    settled && typeof record(settled.fields).burned === "string" && /^(0|[1-9]\d*)$/.test(record(settled.fields).burned as string)
      ? (record(settled.fields).burned as string)
      : null;
  const headCall = answerCall(calls, "chain_getFinalizedHead");
  const head = headCall?.result;
  const mismatchedHeadHeaders = calls.filter(
    (c) => c.method === "chain_getHeader" && c.params[0] !== hash && (head === undefined || c.params[0] !== head),
  );
  if (mismatchedHeadHeaders.length > 0) {
    throw Error("recorded finalized head header param does not match the anchor's finalized head");
  }
  const finalizedHeaderCall = head === undefined ? undefined : answerCall(calls, "chain_getHeader", head);
  const finalizedHeader = finalizedHeaderCall?.result;
  const heightHashCall = answerCall(calls, "chain_getBlockHash", number);
  const ancestry = compareFinalizedHeight(hash, number, head, finalizedHeader);
  const finalizedHeight = head !== hash && finalizedHeader != null ? height(finalizedHeader) : null;
  const anchorEndpoint = headCall === undefined ? undefined : endpoints.get(headCall.attemptName);
  const anchorPairSameRun =
    headCall !== undefined &&
    heightHashCall !== undefined &&
    headCall.attemptName === heightHashCall.attemptName;
  const headerInLaterRun =
    finalizedHeaderCall !== undefined &&
    headCall !== undefined &&
    finalizedHeaderCall.attemptName !== headCall.attemptName;
  const endpointJoin =
    ancestry === null &&
    finalizedHeight !== null &&
    anchorPairSameRun &&
    headerInLaterRun &&
    heightHashCall.result === hash &&
    anchorEndpoint !== undefined;
  // A later run is one that started at or after the anchor run ended, by the times the two run.json files record.
  const anchorTimes = headCall === undefined ? undefined : times.get(headCall.attemptName);
  const headerTimes = finalizedHeaderCall === undefined ? undefined : times.get(finalizedHeaderCall.attemptName);
  const headerAfterAnchor =
    anchorTimes?.ended != null && headerTimes?.started != null && headerTimes.started >= anchorTimes.ended;
  const endpointFinalized = endpointJoin && headerAfterAnchor;
  const headerNotLater = endpointJoin && !headerAfterAnchor;
  if (head !== hash && finalizedHeader != null && ancestry !== true && finalizedHeight! >= number && !endpointFinalized && !headerNotLater)
    throw Error("different finalized head at or above the payment height; this recording cannot establish ancestry");
  const events=decoded.events;
  function field(event:string, name:"agent" | "miner" | "escrow" | "refunded" | "aggregate_gn", account=false){
    const matches=events.filter(e=>e.pallet==="ComputeChannel" && e.event===event && (event!=="ChannelOpened" || indices.get(e) != null) && record(e.fields).channel_id===channel);
    const path="ComputeChannel."+event+"."+name;
    if(matches.length!==1)return {value:null,evidence:(matches.length?"Ambiguous ":"Missing ")+path+" for this channel in the recorded block."};
    const e=matches[0]!, values=record(e.fields);
    const value = name === "agent" ? values.agent : name === "miner" ? values.miner :
      name === "escrow" ? values.escrow : name === "refunded" ? values.refunded : values.aggregate_gn;
    if(typeof value!=="string" || !(account?hashPattern:/^(0|[1-9]\d*)$/).test(value))
      return {value:null,evidence:"Missing or invalid "+path+" at event "+e.index+"."};
    return {value,evidence:"System.Events seq "+vector.seq+", event "+e.index+", "+path};
  }
  const shapeText = read(join(root, shapeFile));
  const pin = {
    specName,
    specVersion,
    genesisHash: genesis,
    metadata: hex(metadata),
    lastRuntimeUpgrade: marker,
    shapeText,
  };
  const channelMatchesAt = (targetHash: string, readPin = pin) =>
    matchStorageReadAt(calls, readPin, "ComputeChannel", "Channels", [hex(channel)], targetHash);
  // The parent's record is in the encoding of the runtime that executed the parent, which its own marker names.
  // A recording without that marker is read with the payment block's, up to the state cleanup runtime.
  function parentReadPin(): { pin: typeof pin } | { withheld: string } {
    const markers = calls.filter((c) => c.method === "state_getStorage" && c.params.length === 2 && c.params[0] === UPGRADE_KEYS.lastRuntimeUpgrade && c.params[1] === parent);
    if (twiceInOneRun(markers)) throw Error("ambiguous recorded answer for state_getStorage");
    if (markers.length > 1) return { withheld: "conflicting evidence" };
    if (markers.length === 0) return specVersion >= STATE_CLEANUP_VERSION ? { withheld: "unsupported record shape" } : { pin };
    const result = markers[0]!.result;
    if (result === null) return { withheld: "storage returned no value" };
    if (typeof result !== "string" || !/^0x(?:[0-9a-f]{2})+$/.test(result)) return { withheld: "invalid recorded data" };
    const parentRuntime = runtimeOfBlock(hex(result), pin.genesisHash);
    if (!parentRuntime.found) return { withheld: parentRuntime.named === null ? "invalid recorded data" : "runtime not reviewed" };
    const line = parentRuntime.reviewed;
    if (!channelDecoderApproved(line, REVIEWED_CHANNEL_DECODERS)) return { withheld: "unsupported record shape" };
    if (line.specVersion === specVersion) return { pin };
    // Another runtime wrote it. Its metadata is known by its digest, wherever this recording read it. A request
    // for metadata with two answers is refused, or the answer that fits would hide the other one. Every answer
    // is read before one is taken, so one that is no hex bytes refuses on either side of the one that fits.
    const reads = line.specVersion >= STATE_CLEANUP_VERSION ? [] : calls.filter((c) => c.method === "state_getMetadata");
    for (const rows of grouped(reads, (c) => JSON.stringify(c.params))) answerCall(rows, "state_getMetadata", ...rows[0]!.params);
    const own = reads.filter((c) => createHash("sha256").update(hex(c.result)).digest("hex") === line.metadataSha256).at(0);
    if (own === undefined) return { withheld: "read not recorded" };
    return { pin: { specName: line.specName, specVersion: line.specVersion, genesisHash: line.genesisHash, metadata: hex(own.result),
      lastRuntimeUpgrade: hex(result), shapeText: read(join(root, line.shapeFile)) } };
  }
  const channelMatches = channelMatchesAt(parent);
  if (twiceInOneRun(channelMatches.map((m) => m.call))) throw Error("ambiguous recorded answer for state_getStorage");
  const hasChannelRead = channelMatches.length > 0;
  const parentAttemptName = hasChannelRead ? channelMatches[0]!.call.attemptName : null;
  const parentRuns = new Set(channelMatches.flatMap((m) => runsOf.get(m.call) ?? []));
  let parentRecord: { agent: string; miner: string; escrow: string; seq: number; modelHash: string | null } | null = null;
  // Why the parent's channel read gives no record, or null when it gives one or there is no such read.
  let noParentRecord: string | null = null;
  if (channelMatches.length > 1) {
    noParentRecord = "ComputeChannel.Channels at " + parent + ": conflicting evidence";
  } else if (hasChannelRead) {
    const recorded = channelMatches[0]!;
    if (recorded.badResult) throw Error("invalid recorded bytes");
    const parentRead = recorded.call.result === null ? { pin } : parentReadPin();
    const m = "withheld" in parentRead ? undefined : parentRead.pin === pin ? recorded : channelMatchesAt(parent, parentRead.pin)[0];
    const at = "ComputeChannel.Channels seq " + recorded.call.seq + " at " + parent;
    if (m === undefined) {
      noParentRecord = at + " withheld: " + ("withheld" in parentRead ? parentRead.withheld : "invalid recorded data");
    } else if (!m.decoded.decoded) {
      throw Error(m.decoded.refused);
    } else if (!m.decoded.stored) {
      noParentRecord = at + " returned null";
    } else {
      const rec = record(m.decoded.value);
      if (
        typeof rec.agent !== "string" ||
        !hashPattern.test(rec.agent) ||
        typeof rec.miner !== "string" ||
        !hashPattern.test(rec.miner) ||
        typeof rec.escrow !== "string" ||
        !/^(0|[1-9]\d*)$/.test(rec.escrow)
      ) {
        throw Error("invalid ComputeChannel.Channels record");
      }
      const modelHash = typeof rec.model_hash === "string" && hashPattern.test(rec.model_hash) ? rec.model_hash : null;
      parentRecord = { agent: rec.agent, miner: rec.miner, escrow: rec.escrow, seq: m.call.seq, modelHash };
    }
  }
  const parentModelHash = parentRecord?.modelHash ?? null;
  const parentModelHashEvidence = !hasChannelRead
    ? "No parent ComputeChannel.Channels read in this recording."
    : parentRecord === null
      ? noParentRecord!
      : parentRecord.modelHash !== null
        ? "ComputeChannel.Channels seq " + parentRecord.seq + " at " + parent + ", model_hash"
        : "Missing or invalid ComputeChannel.Channels.model_hash at " + parent + ".";
  const openedEvents = events.filter(
    (e) => e.pallet === "ComputeChannel" && e.event === "ChannelOpened" && indices.get(e) != null && record(e.fields).channel_id === channel,
  );
  let buyer = field("ChannelOpened", "agent", true);
  let miner = field("ChannelOpened", "miner", true);
  let escrow = field("ChannelOpened", "escrow");
  if (parentRecord !== null) {
    if (openedEvents.length > 1) throw Error("ambiguous ChannelOpened for this channel in the recorded block");
    if (openedEvents.length === 1) {
      if (buyer.value !== parentRecord.agent || miner.value !== parentRecord.miner || escrow.value !== parentRecord.escrow) {
        throw Error("ChannelOpened disagrees with ComputeChannel.Channels parent record");
      }
    }
    const parentEvPrefix = "ComputeChannel.Channels seq " + parentRecord.seq + " at " + parent + ", ";
    buyer = { value: parentRecord.agent, evidence: parentEvPrefix + "agent" };
    miner = { value: parentRecord.miner, evidence: parentEvPrefix + "miner" };
    escrow = { value: parentRecord.escrow, evidence: parentEvPrefix + "escrow" };
  } else {
    const opening = openedEvents[0];
    if (escrow.value !== null && opening) {
      for (const e of events.filter(e => e.pallet === "ComputeChannel" && e.event === "EscrowToppedUp" && record(e.fields).channel_id === channel)) {
        const f = record(e.fields);
        if (indices.get(e) == null || e.index <= opening.index || typeof f.total !== "string" || typeof f.added !== "string" ||
           !/^\d+$/.test(f.total) || !/^\d+$/.test(f.added) || BigInt(escrow.value!) + BigInt(f.added) !== BigInt(f.total)) {
          escrow = { value: null, evidence: "Inconsistent opening and top-up evidence." }; break;
        }
        escrow = { value: f.total, evidence: "System.Events seq " + vector.seq + ", event " + e.index + ", ComputeChannel.EscrowToppedUp.total" };
      }
    }
    if (noParentRecord !== null && openedEvents.length === 0) {
      buyer = { value: null, evidence: noParentRecord + "; " + buyer.evidence };
      miner = { value: null, evidence: noParentRecord + "; " + miner.evidence };
      escrow = { value: null, evidence: noParentRecord + "; " + escrow.evidence };
    }
  }
  const refundNames=["TimedOutRefunded","DegradedRefunded"];
  const refunds=events.filter(e=>e.pallet==="ComputeChannel" && refundNames.includes(e.event) && record(e.fields).channel_id===channel);
  const refund=refunds.length===1?field(refunds[0]!.event,"refunded"):{value:null,evidence:refunds.length ? "Multiple refund events for this channel in the recorded block." : "No refund event for this channel in the recorded block."};
  const escrowAccount=escrowAccountOf(input);
  function matchedTransfer(claim:typeof settled,amount:string|null,to:string|null){
    if(!claim||!amount||!to||!escrowAccount||escrowAccount===to)return null;
    const index = indices.get(claim);
    if (index == null) return null;
    const same = events.filter(e => indices.get(e) === index);
    if(same.some(e=>e.pallet==="ComputeChannel" && record(e.fields).channel_id!==channel))return null;
    const found=same.filter(e=>e.pallet==="Balances" && e.event==="Transfer" && record(e.fields).from===escrowAccount && record(e.fields).to===to && record(e.fields).amount===amount);
    return found.length===1?found[0]!:null;
  }
  const transfer=matchedTransfer(settled,reportedMinerRaw,miner.value);
  const returned=matchedTransfer(refunds[0],refund.value,buyer.value);
  const shared=Boolean(transfer && returned && transfer.index===returned.index);
  const minerPaidRaw=transfer&&!shared?reportedMinerRaw:null;
  const refundRaw=returned&&!shared?refund.value:null;
  const compute=field("Settled","aggregate_gn");
  const cooperative =
    settled && typeof record(settled.fields).cooperative === "boolean"
      ? (record(settled.fields).cooperative as boolean)
      : null;
  const cooperativeEvidence = !settled
    ? "Missing ComputeChannel.Settled.cooperative for this channel in the recorded block."
    : cooperative !== null
      ? "System.Events seq " + vector.seq + ", event " + settled.index + ", ComputeChannel.Settled.cooperative; not a delivery judgment"
      : "Missing or invalid ComputeChannel.Settled.cooperative at event " + settled.index + ".";
  const scoringReason = "No buyer scoring pallet or activation block exists in runtime state.";
  if (hasChannelRead) {
    for (const f of fees) {
      if (f.kind !== "transaction") continue;
      const role = classifyParty(f.payer, parentRecord);
      f.payerRole = role;
      f.payerRoleEvidence =
        role !== null
          ? "ComputeChannel.Channels seq " + parentRecord!.seq + " at " + parent
          : parentRecord === null
            ? noParentRecord!
            : "missing or ambiguous payer identity";
    }
  }
  let grossSettlementRaw: string | null = null;
  let grossEvidence = "";
  let issuances: PaymentIssuance[] | null = null;
  let issuancesEvidence = "";
  if (hasChannelRead) {
    if (!settled) {
      grossEvidence = "Missing ComputeChannel.Settled for this channel in the recorded block.";
      issuancesEvidence = "Missing ComputeChannel.Settled for this channel in the recorded block.";
    } else {
      const validatorFees = fees.filter((f) => f.kind === "validator");
      const auditFees = fees.filter((f) => f.kind === "audit earmark");
      const burnedRaw = settledBurnedRaw;
      const missingGross: string[] = [];
      if (validatorFees.length !== 1)
        missingGross.push((validatorFees.length ? "Ambiguous " : "Missing ") + "ComputeChannel.ValidatorFeeAccrued.amount for this channel in the settlement extrinsic.");
      if (auditFees.length !== 1)
        missingGross.push((auditFees.length ? "Ambiguous " : "Missing ") + "ComputeChannel.AuditFeeEarmarked.amount for this channel in the settlement extrinsic.");
      if (burnedRaw === null) missingGross.push("Missing or invalid ComputeChannel.Settled.burned at event " + settled.index + ".");
      if (missingGross.length === 0) {
        grossSettlementRaw = String(BigInt(reportedMinerRaw!) + BigInt(validatorFees[0]!.raw) + BigInt(auditFees[0]!.raw) + BigInt(burnedRaw!));
        grossEvidence =
          "System.Events seq " +
          vector.seq +
          ", ComputeChannel.Settled.miner_paid event " +
          settled.index +
          " + ComputeChannel.ValidatorFeeAccrued.amount event " +
          validatorFees[0]!.event +
          " + ComputeChannel.AuditFeeEarmarked.amount event " +
          auditFees[0]!.event +
          " + ComputeChannel.Settled.burned event " +
          settled.index;
      } else {
        grossEvidence = missingGross.join(" ");
      }
      if (settledMixed) {
        issuancesEvidence = "Settlement extrinsic is shared with another channel; issuances cannot be attributed to this channel.";
      } else {
        issuances = pairIndexedIssuances(settledGroup, indices, vector.seq, parentRecord, { parentHash: parent, noRecord: noParentRecord });
        issuancesEvidence =
          issuances.length > 0
            ? "System.Events seq " + vector.seq + ", extrinsic " + settledExtrinsic + ", " + issuances.length + " issuance(s) in the settlement extrinsic"
            : "System.Events seq " + vector.seq + ", extrinsic " + settledExtrinsic + ", no Assets.Issued or Ledger.Issued events in the settlement extrinsic.";
      }
    }
  }
  let channelAfter: PaymentChannelAfter | undefined;
  let transcriptCommitment: PaymentTranscriptCommitment | undefined;
  if (hasChannelRead) {
    const afterMatches = channelMatchesAt(hash);
    const sameRunMatches = afterMatches.filter((m) => runsOf.get(m.call)!.some((run) => parentRuns.has(run)));
    const otherRunMatches = afterMatches.filter((m) => !sameRunMatches.includes(m));
    const unknownAfter = (evidence: string): PaymentChannelAfter => ({
      recordPresent: null,
      state: null,
      openingDepositRaw: null,
      stillReserved: null,
      stillReservedReason: evidence,
      summary: "UNKNOWN",
      evidence,
    });
    const unknownTranscript = (evidence: string): PaymentTranscriptCommitment => ({
      present: null,
      commitment: null,
      retention: null,
      evidence,
    });
    const answerOf = (m: (typeof afterMatches)[number]) => JSON.stringify(m.call.result);
    const conflicting = afterMatches.some((m) => afterMatches.some((o) => o.call.attemptName !== m.call.attemptName && answerOf(o) !== answerOf(m)));
    if (twiceInOneRun(sameRunMatches.map((m) => m.call))) {
      channelAfter = unknownAfter("Ambiguous recorded answer for ComputeChannel.Channels at " + hash + ".");
      transcriptCommitment = unknownTranscript(channelAfter.evidence);
    } else if (conflicting) {
      channelAfter = unknownAfter("ComputeChannel.Channels at " + hash + ": conflicting evidence");
      transcriptCommitment = unknownTranscript(channelAfter.evidence);
    } else if (sameRunMatches.length === 0) {
      channelAfter = unknownAfter(
        otherRunMatches.length > 0
          ? "ComputeChannel.Channels read at " + hash + " is not in the parent channel run " + parentAttemptName + "."
          : "Missing ComputeChannel.Channels read at block hash " + hash + ".",
      );
      transcriptCommitment = unknownTranscript(channelAfter.evidence);
    } else {
      const m = sameRunMatches[0]!;
      if (m.badResult) {
        channelAfter = unknownAfter("Invalid recorded bytes for ComputeChannel.Channels at " + hash + ".");
        transcriptCommitment = unknownTranscript(channelAfter.evidence);
      } else if (m.call.result !== null && !channelDecoderApproved(execution.reviewed, REVIEWED_CHANNEL_DECODERS)) {
        channelAfter = unknownAfter("ComputeChannel.Channels seq " + m.call.seq + " at " + hash + " withheld: unsupported record shape");
        transcriptCommitment = unknownTranscript(channelAfter.evidence);
      } else if (!m.decoded.decoded) {
        channelAfter = unknownAfter("ComputeChannel.Channels at " + hash + " refused: " + m.decoded.refused);
        transcriptCommitment = unknownTranscript(channelAfter.evidence);
      } else if (!m.decoded.stored) {
        const absentEv = "ComputeChannel.Channels seq " + m.call.seq + " at " + hash + " returned null";
        channelAfter = {
          recordPresent: false,
          state: null,
          openingDepositRaw: null,
          stillReserved: null,
          stillReservedReason: absentEv,
          summary: "UNKNOWN (record absent at block hash)",
          evidence: absentEv,
        };
        transcriptCommitment = unknownTranscript(absentEv);
      } else if (typeof m.decoded.value === "object" && m.decoded.value !== null && !Array.isArray(m.decoded.value)) {
        const rec = record(m.decoded.value);
        const stateName = channelStateVariant(rec.state);
        if (typeof rec.escrow === "string" && /^(0|[1-9]\d*)$/.test(rec.escrow) && stateName !== null) {
          const openingDepositReason = "the record's escrow field is the opening deposit and does not fall on settle";
          channelAfter = {
            recordPresent: true,
            state: stateName,
            openingDepositRaw: rec.escrow,
            stillReserved: null,
            stillReservedReason: openingDepositReason,
            summary: presentChannelSummary(stateName, rec.escrow + " raw", openingDepositReason),
            evidence: "ComputeChannel.Channels seq " + m.call.seq + " at " + hash + ", state and escrow",
          };
          const parsedRef = parseTranscriptRef(rec.transcript_ref);
          transcriptCommitment = parsedRef.ok
            ? {
                present: parsedRef.present,
                commitment: parsedRef.commitment,
                retention: parsedRef.retention,
                evidence: parsedRef.present
                  ? "ComputeChannel.Channels seq " + m.call.seq + " at " + hash + ", transcript_ref"
                  : "ComputeChannel.Channels seq " + m.call.seq + " at " + hash + ", transcript_ref is None",
              }
            : unknownTranscript("Missing or invalid ComputeChannel.Channels.transcript_ref at " + hash + ".");
        } else {
          channelAfter = unknownAfter("Invalid ComputeChannel.Channels record at " + hash + ".");
          transcriptCommitment = unknownTranscript(channelAfter.evidence);
        }
      } else {
        channelAfter = unknownAfter("Invalid ComputeChannel.Channels record at " + hash + ".");
        transcriptCommitment = unknownTranscript(channelAfter.evidence);
      }
    }
  }
  const delivery: PaymentDeliveryLink = {
    status: "unlinked",
    reason:
      transcriptCommitment?.present === true
        ? "The chain wrote a transcript commitment (" +
          transcriptCommitment.retention +
          "), and this is still not delivery: no committed rule defines what bytes the commitment hashes or proves what output the buyer received."
        : transcriptCommitment?.present === false
          ? "No transcript commitment is present in ComputeChannel.Channels after the block (transcript_ref is None), and chain settlement events do not prove what output the buyer received."
          : "No after-block transcript commitment is recorded or readable, and chain settlement events do not prove what output the buyer received.",
    leastEvidence:
      "The network's published preimage rule for ComputeChannel.Channels.transcript_ref.commitment so a buyer can recompute the commitment from their own transcript and output.",
  };
  const voucherIssuances =
    issuances ??
    (!settled || settledMixed
      ? null
      : pairIndexedIssuances(settledGroup, indices, vector.seq, parentRecord, { parentHash: parent, noRecord: noParentRecord }));
  const voucher = checkPaymentVoucher({
    calls,
    pin,
    blockHash: hash,
    parentHash: parent,
    height: number,
    sourceSeq: vector.seq,
    settled,
    settledMixed,
    settledGroup,
    issuances: voucherIssuances,
    buyer: buyer.value,
    miner: miner.value,
  });
  const fieldEvidence: {
    runtime: string;
    buyer: string;
    miner: string;
    escrowRaw: string;
    reportedRefundRaw: string;
    refundRaw: string;
    measuredCompute: string;
    cooperative: string;
    minerPaidRaw: string;
    scoring: string;
    voucher: string;
    grossSettlementRaw?: string;
    issuances?: string;
    channelAfter?: string;
    transcriptCommitment?: string;
    expectedMinerRaw?: string;
  } = {
    runtime:"System.LastRuntimeUpgrade seq "+markerSeq+", spec_name and spec_version at "+hash+"; "+metadataSource,
    buyer:buyer.evidence, miner:miner.evidence, escrowRaw:escrow.evidence,
    reportedRefundRaw:refund.evidence,
    refundRaw:returned&&!shared ? refund.evidence+"; Balances.Transfer event "+returned.index
      : [refund.evidence, buyer.value===null ? buyer.evidence : "No unique verified escrow transfer to the buyer."].join(" "),
    measuredCompute:compute.evidence, cooperative:cooperativeEvidence, minerPaidRaw:transfer&&!shared?"Balances.Transfer event "+transfer.index+" from runtime escrow to the recorded miner.":miner.value===null ? miner.evidence : "Missing unique escrow transfer to the recorded miner.",
    scoring:scoringReason, voucher:voucher.evidence,
    ...(hasChannelRead ? { grossSettlementRaw: grossEvidence, issuances: issuancesEvidence, channelAfter: channelAfter!.evidence, transcriptCommitment: transcriptCommitment!.evidence } : {}),
    ...(expected === null ? {expectedMinerRaw:NO_AMOUNT} : {})
  };
  const receipt =
    receiptPath !== undefined
      ? checkPaymentReceipt(receiptPath, {
          genesis,
          genesisSeq: genesisCall!.seq,
          channel,
          height: number,
          headerSeq: headerCall!.seq,
          blockHash: hash,
          eventsSeq: vector.seq,
          settledEventIndex: settled ? settled.index : null,
          buyer: buyer.value,
          buyerEvidence: buyer.evidence,
          miner: miner.value,
          minerEvidence: miner.evidence,
          escrowRaw: escrow.value,
          escrowEvidence: escrow.evidence,
          reportedMinerRaw,
          burnedRaw: settledBurnedRaw,
          measuredCompute: compute.value,
          measuredComputeEvidence: compute.evidence,
          cooperative,
          cooperativeEvidence,
          modelHash: parentModelHash,
          modelHashEvidence: parentModelHashEvidence,
        })
      : undefined;
  const feeSplit = feeBaseline === undefined ? undefined : compareFeeSplit({
    height: number, blockHash: hash, channel, specVersion, settled: settled !== undefined,
    verifiedParent: parentRecord !== null, mixed: settledMixed, grossRaw: grossSettlementRaw,
    minerRaw: minerPaidRaw, burnedRaw: settledBurnedRaw, fees,
  });
  return {runtime:{specName,specVersion},buyer:buyer.value,miner:miner.value,escrowRaw:escrow.value,refundRaw,reportedRefundRaw:refund.value,reportedMinerRaw,escrowAccount,metadataSource,reportedFinalizedHead:head??null,
    measuredCompute:compute.value,cooperative,delivery,scoring:null,voucher,
    ...(hasChannelRead ? { grossSettlementRaw, issuances, channelAfter, transcriptCommitment } : {}),
    ...(receipt !== undefined ? { receipt } : {}),
    fieldEvidence,channel,hash,height:number,sourceSeq:vector.seq,expectedMinerRaw:expected === null ? null : String(expected),
    status:settled ? "settled" : "not seen",minerPaidRaw,matchesExpected:minerPaidRaw === null || expected === null ? null : BigInt(minerPaidRaw) === expected,
    ...(feeSplit === undefined ? {} : { feeSplit }),
    fees,atOrUnderFinalizedHead:ancestry,
    ancestryDetail:ancestry===true && head!==hash ? "recorded head names the payment block as its direct parent"
      : endpointFinalized ? "at or under the finalized head, by this endpoint's answers; head reported by anchor run " + headCall!.attemptName + ", header read by hash in later run " + finalizedHeaderCall!.attemptName + ", by one endpoint " + anchorEndpoint + "; head height " + finalizedHeight + "; seq " + heightHashCall!.seq + "," + headCall!.seq + "," + finalizedHeaderCall!.seq + "; consensus finality was not checked"
      : headerNotLater ? "no finalized head claim: header run " + finalizedHeaderCall!.attemptName + " did not start after anchor run " + headCall!.attemptName + " ended, by their recorded times"
      : ancestry===null && finalizedHeader===null ? "chain_getHeader returned null for the reported head" : null,
    evidence:"Recorded events. A status of not seen covers only the single recorded block. Validator and audit fee events have no payer field. Missing fees and null values are unknown. Ancestry uses recorded hashes. Consensus finality was not checked."};
}

function presentChannelSummary(state: ChannelStateVariant, deposit: string, reason: string): string {
  return `record present; state ${state}; opening deposit ${deposit}; remaining reserved UNKNOWN (${reason})`;
}

export function renderPayment(p: ReturnType<typeof checkPayment>, format: "text" | "human" = "text"): string {
  function amount(raw: string, label = ""): string {
    return raw + label + (format === "human" ? " (" + units(BigInt(raw)) + " FLOP)" : "");
  }
  const rows=[
    "Channel "+p.channel, "Recorded block "+p.height+" "+p.hash+" (chain_getHeader.number and System.Events block hash)",
    "Runtime "+p.runtime.specName+" "+p.runtime.specVersion+" ("+p.fieldEvidence.runtime+")"
  ];
  rows.push("Escrow account "+(p.escrowAccount??"UNKNOWN (PalletId unavailable)")+" (ComputeChannel.PalletId in "+p.metadataSource+")",
    "Reported miner amount "+(p.reportedMinerRaw==null ? (p.status === "not seen" ? "UNKNOWN (No ComputeChannel.Settled event for this channel was found in this recorded block; the payment may have settled here through an event this check does not read, in another block, or not at all.)" : "UNKNOWN (no ComputeChannel.Settled event for this channel in the recorded block)") : amount(p.reportedMinerRaw)+" (ComputeChannel.Settled.miner_paid)"),
    "Reported refund amount "+(p.reportedRefundRaw == null ? "UNKNOWN" : amount(p.reportedRefundRaw))+" ("+p.fieldEvidence.reportedRefundRaw+")",
    "Reported finalized head "+(p.reportedFinalizedHead==null ? "UNKNOWN (no chain_getFinalizedHead answer in the recording)" : p.reportedFinalizedHead+" (chain_getFinalizedHead)"));
  function detail(label:string, value:unknown, evidence:string, nativeAmount = false) {
    const shown = nativeAmount && typeof value === "string" ? amount(value) : value;
    rows.push(label+" "+(shown??"UNKNOWN")+" ("+evidence+")");
  }
  detail("Buyer",p.buyer,p.fieldEvidence.buyer);
  detail("Miner",p.miner,p.fieldEvidence.miner);
  detail("Escrow (raw)",p.escrowRaw,p.fieldEvidence.escrowRaw, true);
  detail("Miner payout (raw)",p.minerPaidRaw,p.fieldEvidence.minerPaidRaw, true);
  detail("Refund (raw)",p.refundRaw,p.fieldEvidence.refundRaw, true);
  detail("Measured compute (GN)",p.measuredCompute,p.fieldEvidence.measuredCompute);
  detail("Cooperative settlement",p.cooperative,p.fieldEvidence.cooperative);
  if (Object.hasOwn(p, "grossSettlementRaw")) {
    detail("Gross settlement (raw)", p.grossSettlementRaw, p.fieldEvidence.grossSettlementRaw ?? "missing evidence", true);
  }
  detail("Scoring evidence",p.scoring,p.fieldEvidence.scoring);
  rows.push(...renderVoucherLines(p.voucher,p.fieldEvidence.voucher));
  if (Object.hasOwn(p, "issuances")) {
    if (p.issuances == null) {
      rows.push("Issuances UNKNOWN (" + (p.fieldEvidence.issuances ?? "missing evidence") + ")");
    } else if (p.issuances.length === 0) {
      rows.push("Issuances none (" + (p.fieldEvidence.issuances ?? "") + ")");
    } else {
      for (const item of p.issuances) {
        const roleText = (item.beneficiaryRole ?? "UNKNOWN") + " (" + item.beneficiaryRoleEvidence + ")";
        rows.push(
          "Issuance asset " +
            item.asset +
            " beneficiary " +
            item.beneficiary +
            " (" +
            roleText +
            ") units (raw) " +
            item.unitsRaw +
            " [" +
            (item.paired ? "paired" : "unpaired") +
            "] (" +
            item.evidence +
            ")",
        );
      }
    }
  }
  const fields={validator:"ComputeChannel.ValidatorFeeAccrued.amount","audit earmark":"ComputeChannel.AuditFeeEarmarked.amount",transaction:"TransactionPayment.TransactionFeePaid.actual_fee"};
  for(const f of p.fees){
    rows.push(f.kind+" fee (raw) "+amount(f.raw)+" (System.Events seq "+p.sourceSeq+", event "+f.event+", "+(f.kind==="validator"?fields.validator:f.kind==="audit earmark"?fields["audit earmark"]:f.kind==="transaction"?fields.transaction:"UNKNOWN")+")");
    if(f.kind==="transaction"){
      rows.push("Transaction fee payer "+(f.payer==null ? "UNKNOWN (event "+f.event+" has no TransactionPayment.TransactionFeePaid.who)" : f.payer+" (event "+f.event+", TransactionPayment.TransactionFeePaid.who)"));
      if(Object.hasOwn(f,"payerRole")){
        rows.push("Transaction fee payer role "+(f.payerRole??"UNKNOWN")+" ("+(f.payerRoleEvidence??"missing evidence")+")");
      }
    }
  }
  if(!p.fees.length)rows.push("Fees UNKNOWN (no attributable fee recorded)");
  if (Object.hasOwn(p, "channelAfter") && p.channelAfter !== undefined) {
    const after = p.channelAfter;
    const summary = format === "human" && after.recordPresent === true && after.state != null && after.openingDepositRaw != null
      ? presentChannelSummary(after.state, amount(after.openingDepositRaw, " raw"), after.stillReservedReason)
      : after.summary;
    const afterText =
      p.channelAfter.recordPresent === true
        ? summary + " (" + p.channelAfter.evidence + ")"
        : p.channelAfter.recordPresent === false
          ? "UNKNOWN (record absent at block hash; " + p.channelAfter.evidence + ")"
          : "UNKNOWN (" + p.channelAfter.evidence + ")";
    rows.push("Channel after block: " + afterText);
  }
  if (Object.hasOwn(p, "transcriptCommitment") && p.transcriptCommitment !== undefined) {
    const tr = p.transcriptCommitment;
    const trText =
      tr.present === true
        ? "present " + tr.commitment + " retention " + tr.retention + " (" + tr.evidence + ")"
        : tr.present === false
          ? "absent (" + tr.evidence + ")"
          : "UNKNOWN (" + tr.evidence + ")";
    rows.push("Transcript commitment " + trText);
  }
  rows.push("Expected miner payout (raw) "+(p.expectedMinerRaw==null ? "UNKNOWN (no --amount given)" : amount(p.expectedMinerRaw)+" (caller input)"),
    "Verified miner transfer matches caller amount "+(p.expectedMinerRaw==null ? "UNKNOWN (no --amount given)" : p.matchesExpected??"UNKNOWN (missing verified miner transfer)"),
    "Ancestry to reported finalized head "+(p.atOrUnderFinalizedHead??"UNKNOWN")+(p.ancestryDetail ? " ("+p.ancestryDetail+")" : p.atOrUnderFinalizedHead==null ? " (missing recorded ancestry)" : ""),
    "Output delivery "+p.delivery.status+" ("+p.delivery.reason+" Least evidence: "+p.delivery.leastEvidence+")",
    p.evidence);
  if (Object.hasOwn(p, "receipt") && p.receipt !== undefined) {
    rows.push(
      "Receipt schema " +
        p.receipt.schema +
        " (three block fields " +
        (p.receipt.threeBlockFieldsLeftNull ? "left null" : "present") +
        ", complete " +
        String(p.receipt.complete) +
        ")",
    );
    for (const claim of p.receipt.claims) {
      const renderedValue = claim.receiptValue == null ? "UNKNOWN" : String(claim.receiptValue);
      rows.push(
        "Receipt claim " + claim.field + " " + renderedValue + " [" + claim.status + "] (" + claim.evidence + ")",
      );
    }
    rows.push("Receipt note: " + p.receipt.evidence);
  }
  if (p.feeSplit !== undefined) rows.push(renderFeeSplit(p.feeSplit));
  return rows.join("\n");
}
