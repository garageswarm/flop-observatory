// Offline evidence from one payment bundle. Monetary quantities stay in integer base units.
import { feedText } from "./feed.js";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { NEXT_FEE_MULTIPLIER_KEY, SYSTEM_EVENTS_KEY } from "./channel-cost/recordings.js";
import { readRegularFile } from "./files.js";
import { answerCall, paymentCalls } from "./payment-check.js";
import type { AnsweredCall } from "./recording-reader.js";
import { decodeBlockEvents, decodeStorageValue, reviewedGenesisOf, runtimeOfBlock, type BlockEvents } from "./scale/block.js";
import { UPGRADE_KEYS } from "./upgrade-watch.js";

const hashPattern = /^0x[0-9a-f]{64}$/;
const root = dirname(dirname(fileURLToPath(import.meta.url)));
const callNames = ["settle", "force_open"] as const;
type FeeCall = typeof callNames[number];
type OuterCall = { pallet: string; name: string; signer: string | null };
type PinInput = Omit<Parameters<typeof decodeBlockEvents>[0], "events">;
type BlockEvent = Extract<BlockEvents, { decoded: true }>["events"][number];
type Event = Pick<BlockEvent, "index" | "pallet" | "event" | "phase" | "fields">;

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw Error("invalid recorded object");
  return value as Record<string, unknown>;
}
function hash(value: unknown) {
  if (typeof value !== "string" || !hashPattern.test(value)) throw Error("invalid recorded hash");
  return value;
}
function bytes(value: unknown) {
  if (typeof value !== "string" || !/^0x(?:[0-9a-f]{2})+$/.test(value)) throw Error("invalid recorded bytes");
  return Buffer.from(value.slice(2), "hex");
}
function raw(value: unknown) {
  if (typeof value !== "string" || !/^(0|[1-9]\d{0,38})$/.test(value) || BigInt(value) >= 1n << 128n) {
    throw Error("expected an unsigned u128 amount");
  }
  return BigInt(value);
}
export function units(value: bigint) {
  const digits = value.toString().padStart(19, "0");
  const fraction = digits.slice(-18).replace(/0+$/, "");
  return digits.slice(0, -18) + (fraction ? "." + fraction : "");
}
function ref(call: AnsweredCall) {
  return call.attemptName + " seq " + call.seq;
}

export function multiplierRead(calls: AnsweredCall[], parent: string) {
  const matches = calls.filter(c => c.method === "state_getStorage" &&
    (c.params[0] === NEXT_FEE_MULTIPLIER_KEY || c.why.includes("NextFeeMultiplier") ||
      (c.attemptName === "parent-metadata" && c.seq === 2)));
  if (matches.length > 1) throw Error("ambiguous multiplier reads");
  const call = matches.at(0);
  if (call && (call.params.length !== 2 || call.params[0] !== NEXT_FEE_MULTIPLIER_KEY || call.params[1] !== parent)) {
    throw Error("multiplier needs its exact storage key at the recorded parent hash");
  }
  if (call && call.result !== null && (typeof call.result !== "string" || !/^0x[0-9a-f]{32}$/.test(call.result))) {
    throw Error("multiplier needs exactly 16 recorded bytes");
  }
  return call;
}
function multiplierText(call: AnsweredCall | undefined, pin: PinInput | undefined) {
  if (!call) return "UNKNOWN (no exact-parent read)";
  if (call.result === null) return "UNKNOWN (null at " + ref(call) + ")";
  if (!pin) return "UNKNOWN (runtime unreviewed, " + ref(call) + ")";
  try {
    const decoded = decodeStorageValue({ ...pin, pallet: "TransactionPayment", entry: "NextFeeMultiplier",
      keys: [], key: bytes(NEXT_FEE_MULTIPLIER_KEY), answer: bytes(call.result) });
    if (!decoded.decoded) throw Error(decoded.refused);
    if (!decoded.stored) throw Error("no stored value");
    const value = raw(decoded.value);
    return units(value) + " (raw " + value + ", " + ref(call) + ")";
  } catch (e) {
    return "UNKNOWN (" + ref(call) + ", " + (e instanceof Error ? e.message : "storage read refused") + ")";
  }
}

// A future admitted body reader supplies one outer call per extrinsic in body order.
// Without it, fee events remain observations at their own indices and make no claim about the call.
export function feeRows(events: readonly Event[], calls: readonly OuterCall[] | null) {
  const groups = new Map<number, Event[]>();
  for (const e of events) {
    if (e.pallet !== "System" && e.pallet !== "TransactionPayment") continue;
    if (e.event !== "TransactionFeePaid" && e.event !== "ExtrinsicSuccess" && e.event !== "ExtrinsicFailed") continue;
    if (!e.phase || typeof e.phase !== "object" || Array.isArray(e.phase) || e.phase.variant !== "ApplyExtrinsic") continue;
    const index = e.phase.fields;
    if (typeof index !== "number" || !Number.isSafeInteger(index) || index < 0 || (calls && index >= calls.length)) throw Error("invalid fee phase index");
    const group = groups.get(index) ?? [];
    group.push(e);
    groups.set(index, group);
  }
  const rows: { index: number; name: FeeCall | null; outcome: string; total: bigint; tip: bigint; feeEvent: number; outcomeEvent: number }[] = [];
  const issues: string[] = [];
  for (const [index, call] of calls?.entries() ?? []) {
    if (call.pallet === "ComputeChannel" && (call.name === "settle" || call.name === "force_open") && !groups.has(index)) {
      issues.push(call.name + " extrinsic " + index + ": UNKNOWN (no outcome or fee)");
    }
  }
  for (const [index, group] of groups) {
    const call = calls?.at(index);
    if (call && call.pallet !== "ComputeChannel") continue;
    const name = call?.name;
    if (name !== undefined && name !== "settle" && name !== "force_open") continue;
    const fees = group.filter(e => e.pallet === "TransactionPayment" && e.event === "TransactionFeePaid");
    if (!call && !fees.length) continue;
    const outcomes = group.filter(e => e.pallet === "System" && (e.event === "ExtrinsicSuccess" || e.event === "ExtrinsicFailed"));
    const fee = fees.at(0), outcome = outcomes.at(0);
    if (!fee || fees.length !== 1 || !outcome || outcomes.length !== 1) {
      issues.push((call?.name ?? "unclassified") + " extrinsic " + index + ": UNKNOWN (need exactly one fee and one outcome)");
      continue;
    }
    const fields = object(fee.fields);
    if (typeof fields.who !== "string" || !hashPattern.test(fields.who) || (call && fields.who !== call.signer)) {
      issues.push((call?.name ?? "unclassified") + " extrinsic " + index + ": UNKNOWN (payer or signer mismatch)");
      continue;
    }
    const total = raw(fields.actual_fee), tip = raw(fields.tip);
    if (tip > total) throw Error("tip exceeds actual fee");
    rows.push({ index, name: name ?? null, total, tip, feeEvent: fee.index,
      outcomeEvent: outcome.index, outcome: outcome.event === "ExtrinsicSuccess" ? "success" : "failed" });
  }
  return { rows, issues };
}

export function feeLevel(dir: string) {
  const { calls } = paymentCalls(dir);
  const vectors = calls.filter(c => c.method === "state_getStorage" && c.params[0] === SYSTEM_EVENTS_KEY);
  const vector = vectors.at(0);
  if (vectors.length !== 1 || !vector) throw Error("expected one block event vector");
  const block = hash(vector.params[1]);
  const header = object(answerCall(calls, "chain_getHeader", block)?.result);
  if (typeof header.number !== "string" || !/^0x[0-9a-f]{1,8}$/i.test(header.number)) throw Error("invalid header height");
  const height = Number(header.number), parent = hash(header.parentHash);
  const anchor = answerCall(calls, "chain_getBlockHash", height);
  if (parent === block || (anchor && anchor.result !== block)) throw Error("block anchor mismatch");
  const previous = answerCall(calls, "chain_getBlockHash", height - 1);
  if (previous && previous.result !== parent) throw Error("parent anchor mismatch");
  const genesis = hash(answerCall(calls, "chain_getBlockHash", 0)?.result);
  if (genesis !== reviewedGenesisOf("flop-testnet")) throw Error("expected testnet genesis");
  const marker = bytes(answerCall(calls, "state_getStorage", UPGRADE_KEYS.lastRuntimeUpgrade, block)?.result);
  const runtime = runtimeOfBlock(marker, genesis);
  const spec = runtime.found ? runtime.reviewed : runtime.named;
  if (!spec || spec.specName !== "flop-testnet") throw Error("invalid testnet execution marker");
  const metadata = answerCall(calls, "state_getMetadata", parent);
  if (!metadata) throw Error("missing metadata at exact parent");
  const versionCall = answerCall(calls, "state_getRuntimeVersion", parent);
  if (versionCall) {
    const version = object(versionCall.result);
    if (version.specName !== spec.specName || version.specVersion !== spec.specVersion) throw Error("parent runtime disagrees with execution marker");
  }
  const read = multiplierRead(calls, parent);
  const body = answerCall(calls, "chain_getBlock", block);
  if (body && body.result !== null) {
    const recorded = object(object(body.result).block);
    if (feedText(recorded.header) !== feedText(header) || !Array.isArray(recorded.extrinsics) ||
        !recorded.extrinsics.every(xt => typeof xt === "string" && /^0x(?:[0-9a-f]{2})+$/.test(xt))) {
      throw Error("block body does not match the recorded header or extrinsics");
    }
  }
  const pin = runtime.found ? { specName: spec.specName, specVersion: spec.specVersion, genesisHash: genesis,
    lastRuntimeUpgrade: marker, metadata: bytes(metadata.result), shapeText: readRegularFile(join(root, runtime.reviewed.shapeFile)).toString("utf8") } : undefined;
  const decoded = pin ? decodeBlockEvents({ ...pin, events: bytes(vector.result) }) : undefined;
  if (decoded && !decoded.decoded) throw Error(decoded.refused);
  return { height, block, parent, spec: spec.specVersion, multiplier: multiplierText(read, pin), source: ref(vector),
    body: body && body.result !== null ? ref(body) : null, metadata: ref(metadata),
    reason: runtime.found ? "signed outer-call reader pending review" : runtime.refused,
    ...feeRows(decoded?.decoded ? decoded.events : [], null) };
}
export function renderFeeLevel(report: ReturnType<typeof feeLevel>) {
  const lines = ["Testnet block " + report.height + " " + report.block, "Parent " + report.parent + " (" + report.metadata + ")",
    "Executing runtime flop-testnet " + report.spec, "Fee multiplier: " + report.multiplier];
  for (const name of callNames) {
    const rows = report.rows.filter(r => r.name === name);
    if (!rows.length) lines.push("ComputeChannel." + name + ": UNKNOWN (" + (report.body ? report.reason : "missing block body") + ")");
    else {
      const fees = rows.map(r => r.total);
      const low = fees.reduce((a, b) => a < b ? a : b), high = fees.reduce((a, b) => a > b ? a : b);
      lines.push("ComputeChannel." + name + ": " + units(low) + " to " + units(high) + " FLOP (" + report.body + ")");
    }
  }
  for (const r of report.rows) lines.push((r.name ?? "Unclassified") + " extrinsic " + r.index + " " + r.outcome +
    " | fee including tip " + units(r.total) + " FLOP | tip " + units(r.tip) + " | excluding tip " + units(r.total - r.tip) +
    " | " + report.source + ", fee event " + r.feeEvent + ", outcome event " + r.outcomeEvent);
  return lines.concat(report.issues).join("\n");
}
