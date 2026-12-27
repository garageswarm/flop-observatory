// The one way real chain data is decoded (RULES.md section 9): a block's System.Events, the value
// of a storage entry at a block, and the value of a runtime constant, decoded only when the shape
// pin (src/scale/shape.ts) says the block's spec, metadata and shape are the reviewed ones. Pure: no
// file, network, clock or random access.
import { type Decoded, decodeValue } from "./decode.js";
import { type BlockEvent, decodeEvents } from "./events.js";
import type { StorageEntry } from "./metadata.js";
import { Reader, ScaleError } from "./reader.js";
import {
  type ChannelDecoderApproval,
  MAX_NAME_INPUT,
  type PinInput,
  REVIEWED,
  REVIEWED_CHANNEL_DECODERS,
  type ReviewedShape,
  STATED_CONSTANTS,
  STATED_ENTRIES,
  bytesLength,
  copyBytes,
  copyPinInput,
  inputObject,
  isScopedConstant,
  isScopedEntry,
  isStatedConstantFor,
  isStatedEntryFor,
  lineFor,
  pinLine,
  readField,
  reviewedCopy,
  statedConstantIn,
  statedEntryIn,
  statesTestnetVoucher,
} from "./shape.js";
import { storageEntryOf, storageKey, twox128 } from "./storage-key.js";

export { isStatedConstantFor, isStatedEntryFor, statesTestnetVoucher };

/** Check that a recorded extrinsic's compact prefix accounts for its entire nonempty body. */
export function hasExactExtrinsicLength(encoded: Uint8Array): boolean {
  const reader = new Reader(encoded);
  const length = reader.compact("extrinsic length");
  return length === BigInt(reader.left) && reader.left > 0;
}

/**
 * The spec a whole LastRuntimeUpgrade record names. A refusal carries it when the bytes are a whole
 * record that no reviewed line names, and null when they are no record, so a caller can say which
 * runtime executed a block without reading the bytes a second way.
 */
export type NamedRuntime = { specName: string; specVersion: number };

export { REVIEWED_CHANNEL_DECODERS } from "./shape.js";

export type BlockRuntime = { found: true; reviewed: ReviewedShape } | { found: false; refused: string; named: NamedRuntime | null };

const TESTNET_SPEC = "flop-testnet";

/**
 * The testnet runtime reported to remove old state and to compact closed channels. From this version on
 * a channel record needs its own decoder review, and metadata has to be read at the exact parent.
 */
export const STATE_CLEANUP_VERSION = 1014058;

export type ReadCandidate = "PENDING_REVIEW" | "ADMITTED" | "REFUSED_IDENTITY";

/**
 * Whether testnet 1014058 may be read, from REVIEWED alone. It answers for that one runtime: every other
 * identity, a reviewed one too, and every value of another type is REFUSED_IDENTITY. Never throws.
 */
export function classifyReadCandidate(specName: unknown, specVersion: unknown, genesisHash: unknown): ReadCandidate {
  if (specName !== TESTNET_SPEC || specVersion !== STATE_CLEANUP_VERSION) return "REFUSED_IDENTITY";
  if (genesisHash !== reviewedGenesisOf(TESTNET_SPEC)) return "REFUSED_IDENTITY";
  const lines = REVIEWED.filter((r) => r.specName === specName && r.specVersion === specVersion && r.genesisHash === genesisHash);
  if (lines.length === 0) return "PENDING_REVIEW";
  return lines.length === 1 ? "ADMITTED" : "REFUSED_IDENTITY";
}

const HASH32_FORM = /^0x[0-9a-f]{64}$/;
const DIGEST_FORM = /^[0-9a-f]{64}$/;

/** Whether a value is a hash of 32 bytes in its one form: 0x and 64 lower case hex digits. */
export const isHash32 = (v: unknown): v is string => typeof v === "string" && HASH32_FORM.test(v);
/** Whether a value is a sha256 in its one form: 64 lower case hex digits and no prefix. */
export const isDigest = (v: unknown): v is string => typeof v === "string" && DIGEST_FORM.test(v);
/** Whether a value is a spec version: a number, whole, that fits a u32. */
export const isSpecVersion = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= 0xffffffff;

/**
 * The fields of a source list's entry by name, each read once, or null unless the entry is an object that
 * holds exactly these keys, inherits no other one, and names a runtime: a chain, a spec name and a spec
 * version in their one form.
 */
export function sourceEntry(entry: unknown, keys: readonly string[]): ReadonlyMap<string, unknown> | null {
  if (typeof entry !== "object" || entry === null || Array.isArray(entry)) return null;
  const fields = new Map<string, unknown>(Object.entries(entry));
  if (fields.size !== keys.length || !keys.every((k) => fields.has(k))) return null;
  for (const key in entry) if (!fields.has(key)) return null;
  const name = fields.get("specName");
  return isHash32(fields.get("genesisHash")) && typeof name === "string" && name !== "" && isSpecVersion(fields.get("specVersion")) ? fields : null;
}

const APPROVAL_KEYS: readonly string[] = ["genesisHash", "specName", "specVersion", "metadataSha256", "shapeSha256", "reviewSha256"];

/**
 * Whether the values of ComputeChannel.Channels may be read at a reviewed testnet runtime. The runtimes
 * before 1014058 keep the decoder their line was reviewed with. From 1014058 on the list has to hold one
 * approval for exactly this chain, spec, metadata and shape. One malformed entry spoils the whole list, for
 * the runtimes before 1014058 too, and a well formed entry of another runtime is passed over.
 */
export function channelDecoderApproved(line: ReviewedShape, approvals: readonly ChannelDecoderApproval[]): boolean {
  const { genesisHash, specName, specVersion, metadataSha256, shapeSha256 } = line;
  if (specName !== TESTNET_SPEC || genesisHash !== reviewedGenesisOf(TESTNET_SPEC) || !isSpecVersion(specVersion)) return false;
  if (!Array.isArray(approvals)) return false;
  let same = 0;
  let bound = false;
  for (const raw of approvals as readonly unknown[]) {
    const entry = sourceEntry(raw, APPROVAL_KEYS);
    if (entry === null || !["metadataSha256", "shapeSha256", "reviewSha256"].every((k) => isDigest(entry.get(k)))) return false;
    if (entry.get("genesisHash") !== genesisHash || entry.get("specName") !== specName || entry.get("specVersion") !== specVersion) continue;
    same++;
    bound = entry.get("metadataSha256") === metadataSha256 && entry.get("shapeSha256") === shapeSha256;
  }
  return specVersion < STATE_CLEANUP_VERSION || (same === 1 && bound);
}

/** The largest spec version a Compact<u32> holds. */
const U32_MAX = 0xffffffffn;

/**
 * Which reviewed runtime reads a block, from the bytes of System.LastRuntimeUpgrade read at that
 * block and nothing else: a block is in the encoding of the runtime that executed it, and that is
 * the runtime this record names. Never the version or the metadata read at the block itself, which
 * answer for the next block. The record is frame_system's LastRuntimeUpgradeInfo, which every
 * reviewed shape states as a Compact<u32> spec version then a string spec name, read here whole to
 * its last byte. The answer is a copy of the REVIEWED line of that spec name and version reviewed for
 * the chain of genesisHash (the hash of block 0 of the chain the block was read from), or a refusal.
 * In this order: the bytes must be such a record; a line must name the spec (check 1 of the pin);
 * the genesis must be a string of at most MAX_NAME_INPUT characters; and, through the pin's own
 * lineFor, it must be in its one form and a line of the spec reviewed for it (check 6). Testnet
 * 1014058 has a refusal of its own while its review is open (classifyReadCandidate). A refusal
 * names the spec the record states (a fresh object each call) when the bytes are a whole
 * record, and null when they are not. The pin reads the same record again with the reviewed
 * metadata's own type and must agree.
 */
export function runtimeOfBlock(lastRuntimeUpgrade: Uint8Array, genesisHash: string): BlockRuntime {
  let name: string;
  let version: bigint;
  try {
    const r = new Reader(copyBytes(lastRuntimeUpgrade, "the LastRuntimeUpgrade"));
    version = r.compact("the spec version");
    if (version > U32_MAX) throw new ScaleError(`the spec version ${version} does not fit a u32`);
    name = r.text("the spec name");
    if (name.length > MAX_NAME_INPUT) throw new ScaleError(`the spec name is longer than ${MAX_NAME_INPUT} characters`);
    r.end("the LastRuntimeUpgrade");
  } catch (e) {
    if (e instanceof ScaleError) return { found: false, refused: `no reviewed runtime: ${e.message}`, named: null };
    throw e;
  }
  if (classifyReadCandidate(name, Number(version), genesisHash) === "PENDING_REVIEW") {
    return { found: false, refused: `no reviewed runtime: flop-testnet 1014058 metadata audit pending`, named: { specName: TESTNET_SPEC, specVersion: STATE_CLEANUP_VERSION } };
  }
  const line = REVIEWED.find((x) => x.specName === name && BigInt(x.specVersion) === version);
  if (line === undefined) return { found: false, refused: `no reviewed runtime: the block's LastRuntimeUpgrade names spec ${JSON.stringify(name)} ${version}, which no reviewed line names`, named: { specName: name, specVersion: Number(version) } };
  // A line names the spec: the line of that spec reviewed for the chain of this genesis (check 6).
  const ofChain = typeof genesisHash === "string" && genesisHash.length <= MAX_NAME_INPUT ? lineFor(line.specName, line.specVersion, genesisHash) : `the genesis hash must be a string of at most ${MAX_NAME_INPUT} characters`;
  if (typeof ofChain === "string") return { found: false, refused: `no reviewed runtime: ${ofChain}`, named: { specName: line.specName, specVersion: line.specVersion } };
  return { found: true, reviewed: reviewedCopy(ofChain) };
}

export type BlockEvents = { decoded: true; reviewed: ReviewedShape; events: BlockEvent[] } | { decoded: false; refused: string };

/** The events of one block, or the reason they were not decoded: the pin's refusal, or the decoder's. */
export function decodeBlockEvents(input: PinInput & { events: Uint8Array }): BlockEvents {
  // Each field read once and each byte array copied, before anything is hashed or parsed.
  let pinInput: PinInput;
  let events: Uint8Array;
  try {
    const i = inputObject(input) as PinInput & { events: Uint8Array };
    pinInput = copyPinInput(i);
    events = copyBytes(readField(() => i.events, "the events"), "the events");
  } catch (e) {
    if (e instanceof ScaleError) return { decoded: false, refused: `not decoded: ${e.message}` };
    throw e;
  }
  const pin = pinLine(pinInput);
  if (!pin.pinned) return { decoded: false, refused: `not decoded: ${pin.refused}` };
  try {
    return { decoded: true, reviewed: reviewedCopy(pin.reviewed), events: decodeEvents(pin.metadata, events) };
  } catch (e) {
    if (e instanceof ScaleError) return { decoded: false, refused: `System.Events: ${e.message}` };
    throw e;
  }
}

/** One storage read at a block: the pin input, the entry, its key parts, the key asked and the answer. */
export interface StorageRead extends PinInput {
  pallet: string;
  entry: string;
  /** The SCALE bytes of each map key part, in key order; none for a plain entry. */
  keys: readonly Uint8Array[];
  /** The storage key the node was asked, as the tape holds it. */
  key: Uint8Array;
  /** The bytes the node answered, or null when it holds no value under the key. */
  answer: Uint8Array | null;
}

/**
 * A storage value, or the reason it was not decoded. stored is true only when the node answered
 * bytes. When it answered null, an Optional entry is null and a Default entry is the default the
 * metadata states for it, and stored is false either way, so a default is never taken for a value
 * the chain holds.
 */
export type StorageValue = { decoded: true; reviewed: ReviewedShape; stored: boolean; value: Decoded } | { decoded: false; refused: string };

/** A refusal of the input, before or beside the decode. */
class InputRefusal extends ScaleError {}

/**
 * The refusal of a stated entry or constant the pinned runtime does not have (the shape states it
 * ABSENT): it names the spec and the thing, and is never an answer of nothing stored.
 */
const absent = (r: ReviewedShape, what: string, name: string): InputRefusal =>
  new InputRefusal(`spec ${JSON.stringify(r.specName)} ${r.specVersion} has no ${what} ${name}: the reviewed shape states it absent, so it has no value at this runtime, not even a default`);

/** The pallet and the name of a door's input, read once each, or a refusal. */
function namesOf(i: { pallet: unknown }, read: () => unknown, what: string): [pallet: string, name: string] {
  const pallet = readField(() => i.pallet, "the pallet");
  const name = readField(read, `the ${what}`);
  if (typeof pallet !== "string" || typeof name !== "string" || pallet.length > MAX_NAME_INPUT || name.length > MAX_NAME_INPUT) {
    throw new InputRefusal(`the pallet and the ${what} must be strings of at most ${MAX_NAME_INPUT} characters`);
  }
  return [pallet, name];
}

/** The number of map key parts an entry takes: none for a plain entry, one a hasher for a map. */
const partsOf = (e: StorageEntry): number => (e.key === null ? 0 : e.hashers.length);

/**
 * The value of a storage entry the reviewed shape states, at a pinned block. In this order, each
 * field of the input read once and only when its step comes: the pallet and entry names, and an
 * entry the shape does not state is refused before any other field is read; then the pin; then the
 * key parts, as many as the entry takes, and the key asked, refused when it is not, byte for byte,
 * the key that entry and those parts give (so a value is never read under another entry or
 * account); then the answer, which must be bytes, one whole value of the entry's type, or null. The
 * bytes of a channel are refused, undecoded, at a testnet runtime whose channel decoder has no approval.
 */
export function decodeStorageValue(input: StorageRead): StorageValue {
  try {
    return door(input);
  } catch (e) {
    if (e instanceof ScaleError) return { decoded: false, refused: `not decoded: ${e.message}` };
    throw e;
  }
}

function door(input: StorageRead): StorageValue {
  const i = inputObject(input) as StorageRead;
  const [pallet, entry] = namesOf(i, () => i.entry, "entry");
  const scoped = isScopedEntry(pallet, entry);
  if (!scoped && !STATED_ENTRIES.some(([p, e]) => p === pallet && e === entry)) throw new InputRefusal(`${JSON.stringify(pallet)}.${JSON.stringify(entry)} is not a storage entry the reviewed shape states`);
  const pinInput = copyPinInput(i);
  if (pallet === "TransactionPayment" && entry === "NextFeeMultiplier" &&
      !isStatedEntryFor(pinInput.specName, pinInput.specVersion, pallet, entry))
    throw new InputRefusal(`${JSON.stringify(pallet)}.${JSON.stringify(entry)} is not a storage entry the reviewed shape states`);
  const pin = pinLine(pinInput);
  if (!pin.pinned) throw new InputRefusal(pin.refused);
  if (!isStatedEntryFor(pin.reviewed.specName, pin.reviewed.specVersion, pallet, entry))
    throw new InputRefusal(`${pallet}.${entry} is outside this runtime’s reviewed shape`);
  const md = pin.metadata;
  const name = `${pallet}.${entry}`;
  const decoded = (stored: boolean, value: Decoded): StorageValue => ({ decoded: true, reviewed: reviewedCopy(pin.reviewed), stored, value });
  const fail = (why: string): StorageValue => ({ decoded: false, refused: `${name}: ${why}` });
  const e = statedEntryIn(md, pallet, entry);
  if (e === null) throw absent(pin.reviewed, "storage entry", name);
  // The key parts, by index, once the list says it holds exactly as many as the entry takes.
  const parts = partsOf(e);
  const list = readField(() => i.keys, "the key parts");
  if (!readField(() => Array.isArray(list), "the key parts")) throw new InputRefusal("the key parts are not a list");
  const count = readField(() => (list as readonly unknown[]).length, "the number of key parts");
  if (count !== parts) return fail(`storage ${name} takes ${parts} map keys, not ${Number.isSafeInteger(count) ? count : "a count"}`);
  const keys: Uint8Array[] = [];
  for (let k = 0; k < parts; k++) keys.push(copyBytes(readField(() => Array.prototype.at.call(list, k), `key part ${k}`), `key part ${k}`));
  let built: Uint8Array;
  try {
    built = storageKey(md, pallet, entry, keys);
  } catch (x) {
    if (x instanceof ScaleError) return fail(x.message);
    throw x;
  }
  // The key asked: its length first, before it is copied and never turned into text, then byte by byte.
  const rawKey = readField(() => i.key, "the storage key");
  const askedLength = bytesLength(rawKey, "the storage key");
  if (askedLength !== built.length) return fail(`the key asked is ${askedLength} bytes, ${askedLength > built.length ? "more" : "fewer"} than the ${built.length} of this entry and these key parts`);
  const asked = copyBytes(rawKey, "the storage key");
  for (let b = 0; b < built.length; b++) if (asked.at(b) !== built.at(b)) return fail("the key asked is not the key of this entry and these key parts");
  const raw = readField(() => i.answer, "the answer");
  const answer = raw === null ? null : copyBytes(raw, "the answer");
  if (answer !== null && pallet === "ComputeChannel" && entry === "Channels" &&
      pin.reviewed.specName === TESTNET_SPEC && !channelDecoderApproved(pin.reviewed, REVIEWED_CHANNEL_DECODERS))
    return fail("unsupported record shape");
  try {
    if (answer !== null) return decoded(true, decodeValue(md, e.value, answer));
    if (e.modifier === "Optional") return decoded(false, null);
    return decoded(false, decodeValue(md, e.value, e.fallback));
  } catch (x) {
    if (x instanceof ScaleError) return fail(x.message);
    throw x;
  }
}

/** What storageKeyOf requires: the pin input, pallet, entry, and encoded map key parts. */
export interface StorageKeyInput extends PinInput {
  pallet: string;
  entry: string;
  keys: readonly Uint8Array[];
}

/** A derived storage key under the pinned reviewed metadata, or the reason derivation was refused. */
export type DerivedStorageKey = { derived: true; reviewed: ReviewedShape; key: Uint8Array } | { derived: false; refused: string };

/** Derives the storage key of a stated entry and its map key parts under a pinned runtime, or refuses. */
export function storageKeyOf(input: StorageKeyInput): DerivedStorageKey {
  try {
    const i = inputObject(input) as StorageKeyInput;
    const [pallet, entry] = namesOf(i, () => i.entry, "entry");
    const scoped = isScopedEntry(pallet, entry);
    if (!scoped && !STATED_ENTRIES.some(([p, e]) => p === pallet && e === entry)) {
      throw new InputRefusal(`${JSON.stringify(pallet)}.${JSON.stringify(entry)} is not a storage entry the reviewed shape states`);
    }
    const pin = pinLine(copyPinInput(i));
    if (!pin.pinned) throw new InputRefusal(pin.refused);
    if (!isStatedEntryFor(pin.reviewed.specName, pin.reviewed.specVersion, pallet, entry)) {
      throw new InputRefusal(`${pallet}.${entry} is outside this runtime’s reviewed shape`);
    }
    const md = pin.metadata;
    const name = `${pallet}.${entry}`;
    const e = statedEntryIn(md, pallet, entry);
    if (e === null) throw absent(pin.reviewed, "storage entry", name);
    const parts = partsOf(e);
    const list = readField(() => i.keys, "the key parts");
    if (!readField(() => Array.isArray(list), "the key parts")) throw new InputRefusal("the key parts are not a list");
    const count = readField(() => (list as readonly unknown[]).length, "the number of key parts");
    if (count !== parts) {
      return {
        derived: false,
        refused: `${name}: storage ${name} takes ${parts} map keys, not ${Number.isSafeInteger(count) ? count : "a count"}`,
      };
    }
    const keys: Uint8Array[] = [];
    for (let k = 0; k < parts; k++) {
      keys.push(copyBytes(readField(() => Array.prototype.at.call(list, k), `key part ${k}`), `key part ${k}`));
    }
    const built = storageKey(md, pallet, entry, keys);
    return { derived: true, reviewed: reviewedCopy(pin.reviewed), key: built };
  } catch (e) {
    if (e instanceof ScaleError) return { derived: false, refused: `not derived: ${e.message}` };
    throw e;
  }
}

/** What storagePrefixOf requires: the pin input, pallet, and entry name of a stated map. */
export interface StoragePrefixInput extends PinInput {
  pallet: string;
  entry: string;
}

/** A derived 32-byte map prefix and its metadata hashers under a pinned runtime, or the reason derivation was refused. */
export type DerivedStoragePrefix =
  | { derived: true; reviewed: ReviewedShape; prefix: Uint8Array; hashers: readonly string[] }
  | { derived: false; refused: string };

/** Derives the 32-byte storage map prefix and hashers of a stated map entry under a pinned runtime, or refuses. */
export function storagePrefixOf(input: StoragePrefixInput): DerivedStoragePrefix {
  try {
    const i = inputObject(input) as StoragePrefixInput;
    const [pallet, entry] = namesOf(i, () => i.entry, "entry");
    const scoped = isScopedEntry(pallet, entry);
    if (!scoped && !STATED_ENTRIES.some(([p, e]) => p === pallet && e === entry)) {
      throw new InputRefusal(`${JSON.stringify(pallet)}.${JSON.stringify(entry)} is not a storage entry the reviewed shape states`);
    }
    const pin = pinLine(copyPinInput(i));
    if (!pin.pinned) throw new InputRefusal(pin.refused);
    if (!isStatedEntryFor(pin.reviewed.specName, pin.reviewed.specVersion, pallet, entry)) {
      throw new InputRefusal(`${pallet}.${entry} is outside this runtime’s reviewed shape`);
    }
    const md = pin.metadata;
    const name = `${pallet}.${entry}`;
    const e = statedEntryIn(md, pallet, entry);
    if (e === null) throw absent(pin.reviewed, "storage entry", name);
    if (e.key === null || e.hashers.length === 0) {
      return { derived: false, refused: `${name}: storage ${name} is a plain value, not a map` };
    }
    const info = storageEntryOf(md, pallet, entry);
    const enc = new TextEncoder();
    const out = new Uint8Array(32);
    out.set(twox128(enc.encode(info.prefix)), 0);
    out.set(twox128(enc.encode(info.entry.name)), 16);
    return { derived: true, reviewed: reviewedCopy(pin.reviewed), prefix: out, hashers: Object.freeze([...e.hashers]) };
  } catch (e) {
    if (e instanceof ScaleError) return { derived: false, refused: `not derived: ${e.message}` };
    throw e;
  }
}

/** One constant of a pinned runtime: the pin input, and the constant by its pallet and its name. */
export interface ConstantRead extends PinInput {
  pallet: string;
  constant: string;
}

/** A stated constant's value, decoded by its stated type, or the reason it was not decoded. */
export type ConstantValue = { decoded: true; reviewed: ReviewedShape; value: Decoded } | { decoded: false; refused: string };

/**
 * The value of a constant the reviewed shape states (STATED_CONSTANT_TABLE), for a pinned runtime.
 * In this order, each field of the input read once: the pallet and constant names, and a constant
 * the shape does not state is refused before any other field is read; then the pin, the same pin a
 * stored value's read passes; then the constant in the pinned metadata, refused in the words of an
 * absent thing when the runtime does not have it; then its value bytes, decoded whole by its type
 * with the decoder the stored values use.
 */
export function decodeConstantValue(input: ConstantRead): ConstantValue {
  try {
    return constantDoor(input);
  } catch (e) {
    if (e instanceof ScaleError) return { decoded: false, refused: `not decoded: ${e.message}` };
    throw e;
  }
}

function constantDoor(input: ConstantRead): ConstantValue {
  const i = inputObject(input) as ConstantRead;
  const [pallet, constant] = namesOf(i, () => i.constant, "constant");
  const scoped = isScopedConstant(pallet, constant);
  if (!scoped && !STATED_CONSTANTS.some(([p, c]) => p === pallet && c === constant)) throw new InputRefusal(`${JSON.stringify(pallet)}.${JSON.stringify(constant)} is not a constant the reviewed shape states`);
  const pin = pinLine(copyPinInput(i));
  if (!pin.pinned) throw new InputRefusal(pin.refused);
  const name = `${pallet}.${constant}`;
  if (!isStatedConstantFor(pin.reviewed.specName, pin.reviewed.specVersion, pallet, constant)) {
    throw new InputRefusal(`${name} is outside this runtime’s reviewed shape`);
  }
  const c = statedConstantIn(pin.metadata, pallet, constant);
  if (c === null) throw absent(pin.reviewed, "constant", name);
  try {
    return { decoded: true, reviewed: reviewedCopy(pin.reviewed), value: decodeValue(pin.metadata, c.type, c.value) };
  } catch (x) {
    if (x instanceof ScaleError) return { decoded: false, refused: `${name}: ${x.message}` };
    throw x;
  }
}

/** Sovereign AccountId32 for the checked frame_support::PalletId([u8; 8]). */
export function escrowAccountOf(input: PinInput): string | null {
  try {
    const pin = pinLine(copyPinInput(input));
    if (!pin.pinned) return null;
    const md = pin.metadata;
    const constant = md.pallets.find(p => p.name === "ComputeChannel")?.constants.find(c => c.name === "PalletId");
    if (!constant || constant.value.length !== 8) return null;
    const wrapper = md.types.at(constant.type);
    if (wrapper?.path.join("::") !== "frame_support::PalletId" || wrapper.def.kind !== "composite" || wrapper.def.fields.length !== 1) return null;
    const array = md.types.at(wrapper.def.fields[0]!.type)?.def;
    if (array?.kind !== "array" || array.len !== 8) return null;
    const item = md.types.at(array.type)?.def;
    if (item?.kind !== "primitive" || item.primitive !== "u8") return null;
    return "0x6d6f646c" + Array.from(constant.value,b=>b.toString(16).padStart(2,"0")).join("") + "00".repeat(20);
  } catch (err) {
    if (err instanceof ScaleError) return null;
    throw err;
  }
}

/** Pinned genesis hash shared by every reviewed row of `specName` in src/scale/shape.ts, or null when none or mixed. */
export function reviewedGenesisOf(specName: string): string | null {
  let found: string | null = null;
  for (const row of REVIEWED) {
    if (row.specName !== specName) continue;
    if (found === null) found = row.genesisHash;
    else if (found !== row.genesisHash) return null;
  }
  return found;
}
