#!/usr/bin/env node
// What differs between two reviewed shape files (shapes/*.json, flop-observatory/decoder-shape@5),
// at the places listed here, and nowhere else: the index and storage prefix of System, ComputeChannel,
// FlopSessionKeys, ModelRegistry, MinerStaking, HwCalibration and Aleph, their 25 stated storage entries
// (modifier, hashers, key type, value type, default bytes), their 11 stated constants (type and
// value bytes), an entry or a constant stated on one side and absent on the other (the one absent
// form, { "absent": true }), the ComputeChannel events, the fields of a channel and its states, the fields of
// an event record and of LastRuntimeUpgrade, and the System.Version type. The types of an entry are
// followed down to where they differ, so a change in System.Events names the pallet and the event of
// the outer event enum it is in. The stated lists (the fields of a channel and its states, the event
// record and the fields of LastRuntimeUpgrade) are compared too, after the entries' value types.
//
//   node scripts/shape-diff.mjs <old shape file> <new shape file>
//
// Type ids are renumbered between runtimes, so a type is compared by what it is, never by its name:
// its kind, its path, and the structure of what its kind holds, followed down: the fields of a
// composite, the fields of each variant of an enum, the element of a sequence or an array, the members
// of a tuple and the type inside a compact. A change of ids alone is not a difference. Each pair of
// types is followed once, so a type that refers to itself ends, and a change in it is printed once,
// where it is first met.
//
// What it does not follow: a type's params. A type's params are in its name, and the types they name
// are in the shape's type table, but neither the structure nor typeDiff follows them. A type reached only
// through a param is therefore not compared, and a change in it is not in the diff. Each pallet's Call
// and the RuntimeCall are reached only so, so a change of a call (one added, removed or moved) does not
// show here. "No difference in what the shapes state" in its output means no difference at the places
// listed above, compared as described here, and nothing more. A differ that follows params is later
// work.
//
// Before it compares, it reads each file: one that does not exist, is not JSON, whose schema is not
// exactly flop-observatory/decoder-shape@5, that lacks a part the diff reads or holds a part it does
// not read is refused with one line on stderr and exit code 2. Exit code 0 means the comparison
// ran, whether or not something differs: the diff is a report, and the test that holds the committed
// diff to a fresh run is the check. The first line names both specs; then one line per difference,
// sorted, plain text, and for a stated pallet with no difference one line that says so. Aleph's
// section (@5) holds its index, its storage prefix and its one entry, LastFinalized.
// shapes/diff-tzkv-runtime-1014014-1014020.txt is its output for the first two reviewed runtimes, held to
// a fresh run by test/upgrade-shape.test.ts; shapes/diff-tzkv-runtime-1014020-1014027.txt and
// shapes/diff-tzkv-runtime-1014027-1014029.txt are its output for the next two, held to a fresh run by
// test/runtime-1014029.test.ts; shapes/diff-tzkv-runtime-1014029-1014031.txt is its output for the
// fifth, held to a fresh run by test/runtime-1014031.test.ts; and
// shapes/diff-tzkv-runtime-1014031-flop-testnet-1014035.txt is its output from the fifth to the sixth,
// the line of testnet's chain, held to a fresh run by test/runtime-1014035.test.ts.
import { createHash } from "node:crypto";
import { pathToFileURL } from "node:url";
import {
  BOUNDED_JSON_REFUSAL,
  BoundedJsonRefusal,
  MAX_JSON_DEPTH,
  MAX_TOOL_JSON_BYTES,
  parseBoundedJson,
  readBoundedText,
} from "./bounded-json.mjs";

/** The one shape format this diff reads, as src/scale/shape.ts writes it. */
export const SHAPE_SCHEMA = "flop-observatory/decoder-shape@5";

/** A shape file the diff will not read, and why: the command prints it on one line and exits 2. */
export class ShapeRefused extends Error {}

/** A type name without the ids it carries, for a reader: H256#13 is H256. */
const plainName = (name) => String(name).replace(/#\d+/g, "");

/**
 * The structural form of every type of one shape's table, by name, as a sha256 of its structure. A
 * type met again on the way down is written by how many steps up it is. A form is kept for later
 * asks only when the walk below it met no type again, since only then is it the same from every
 * place, so the answer for a type never depends on the order types are asked.
 */
export function structure(types) {
  const memo = new Map();
  /** The form of a type at this place, and the highest place on the stack any of its back steps reaches. */
  const visit = (name, stack) => {
    if (stack.length > MAX_JSON_DEPTH) throw new BoundedJsonRefusal();
    if (memo.has(name)) {
      const cached = memo.get(name);
      if (stack.length + cached.height > MAX_JSON_DEPTH) throw new BoundedJsonRefusal();
      return { h: cached.h, low: Infinity, height: cached.height };
    }
    const t = Object.hasOwn(types, name) ? types[name] : undefined;
    if (t === undefined) return { h: `unknown ${plainName(name)}`, low: Infinity, height: 0 };
    const at = stack.indexOf(name);
    if (at >= 0) return { h: `recursive ${stack.length - at}`, low: at, height: 0 };
    const next = [...stack, name];
    let low = Infinity;
    let maxChildHeight = -1;
    const of = (n) => {
      const r = visit(n, next);
      if (r.low < low) low = r.low;
      if (r.height > maxChildHeight) maxChildHeight = r.height;
      return r.h;
    };
    const fields = (fs) => fs.map((f) => `${f.name ?? ""}:${of(f.type)}`).join(",");
    let text;
    if (t.kind === "primitive") text = `primitive ${t.primitive}`;
    else if (t.kind === "composite") text = `composite ${t.path.join("::")} {${fields(t.fields)}}`;
    else if (t.kind === "variant") text = `variant ${t.path.join("::")} <${t.variants.map((v) => `${v.index} ${v.name}(${fields(v.fields)})`).join(";")}>`;
    else if (t.kind === "sequence") text = `sequence ${of(t.element)}`;
    else if (t.kind === "array") text = `array ${t.len} ${of(t.element)}`;
    else if (t.kind === "tuple") text = `tuple (${t.types.map(of).join(",")})`;
    else if (t.kind === "compact") text = `compact ${of(t.type)}`;
    else text = `kind ${t.kind}`;
    const h = createHash("sha256").update(text).digest("hex");
    const height = maxChildHeight < 0 ? 0 : maxChildHeight + 1;
    // Cyclic: a back step was taken somewhere below, so the form depends on where the walk entered
    // the cycle. Only a form with no back step is the same from every place, and only it is kept.
    const cyclic = low !== Infinity;
    if (!cyclic) memo.set(name, { h, height });
    return { h, low, height };
  };
  return (name) => visit(name, []).h;
}

/** The parts of a shape the diff reads, by place: a part outside these is refused, so none is missed. */
export const HANDLED = {
  top: ["aleph", "compute_channel", "flop_session_keys", "hw_calibration", "miner_staking", "model_registry", "schema", "spec_name", "spec_version", "system", "types"],
  aleph: ["index", "last_finalized", "storage_prefix"],
  system: ["account", "events", "index", "last_runtime_upgrade", "storage_prefix", "version"],
  compute_channel: ["channel_authored_opened_at", "channel_calibration_snapshots", "channel_decode_policies", "channel_states", "channels", "constants", "events", "failed_acks", "index", "miner_capacity_reservation_rate", "miner_capacity_reservations", "storage_prefix"],
  flop_session_keys: ["circuit_breakers", "constants", "delegate_sessions", "index", "rotation_history", "session_count", "session_nonces", "sessions", "storage_prefix"],
  model_registry: ["allowed_decode_policies", "index", "measured_roots", "models", "models_by_miner", "storage_prefix"],
  miner_staking: ["index", "miners", "storage_prefix"],
  hw_calibration: ["benchmark_burst_caps", "calibration_versions", "constants", "index", "last_initial_calibration", "storage_prefix"],
  entry: ["default", "hashers", "key", "modifier", "value"],
  constant: ["type", "value"],
  absent: ["absent"],
};
const LISTS = { "system.events": "record", "system.last_runtime_upgrade": "fields", "compute_channel.channels": "fields" };

const hasMarketState = s => s.spec_name === "tzkv-runtime" && s.spec_version === 1014038;
const marketEntry = ["model_registry", "market_states", "ModelRegistry.MarketStates"];
const hasTestnetVoucher = s => s.spec_name === "flop-testnet" && Number.isSafeInteger(s.spec_version) && s.spec_version >= 1014042 && s.spec_version <= 0xffffffff;
// Earlier reviewed files at these same spec versions predate the deposit section.
const beforeDeposit = new Set([
  "422b9e05acabee4e4551c4772e775d85f9dc2466deba0f94111767eb2f0c8bbb",
  "7a42abfc94a6f24a81a58f894d18aac84d982a4f2b122ced9791eb9be4646453",
]);
const hasDeposit = s => hasTestnetVoucher(s) && (Object.hasOwn(s, "balances") ||
  !beforeDeposit.has(createHash("sha256").update(JSON.stringify(s, null, 2) + "\n").digest("hex")));
const balancesPallet = ["balances", "Balances"];
const depositConstant = ["balances", "existential_deposit", "Balances.ExistentialDeposit"];
const VOUCHER_HANDLED = {
  transaction_payment: ["index", "next_fee_multiplier", "storage_prefix"],
  balances: ["constants", "index", "storage_prefix"],
  assets: ["account", "asset", "index", "metadata", "storage_prefix"],
  holder: ["balances_on_hold", "index", "storage_prefix"],
  ledger: ["constants", "index", "instruments", "storage_prefix"],
  campaign: ["campaign", "index", "observed_time", "storage_prefix"],
  retained_bootstrap: ["bootstrapped_at", "configuration", "index", "storage_prefix"],
  retained_mint: ["cutoff", "index", "storage_prefix"],
  timestamp: ["index", "now", "storage_prefix"],
  emergency_pause: ["global_pause", "index", "paused_pallets", "storage_prefix"],
};
const multiplierPallet = ["transaction_payment", "TransactionPayment"];
const multiplierEntry = ["transaction_payment", "next_fee_multiplier", "TransactionPayment.NextFeeMultiplier"];
// The diff can compare the original reviewed files with their re-pins. Other scoped files require the section.
const oldMultiplierShapes = new Set([
  "422b9e05acabee4e4551c4772e775d85f9dc2466deba0f94111767eb2f0c8bbb",
  "7a42abfc94a6f24a81a58f894d18aac84d982a4f2b122ced9791eb9be4646453",
]);
const hasMultiplier = s => hasTestnetVoucher(s) && (Object.hasOwn(s, "transaction_payment") ||
  !oldMultiplierShapes.has(createHash("sha256").update(JSON.stringify(s, null, 2) + "\n").digest("hex")));
const VOUCHER_PALLETS = [
  ["assets", "Assets"],
  ["holder", "Holder"],
  ["ledger", "Ledger"],
  ["campaign", "Campaign"],
  ["retained_bootstrap", "RetainedBootstrap"],
  ["retained_mint", "RetainedMint"],
  ["timestamp", "Timestamp"],
  ["emergency_pause", "EmergencyPause"],
];
const VOUCHER_ENTRIES = [
  ["assets", "asset", "Assets.Asset"],
  ["assets", "account", "Assets.Account"],
  ["assets", "metadata", "Assets.Metadata"],
  ["holder", "balances_on_hold", "Holder.BalancesOnHold"],
  ["ledger", "instruments", "Ledger.Instruments"],
  ["campaign", "campaign", "Campaign.Campaign"],
  ["campaign", "observed_time", "Campaign.ObservedTime"],
  ["retained_bootstrap", "configuration", "RetainedBootstrap.Configuration"],
  ["retained_bootstrap", "bootstrapped_at", "RetainedBootstrap.BootstrappedAt"],
  ["retained_mint", "cutoff", "RetainedMint.Cutoff"],
  ["timestamp", "now", "Timestamp.Now"],
  ["emergency_pause", "global_pause", "EmergencyPause.GlobalPause"],
  ["emergency_pause", "paused_pallets", "EmergencyPause.PausedPallets"],
];
const VOUCHER_CONSTANTS = [
  ["ledger", "max_instruments", "Ledger.MaxInstruments"],
];
const PALLETS = [
  ["system", "System"],
  ["compute_channel", "ComputeChannel"],
  ["flop_session_keys", "FlopSessionKeys"],
  ["model_registry", "ModelRegistry"],
  ["miner_staking", "MinerStaking"],
  ["hw_calibration", "HwCalibration"],
  ["aleph", "Aleph"],
];
const ENTRIES = [
  ["system", "events", "System.Events"],
  ["system", "last_runtime_upgrade", "System.LastRuntimeUpgrade"],
  ["system", "account", "System.Account"],
  ["compute_channel", "channels", "ComputeChannel.Channels"],
  ["compute_channel", "failed_acks", "ComputeChannel.FailedAcks"],
  ["compute_channel", "channel_authored_opened_at", "ComputeChannel.ChannelAuthoredOpenedAt"],
  ["flop_session_keys", "sessions", "FlopSessionKeys.Sessions"],
  ["flop_session_keys", "session_nonces", "FlopSessionKeys.SessionNonces"],
  ["flop_session_keys", "circuit_breakers", "FlopSessionKeys.CircuitBreakers"],
  ["flop_session_keys", "delegate_sessions", "FlopSessionKeys.DelegateSessions"],
  ["model_registry", "models", "ModelRegistry.Models"],
  ["model_registry", "measured_roots", "ModelRegistry.MeasuredRoots"],
  ["model_registry", "allowed_decode_policies", "ModelRegistry.AllowedDecodePolicies"],
  ["miner_staking", "miners", "MinerStaking.Miners"],
  ["hw_calibration", "calibration_versions", "HwCalibration.CalibrationVersions"],
  ["hw_calibration", "last_initial_calibration", "HwCalibration.LastInitialCalibration"],
  ["compute_channel", "miner_capacity_reservation_rate", "ComputeChannel.MinerCapacityReservationRate"],
  ["compute_channel", "miner_capacity_reservations", "ComputeChannel.MinerCapacityReservations"],
  ["compute_channel", "channel_calibration_snapshots", "ComputeChannel.ChannelCalibrationSnapshots"],
  ["compute_channel", "channel_decode_policies", "ComputeChannel.ChannelDecodePolicies"],
  ["flop_session_keys", "session_count", "FlopSessionKeys.SessionCount"],
  ["flop_session_keys", "rotation_history", "FlopSessionKeys.RotationHistory"],
  ["model_registry", "models_by_miner", "ModelRegistry.ModelsByMiner"],
  ["hw_calibration", "benchmark_burst_caps", "HwCalibration.BenchmarkBurstCaps"],
  ["aleph", "last_finalized", "Aleph.LastFinalized"],
];
/** The stated constants, by section and key, each with its name: the part "constants" of its section holds exactly these. */
const CONSTANTS = [
  ["compute_channel", "unconsented_reservation_tariff", "ComputeChannel.UnconsentedReservationTariff"],
  ["compute_channel", "base_per_turn", "ComputeChannel.BasePerTurn"],
  ["compute_channel", "max_settlement_turns", "ComputeChannel.MaxSettlementTurns"],
  ["compute_channel", "max_unconsented_session_blocks", "ComputeChannel.MaxUnconsentedSessionBlocks"],
  ["compute_channel", "ack_window", "ComputeChannel.AckWindow"],
  ["compute_channel", "max_capacity_reservations_per_miner", "ComputeChannel.MaxCapacityReservationsPerMiner"],
  ["flop_session_keys", "circuit_breaker_period", "FlopSessionKeys.CircuitBreakerPeriod"],
  ["flop_session_keys", "circuit_breaker_max_txs", "FlopSessionKeys.CircuitBreakerMaxTxs"],
  ["flop_session_keys", "circuit_breaker_max_spend", "FlopSessionKeys.CircuitBreakerMaxSpend"],
  ["flop_session_keys", "max_session_duration", "FlopSessionKeys.MaxSessionDuration"],
  ["hw_calibration", "calibration_lease_blocks", "HwCalibration.CalibrationLeaseBlocks"],
];


const isRecord = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
/** The one absent form: exactly { "absent": true }. */
const isAbsent = (v) => isRecord(v) && Object.keys(v).length === 1 && v.absent === true;
const isFieldList = (v) => Array.isArray(v) && v.every((f) => isRecord(f) && (f.name === null || typeof f.name === "string") && typeof f.type === "string");
const isVariantList = (v) => Array.isArray(v) && v.every((x) => isRecord(x) && Number.isInteger(x.index) && typeof x.name === "string" && isFieldList(x.fields));

/** The shape, checked to hold exactly the parts the diff reads, each of the form it reads. Throws ShapeRefused, naming the file. */
export function checkShape(s, name) {
  const refuse = (why) => {
    throw new ShapeRefused(`${name}: ${why}`);
  };
  const exactly = (o, keys, where) => {
    if (!isRecord(o)) refuse(`${where} is not an object`);
    const have = Object.keys(o).sort();
    const missing = keys.filter((k) => !have.includes(k));
    const extra = have.filter((k) => !keys.includes(k));
    if (missing.length > 0) refuse(`${where} lacks ${missing.join(", ")}`);
    if (extra.length > 0) refuse(`${where} holds ${extra.join(", ")}, which the diff does not read`);
  };
  if (!isRecord(s)) refuse("the shape is not an object");
  if (s.schema !== SHAPE_SCHEMA) refuse(`the schema is ${JSON.stringify(s.schema)}, not ${SHAPE_SCHEMA}`);
  const validSpec =
    typeof s.spec_name === "string" &&
    Number.isSafeInteger(s.spec_version) &&
    s.spec_version >= 0 &&
    s.spec_version <= 0xffffffff &&
    !Object.is(s.spec_version, -0);
  if ("spec_name" in s && "spec_version" in s && !validSpec)
    refuse("spec_name and spec_version are not a string and a u32 safe integer");
  const voucher = hasTestnetVoucher(s);
  const multiplier = hasMultiplier(s);
  const deposit = hasDeposit(s);
  const topKeys = [...HANDLED.top, ...(voucher ? VOUCHER_PALLETS.map(([k]) => k) : []), ...(multiplier ? ["transaction_payment"] : []), ...(deposit ? ["balances"] : [])].sort();
  exactly(s, topKeys, "the shape");
  if (!validSpec) refuse("spec_name and spec_version are not a string and a u32 safe integer");
  if (!isRecord(s.types)) refuse("types is not an object");
  const pallets = [...PALLETS, ...(voucher ? VOUCHER_PALLETS : []), ...(multiplier ? [multiplierPallet] : []), ...(deposit ? [balancesPallet] : [])];
  for (const [k, pallet] of pallets) {
    const baseFields = HANDLED[k] ?? VOUCHER_HANDLED[k];
    const fields = k === "model_registry" && hasMarketState(s) ? [...baseFields, "market_states"].sort() : baseFields;
    exactly(s[k], fields, pallet);
    if (!Number.isInteger(s[k].index) || typeof s[k].storage_prefix !== "string") refuse(`${pallet} has no integer index and string storage prefix`);
  }
  const entries = [...ENTRIES, ...(hasMarketState(s) ? [marketEntry] : []), ...(voucher ? VOUCHER_ENTRIES : []), ...(multiplier ? [multiplierEntry] : [])];
  for (const [p, e, label] of entries) {
    const list = LISTS[`${p}.${e}`];
    // An entry with no list beside it may be the absent form, and then holds that and nothing else.
    if (list === undefined && isRecord(s[p][e]) && "absent" in s[p][e]) {
      exactly(s[p][e], HANDLED.absent, label);
      if (!isAbsent(s[p][e])) refuse(`${label} is not the absent form`);
      continue;
    }
    exactly(s[p][e], list === undefined ? HANDLED.entry : [...HANDLED.entry, list].sort(), label);
    const x = s[p][e];
    if (typeof x.modifier !== "string" || !Array.isArray(x.hashers) || typeof x.default !== "string" || typeof x.value !== "string" || (x.key !== null && typeof x.key !== "string")) refuse(`${label} is not an entry of the form the diff reads`);
    if (list !== undefined && !isFieldList(x[list])) refuse(`${label} ${list} is not a list of fields`);
  }
  const constants = [...CONSTANTS, ...(voucher ? VOUCHER_CONSTANTS : []), ...(deposit ? [depositConstant] : [])];
  for (const p of [...new Set(constants.map(([section]) => section))]) {
    const label = pallets.find(([k]) => k === p)?.[1];
    exactly(s[p].constants, constants.filter(([section]) => section === p).map(([, k]) => k).sort(), `${label} constants`);
  }
  for (const [p, k, label] of constants) {
    const c = s[p].constants[k];
    if (isRecord(c) && "absent" in c) {
      exactly(c, HANDLED.absent, `${label} constant`);
      if (!isAbsent(c)) refuse(`${label} constant is not the absent form`);
      continue;
    }
    exactly(c, HANDLED.constant, `${label} constant`);
    if (typeof c.type !== "string" || typeof c.value !== "string") refuse(`${label} constant is not a type name and value bytes`);
  }
  if (!isVariantList(s.compute_channel.events)) refuse("ComputeChannel events is not a list of variants");
  if (!isVariantList(s.compute_channel.channel_states)) refuse("ComputeChannel channel_states is not a list of variants");
  if (typeof s.system.version !== "string") refuse("System version is not a type name");
  return s;
}

/** A shape file's text read and checked. Throws ShapeRefused, naming the file. */
export function readShape(text, name) {
  let s;
  try {
    s = parseBoundedJson(text, { maxBytes: MAX_TOOL_JSON_BYTES });
  } catch (error) {
    if (error instanceof BoundedJsonRefusal) throw error;
    throw new ShapeRefused(`${name}: not JSON`);
  }
  return checkShape(s, name);
}

/** The lines that say what differs from shape a to shape b: the specs, then each difference, sorted. Pure. */
export function shapeDiff(a, b) {
  checkShape(a, "the old shape");
  checkShape(b, "the new shape");
  const sa = structure(a.types);
  const sb = structure(b.types);
  const out = new Set();
  const seen = new Set();
  const fieldList = (fs) => fs.map((f) => `${f.name ?? "_"}: ${plainName(f.type)}`).join(", ");
  /** The differences between two lists of fields, compared by name and position, then type by type. */
  const fieldsDiff = (fa, fb, label, depth = 0) => {
    const na = fa.map((f) => f.name ?? "_").join(", ");
    const nb = fb.map((f) => f.name ?? "_").join(", ");
    if (na !== nb) {
      out.add(`${label}: fields were (${fieldList(fa)}), now (${fieldList(fb)})`);
      return;
    }
    // A lone unnamed field (a pallet's events inside the outer event enum) adds nothing to the label.
    fa.forEach((f, i) => typeDiff(f.type, fb[i].type, f.name !== null ? `${label}.${f.name}` : fa.length === 1 ? label : `${label}.${i}`, depth));
  };
  const variantsDiff = (va, vb, label, what, depth = 0) => {
    const byName = (vs) => new Map(vs.map((v) => [v.name, v]));
    const ma = byName(va);
    const mb = byName(vb);
    for (const [n, v] of ma) if (!mb.has(n)) out.add(`${label}: ${what} ${n} removed, was at index ${v.index} (${fieldList(v.fields)})`);
    for (const [n, v] of mb) if (!ma.has(n)) out.add(`${label}: ${what} ${n} added at index ${v.index} (${fieldList(v.fields)})`);
    for (const [n, x] of ma) {
      const y = mb.get(n);
      if (y === undefined) continue;
      if (x.index !== y.index) out.add(`${label}: ${what} ${n} moved from index ${x.index} to index ${y.index}`);
      fieldsDiff(x.fields, y.fields, `${label} ${what} ${n}`, depth);
    }
  };
  /** The differences between two types, by structure, followed to where they are, each pair of types once. */
  const typeDiff = (x, y, label, depth = 0) => {
    if (depth > MAX_JSON_DEPTH) throw new BoundedJsonRefusal();
    if (sa(x) === sb(y)) return;
    const key = JSON.stringify([x, y]);
    if (seen.has(key)) return;
    seen.add(key);
    const ta = Object.hasOwn(a.types, x) ? a.types[x] : undefined;
    const tb = Object.hasOwn(b.types, y) ? b.types[y] : undefined;
    if (ta === undefined || tb === undefined || ta.kind !== tb.kind || ta.path.join("::") !== tb.path.join("::")) {
      out.add(`${label}: type was ${plainName(x)}, now ${plainName(y)}`);
      return;
    }
    if (ta.kind === "composite") fieldsDiff(ta.fields, tb.fields, label, depth + 1);
    else if (ta.kind === "variant") variantsDiff(ta.variants, tb.variants, label, "variant", depth + 1);
    else if (ta.kind === "sequence") typeDiff(ta.element, tb.element, `${label} each`, depth + 1);
    else if (ta.kind === "compact") typeDiff(ta.type, tb.type, `${label} inner`, depth + 1);
    else if (ta.kind === "array") {
      if (ta.len !== tb.len) out.add(`${label}: length was ${ta.len}, now ${tb.len}`);
      else typeDiff(ta.element, tb.element, `${label} element`, depth + 1);
    } else if (ta.kind === "tuple") {
      if (ta.types.length !== tb.types.length) out.add(`${label}: type was ${plainName(x)}, now ${plainName(y)}`);
      else ta.types.forEach((t, i) => typeDiff(t, tb.types[i], `${label}.${i}`, depth + 1));
    } else out.add(`${label}: type was ${plainName(x)}, now ${plainName(y)}`);
  };
  const same = (label, x, y) => {
    if (JSON.stringify(x) !== JSON.stringify(y)) out.add(`${label}: was ${JSON.stringify(x)}, now ${JSON.stringify(y)}`);
  };
  const bothVoucher = hasTestnetVoucher(a) && hasTestnetVoucher(b);
  const bothMultiplier = hasMultiplier(a) && hasMultiplier(b);
  if (hasMultiplier(a) !== hasMultiplier(b))
    out.add(`TransactionPayment.NextFeeMultiplier: ${hasMultiplier(b) ? "newly stated" : "no longer stated"} in the reviewed shape`);
  const oldDeposit = hasDeposit(a), newDeposit = hasDeposit(b);
  const bothDeposit = oldDeposit && newDeposit;
  if (oldDeposit !== newDeposit)
    out.add(`Balances.ExistentialDeposit constant: ${newDeposit ? "newly stated" : "no longer stated"} in the reviewed shape`);
  const pallets = [...PALLETS, ...(bothVoucher ? VOUCHER_PALLETS : []), ...(bothMultiplier ? [multiplierPallet] : []), ...(bothDeposit ? [balancesPallet] : [])];
  for (const [k, name] of pallets) {
    same(`${name} index`, a[k].index, b[k].index);
    same(`${name} storage prefix`, a[k].storage_prefix, b[k].storage_prefix);
  }
  /** A stated thing on one side and absent on the other, in one line: what it is on the side that states it. */
  const presence = (name, x, y, what) => {
    if (isAbsent(x) && isAbsent(y)) return true;
    if (isAbsent(x)) out.add(`${name}: absent before, now stated (${what(y)})`);
    else if (isAbsent(y)) out.add(`${name}: stated before (${what(x)}), now absent`);
    else return false;
    return true;
  };
  const entryText = (x) => `${x.modifier}, hashers ${JSON.stringify(x.hashers)}, key ${x.key === null ? "none" : plainName(x.key)}, value ${plainName(x.value)}, default bytes ${x.default}`;
  if (hasMarketState(a) !== hasMarketState(b))
    out.add(`ModelRegistry.MarketStates: ${hasMarketState(b) ? "newly stated" : "no longer stated"} in the reviewed shape`);
  if (hasTestnetVoucher(a) !== hasTestnetVoucher(b)) {
    const dir = hasTestnetVoucher(b) ? "newly stated" : "no longer stated";
    for (const [, , name] of VOUCHER_ENTRIES) out.add(`${name}: ${dir} in the reviewed shape`);
    for (const [, , label] of VOUCHER_CONSTANTS) out.add(`${label} constant: ${dir} in the reviewed shape`);
  }
  const entries = [...ENTRIES, ...(hasMarketState(a) && hasMarketState(b) ? [marketEntry] : []), ...(bothVoucher ? VOUCHER_ENTRIES : []), ...(bothMultiplier ? [multiplierEntry] : [])];
  for (const [p, e, name] of entries) {
    const x = a[p][e];
    const y = b[p][e];
    if (presence(name, x, y, entryText)) continue;
    same(`${name} modifier`, x.modifier, y.modifier);
    same(`${name} hashers`, x.hashers, y.hashers);
    same(`${name} default bytes`, x.default, y.default);
    if ((x.key === null) !== (y.key === null)) out.add(`${name} key: was ${plainName(x.key)}, now ${plainName(y.key)}`);
    else if (x.key !== null) typeDiff(x.key, y.key, `${name} key`);
    typeDiff(x.value, y.value, `${name} value`);
  }
  const constants = [...CONSTANTS, ...(bothVoucher ? VOUCHER_CONSTANTS : []), ...(bothDeposit ? [depositConstant] : [])];
  for (const [p, k, label] of constants) {
    const name = `${label} constant`;
    const x = a[p].constants[k];
    const y = b[p].constants[k];
    if (presence(name, x, y, (c) => `${plainName(c.type)} ${c.value}`)) continue;
    typeDiff(x.type, y.type, `${name} type`);
    same(`${name} value bytes`, x.value, y.value);
  }
  variantsDiff(a.compute_channel.events, b.compute_channel.events, "ComputeChannel events", "event");
  typeDiff(a.system.version, b.system.version, "System.Version");
  // The stated lists, after the value types they are part of: a pair of types already followed
  // there is not followed again, so a change prints where its entry's value first met it.
  fieldsDiff(a.compute_channel.channels.fields, b.compute_channel.channels.fields, "ComputeChannel.Channels fields");
  variantsDiff(a.compute_channel.channel_states, b.compute_channel.channel_states, "ComputeChannel channel states", "state");
  fieldsDiff(a.system.events.record, b.system.events.record, "System.Events record");
  fieldsDiff(a.system.last_runtime_upgrade.fields, b.system.last_runtime_upgrade.fields, "System.LastRuntimeUpgrade fields");
  const lines = [...out];
  for (const [, name] of pallets) if (!lines.some((l) => l.startsWith(`${name} `) || l.startsWith(`${name}.`))) lines.push(`${name}: no difference in what the shapes state`);
  return [`specs: ${a.spec_name} ${a.spec_version} to ${b.spec_name} ${b.spec_version}`, ...lines.sort()];
}

/** The script's whole output for two shape files' texts. Throws ShapeRefused for a file it will not read. */
export const shapeDiffText = (oldText, newText, names = ["the old shape file", "the new shape file"]) => `${shapeDiff(readShape(oldText, names[0]), readShape(newText, names[1])).join("\n")}\n`;

/** The command: the output on stdout and exit 0, or one line on stderr and exit 2. */
export function main(args, read = (p) => readBoundedText(p, { maxBytes: MAX_TOOL_JSON_BYTES })) {
  if (args.length !== 2) return { code: 2, stderr: "usage: node scripts/shape-diff.mjs <old shape file> <new shape file>\n", stdout: "" };
  try {
    const texts = args.map((p) => {
      try {
        return read(p);
      } catch (error) {
        if (error instanceof BoundedJsonRefusal) throw error;
        throw new ShapeRefused(`${p}: cannot be read`);
      }
    });
    return { code: 0, stdout: shapeDiffText(texts[0], texts[1], args), stderr: "" };
  } catch (e) {
    if (e instanceof BoundedJsonRefusal) return { code: 2, stdout: "", stderr: `${BOUNDED_JSON_REFUSAL}\n` };
    if (e instanceof ShapeRefused) return { code: 2, stdout: "", stderr: `shape-diff refused ${e.message}\n` };
    throw e;
  }
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const r = main(process.argv.slice(2));
  process.stdout.write(r.stdout);
  process.stderr.write(r.stderr);
  process.exit(r.code);
}
