// The shape pin (RULES.md section 9): real chain data is decoded only when the chain's shape is a
// reviewed one. Pure: no file, network, clock or random access; the shape file is handed in.
//
// Three parts:
// - REVIEWED, the list of reviewed shapes: a spec name and version, the sha256 and length of the
//   metadata bytes at that spec, and the sha256 of the committed shape file.
// - The shape file, shapes/<spec name>-<spec version>.json, derived from that metadata by
//   deriveShape and written by shapeText: what the observatory relies on, in a form a reviewer can
//   read. One section for each pallet of STATED_TABLE with the pallet's index, its storage prefix
//   and each stated entry of it, and for a pallet of STATED_CONSTANT_TABLE its stated constants
//   under the part "constants"; beside those the System.Version type, the ComputeChannel event
//   table, the fields of an event record, of LastRuntimeUpgrade and of a channel, and a channel's
//   states; and a table of every type reachable from the stated entries' keys and values, the
//   stated constants' types and the Version type, each with its kind, its path and what the kind
//   holds. Each storage entry is stated with its modifier, hashers, key type, value type and the
//   default bytes the metadata gives it; each constant with its type and its value bytes. A stated
//   entry or constant the metadata does not hold is written in one fixed form, ABSENT, and adds no
//   type; a stated pallet the metadata does not hold, or one with no storage part, refuses the
//   whole shape.
//   scripts/write-shape.mjs writes the file, and nothing else does.
// - pinShape, the one function that says whether a block may be decoded, and why not.
//
// A type is named by its shape: a primitive by itself, a type with a path by the last part of its
// path, its type parameters and #id, and lists, arrays, tuples and compacts around those. A type
// with a path is never named by its fields, so a type that refers to itself through its fields is
// named in one step. A name that nests past MAX_NAME_DEPTH, visits more than MAX_NAME_STEPS types or
// is longer than MAX_NAME_LENGTH is refused, so a type that refers to itself any other way is refused
// too. One deriveShape shares one budget (MAX_SHAPE_STEPS, MAX_SHAPE_CHARS) across every name and
// description it builds, and builds each name once, so its work is linear in what it derives. Every
// character it writes into the shape is charged, each time it is written: a name found in the memo,
// a path, a field or variant name, a kind or a hasher, the hex of a default or a constant, the spec
// name. So hostile metadata ends in a ScaleError before its shape could grow past MAX_SHAPE_CHARS.
import { createHash } from "node:crypto";
import { type Decoded, decodeValue } from "./decode.js";
import type { Constant, Field, Metadata, StorageEntry, TypeEntry, Variant } from "./metadata.js";
import { keptHash, parseMetadata } from "./metadata.js";
import { MAX_INPUT_BYTES, ScaleError, toHex } from "./reader.js";
import { storageEntryOf } from "./storage-key.js";

/**
 * @5: @4's form with the pallet Aleph and its one stated entry LastFinalized, the chain's own last
 * finalized head. @4 was @3's form with eight more stated entries, the stated
 * constants of three pallets (STATED_CONSTANT_TABLE) in each one's section under "constants", and
 * ABSENT, the one form of a stated entry or constant a runtime does not have.
 */
export const SHAPE_SCHEMA = "flop-observatory/decoder-shape@5";

/** One stated storage entry: its name in the metadata, and its key in its pallet's section of the shape. */
export interface StatedEntry {
  readonly entry: string;
  readonly key: string;
}

/** One stated pallet: its name in the metadata, its section of the shape, and its stated entries in order. */
export interface StatedPallet {
  readonly pallet: string;
  readonly section: string;
  readonly entries: readonly StatedEntry[];
}

const stated = (pallet: string, section: string, entries: readonly (readonly [entry: string, key: string])[]): StatedPallet =>
  Object.freeze({ pallet, section, entries: Object.freeze(entries.map(([entry, key]) => Object.freeze({ entry, key }))) });

/**
 * The one table of what the shape states: each pallet with its section, each entry with its key,
 * a section and a key each the name in snake case. deriveShape writes one entry of the shape for
 * each line, and STATED_ENTRIES is derived from it, so the two cannot differ. Frozen whole.
 */
export const STATED_TABLE: readonly StatedPallet[] = Object.freeze([
  stated("System", "system", [
    ["Events", "events"],
    ["LastRuntimeUpgrade", "last_runtime_upgrade"],
    ["Account", "account"],
  ]),
  stated("ComputeChannel", "compute_channel", [
    ["Channels", "channels"],
    ["FailedAcks", "failed_acks"],
    ["ChannelAuthoredOpenedAt", "channel_authored_opened_at"],
    ["MinerCapacityReservationRate", "miner_capacity_reservation_rate"],
    ["MinerCapacityReservations", "miner_capacity_reservations"],
    ["ChannelCalibrationSnapshots", "channel_calibration_snapshots"],
    ["ChannelDecodePolicies", "channel_decode_policies"],
  ]),
  stated("FlopSessionKeys", "flop_session_keys", [
    ["Sessions", "sessions"],
    ["SessionNonces", "session_nonces"],
    ["CircuitBreakers", "circuit_breakers"],
    ["DelegateSessions", "delegate_sessions"],
    ["SessionCount", "session_count"],
    ["RotationHistory", "rotation_history"],
  ]),
  stated("ModelRegistry", "model_registry", [
    ["Models", "models"],
    ["MeasuredRoots", "measured_roots"],
    ["AllowedDecodePolicies", "allowed_decode_policies"],
    ["ModelsByMiner", "models_by_miner"],
  ]),
  stated("MinerStaking", "miner_staking", [["Miners", "miners"]]),
  stated("HwCalibration", "hw_calibration", [
    ["CalibrationVersions", "calibration_versions"],
    ["LastInitialCalibration", "last_initial_calibration"],
    ["BenchmarkBurstCaps", "benchmark_burst_caps"],
  ]),
  stated("Aleph", "aleph", [["LastFinalized", "last_finalized"]]),
]);

// Runtime-scoped extensions to STATED_TABLE and STATED_CONSTANT_TABLE. Earlier pinned files stay reproducible.
export const statesMarketPrice = (name: unknown, version: unknown): boolean => name === "tzkv-runtime" && version === 1014038;
export const statesTestnetVoucher = (name: unknown, version: unknown): boolean =>
  name === "flop-testnet" && Number.isSafeInteger(version) && (version as number) >= 1014042 && (version as number) <= 0xffffffff;

/** The pallet and entry name of each line of a table, in its order, the list and each pair frozen. */
export function statedEntriesOf(table: readonly StatedPallet[]): readonly (readonly [pallet: string, entry: string])[] {
  return Object.freeze(table.flatMap((p) => p.entries.map((e) => Object.freeze([p.pallet, e.entry] as const))));
}

/**
 * Storage entries common to all reviewed shapes. The market-state extension above is scoped
 * to the matching runtime in both shape derivation and the storage decoder.
 */
export const STATED_ENTRIES: readonly (readonly [pallet: string, entry: string])[] = statedEntriesOf(STATED_TABLE);

/** One stated constant: its name in the metadata, and its key in the "constants" part of its pallet's section. */
export interface StatedConstant {
  readonly constant: string;
  readonly key: string;
}

/** One pallet's stated constants: its name in the metadata, its section of the shape, and its stated constants in order. */
export interface StatedConstantPallet {
  readonly pallet: string;
  readonly section: string;
  readonly constants: readonly StatedConstant[];
}

const statedConstants = (pallet: string, section: string, constants: readonly (readonly [constant: string, key: string])[]): StatedConstantPallet =>
  Object.freeze({ pallet, section, constants: Object.freeze(constants.map(([constant, key]) => Object.freeze({ constant, key }))) });

/**
 * The table of the constants the shape states, beside STATED_TABLE and in its style: each pallet
 * with its section, each constant with its key, each the name in snake case. Every pallet here is a
 * pallet of STATED_TABLE under the same section (checkConstantTable, which checkTables runs when
 * the module loads).
 * deriveShape writes one constant of the shape for each line, and STATED_CONSTANTS is derived from
 * it. System.Version is not here: the shape states it as it did before @4. Frozen whole.
 */
export const STATED_CONSTANT_TABLE: readonly StatedConstantPallet[] = Object.freeze([
  statedConstants("ComputeChannel", "compute_channel", [
    ["UnconsentedReservationTariff", "unconsented_reservation_tariff"],
    ["BasePerTurn", "base_per_turn"],
    ["MaxSettlementTurns", "max_settlement_turns"],
    ["MaxUnconsentedSessionBlocks", "max_unconsented_session_blocks"],
    ["AckWindow", "ack_window"],
    ["MaxCapacityReservationsPerMiner", "max_capacity_reservations_per_miner"],
  ]),
  statedConstants("FlopSessionKeys", "flop_session_keys", [
    ["CircuitBreakerPeriod", "circuit_breaker_period"],
    ["CircuitBreakerMaxTxs", "circuit_breaker_max_txs"],
    ["CircuitBreakerMaxSpend", "circuit_breaker_max_spend"],
    ["MaxSessionDuration", "max_session_duration"],
  ]),
  statedConstants("HwCalibration", "hw_calibration", [["CalibrationLeaseBlocks", "calibration_lease_blocks"]]),
]);

/**
 * The constant table checked against the entry table, or a refusal: each pallet of the constant
 * table is a pallet of the entry table under the same section, named once, so its constants go into
 * a section the shape writes. The table is returned as it was given.
 */
export function checkConstantTable(entries: readonly StatedPallet[], constants: readonly StatedConstantPallet[]): readonly StatedConstantPallet[] {
  const seen = new Set<string>();
  for (const c of constants) {
    if (seen.has(c.pallet)) throw new ScaleError(`the constant table names pallet ${c.pallet} twice`);
    seen.add(c.pallet);
    const p = entries.find((x) => x.pallet === c.pallet);
    if (p === undefined) throw new ScaleError(`the constant table names pallet ${c.pallet}, which the stated table does not`);
    if (p.section !== c.section) throw new ScaleError(`the constant table puts pallet ${c.pallet} in section ${c.section}, not its section ${p.section}`);
  }
  return constants;
}

/** The parts every section of the shape holds beside its stated entries. */
export const PARTS_OF_EVERY_SECTION: readonly string[] = Object.freeze(["index", "storage_prefix", "constants"]);

/**
 * The one list of the part names a section of the shape uses beside its stated entries, for each
 * section whose parts differ from PARTS_OF_EVERY_SECTION: those and the parts deriveShape sets by
 * name there. deriveShape sets a part only through setPart, which refuses a name not on its
 * section's list, and checkTables refuses an entry keyed by a name on it, so an entry and a part
 * never replace each other. A part set inside an entry (an event record's fields) is not a part of
 * the section. Frozen whole.
 */
export const SECTION_PARTS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  system: Object.freeze([...PARTS_OF_EVERY_SECTION, "version"]),
  compute_channel: Object.freeze([...PARTS_OF_EVERY_SECTION, "events", "channel_states"]),
});

/** The part names a section uses beside its stated entries, found among SECTION_PARTS' own keys only. */
export function sectionParts(section: string): readonly string[] {
  return Object.entries(SECTION_PARTS).find(([k]) => k === section)?.[1] ?? PARTS_OF_EVERY_SECTION;
}

/** A part of a section set, or a refusal when the name is not a part of that section on SECTION_PARTS. */
export function setPart(parts: Map<string, ShapeValue>, section: string, part: string, value: ShapeValue): void {
  if (!sectionParts(section).includes(part)) throw new ScaleError(`${part} is not a part of section ${section}`);
  parts.set(part, value);
}

/**
 * Both tables checked, or a refusal: no entry of the stated table is keyed by a part name of its
 * section (SECTION_PARTS), and the constant table holds against the stated table
 * (checkConstantTable). Run when the module loads.
 */
export function checkTables(entries: readonly StatedPallet[], constants: readonly StatedConstantPallet[]): void {
  for (const p of entries) {
    for (const e of p.entries) {
      if (sectionParts(p.section).includes(e.key)) throw new ScaleError(`the stated table keys entry ${p.pallet}.${e.entry} as ${e.key}, a part of section ${p.section} beside its entries`);
    }
  }
  checkConstantTable(entries, constants);
}
checkTables(STATED_TABLE, STATED_CONSTANT_TABLE);

/** The pallet and constant name of each line of a constant table, in its order, the list and each pair frozen. */
export function statedConstantsOf(table: readonly StatedConstantPallet[]): readonly (readonly [pallet: string, constant: string])[] {
  return Object.freeze(table.flatMap((p) => p.constants.map((c) => Object.freeze([p.pallet, c.constant] as const))));
}

/** The constants the shape states, by pallet and constant name: the only constants the door gives a value of. Derived from STATED_CONSTANT_TABLE. */
export const STATED_CONSTANTS: readonly (readonly [pallet: string, constant: string])[] = statedConstantsOf(STATED_CONSTANT_TABLE);

/** One runtime-scoped extension of stated storage entries and constants, gated by runtimeMatches. */
export interface ScopedTable {
  readonly id: string;
  readonly runtimeMatches: (specName: unknown, specVersion: unknown) => boolean;
  readonly entries: readonly StatedPallet[];
  readonly constants: readonly StatedConstantPallet[];
}

/**
 * Declarative registry of runtime-scoped stated tables (still emitting decoder-shape@5):
 * - devnet tzkv-runtime 1014038 states ModelRegistry.MarketStates;
 * - flop-testnet >= 1014042 states the voucher subsystem, timestamp, and pause storage entries and constants.
 */
export const SCOPED_TABLES: readonly ScopedTable[] = Object.freeze([
  Object.freeze({
    id: "devnet-1014038-market-state",
    runtimeMatches: statesMarketPrice,
    entries: Object.freeze([stated("ModelRegistry", "model_registry", [["MarketStates", "market_states"]])]),
    constants: Object.freeze([]),
  }),
  Object.freeze({
    id: "testnet-1014042-fee-multiplier",
    runtimeMatches: statesTestnetVoucher,
    entries: Object.freeze([stated("TransactionPayment", "transaction_payment", [["NextFeeMultiplier", "next_fee_multiplier"]])]),
    constants: Object.freeze([]),
  }),
  Object.freeze({
    id: "testnet-1014042-existential-deposit",
    runtimeMatches: statesTestnetVoucher,
    entries: Object.freeze([stated("Balances", "balances", [])]),
    constants: Object.freeze([statedConstants("Balances", "balances", [["ExistentialDeposit", "existential_deposit"]])]),
  }),
  Object.freeze({
    id: "testnet-1014042-voucher",
    runtimeMatches: statesTestnetVoucher,
    entries: Object.freeze([
      stated("Assets", "assets", [
        ["Asset", "asset"],
        ["Account", "account"],
        ["Metadata", "metadata"],
      ]),
      stated("Holder", "holder", [["BalancesOnHold", "balances_on_hold"]]),
      stated("Ledger", "ledger", [["Instruments", "instruments"]]),
      stated("Campaign", "campaign", [
        ["Campaign", "campaign"],
        ["ObservedTime", "observed_time"],
      ]),
      stated("RetainedBootstrap", "retained_bootstrap", [
        ["Configuration", "configuration"],
        ["BootstrappedAt", "bootstrapped_at"],
      ]),
      stated("RetainedMint", "retained_mint", [["Cutoff", "cutoff"]]),
      stated("Timestamp", "timestamp", [["Now", "now"]]),
      stated("EmergencyPause", "emergency_pause", [
        ["GlobalPause", "global_pause"],
        ["PausedPallets", "paused_pallets"],
      ]),
    ]),
    constants: Object.freeze([statedConstants("Ledger", "ledger", [["MaxInstruments", "max_instruments"]])]),
  }),
]);

/** Merges base STATED_TABLE and STATED_CONSTANT_TABLE with every matching SCOPED_TABLES rule in order. */
export function tablesFor(
  specName: unknown,
  specVersion: unknown,
): { readonly entries: readonly StatedPallet[]; readonly constants: readonly StatedConstantPallet[] } {
  const entries: { pallet: string; section: string; entries: StatedEntry[] }[] = STATED_TABLE.map((p) => ({
    pallet: p.pallet,
    section: p.section,
    entries: [...p.entries],
  }));
  const constants: { pallet: string; section: string; constants: StatedConstant[] }[] = STATED_CONSTANT_TABLE.map((c) => ({
    pallet: c.pallet,
    section: c.section,
    constants: [...c.constants],
  }));
  for (const scoped of SCOPED_TABLES) {
    if (!scoped.runtimeMatches(specName, specVersion)) continue;
    for (const sp of scoped.entries) {
      const existing = entries.find((x) => x.pallet === sp.pallet);
      if (existing !== undefined) {
        if (existing.section !== sp.section) {
          throw new ScaleError(`scoped table ${scoped.id} puts pallet ${sp.pallet} in section ${sp.section}, not ${existing.section}`);
        }
        existing.entries.push(...sp.entries);
      } else {
        entries.push({ pallet: sp.pallet, section: sp.section, entries: [...sp.entries] });
      }
    }
    for (const sc of scoped.constants) {
      const existing = constants.find((x) => x.pallet === sc.pallet);
      if (existing !== undefined) {
        if (existing.section !== sc.section) {
          throw new ScaleError(`scoped table ${scoped.id} puts constant pallet ${sc.pallet} in section ${sc.section}, not ${existing.section}`);
        }
        existing.constants.push(...sc.constants);
      } else {
        constants.push({ pallet: sc.pallet, section: sc.section, constants: [...sc.constants] });
      }
    }
  }
  return {
    entries: entries.map((p) => ({ pallet: p.pallet, section: p.section, entries: p.entries })),
    constants: constants.map((c) => ({ pallet: c.pallet, section: c.section, constants: c.constants })),
  };
}

for (const scoped of SCOPED_TABLES) {
  const mergedEntries = STATED_TABLE.map((p) => ({ pallet: p.pallet, section: p.section, entries: [...p.entries] }));
  for (const sp of scoped.entries) {
    const existing = mergedEntries.find((x) => x.pallet === sp.pallet);
    if (existing !== undefined) existing.entries.push(...sp.entries);
    else mergedEntries.push({ pallet: sp.pallet, section: sp.section, entries: [...sp.entries] });
  }
  checkTables(mergedEntries, [...STATED_CONSTANT_TABLE, ...scoped.constants]);
}

/** Whether any runtime-scoped rule in SCOPED_TABLES declares this storage entry. */
export function isScopedEntry(pallet: string, entry: string): boolean {
  return SCOPED_TABLES.some((s) => s.entries.some((p) => p.pallet === pallet && p.entries.some((e) => e.entry === entry)));
}

/** Whether the reviewed shape for `(specName, specVersion)` states this storage entry. */
export function isStatedEntryFor(specName: string, specVersion: number, pallet: string, entry: string): boolean {
  if (STATED_ENTRIES.some(([p, e]) => p === pallet && e === entry)) return true;
  return SCOPED_TABLES.some(
    (s) => s.runtimeMatches(specName, specVersion) && s.entries.some((p) => p.pallet === pallet && p.entries.some((e) => e.entry === entry)),
  );
}

/** Whether any runtime-scoped rule in SCOPED_TABLES declares this runtime constant. */
export function isScopedConstant(pallet: string, constant: string): boolean {
  return SCOPED_TABLES.some((s) => s.constants.some((p) => p.pallet === pallet && p.constants.some((c) => c.constant === constant)));
}

/** Whether the reviewed shape for `(specName, specVersion)` states this runtime constant. */
export function isStatedConstantFor(specName: string, specVersion: number, pallet: string, constant: string): boolean {
  if (STATED_CONSTANTS.some(([p, c]) => p === pallet && c === constant)) return true;
  return SCOPED_TABLES.some(
    (s) =>
      s.runtimeMatches(specName, specVersion) &&
      s.constants.some((p) => p.pallet === pallet && p.constants.some((c) => c.constant === constant)),
  );
}

/**
 * The one form, in a runtime's shape, of a stated entry or constant that runtime's metadata does
 * not hold: it says the thing is absent and nothing else, and adds no type. A read of it refuses
 * (src/scale/block.ts); it is never read as nothing stored.
 */
export const ABSENT: Readonly<{ absent: true }> = Object.freeze({ absent: true });

/** A stated pallet of the metadata, found by name, or a refusal: a stated pallet a runtime does not hold refuses the whole shape. */
export function statedPallet(md: Metadata, name: string) {
  const p = md.pallets.find((x) => x.name === name);
  if (p === undefined) throw new ScaleError(`the metadata has no ${name} pallet`);
  return p;
}

/**
 * A stated entry in this metadata, or null when its pallet's storage holds no entry of that name.
 * The pallet must be there and have a storage part: ABSENT is for an entry, never for a pallet's
 * whole storage, so a stated pallet with no storage refuses the whole shape.
 */
export function statedEntryIn(md: Metadata, pallet: string, entry: string): StorageEntry | null {
  const storage = statedPallet(md, pallet).storage;
  if (storage === null) throw new ScaleError(`pallet ${pallet} has no storage`);
  return storage.entries.find((e) => e.name === entry) ?? null;
}

/** A stated constant in this metadata, or null when its pallet holds no constant of that name. The pallet must be there. */
export function statedConstantIn(md: Metadata, pallet: string, constant: string): Constant | null {
  return statedPallet(md, pallet).constants.find((c) => c.name === constant) ?? null;
}
/** How deep one name may nest. */
export const MAX_NAME_DEPTH = 16;
/** How many types one name may visit, a type named again included. */
export const MAX_NAME_STEPS = 256;
/** The longest name a type may have, in characters. */
export const MAX_NAME_LENGTH = 2048;
/** The most steps one deriveShape may take: each type visited, field, variant and parameter. */
export const MAX_SHAPE_STEPS = 1_000_000;
/** The most characters one deriveShape may write: each name it builds, and every text of the shape each time it is written. */
export const MAX_SHAPE_CHARS = 4_000_000;

export interface ReviewedShape {
  specName: string;
  specVersion: number;
  /**
   * The hash of block 0 of the chain this line was reviewed for, 0x and 64 lower case hex. A block
   * of another chain is never pinned to the line, however alike its runtime (RULES.md section 9).
   */
  genesisHash: string;
  metadataSha256: string;
  metadataBytes: number;
  /** The committed file the shape is held to, by its path in the observatory package. */
  shapeFile: string;
  shapeSha256: string;
}

/**
 * Each entry here is a review: a reviewer read the shape file and the metadata it came from, and a
 * test derives the file a second way, from the reference decoder's own parse of that metadata.
 * The list and each line are frozen when the module loads, and no reference to a line ever leaves
 * src/scale: every answer carries a fresh copy (reviewedCopy), so no caller can change what was
 * reviewed.
 *
 * Each line's genesisHash is the answer to chain_getBlockHash [0] of the recording that holds that
 * line's metadata: seq 1 of fixtures/recording-20261112080132-05842a6db1e9c890/tape.jsonl for 1014014
 * and 1014020, seq 1 of research/2026-11-19-runtime-1014029-recording/tape.jsonl (research evidence,
 * not a fixture) for 1014027 and 1014029, call 02 of the set of one call recordings
 * research/2026-11-20-runtime-1014031-recording (research evidence, not a fixture) for 1014031, and
 * the answer in p1-testnet/try-1 of research/2026-11-24-runtime-1014035-recording (research
 * evidence, not a fixture) for flop-testnet 1014035, the one line of testnet's chain, and
 * the answer in genesis/ of research/2026-11-26-runtime-1014038-recording (research evidence, not a
 * fixture) for 1014038, the line of the runtime move, copied from candidate.json#/reviewed of the
 * move's candidate, with its shape digest updated for the subsequent MarketStates review, and the
 * answer of call 01 of fixtures/testnet-1014039-boundary-try-1 for flop-testnet 1014039, testnet's
 * second line, equal to the genesis field of
 * research/2026-11-24-day-one-kit/testnet-network-entry.json, and the answer of anchor 0 of
 * fixtures/testnet-1014040-window for flop-testnet 1014040, testnet's third line.
 * test/genesis-pin.test.ts holds each there, through the one reader of test/helpers/recorded-facts.ts,
 * the six lines of devnet to DEVNET_GENESIS of src/status.ts, and testnet's three lines to another.
 */
export const REVIEWED: readonly ReviewedShape[] = Object.freeze([
  Object.freeze({
    specName: "tzkv-runtime",
    specVersion: 1014014,
    genesisHash: "0x99c172c095340ace980631f9123544c6bebd4839f3437e463533422d8be2d631",
    metadataSha256: "f4fd2addba7fff1129483d0e66b8e6bc69141292f56443e201d3f073aab03444",
    metadataBytes: 482132,
    shapeFile: "shapes/tzkv-runtime-1014014.json",
    shapeSha256: "f9dd5460506e98041f6f92681272ead299fca33f553f055fbc322039d7fdc513",
  }),
  Object.freeze({
    specName: "tzkv-runtime",
    specVersion: 1014020,
    genesisHash: "0x99c172c095340ace980631f9123544c6bebd4839f3437e463533422d8be2d631",
    metadataSha256: "91294eb61225c4de7459e6a8fed3c37169a2c8a1b1906b46a5890d5e0d328238",
    metadataBytes: 487100,
    shapeFile: "shapes/tzkv-runtime-1014020.json",
    shapeSha256: "59ff2f5a1f5c384053d5a9265d57ba64e00c0805867cfc1b42f5c7925baba0f2",
  }),
  Object.freeze({
    specName: "tzkv-runtime",
    specVersion: 1014027,
    genesisHash: "0x99c172c095340ace980631f9123544c6bebd4839f3437e463533422d8be2d631",
    metadataSha256: "ee0947fd5e213ff4cf91e1cc73b61d7f4cc7738a27d7e1b9b2e809af416c1253",
    metadataBytes: 494186,
    shapeFile: "shapes/tzkv-runtime-1014027.json",
    shapeSha256: "c3dd4cb7cea4cfbc69cebfb1e2e6be4e286e03d6a81863618e4dc61f95762960",
  }),
  Object.freeze({
    specName: "tzkv-runtime",
    specVersion: 1014029,
    genesisHash: "0x99c172c095340ace980631f9123544c6bebd4839f3437e463533422d8be2d631",
    metadataSha256: "9de970ed8aeb8c99582ffb559581d642024303c64aa7bef3955d465b0d35d13b",
    metadataBytes: 494395,
    shapeFile: "shapes/tzkv-runtime-1014029.json",
    shapeSha256: "11203cea268625b03b627a2851e389498ab6e1f347b11235ecaeb92976ffe587",
  }),
  Object.freeze({
    specName: "tzkv-runtime",
    specVersion: 1014031,
    genesisHash: "0x99c172c095340ace980631f9123544c6bebd4839f3437e463533422d8be2d631",
    metadataSha256: "5b697251a95483551e83338ec35a02555dcc438f4ba5eaf64e03ef46cbe9b390",
    metadataBytes: 511921,
    shapeFile: "shapes/tzkv-runtime-1014031.json",
    shapeSha256: "de2e8b641a567c8bbc4a96b222ea7e0d03d7d214d7da997a001cfb7f584380ba",
  }),
  Object.freeze({
    specName: "flop-testnet",
    specVersion: 1014035,
    genesisHash: "0x918abd58fb16306b30ef3886514cfaebffecb4de43e82b6f8ec4795c43cfd800",
    metadataSha256: "6f6edec085d80a4a886a89012990caa7c5b8a7f487dd51e494ea4ef7c32bd1c0",
    metadataBytes: 480345,
    shapeFile: "shapes/flop-testnet-1014035.json",
    shapeSha256: "99c388da8a15cfbdaa0dca1cdd0654486c6cca41c685f9679dedca2120f17578",
  }),
  Object.freeze({
    specName: "tzkv-runtime",
    specVersion: 1014038,
    genesisHash: "0x99c172c095340ace980631f9123544c6bebd4839f3437e463533422d8be2d631",
    metadataSha256: "733a98ddd9737a43b1f7c7ce4ed0318c4ecf5f717f8deaef928f8b1252f2e07b",
    metadataBytes: 515365,
    shapeFile: "shapes/tzkv-runtime-1014038.json",
    shapeSha256: "40d339fa9c82db584cf936de5292d2d09628de10fcf662abb3977c423349a28c",
  }),
  // Testnet's second line, every field from fixtures/testnet-1014039-boundary-try-1: the
  // spec of 51/tape.jsonl answer.result (specName, specVersion), the runtime version answered at the
  // carrier 144104 for the next block; the genesis of 01/tape.jsonl answer.result, equal to the
  // network entry's genesis; the length and sha256 of 64/tape.jsonl answer.result, the metadata at
  // the carrier, decoded from hex; the sha256 of the shape file scripts/write-shape.mjs wrote from it.
  Object.freeze({
    specName: "flop-testnet",
    specVersion: 1014039,
    genesisHash: "0x918abd58fb16306b30ef3886514cfaebffecb4de43e82b6f8ec4795c43cfd800",
    metadataSha256: "2924379fef736f0d59102a4e133d7da6182a8c2b9e7743524719f33c71465a89",
    metadataBytes: 482985,
    shapeFile: "shapes/flop-testnet-1014039.json",
    shapeSha256: "d4f5d6579eea631633f8702a187db816fe4b5c7fe34fb05b73d9d80f6622154d",
  }),
  // Testnet's third line, every field from fixtures/testnet-1014040-window: the spec of
  // scan-304224's runtime version answered at P, the parent of the window's first block, for that
  // block (specName, specVersion), and named by that block's own LastRuntimeUpgrade; the genesis of
  // anchor's chain_getBlockHash [0], equal to the genesis the fixture's notes and held.json name; the length
  // and sha256 of meta-304224's answer.result, the metadata at P, decoded from hex; the sha256 of the
  // shape file scripts/write-shape.mjs wrote from it. Its own line: System.Events can carry the proxy
  // permission byte 06 here, which the 1014039 metadata refuses.
  Object.freeze({
    specName: "flop-testnet",
    specVersion: 1014040,
    genesisHash: "0x918abd58fb16306b30ef3886514cfaebffecb4de43e82b6f8ec4795c43cfd800",
    metadataSha256: "0014d425eaca101953eb9d7961bdcc2c2fb6105cff63dedf8a7b27966b43d9d4",
    metadataBytes: 483008,
    shapeFile: "shapes/flop-testnet-1014040.json",
    shapeSha256: "40bd7ea5c03f35758ad922b4e889e2f438a0c94ef3574466ec9c393d814db36e",
  }),
  // Recorded switch at 452448: version 1, upgrade 2, metadata 3, events 4 (tape sequence).
  Object.freeze({
    "specName": "flop-testnet",
    "specVersion": 1014042,
    "genesisHash": "0x918abd58fb16306b30ef3886514cfaebffecb4de43e82b6f8ec4795c43cfd800",
    "metadataBytes": 501008,
    "metadataSha256": "ad65bef0eccea8e848ef69ae5ab99700e13156788728cb4a2a784c9044294cd0",
    "shapeSha256": "7f91c488b311d26d6f7984b352c17938e56bd17264a1896a3c6e34e28b21a1c5",
    "shapeFile": "shapes/flop-testnet-1014042.json"
  }),
  // Recorded switch carrier at 745004: version 1, upgrade 2, metadata 3, events 4 (tape sequence).
  Object.freeze({
    "specName": "flop-testnet",
    "specVersion": 1014047,
    "genesisHash": "0x918abd58fb16306b30ef3886514cfaebffecb4de43e82b6f8ec4795c43cfd800",
    "metadataBytes": 503668,
    "metadataSha256": "a796db3dac165c1096650c2f8f50021196eb46260febe00596123f15dc05ba33",
    "shapeSha256": "893c673d88620dd88637143f088ffdf2c277c8adcf49c6d93fd041ad2c8bfd6a",
    "shapeFile": "shapes/flop-testnet-1014047.json"
  }),
  // Recorded switch carrier at 1024892 (first 1014049 block 1024893); post-switch head at 1044269.
  Object.freeze({
    "specName": "flop-testnet",
    "specVersion": 1014049,
    "genesisHash": "0x918abd58fb16306b30ef3886514cfaebffecb4de43e82b6f8ec4795c43cfd800",
    "metadataBytes": 507590,
    "metadataSha256": "b3cb09f811e244396085f184a266a31293b4d63c43d798ce5b90efe4b289b128",
    "shapeSha256": "a5bcfbc8a1c647feec17b34463e1054456bd61b288c7cb7554e6be70c2233585",
    "shapeFile": "shapes/flop-testnet-1014049.json"
  }),
  // Carrier block 1497059 still executed 1014049. First execution block is 1497060.
  // The boundary and the metadata were sampled from one node, with no independent consensus or finality proof.
  Object.freeze({
    "specName": "flop-testnet",
    "specVersion": 1014057,
    "genesisHash": "0x918abd58fb16306b30ef3886514cfaebffecb4de43e82b6f8ec4795c43cfd800",
    "metadataBytes": 513805,
    "metadataSha256": "013a786e3a7d14d959a93afdd2731a231bb6447ab79727ef372298235a4b6602",
    "shapeSha256": "0528373c5d66ce2f6cc964818a2dc969d238b7004eae0b1c20a9d4c721aaece8",
    "shapeFile": "shapes/flop-testnet-1014057.json"
  }),
  // Carrier block 1769695 still executed 1014057. First execution block is 1769696.
  // The boundary and the metadata were sampled from one node, with no independent consensus or finality proof.
  Object.freeze({
    "specName": "flop-testnet",
    "specVersion": 1014058,
    "genesisHash": "0x918abd58fb16306b30ef3886514cfaebffecb4de43e82b6f8ec4795c43cfd800",
    "metadataBytes": 524440,
    "metadataSha256": "55a6acd2ef7620dac32a8757fbf3184dc1cb5cb9ffffc4c3261171e3e54785cf",
    "shapeSha256": "d6f657bcdefabb3affc919cf0cd8cb4204e250a564f60d7a5984ace162d6ba05",
    "shapeFile": "shapes/flop-testnet-1014058.json"
  }),
]);

/** One review of the ComputeChannel.Channels decoder for one runtime, bound to that runtime's metadata and shape. */
export type ChannelDecoderApproval = Readonly<{
  genesisHash: string;
  specName: string;
  specVersion: number;
  metadataSha256: string;
  shapeSha256: string;
  /** The sha256 of the review itself: what tells a full record from one that lost detail. */
  reviewSha256: string;
}>;

/**
 * The reviewed channel decoders, for the testnet runtimes that need one (channelDecoderApproved in
 * src/scale/block.ts). A line of REVIEWED admits a runtime. It does not say that a channel record of that
 * runtime is complete, so that is a second list. Empty: no such review exists.
 */
export const REVIEWED_CHANNEL_DECODERS: readonly ChannelDecoderApproval[] = Object.freeze([]);

/** A fresh copy of a reviewed line: the one way a line leaves src/scale, so a write to an answer changes no line. */
export function reviewedCopy(r: ReviewedShape): ReviewedShape {
  return { specName: r.specName, specVersion: r.specVersion, genesisHash: r.genesisHash, metadataSha256: r.metadataSha256, metadataBytes: r.metadataBytes, shapeFile: r.shapeFile, shapeSha256: r.shapeSha256 };
}

export type ShapeValue = null | boolean | number | string | ShapeValue[] | { [key: string]: ShapeValue };

const sha256 = (b: Uint8Array | string): string => createHash("sha256").update(b).digest("hex");

/**
 * One budget for naming and describing types, shared by a whole deriveShape: steps and characters.
 * Each name is built once per type id and kept, so a type named from many places costs one build,
 * and a step and its characters for each place it is named from.
 */
export interface Namer {
  md: Metadata;
  memo: Map<number, string>;
  steps: { left: number };
  chars: { left: number };
}

export function namer(md: Metadata): Namer {
  return { md, memo: new Map(), steps: { left: MAX_SHAPE_STEPS }, chars: { left: MAX_SHAPE_CHARS } };
}

/** One step of the shape's budget. */
function spend(n: Namer, what: number): void {
  n.steps.left -= 1;
  if (n.steps.left < 0) throw new ScaleError(`the shape takes more than ${MAX_SHAPE_STEPS} steps, at type ${what}`);
}

/** Characters written into the shape, from its budget. */
function write(n: Namer, count: number): void {
  n.chars.left -= count;
  if (n.chars.left < 0) throw new ScaleError(`the shape writes more than ${MAX_SHAPE_CHARS} characters`);
}

/** A text written into the shape, its characters charged first. */
function said(n: Namer, text: string): string {
  write(n, text.length);
  return text;
}

/** Bytes written into the shape as hex, 0x and two digits a byte, charged before the text is built. */
function hexOf(n: Namer, bytes: Uint8Array): string {
  write(n, 2 + 2 * bytes.length);
  return toHex(bytes);
}

function lookup(md: Metadata, t: number): TypeEntry {
  const e = Number.isSafeInteger(t) && t >= 0 ? md.types.at(t) : undefined;
  if (e === undefined) throw new ScaleError(`type ${t} does not exist`);
  return e;
}

/** A type's name, by its shape (see above), with the namer's budget and memo. */
export function nameOf(n: Namer, id: number): string {
  // The types one name visits, memo hits included; its own limit, beside the shape's whole budget.
  const visits = { left: MAX_NAME_STEPS };
  const tooLong = (t: number): never => {
    throw new ScaleError(`the name of type ${t} is longer than ${MAX_NAME_LENGTH} characters`);
  };
  /** Each part's name after the last, refused as soon as the text passes MAX_NAME_LENGTH. */
  const joined = (t: number, open: string, ids: number[], close: string, depth: number): string => {
    let out = open;
    ids.forEach((x, i) => {
      out += `${i > 0 ? ", " : ""}${name(x, depth + 1)}`;
      if (out.length > MAX_NAME_LENGTH) tooLong(t);
    });
    return `${out}${close}`;
  };
  const name = (t: number, depth: number): string => {
    spend(n, t);
    visits.left -= 1;
    if (depth >= MAX_NAME_DEPTH || visits.left < 0) throw new ScaleError(`type ${id} nests too deeply to be named`);
    // A name found in the memo is written again where it is named, so it is charged again.
    const known = n.memo.get(t);
    if (known !== undefined) return said(n, known);
    const e = lookup(n.md, t);
    const d = e.def;
    let out: string;
    if (d.kind === "primitive") out = d.primitive;
    else if (e.path.length > 0) {
      const last = e.path.at(-1) as string;
      if (last.length > MAX_NAME_LENGTH) tooLong(t);
      const params: number[] = [];
      for (const p of e.params) {
        // Every parameter costs a step, one of no type too.
        spend(n, t);
        if (p.type !== null) params.push(p.type);
      }
      out = params.length > 0 ? joined(t, `${last}<`, params, `>#${t}`, depth) : `${last}#${t}`;
    } else {
      switch (d.kind) {
        case "sequence":
          out = joined(t, "Vec<", [d.type], ">", depth);
          break;
        case "array":
          out = joined(t, "[", [d.type], `; ${d.len}]`, depth);
          break;
        case "tuple":
          out = joined(t, "(", d.types, ")", depth);
          break;
        case "compact":
          out = joined(t, "Compact<", [d.type], ">", depth);
          break;
        case "bitSequence":
          out = joined(t, "BitSequence<", [d.store, d.order], ">", depth);
          break;
        default:
          out = `${d.kind}#${t}`;
      }
    }
    if (out.length > MAX_NAME_LENGTH) tooLong(t);
    write(n, out.length);
    n.memo.set(t, out);
    return out;
  };
  return name(id, 0);
}

/** A type's name, by its shape (see above), with a budget of its own. */
export function typeName(md: Metadata, id: number): string {
  return nameOf(namer(md), id);
}

function fieldsOf(n: Namer, fields: Field[]): ShapeValue {
  return fields.map((f) => {
    spend(n, f.type);
    return { name: f.name === null ? null : said(n, f.name), type: nameOf(n, f.type) };
  });
}
function variantsOf(n: Namer, variants: Variant[]): ShapeValue {
  return variants.map((v) => {
    spend(n, -1);
    return { index: v.index, name: said(n, v.name), fields: fieldsOf(n, v.fields) };
  });
}

function entryShape(n: Namer, e: StorageEntry): { [key: string]: ShapeValue } {
  return { modifier: said(n, e.modifier), hashers: e.hashers.map((h) => said(n, h)), key: e.key === null ? null : nameOf(n, e.key), value: nameOf(n, e.value), default: hexOf(n, e.fallback) };
}

/** The fields of a composite type, or a refusal naming what was looked for. */
function compositeFields(md: Metadata, id: number, what: string): Field[] {
  const d = md.types.at(id)?.def;
  if (d?.kind !== "composite") throw new ScaleError(`${what} is not a type with fields`);
  return d.fields;
}

function variants(md: Metadata, id: number | null, what: string): Variant[] {
  const d = id === null ? undefined : md.types.at(id)?.def;
  if (d?.kind !== "variant") throw new ScaleError(`${what} is not an enum`);
  return d.variants;
}

/** What a type's kind holds, each type it names given by its name, and the ids it names. */
function describe(n: Namer, e: TypeEntry): { desc: { [key: string]: ShapeValue }; names: number[] } {
  const d = e.def;
  // The path is written into the shape, so it is paid for from the shape's characters.
  write(n, e.path.reduce((k, p) => k + p.length, 0));
  const base = { kind: said(n, d.kind), path: [...e.path] };
  // A type's parameters are in its name, so their types are in the closure too.
  const params = e.params.flatMap((p) => (p.type === null ? [] : [p.type]));
  switch (d.kind) {
    case "primitive":
      return { desc: { ...base, primitive: said(n, d.primitive) }, names: params };
    case "composite":
      return { desc: { ...base, fields: fieldsOf(n, d.fields) }, names: [...params, ...d.fields.map((f) => f.type)] };
    case "variant":
      return { desc: { ...base, variants: variantsOf(n, d.variants) }, names: [...params, ...d.variants.flatMap((v) => v.fields.map((f) => f.type))] };
    case "sequence":
      return { desc: { ...base, element: nameOf(n, d.type) }, names: [...params, d.type] };
    case "array":
      return { desc: { ...base, element: nameOf(n, d.type), len: d.len }, names: [...params, d.type] };
    case "tuple":
      return {
        desc: {
          ...base,
          types: d.types.map((x) => {
            spend(n, x);
            return nameOf(n, x);
          }),
        },
        names: [...params, ...d.types],
      };
    case "compact":
      return { desc: { ...base, type: nameOf(n, d.type) }, names: [...params, d.type] };
    case "bitSequence":
      return { desc: { ...base, store: nameOf(n, d.store), order: nameOf(n, d.order) }, names: [...params, d.store, d.order] };
  }
}

/**
 * Every type reachable from the roots, each once, keyed by its name, with what its kind holds. Two
 * types of one name must have one description, or the shape could not tell them apart.
 */
function closure(n: Namer, roots: number[]): { [name: string]: ShapeValue } {
  const seen = new Set<number>();
  const queue = [...roots];
  const table = new Map<string, { [key: string]: ShapeValue }>();
  for (let at = 0; at < queue.length; at++) {
    const t = queue.at(at) as number;
    if (seen.has(t)) continue;
    seen.add(t);
    spend(n, t);
    const e = lookup(n.md, t);
    const key = nameOf(n, t);
    const { desc, names } = describe(n, e);
    const known = table.get(key);
    if (known !== undefined && JSON.stringify(known) !== JSON.stringify(desc)) throw new ScaleError(`two types are named ${key} and differ`);
    table.set(key, desc);
    for (const x of names) if (!seen.has(x)) queue.push(x);
  }
  return Object.fromEntries(table);
}

/**
 * The shape this metadata gives what the observatory relies on, or a refusal saying what is missing.
 * Its work is bounded by one namer's budget: MAX_SHAPE_STEPS steps and MAX_SHAPE_CHARS characters.
 */
export function deriveShape(md: Metadata, n: Namer = namer(md)): ShapeValue {
  const palletOf = (name: string) => statedPallet(md, name);
  const system = palletOf("System");
  const cc = palletOf("ComputeChannel");
  const version = system.constants.find((c) => c.name === "Version");
  if (version === undefined) throw new ScaleError("the System pallet has no Version constant");
  const v = decodeValue(md, version.type, version.value);
  if (v === null || typeof v !== "object" || Array.isArray(v)) throw new ScaleError("the System.Version constant did not decode as a record");
  // Each stated pallet and every stated entry of it, found by name, in the table's order; an entry
  // the metadata does not hold is null, written ABSENT.
  const activeTables = tablesFor(v.spec_name, v.spec_version);
  if (statesTestnetVoucher(v.spec_name, v.spec_version)) {
    const deposit = statedConstantIn(md, "Balances", "ExistentialDeposit");
    const def = deposit && md.types.at(deposit.type)?.def;
    if (def?.kind !== "primitive" || def.primitive !== "u128" || deposit?.value.length !== 16)
      throw new ScaleError("Balances.ExistentialDeposit must be a 16-byte u128");
  }
  const pallets = activeTables.entries.map((t) => ({ t, p: palletOf(t.pallet) }));
  const stated = pallets.map(({ t }) => t.entries.map((e) => ({ key: e.key, entry: statedEntryIn(md, t.pallet, e.entry) })));
  if (statesTestnetVoucher(v.spec_name, v.spec_version)) {
    const entry = statedEntryIn(md, "TransactionPayment", "NextFeeMultiplier");
    const type = entry && md.types.at(entry.value);
    const field = type?.def.kind === "composite" && type.def.fields.length === 1 ? type.def.fields[0] : undefined;
    const inner = field && md.types.at(field.type)?.def;
    if (!entry || entry.key !== null || entry.hashers.length !== 0 || entry.modifier !== "Default" ||
        type?.path.join("::") !== "sp_arithmetic::fixed_point::FixedU128" || field?.name !== null ||
        inner?.kind !== "primitive" || inner.primitive !== "u128") {
      throw new ScaleError("TransactionPayment.NextFeeMultiplier must be a plain Default FixedU128 containing one u128");
    }
  }
  const keyOf = (e: StorageEntry): number[] => (e.key === null ? [] : [e.key]);
  // Each stated constant, found by name in its pallet, null when the metadata does not hold it.
  const constants = activeTables.constants.map((t) => ({ section: t.section, constants: t.constants.map((c) => ({ key: c.key, constant: statedConstantIn(md, t.pallet, c.constant) })) }));
  /** The storage prefix every key of the pallet starts from, written into the shape and paid for. */
  const prefixOf = (p: { storage: { prefix: string } | null }): string => {
    const prefix = p.storage?.prefix ?? "";
    write(n, prefix.length);
    return prefix;
  };
  // Each stated pallet's section: its index, its storage prefix and one entry for each line of the table.
  const sections = new Map(
    pallets.map(({ t, p }, i) => {
      const section = new Map<string, ShapeValue>();
      setPart(section, t.section, "index", p.index);
      setPart(section, t.section, "storage_prefix", prefixOf(p));
      for (const e of stated.at(i) ?? []) section.set(e.key, e.entry === null ? { ...ABSENT } : entryShape(n, e.entry));
      return [t.section, section] as const;
    }),
  );
  // The part "constants" of each section the constant table names. shapeText sorts a section's
  // keys, so in the written file the part sits among the entries where its name sorts.
  for (const c of constants) {
    const part: { [key: string]: ShapeValue } = Object.fromEntries(c.constants.map((k): [string, ShapeValue] => [k.key, k.constant === null ? { ...ABSENT } : { type: nameOf(n, k.constant.type), value: hexOf(n, k.constant.value) }]));
    const section = sections.get(c.section);
    if (section !== undefined) setPart(section, c.section, "constants", part);
  }
  // What @2 states beside its entries, written as it was.
  const events = storageEntryOf(md, "System", "Events").entry;
  const upgrade = storageEntryOf(md, "System", "LastRuntimeUpgrade").entry;
  const channels = storageEntryOf(md, "ComputeChannel", "Channels").entry;
  const recordType = md.types.at(events.value)?.def;
  if (recordType?.kind !== "sequence") throw new ScaleError("System.Events is not a list");
  const channel = compositeFields(md, channels.value, "the value of ComputeChannel.Channels");
  const state = channel.find((f) => f.name === "state");
  const sys = sections.get("system") ?? new Map<string, ShapeValue>();
  const ccs = sections.get("compute_channel") ?? new Map<string, ShapeValue>();
  /** A stated entry of a section with more parts beside its own. */
  const beside = (section: Map<string, ShapeValue>, key: string, more: { [part: string]: ShapeValue }) => section.set(key, { ...(section.get(key) as { [part: string]: ShapeValue }), ...more });
  beside(sys, "events", { record: fieldsOf(n, compositeFields(md, recordType.type, "an event record")) });
  beside(sys, "last_runtime_upgrade", { fields: fieldsOf(n, compositeFields(md, upgrade.value, "the value of System.LastRuntimeUpgrade")) });
  setPart(sys, "system", "version", nameOf(n, version.type));
  setPart(ccs, "compute_channel", "events", variantsOf(n, variants(md, cc.event, "the ComputeChannel event type")));
  beside(ccs, "channels", { fields: fieldsOf(n, channel) });
  setPart(ccs, "compute_channel", "channel_states", variantsOf(n, variants(md, state?.type ?? null, "the state of a channel")));
  // The closure's roots: the Version type, the key and the value of every stated entry the
  // metadata holds, and the type of every stated constant it holds.
  const held = stated.flat().flatMap((e) => (e.entry === null ? [] : [e.entry]));
  const roots = [version.type, ...held.flatMap((e) => [e.value, ...keyOf(e)]), ...constants.flatMap((c) => c.constants.flatMap((k) => (k.constant === null ? [] : [k.constant.type])))];
  return {
    schema: said(n, SHAPE_SCHEMA),
    spec_name: versionPart(n, v.spec_name, "spec_name"),
    spec_version: versionPart(n, v.spec_version, "spec_version"),
    // fromEntries defines each key as an own property, so no key is read through a prototype.
    ...Object.fromEntries([...sections].map(([k, m]) => [k, Object.fromEntries(m)])),
    types: closure(n, roots),
  };
}

/**
 * A field of the System.Version record as the shape writes it: a text, charged; a number; or null
 * when the record does not hold it. Any other form (a list, a record) could be of any size, so it is
 * refused.
 */
function versionPart(n: Namer, v: Decoded | undefined, what: string): string | number | null {
  if (v === undefined || v === null) return null;
  if (typeof v === "number") return v;
  if (typeof v === "string") return said(n, v);
  throw new ScaleError(`the System.Version constant's ${what} is neither a text nor a number`);
}

function sortDeep(v: ShapeValue): ShapeValue {
  if (Array.isArray(v)) return v.map(sortDeep);
  if (v !== null && typeof v === "object") {
    // fromEntries defines each key as an own property, so a key named __proto__ is kept as data.
    return Object.fromEntries(
      Object.entries(v)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([k, x]) => [k, sortDeep(x)]),
    );
  }
  return v;
}

/** The written form of a shape: sorted keys, two space indent, a newline at the end. */
export function shapeText(shape: ShapeValue): string {
  return `${JSON.stringify(sortDeep(shape), null, 2)}\n`;
}

/**
 * The schema a shape text names at its top level, read without parsing the text, so a refusal can
 * name the format of a file that is not the reviewed one: the one line of two spaces indent that
 * shapeText writes for it. Null when there is no such line. Nothing is decided by it.
 */
export function schemaNamed(text: string): string | null {
  return /\n {2}"schema": "([^"\\\n]{1,128})",?\n/.exec(text)?.[1] ?? null;
}

/** What a block's decode is pinned to, or the reason it is refused. */
export type Pin = { pinned: true; metadata: Metadata; reviewed: ReviewedShape } | { pinned: false; refused: string };

export interface PinInput {
  /**
   * The spec whose reviewed line is asked for, name and version. A block is in the encoding of the
   * runtime that executed it, and System.LastRuntimeUpgrade at that block names that runtime: the
   * pin holds only when lastRuntimeUpgrade below names this same spec. The version a node answers
   * at a block (state_getRuntimeVersion) is the one for the next block.
   */
  specName: string;
  specVersion: number;
  /**
   * The hash of block 0 of the chain the block was read from, as the node answered
   * chain_getBlockHash [0]: it must be the genesis the reviewed line names.
   */
  genesisHash: string;
  /**
   * The metadata bytes of the runtime that System.LastRuntimeUpgrade at the block names. They need
   * not be read at the block itself: bytes that are the reviewed line's own (its metadataBytes and
   * metadataSha256) are that runtime's metadata, so a block whose own record names the line takes
   * the line's metadata. A block whose record was not read has no pin, and what is read at it
   * stays unknown.
   */
  metadata: Uint8Array;
  /**
   * The value of System.LastRuntimeUpgrade read at the block itself, never at another block: it
   * names the runtime that executed the block.
   */
  lastRuntimeUpgrade: Uint8Array;
  /** The text of the committed shape file REVIEWED names for this spec. */
  shapeText: string;
}

const refuse = (refused: string): Pin => ({ pinned: false, refused });

/** The longest spec name, pallet name or entry name a door reads; a longer one is refused unread. */
export const MAX_NAME_INPUT = 256;

/**
 * One field of a caller's input, read once. Anything thrown while it is read (a getter, a Proxy
 * trap) is a refusal with this text of ours: the foreign error is never looked at, so its message,
 * its class and its own getters never reach the caller.
 */
export function readField<T>(read: () => T, what: string): T {
  try {
    return read();
  } catch {
    throw new ScaleError(`${what} could not be read`);
  }
}

/**
 * The one reader of a Uint8Array's internal slot here: TextEncoder.encodeInto takes its destination
 * only as a Uint8Array by that slot (never by its prototype, so instanceof is not asked) and throws
 * for any other kind of typed array. With an empty source it writes nothing.
 */
const SLOT = new TextEncoder();

/**
 * The length of the bytes the caller holds, or a refusal. Nothing is copied. First a typed array
 * method reads its receiver's internal slots and refuses anything else, a Proxy over a typed array
 * included, reading nothing of it. findLastIndex with a test that is always true answers the last
 * index after one step, so the length is that plus one, whatever an own "length" property on the
 * object says. Then it must be a real Uint8Array by its internal slot: a Uint16Array or a
 * Float64Array given Uint8Array.prototype is refused, so no element is ever taken modulo 256. (That
 * refusal's own text, which is never shown, is built by the runtime from the array's constructor.)
 */
export function bytesLength(v: unknown, what: string): number {
  try {
    const length = Uint8Array.prototype.findLastIndex.call(v, () => true) + 1;
    SLOT.encodeInto("", v as Uint8Array);
    return length;
  } catch {
    throw new ScaleError(`${what} is not bytes`);
  }
}

/**
 * A copy of bytes the caller holds, or a refusal: what is hashed is then what is parsed. The bytes
 * are taken only from a real Uint8Array, by its internal slot, whose length is read from its
 * internal slots (another kind of typed array and a Proxy over one are refused there, see bytesLength). Past MAX_INPUT_BYTES it is refused before anything is copied. The
 * copy is made once, into an array of our own, by the typed array's own set: no iterator is read
 * and the caller's constructor and species are never asked.
 */
export function copyBytes(v: unknown, what: string): Uint8Array {
  const length = bytesLength(v, what);
  if (length > MAX_INPUT_BYTES) throw new ScaleError(`${what} is ${length} bytes, more than the ${MAX_INPUT_BYTES} this decoder reads`);
  const own = new Uint8Array(length);
  try {
    Uint8Array.prototype.set.call(own, v as Uint8Array);
  } catch {
    throw new ScaleError(`${what} is not bytes`);
  }
  return own;
}

/** The input as an object whose fields may be read, or a refusal. */
export function inputObject(input: unknown): object {
  if (typeof input !== "object" || input === null) throw new ScaleError("the input is not an object");
  return input;
}

/**
 * Each field of the input read exactly once, the byte arrays copied. A getter, or a buffer the
 * caller changes later, can then never hand the hash one value and the parser another.
 */
export function copyPinInput(input: unknown): PinInput {
  const i = inputObject(input) as PinInput;
  const specName = readField(() => i.specName, "the spec name");
  const specVersion = readField(() => i.specVersion, "the spec version");
  const genesisHash = readField(() => i.genesisHash, "the genesis hash");
  const metadata = readField(() => i.metadata, "the metadata");
  const lastRuntimeUpgrade = readField(() => i.lastRuntimeUpgrade, "the LastRuntimeUpgrade");
  const shape = readField(() => i.shapeText, "the shape file");
  if (typeof specName !== "string" || typeof specVersion !== "number" || typeof shape !== "string") throw new ScaleError("the spec name, spec version and shape file must be a string, a number and a string");
  if (typeof genesisHash !== "string" || genesisHash.length > MAX_NAME_INPUT) throw new ScaleError(`the genesis hash must be a string of at most ${MAX_NAME_INPUT} characters`);
  if (specName.length > MAX_NAME_INPUT) throw new ScaleError(`the spec name is longer than ${MAX_NAME_INPUT} characters`);
  if (shape.length > MAX_INPUT_BYTES) throw new ScaleError(`the shape file is longer than ${MAX_INPUT_BYTES} characters`);
  return { specName, specVersion, genesisHash, metadata: copyBytes(metadata, "the metadata"), lastRuntimeUpgrade: copyBytes(lastRuntimeUpgrade, "the LastRuntimeUpgrade"), shapeText: shape };
}

/** The one form of a block hash a genesis may take: 0x and 64 lower case hex, as a node answers it. */
const GENESIS_FORM = /^0x[0-9a-f]{64}$/;

/**
 * The reviewed line of a spec for the chain of this genesis, or the refusal: no line names the spec
 * (check 1), or the genesis is not in its one form or no line of the spec was reviewed for it
 * (check 6). Only a hash in its one form is ever put into a refusal's words. The pin and
 * runtimeOfBlock in src/scale/block.ts both choose a line through it, so a block's runtime is named
 * only for the chain its line was reviewed for. It is the one lookup of a reviewed line: a line is
 * found by its spec name, spec version and genesis together, never by a version alone. The lines are
 * REVIEWED; the pin and runtimeOfBlock never give others, and only a test plants others, to show
 * that two lines of one spec on two chains are each found by their own genesis. The spec
 * name a caller gives is put into the words as JSON, so a quote or a newline in it prints as data,
 * in every refusal, the refusal of another chain's genesis too.
 */
export function lineFor(specName: string, specVersion: number, genesisHash: string, lines: readonly ReviewedShape[] = REVIEWED): ReviewedShape | string {
  const ofSpec = lines.filter((r) => r.specName === specName && r.specVersion === specVersion);
  if (ofSpec.length === 0) return `spec ${JSON.stringify(specName)} ${specVersion} is not a reviewed shape`;
  if (!GENESIS_FORM.test(genesisHash)) return "the chain's genesis hash is not 0x and 64 lower case hex";
  const matches = ofSpec.filter(r => r.genesisHash === genesisHash);
  if (matches.length > 1) return "duplicate reviewed runtime identity";
  const line = matches.at(0);
  if (line !== undefined) return line;
  return `spec ${JSON.stringify(specName)} ${specVersion} was reviewed for the chain of genesis ${ofSpec.map((r) => r.genesisHash).join(" and ")}, not for the chain of genesis ${genesisHash}`;
}

/** The block's System.LastRuntimeUpgrade as a record, or a refusal that names it. */
function upgradeOf(md: Metadata, bytes: Uint8Array): { [name: string]: Decoded } {
  try {
    const v = decodeValue(md, storageEntryOf(md, "System", "LastRuntimeUpgrade").entry.value, bytes);
    if (v === null || typeof v !== "object" || Array.isArray(v)) throw new ScaleError("it did not decode as a record");
    return v;
  } catch (e) {
    if (e instanceof ScaleError) throw new ScaleError(`the block's LastRuntimeUpgrade: ${e.message}`);
    throw e;
  }
}

/**
 * The pin with the reviewed line itself, for the doors in src/scale/block.ts only: each copies the
 * line into its own answer with reviewedCopy. Nothing outside src/scale calls it (the source scan
 * lets a src module outside src/scale import only block.ts), and the line it holds is frozen.
 */
/** Derived shapes of frozen metadata objects pinned by pinLine. Refusals are never kept. */
const DERIVED_MAX = 16;
const DERIVED = new Map<Metadata, { shape: ShapeValue; text: string }>();
const HASHED_TEXTS_MAX = 16;
const HASHED_TEXTS: { text: string; sha256: string }[] = [];

function rememberDerived(md: Metadata, shape: ShapeValue, text: string): void {
  if (!Object.isFrozen(md)) return;
  DERIVED.delete(md);
  if (DERIVED.size === DERIVED_MAX) {
    const oldest = DERIVED.keys().next().value;
    if (oldest !== undefined) DERIVED.delete(oldest);
  }
  DERIVED.set(md, { shape, text });
}

export function pinLine(input: PinInput): Pin {
  let i: PinInput;
  try {
    i = copyPinInput(input);
  } catch (e) {
    if (e instanceof ScaleError) return refuse(e.message);
    throw e;
  }
  // The line of the spec for this chain: the genesis is checked before any byte is hashed or parsed.
  const reviewed = lineFor(i.specName, i.specVersion, i.genesisHash);
  if (typeof reviewed === "string") return refuse(reviewed);
  const hash = keptHash(i.metadata) ?? sha256(i.metadata);
  if (i.metadata.length !== reviewed.metadataBytes || hash !== reviewed.metadataSha256) {
    return refuse(`the metadata for spec ${reviewed.specVersion} is ${i.metadata.length} bytes with sha256 ${hash}, not the reviewed ${reviewed.metadataBytes} bytes with sha256 ${reviewed.metadataSha256}`);
  }
  const keptText = HASHED_TEXTS.find(k => k.text === i.shapeText);
  const shapeHash = keptText?.sha256 ?? sha256(i.shapeText);
  if (shapeHash !== reviewed.shapeSha256) {
    const named = schemaNamed(i.shapeText);
    return refuse(`the shape file given is not the reviewed ${reviewed.shapeFile}${named !== null && named !== SHAPE_SCHEMA ? `: it is ${named}, not ${SHAPE_SCHEMA}` : ""}`);
  }
  try {
    const md = parseMetadata(i.metadata);
    const cached = Object.isFrozen(md) ? DERIVED.get(md) : undefined;
    const shape = cached === undefined ? deriveShape(md) : cached.shape;
    const identity = metadataIdentityRefusal(reviewed, shape);
    if (identity !== null) return refuse(identity);
    const derived = cached === undefined ? shapeText(shape) : cached.text;
    if (derived !== i.shapeText) return refuse(`the shape derived from the metadata differs from ${reviewed.shapeFile}`);
    const u = upgradeOf(md, i.lastRuntimeUpgrade);
    if (u.spec_name !== reviewed.specName || u.spec_version !== reviewed.specVersion) {
      return refuse(`the block's LastRuntimeUpgrade names spec ${JSON.stringify(u.spec_name)} ${String(u.spec_version)}, not ${JSON.stringify(reviewed.specName)} ${reviewed.specVersion}`);
    }
    if (cached === undefined) rememberDerived(md, shape, derived);
    // A rejected pin must leave the accepted texts and their order intact.
    if (keptText === undefined) {
      if (HASHED_TEXTS.length === HASHED_TEXTS_MAX) HASHED_TEXTS.pop();
      HASHED_TEXTS.unshift({ text: i.shapeText, sha256: shapeHash });
    }
    return { pinned: true, metadata: md, reviewed };
  } catch (e) {
    if (e instanceof ScaleError) return refuse(e.message);
    throw e;
  }
}

/**
 * Whether a block may be decoded with this metadata: only when the spec is a reviewed one, the
 * chain's genesis is the one its line was reviewed for, the metadata bytes are the reviewed bytes,
 * the shape file is the reviewed file and equals the shape derived again from the metadata, and the
 * block's LastRuntimeUpgrade names the same spec.
 * Otherwise it refuses, and says which of these failed. Its answer carries a fresh copy of the line.
 */
export function pinShape(input: PinInput): Pin {
  const p = pinLine(input);
  return p.pinned ? { pinned: true, metadata: p.metadata, reviewed: reviewedCopy(p.reviewed) } : p;
}

/** A candidate must identify itself in the metadata independently of its LastRuntimeUpgrade. */
export function metadataIdentityRefusal(row: ReviewedShape, shape: ShapeValue): string | null {
  if (shape && typeof shape === "object" && !Array.isArray(shape) &&
      shape.spec_name === row.specName && shape.spec_version === row.specVersion) return null;
  return "the metadata's System.Version differs from the reviewed row";
}

/** Describe the reachable graph using local encounter order instead of portable registry IDs. */
function layoutsOf(md: Metadata) {
  const cache = new Map<number, string>();
  return (root: number | null): string | null => {
    if (root === null) return null;
    const cached = cache.get(root);
    if (cached !== undefined) return cached;
    const ids = new Map<number, number>();
    const queue: number[] = [];
    function reference(id: number): number {
      const known = ids.get(id);
      if (known !== undefined) return known;
      const local = queue.length;
      ids.set(id, local);
      queue.push(id);
      return local;
    }
    const fields = (list: readonly Field[]) => list.map(f => [f.name,reference(f.type)]);
    reference(root);
    const nodes: unknown[] = [];
    for (const id of queue) {
      const t = md.types.at(id);
      if (!t || t.id !== id) throw new ScaleError("missing type in candidate transition");
      const params = t.params.map(p => [p.name,p.type === null ? null : reference(p.type)]);
      const d = t.def;
      let body: unknown;
      switch (d.kind) {
        case "primitive": body = d.primitive; break;
        case "array": body = [d.len,reference(d.type)]; break;
        case "compact": case "sequence": body = reference(d.type); break;
        case "tuple": body = d.types.map(reference); break;
        case "bitSequence": body = [reference(d.store),reference(d.order)]; break;
        case "composite": body = fields(d.fields); break;
        case "variant": body = [...d.variants].sort((a,b) => a.index-b.index).map(v => [v.index,v.name,fields(v.fields)]); break;
      }
      nodes.push([t.path,params,d.kind,body]);
    }
    const text = JSON.stringify(nodes);
    cache.set(root,text);
    return text;
  };
}

function metadataSpec(md: Metadata): { specName: Decoded | undefined; specVersion: Decoded | undefined; versionType: number } {
  const system = statedPallet(md, "System");
  const version = system.constants.find((c) => c.name === "Version");
  if (version === undefined) throw new ScaleError("the System pallet has no Version constant");
  const v = decodeValue(md, version.type, version.value);
  if (v === null || typeof v !== "object" || Array.isArray(v)) throw new ScaleError("the System.Version constant did not decode as a record");
  return { specName: v.spec_name, specVersion: v.spec_version, versionType: version.type };
}

/** Offline review of adjacent rows. Any returned difference needs explicit review before admission. */
export function transitionDifferences(before: Metadata, after: Metadata): string[] {
  const changes: string[] = [];
  const oldLayout = layoutsOf(before), newLayout = layoutsOf(after);
  const oldSpec = metadataSpec(before), newSpec = metadataSpec(after);
  if (oldLayout(oldSpec.versionType) !== newLayout(newSpec.versionType)) changes.push("System.Version type");
  const activeEntries: { pallet: string; section: string; entries: StatedEntry[] }[] = STATED_TABLE.map((p) => ({
    pallet: p.pallet,
    section: p.section,
    entries: [...p.entries],
  }));
  const activeConstants: { pallet: string; section: string; constants: StatedConstant[] }[] = STATED_CONSTANT_TABLE.map((c) => ({
    pallet: c.pallet,
    section: c.section,
    constants: [...c.constants],
  }));
  for (const scoped of SCOPED_TABLES) {
    const oldHas = scoped.runtimeMatches(oldSpec.specName, oldSpec.specVersion);
    const newHas = scoped.runtimeMatches(newSpec.specName, newSpec.specVersion);
    if (!oldHas && !newHas) continue;
    if (oldHas !== newHas) {
      const activeMd = newHas ? after : before;
      const dir = newHas ? "newly stated" : "no longer stated";
      for (const sp of scoped.entries) {
        const p = statedPallet(activeMd, sp.pallet);
        if (p.storage === null) throw new ScaleError(`pallet ${sp.pallet} has no storage`);
        for (const { entry } of sp.entries) changes.push(`${sp.pallet}.${entry} ${dir}`);
      }
      for (const sc of scoped.constants) {
        statedPallet(activeMd, sc.pallet);
        for (const { constant } of sc.constants) changes.push(`${sc.pallet}.${constant} ${dir}`);
      }
      continue;
    }
    for (const sp of scoped.entries) {
      const existing = activeEntries.find((x) => x.pallet === sp.pallet);
      if (existing !== undefined) existing.entries.push(...sp.entries);
      else activeEntries.push({ pallet: sp.pallet, section: sp.section, entries: [...sp.entries] });
    }
    for (const sc of scoped.constants) {
      const existing = activeConstants.find((x) => x.pallet === sc.pallet);
      if (existing !== undefined) existing.constants.push(...sc.constants);
      else activeConstants.push({ pallet: sc.pallet, section: sc.section, constants: [...sc.constants] });
    }
  }
  for (const group of activeEntries) {
    const a = statedPallet(before,group.pallet), b = statedPallet(after,group.pallet);
    if (a.storage === null || b.storage === null) throw new ScaleError(`pallet ${group.pallet} has no storage`);
    if (a.index !== b.index) changes.push(group.pallet+" index");
    if (a.storage.prefix !== b.storage.prefix) changes.push(group.pallet+" storage prefix");
    for (const {entry} of group.entries) {
      const old = a.storage.entries.find(e => e.name === entry);
      const next = b.storage.entries.find(e => e.name === entry);
      const label = group.pallet+"."+entry;
      if (!old || !next) {
        if (old !== next) changes.push(label+" presence");
        continue;
      }
      if (old.modifier !== next.modifier) changes.push(label+" modifier");
      if (JSON.stringify(old.hashers) !== JSON.stringify(next.hashers)) changes.push(label+" hashers");
      if (toHex(old.fallback) !== toHex(next.fallback)) changes.push(label+" fallback");
      if (oldLayout(old.key) !== newLayout(next.key)) changes.push(label+" key");
      if (oldLayout(old.value) !== newLayout(next.value)) changes.push(label+" value");
    }
  }
  for (const group of activeConstants) {
    const a = statedPallet(before,group.pallet), b = statedPallet(after,group.pallet);
    for (const {constant} of group.constants) {
      const old = a.constants.find(c=>c.name===constant), next = b.constants.find(c=>c.name===constant);
      const label = group.pallet+"."+constant;
      if (!old || !next) {
        if (old !== next) changes.push(label+" presence");
        continue;
      }
      if (oldLayout(old.type) !== newLayout(next.type)) changes.push(label+" type");
      if (toHex(old.value) !== toHex(next.value)) changes.push(label+" value");
    }
  }
  const events = (m: Metadata) => variants(m,statedPallet(m,"ComputeChannel").event,"ComputeChannel events");
  const oldEvents = events(before), newEvents = events(after);
  for (const name of new Set([...oldEvents,...newEvents].map(v=>v.name))) {
    const old = oldEvents.find(v=>v.name===name), next = newEvents.find(v=>v.name===name);
    const label = "ComputeChannel."+name;
    if (!old || !next) { changes.push(label+" presence"); continue; }
    if (old.index !== next.index) changes.push(label+" index");
    const fields = (v: Variant, layout: ReturnType<typeof layoutsOf>) => JSON.stringify(v.fields.map(f=>[f.name,layout(f.type)]));
    if (fields(old,oldLayout) !== fields(next,newLayout)) changes.push(label+" fields");
  }
  return changes;
}
