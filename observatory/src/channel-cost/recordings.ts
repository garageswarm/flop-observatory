// The blocks of a channel cost view, read from saved recordings (see src/channel-cost/index.ts). Offline: every
// answer comes from a recording that readAnsweredRecording judged, and every block's events are decoded through
// the reviewed decoder in src/scale/block.ts, in the runtime that executed the block.
import { compareHeights, heightFromText, isBoundedInteger } from "../height.js";
import { createHash } from "node:crypto";
import { readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { readRegularFile } from "../files.js";
import { own } from "../own.js";
import { type AnsweredCall, readAnsweredRecording } from "../recording-reader.js";
import { STATE_CLEANUP_VERSION, decodeBlockEvents, decodeConstantValue, decodeStorageValue, escrowAccountOf, hasExactExtrinsicLength, runtimeOfBlock } from "../scale/block.js";
import { UPGRADE_KEYS } from "../upgrade-watch.js";

/** The parent-state fee multiplier for the next block. */
export const NEXT_FEE_MULTIPLIER_KEY = "0x3f1467a096bcd71a5b6a0c8155e208103f2edf3bdf381debe331ab7446addfdc";
/** The storage key of System.Events: twox128("System") then twox128("Events") (test/channel-cost.test.ts derives it). */
export const SYSTEM_EVENTS_KEY = "0x26aa394eea5630e07c48ae0c9558cef780d41e5e16056765bc8461851072c9d7";

export interface CostEvent {
  index: number;
  pallet: string;
  event: string;
  phase: { variant: string; fields: unknown };
  fields: Record<string, unknown>;
}

interface Term { raw: string | null; reason: string | null; source: string | null }
export interface WalletTerms {
  parent: string;
  multiplier: Term;
  deposit: Term;
  decimals: number | null;
  unitSource: string | null;
}

export interface CostBlock {
  walletTerms?: WalletTerms;
  feeBody?: { extrinsics: string[]; source: string } | null;
  escrowAccount?: string | null;
  specVersion?: number;
  specName?: string;
  genesis?: string;
  metadataSource?: { run: string; seq: number; at: string };
  height: number;
  hash: string;
  run: string;
  seq: number;
  exactParent: boolean;
  events: CostEvent[];
}

function object(v: unknown): Record<string, unknown> {
  if (v === null || typeof v !== "object" || Array.isArray(v)) throw Error("expected a recorded object");
  return v as Record<string, unknown>;
}

function text(v: unknown): string {
  if (typeof v !== "string") throw Error("expected recorded text");
  return v;
}

function read(path: string) {
  return readRegularFile(path).toString("utf8");
}

function bytes(hex: unknown) {
  if (typeof hex !== "string" || !/^0x(?:[0-9a-f]{2})+$/.test(hex)) throw Error("expected recorded bytes");
  return Buffer.from(hex.slice(2), "hex");
}

const key = (method: string, params: unknown[]) => JSON.stringify([method, params]);

const RECORDING_BYTES_MAX = 16;
const RECORDING_SHAPES_MAX = 16;

/** Keep the first distinct metadata answers of this decode, by their full hex text. */
function bytesOnce() {
  const made = new Map<string, Buffer>();
  return (call: AnsweredCall): Buffer => {
    const result = call.result;
    if (typeof result !== "string") return bytes(result);
    const kept = made.get(result);
    if (kept !== undefined) return kept;
    const value = bytes(result);
    if (made.size < RECORDING_BYTES_MAX) made.set(result, value);
    return value;
  };
}

// The recording reader accepts only canonical JSON tape rows, including nested objects.
function sameAnswer(a: unknown, b: unknown) {
  return a === b || JSON.stringify(a) === JSON.stringify(b);
}

const evidenceRef = (call: AnsweredCall) => call.attemptName + "/tape.jsonl seq " + call.seq;

function term(value: unknown, source: string | null, reason: string | null): Term {
  if (reason === null && typeof value === "string" && /^(0|[1-9]\d{0,38})$/.test(value) && BigInt(value) < 1n << 128n)
    return { raw: value, source, reason: null };
  return { raw: null, source, reason: reason ?? "invalid decoded u128" };
}

function walletTerms(input: Omit<Parameters<typeof decodeBlockEvents>[0], "events">, parent: string, metadata: AnsweredCall | undefined,
    multiplier: AnsweredCall | undefined, properties: AnsweredCall | undefined): WalletTerms {
  const metaRef = metadata ? evidenceRef(metadata) : null;
  const prop = properties?.result;
  const props = prop && typeof prop === "object" && !Array.isArray(prop) ? object(prop) : undefined;
  const decimals = props?.tokenDecimals;
  const knownUnits = props?.tokenSymbol === "FLOP" && isBoundedInteger(decimals, 0, 255);
  let deposit = term(null, metaRef, "no exact-parent metadata");
  if (metadata) {
    const d = decodeConstantValue({ ...input, pallet: "Balances", constant: "ExistentialDeposit" });
    deposit = d.decoded ? term(d.value, metaRef, null) : term(null, metaRef, d.refused);
  }
  const ref = multiplier ? evidenceRef(multiplier) : null;
  let level = term(null, ref, "no exact-parent multiplier read");
  if (multiplier) {
    if (multiplier.result === null) level = term(null, ref, "null multiplier read");
    else if (!metadata) level = term(null, ref, "no exact-parent metadata");
    else if (typeof multiplier.result !== "string" || !/^0x[0-9a-f]{32}$/.test(multiplier.result))
      level = term(null, ref, "multiplier needs exactly 16 recorded bytes");
    else {
      const m = decodeStorageValue({ ...input, pallet: "TransactionPayment", entry: "NextFeeMultiplier",
        keys: [], key: bytes(NEXT_FEE_MULTIPLIER_KEY), answer: bytes(multiplier.result) });
      level = !m.decoded ? term(null, ref, m.refused) : term(m.value, ref, m.stored ? null : "no stored multiplier");
    }
  }
  return { parent, multiplier: level, deposit, decimals: knownUnits ? decimals : null,
    unitSource: knownUnits && properties ? evidenceRef(properties) : null };
}

/** Every block with a recorded System.Events answer in the recordings under dir, lowest height first. */
export function readBlocks(dir: string, withWallet = false, withFees = false): CostBlock[] {
  return decodeBundle(loadBundle(dir), withWallet || withFees, withFees);
}

function loadBundle(dir: string, prefix = "") {
  const index = new Map<string, AnsweredCall>();
  const vectors: AnsweredCall[] = [];
  const names = readdirSync(join(dir, "lists"))
    .sort()
    .filter((n) => n.endsWith(".json"))
    .map((n) => n.slice(0, -5));
  const runs = readdirSync(join(dir, "runs"));
  if (runs.some((n) => !names.includes(n))) throw Error("recording missing its original list");
  for (const name of names) {
    const files = Object.fromEntries(["SHA256SUMS", "tape.jsonl", "run.json"].map((f) => [f, read(join(dir, "runs", name, f))]));
    const result = readAnsweredRecording(files, read(join(dir, "lists", name + ".json")), "rpc wss://testnet.flop.network", prefix + name);
    if (!result.usable) throw Error(prefix + name + ": " + result.refused.join(", "));
    for (const c of result.calls) {
      const k = key(c.method, c.params);
      const prev = index.get(k);
      if (prev && !sameAnswer(prev.result, c.result)) throw Error("conflicting recorded answer " + k);
      index.set(k, c);
      if (c.method === "state_getStorage" && c.params[0] === SYSTEM_EVENTS_KEY) vectors.push(c);
    }
  }
  return { index, vectors };
}

// Only original, independently validated calls can enter a join. In particular, no
// metadata or wallet term from the second session enters the first session's decoder.
function compareBundles(left: ReturnType<typeof loadBundle>, right: ReturnType<typeof loadBundle>) {
  function conflict(what: string, a: AnsweredCall, b: AnsweredCall): never {
    throw Error(what + ": " + evidenceRef(a) + " and " + evidenceRef(b));
  }
  for (const [k, a] of left.index) {
    const b = right.index.get(k);
    if (!b) continue;
    if (a.params.length && !sameAnswer(a.result, b.result))
      conflict("conflicting recorded answer " + k, a, b);
    if (a.method === "system_properties") {
      const x = a.result, y = b.result;
      if (!x || typeof x !== "object" || !y || typeof y !== "object") continue;
      const first = object(x), second = object(y);
      if (Object.hasOwn(first, "tokenDecimals") && Object.hasOwn(second, "tokenDecimals") &&
          !sameAnswer(first.tokenDecimals, second.tokenDecimals))
        conflict("conflicting recorded tokenDecimals", a, b);
      if (Object.hasOwn(first, "tokenSymbol") && Object.hasOwn(second, "tokenSymbol") &&
          !sameAnswer(first.tokenSymbol, second.tokenSymbol))
        conflict("conflicting recorded tokenSymbol", a, b);
    }
  }
  // A header can be recorded directly or inside chain_getBlock. Compare across
  // the two spellings as well, including when a single tape supplied both.
  const headers = new Map<string, { value: unknown; source: AnsweredCall }>();
  const heights = new Map<number, { hash: string; source: AnsweredCall }>();
  function recordHeight(height: number, hash: string, source: AnsweredCall) {
    const prev = heights.get(height);
    if (prev && prev.hash !== hash) conflict("conflicting recorded hash at height " + height, prev.source, source);
    if (!prev) heights.set(height, { hash, source });
  }
  const vectors = new Map<string, AnsweredCall>();
  for (const bundle of [left, right]) {
    for (const c of bundle.vectors) {
      const hash = text(c.params[1]);
      const prev = vectors.get(hash);
      if (prev) conflict("duplicate block " + hash, prev, c);
      vectors.set(hash, c);
    }
    for (const c of bundle.index.values()) {
      if (c.method === "chain_getBlockHash" && typeof c.params[0] === "number") {
        if (!isBoundedInteger(c.params[0])) throw Error("invalid recorded height anchor at " + evidenceRef(c));
        recordHeight(c.params[0], text(c.result), c);
      }
      if (c.method !== "chain_getHeader" && c.method !== "chain_getBlock") continue;
      if (c.params.length !== 1) continue;
      const hash = text(c.params[0]);
      const header = object(c.method === "chain_getHeader" ? c.result : object(object(c.result).block).header);
      const prev = headers.get(hash);
      if (prev && !sameAnswer(prev.value, header)) conflict("conflicting header " + hash, prev.source, c);
      headers.set(hash, { value: header, source: c });
      const height = heightFromText(header.number);
      if (height === null) throw Error("invalid recorded header height at " + evidenceRef(c));
      recordHeight(height, hash, c);
      if (height > 0) recordHeight(height - 1, text(header.parentHash), c);
    }
  }
}

export function readJoinedWalletBlocks(first: string, second: string, withFees = false): CostBlock[] {
  const left = loadBundle(first, "input-1/runs/");
  const right = loadBundle(second, "input-2/runs/");
  compareBundles(left, right);
  return [...decodeBundle(left, true, withFees), ...decodeBundle(right, true, withFees)].sort((a, b) => compareHeights(a.height, b.height));
}

function feeBody(call: AnsweredCall | undefined, header: unknown) {
  if (!call || call.result === null) return null;
  const body = object(object(call.result).block);
  if (!sameAnswer(body.header, header) || !Array.isArray(body.extrinsics) ||
      !body.extrinsics.every((v): v is string => typeof v === "string" && /^0x(?:[0-9a-f]{2})+$/.test(v)))
    throw Error("invalid recorded fee body or header at " + evidenceRef(call));
  for (const xt of body.extrinsics) {
    if (!hasExactExtrinsicLength(bytes(xt)))
      throw Error("recorded extrinsic length prefix disagrees with body at " + evidenceRef(call));
  }
  return { extrinsics: body.extrinsics, source: evidenceRef(call) };
}

// A target needs no channel activity or event vector. The child marker identifies
// the executing runtime; fees use the storage read at its exact parent.
export function readFeeTarget(dir: string) {
  const { index } = loadBundle(dir, "target/runs/");
  const get = (method: string, ...params: unknown[]) => index.get(key(method, params));
  // A payment recording reads the parent's own marker beside the parent's metadata. That one names the parent, not a target.
  const markers = [...index.values()].filter(c => c.method === "state_getStorage" &&
    c.params.length === 2 && c.params[0] === UPGRADE_KEYS.lastRuntimeUpgrade &&
    get("state_getMetadata", c.params[1])?.attemptName !== c.attemptName);
  if (markers.length !== 1) throw Error("fee target needs one execution marker");
  const marker = markers[0]!, hash = text(marker.params[1]);
  const headerCall = get("chain_getHeader", hash);
  const header = object(headerCall?.result);
  const height = heightFromText(header.number, "header", 1), parent = text(header.parentHash);
  if (height === null || hash === parent ||
      get("chain_getBlockHash", height)?.result !== hash || get("chain_getBlockHash", height - 1)?.result !== parent)
    throw Error("fee target child or parent anchor mismatch");
  const genesis = text(get("chain_getBlockHash", 0)?.result);
  const lastRuntimeUpgrade = bytes(marker.result);
  const runtime = runtimeOfBlock(lastRuntimeUpgrade, genesis);
  const where = { genesis, hash, height, parent, headerSource: evidenceRef(headerCall!), markerSource: evidenceRef(marker) };
  if (!runtime.found) return { ...where, specVersion: null, terms: null, reason: runtime.refused };
  const { specName, specVersion, shapeFile } = runtime.reviewed;
  if (specName !== "flop-testnet") throw Error("fee target requires reviewed testnet genesis");
  const version = get("state_getRuntimeVersion", parent);
  if (version && (object(version.result).specVersion !== specVersion || object(version.result).specName !== specName))
    throw Error("fee target parent runtime disagrees with execution marker");
  const metadata = get("state_getMetadata", parent);
  if (!metadata) return { ...where, specVersion, terms: null, reason: "missing exact-parent metadata" };
  const input = { specName, specVersion, genesisHash: genesis, lastRuntimeUpgrade, metadata: bytes(metadata.result),
    shapeText: read(join(dirname(fileURLToPath(import.meta.url)), "../..", shapeFile)) };
  const terms = walletTerms(input, parent, metadata, get("state_getStorage", NEXT_FEE_MULTIPLIER_KEY, parent), get("system_properties"));
  return { ...where, specVersion, terms, reason: terms.multiplier.reason };
}

function decodeBundle({ index, vectors }: ReturnType<typeof loadBundle>, withWallet: boolean, withFees = false): CostBlock[] {
  const metadataBytes = bytesOnce();
  const shapeTexts = new Map<string, string>();
  const get = (m: string, ...p: unknown[]) => index.get(key(m, p))?.result;
  const genesisHash = text(get("chain_getBlockHash", 0));
  const metadataByVersion = new Map<string, AnsweredCall>();
  const metadataBySha = new Map<string, AnsweredCall>();
  const unversionedDigests: string[] = [];
  for (const call of index.values()) {
    if (call.method !== "state_getMetadata") continue;
    if (call.params.length !== 1) throw Error("state_getMetadata needs one block hash");
    const metaHash = text(call.params[0]);
    const digest = createHash("sha256").update(metadataBytes(call)).digest("hex");
    if (!metadataBySha.has(digest)) metadataBySha.set(digest, call);
    const at = get("state_getRuntimeVersion", metaHash);
    if (at === undefined) {
      unversionedDigests.push(digest);
      continue;
    }
    const v = object(at);
    const key = JSON.stringify([v.specName, v.specVersion]);
    if (metadataByVersion.has(key) && metadataByVersion.get(key)?.result !== call.result) throw Error("conflicting runtime metadata");
    if (!metadataByVersion.has(key)) metadataByVersion.set(key, call);
  }
  if (!vectors.length) throw Error("no recorded event vectors");
  const reviewedDigests = new Set<string>();
  const blocks = vectors
    .map((c) => {
      if (c.params.length !== 2) throw Error("System.Events read needs key and block hash");
      const hash = text(c.params[1]);
      const header = object(get("chain_getHeader", hash) ?? object(object(get("chain_getBlock", hash)).block).header);
      const height = heightFromText(header?.number);
      if (height === null) throw Error("invalid recorded header height");
      if (get("chain_getBlockHash", height) !== hash) throw Error("recorded block hash mismatch at " + height);
      const parentHash = text(header.parentHash);
      if (get("chain_getBlockHash", height - 1) !== parentHash) throw Error("recorded parent hash mismatch at " + height + (withWallet ? "; wallet path UNKNOWN" : ""));
      const lastRuntimeUpgrade = bytes(get("state_getStorage", UPGRADE_KEYS.lastRuntimeUpgrade, hash));
      const execution = runtimeOfBlock(lastRuntimeUpgrade, genesisHash);
      if (!execution.found) throw Error(execution.refused);
      const { specName, specVersion, shapeFile, metadataSha256 } = execution.reviewed;
      if (specName !== "flop-testnet") throw Error("channel-cost requires a testnet recording");
      const parentAt = get("state_getRuntimeVersion", parentHash);
      if (parentAt !== undefined) {
        const parentVersion = object(parentAt);
        if (parentVersion.specName !== specName || parentVersion.specVersion !== specVersion) {
          throw Error("recorded parent runtime version disagrees with LastRuntimeUpgrade at " + height);
        }
      }
      reviewedDigests.add(metadataSha256);
      const exact = index.get(key("state_getMetadata", [parentHash]));
      // From the state cleanup runtime on, only metadata read at the exact parent answers for this block.
      const metadata = exact ?? (specVersion >= STATE_CLEANUP_VERSION ? undefined
        : metadataByVersion.get(JSON.stringify([specName, specVersion])) ?? metadataBySha.get(metadataSha256));
      if (!metadata) throw Error("missing recorded runtime metadata");
      const shapeText = shapeTexts.get(shapeFile) ?? read(join(dirname(fileURLToPath(import.meta.url)), "../..", shapeFile));
      const input = {
        specName,
        specVersion,
        genesisHash,
        metadata: metadataBytes(metadata),
        shapeText,
        lastRuntimeUpgrade,
        events: bytes(c.result),
      };
      const decoded = decodeBlockEvents(input);
      if (!decoded.decoded) throw Error(decoded.refused);
      if (shapeTexts.size < RECORDING_SHAPES_MAX) shapeTexts.set(shapeFile, shapeText);
      return {
        ...(withFees ? { feeBody: feeBody(index.get(key("chain_getBlock", [hash])), header) } : {}),
        ...(withWallet ? { walletTerms: walletTerms(input, parentHash, exact,
          index.get(key("state_getStorage", [NEXT_FEE_MULTIPLIER_KEY, parentHash])),
          index.get(key("system_properties", []))) } : {}),
        metadataSource: {run: metadata.attemptName, seq: metadata.seq, at: text(metadata.params[0])},
        genesis: genesisHash, specName: input.specName, specVersion: input.specVersion, escrowAccount: escrowAccountOf(input),
        height,
        hash,
        run: c.attemptName,
        seq: c.seq,
        exactParent: exact !== undefined,
        events: decoded.events.map((e) => {
          const phase = object(e.phase);
          return {
            ...e,
            phase: { variant: text(phase.variant), fields: phase.fields },
            fields: e.fields && typeof e.fields === "object" && !Array.isArray(e.fields) ? e.fields : {},
          };
        }),
      };
    })
    .sort((a, b) => compareHeights(a.height, b.height));
  for (const digest of unversionedDigests) {
    if (!reviewedDigests.has(digest)) throw Error("conflicting runtime metadata");
  }
  return blocks;
}

// Strict finality reads its own window. The path above refuses a window whose recorded height
// anchors disagree; here the only ancestry is the parent links walked down from the reported
// finalized head, so a forked, repeated or gapped window is read and each block is matched alone.

export interface HeadObservation {
  finalizedHead: { height: number | "UNKNOWN"; hash: string | "UNKNOWN" };
  basis: "single_endpoint_rpc_reported";
  consensusFinality: "not checked";
}

export interface HeaderMatch {
  atOrUnderFinalizedHead: boolean | null;
  reason: string | null;
}

export interface StrictBlock extends HeaderMatch {
  height: number;
  hash: string;
  run: number;
  seq: number;
  specName: string;
  specVersion: number;
  events: Pick<CostEvent, "pallet" | "event" | "fields">[];
}

export interface FinalityWindow {
  observation: HeadObservation;
  blocks: StrictBlock[];
}

interface WalkHeader {
  height: number;
  parent: string;
}

/** The one sentence set every strict view carries. */
export function strictDisclosure(): string {
  return "Status is UNKNOWN in strict finality: one endpoint's report proves no outcome. " +
    "The header match says only whether recorded parent links from the reported finalized head reach the block. " +
    "Consensus finality is not checked. UNKNOWN is never 0.";
}

export function headLine(o: HeadObservation): string {
  return `reported finalized head: height ${o.finalizedHead.height}, hash ${o.finalizedHead.hash}; ` +
    `basis ${o.basis}; consensus finality ${o.consensusFinality}`;
}

function isBlockHash(value: unknown): value is string {
  return typeof value === "string" && /^0x[0-9a-f]{64}$/.test(value);
}

/** A recorded value's field, or undefined when the value is not an object. */
function fieldOf(value: unknown, name: string): unknown {
  return value && typeof value === "object" && !Array.isArray(value) ? own(value, name) : undefined;
}

/** A header's height, when its number is canonical. */
function canonicalHeight(header: unknown): number | null {
  const number = fieldOf(header, "number");
  return typeof number === "string" && /^0x(?:0|[1-9a-f][0-9a-f]*)$/.test(number) ? heightFromText(number) : null;
}

/** A recorded header as the walk reads it: a canonical number and a block hash as parentHash. */
function walkHeader(header: unknown): WalkHeader | null {
  const height = canonicalHeight(header), parent = fieldOf(header, "parentHash");
  return height === null || !isBlockHash(parent) ? null : { height, parent };
}

/**
 * Where a recorded block sits, from its recorded header or, when that one gives no height, from the
 * header inside the recorded block. A header that does not read for the walk is not a refusal here.
 */
function ownHeader(header: unknown, block: unknown): { height: number; parent: unknown } {
  for (const value of [header, fieldOf(fieldOf(block, "block"), "header")]) {
    const height = canonicalHeight(value);
    if (height !== null) return { height, parent: fieldOf(value, "parentHash") };
  }
  throw Error("invalid recorded header height");
}

/**
 * Height to hash from the reported head down: each parent link is one height lower, until a break
 * or `lowest`. No link gives height 0, so only a head at height 0 has an entry there.
 */
function headerChain(headHash: string, head: WalkHeader, headerOf: (hash: string) => unknown, lowest: number): Map<number, string> {
  const chain = new Map<number, string>([[head.height, headHash]]);
  let { height, parent } = head;
  while (height > lowest && height > 1) {
    chain.set(height - 1, parent);
    const next = walkHeader(headerOf(parent));
    if (next === null || next.height !== height - 1) break;
    ({ height, parent } = next);
  }
  return chain;
}

function noChain(height: number): HeaderMatch {
  return { atOrUnderFinalizedHead: null, reason: `no recorded header chain from the reported finalized head down to block ${height}` };
}

function offChain(height: number): HeaderMatch {
  return { atOrUnderFinalizedHead: false, reason: `recorded header chain from the reported finalized head does not pass through block ${height}` };
}

function headerMatch(height: number, hash: string, head: WalkHeader, chain: ReadonlyMap<number, string>): HeaderMatch {
  if (head.height < height) return offChain(height);
  const linked = chain.get(height);
  if (linked === undefined) return noChain(height);
  if (linked !== hash) return offChain(height);
  return { atOrUnderFinalizedHead: true, reason: null };
}

/**
 * Each run's place among the recording's request lists, in name order. Strict output names a run by
 * this number: a folder name is the caller's text and could word an outcome, a payee or an amount.
 */
function runPlaces(dir: string): ReadonlyMap<string, number> {
  const lists = readdirSync(join(dir, "lists")).sort().filter((n) => n.endsWith(".json"));
  return new Map(lists.map((n, i) => [n.slice(0, -5), i + 1]));
}

/** Each recorded block read, decoded in the runtime that executed it, lowest height first. */
function decodeObserved({ index, vectors }: ReturnType<typeof loadBundle>, places: ReturnType<typeof runPlaces>): Omit<StrictBlock, keyof HeaderMatch>[] {
  if (!vectors.length) throw Error("no recorded event vectors");
  const get = (m: string, ...p: unknown[]) => index.get(key(m, p))?.result;
  const metadataBytes = bytesOnce();
  const shapeTexts = new Map<string, string>();
  const genesisHash = text(get("chain_getBlockHash", 0));
  const recorded = [...index.values()].filter((c) => c.method === "state_getMetadata").map((call) => {
    if (call.params.length !== 1) throw Error("strict finality: a metadata read takes one block hash");
    const at = get("state_getRuntimeVersion", text(call.params[0]));
    const version = at === undefined ? null : JSON.stringify([object(at).specName, object(at).specVersion]);
    return { call, version, digest: createHash("sha256").update(metadataBytes(call)).digest("hex") };
  });
  for (const a of recorded) {
    if (a.version !== null && recorded.some((b) => b.version === a.version && b.call.result !== a.call.result))
      throw Error("conflicting runtime metadata");
  }
  const reviewedDigests = new Set<string>();
  const blocks: Omit<StrictBlock, keyof HeaderMatch>[] = [];
  for (const c of vectors) {
    if (c.params.length !== 2) throw Error("strict finality: an event read takes a key and a block hash");
    const hash = text(c.params[1]);
    if (!isBlockHash(hash)) throw Error("invalid recorded block hash");
    const own = ownHeader(get("chain_getHeader", hash), get("chain_getBlock", hash));
    const { height } = own;
    const lastRuntimeUpgrade = bytes(get("state_getStorage", UPGRADE_KEYS.lastRuntimeUpgrade, hash));
    const execution = runtimeOfBlock(lastRuntimeUpgrade, genesisHash);
    if (!execution.found) throw Error(execution.refused);
    const { specName, specVersion, shapeFile, metadataSha256 } = execution.reviewed;
    if (specName !== "flop-testnet") throw Error("strict finality requires a testnet recording");
    const parent = typeof own.parent === "string" ? own.parent : null;
    const parentAt = parent === null ? undefined : get("state_getRuntimeVersion", parent);
    if (parentAt !== undefined && (object(parentAt).specName !== specName || object(parentAt).specVersion !== specVersion))
      throw Error("recorded parent runtime version disagrees with LastRuntimeUpgrade at " + height);
    reviewedDigests.add(metadataSha256);
    const metadata = (parent === null ? undefined : index.get(key("state_getMetadata", [parent])))
      ?? (specVersion >= STATE_CLEANUP_VERSION ? undefined
        : recorded.find((m) => m.version === JSON.stringify([specName, specVersion]))?.call
          ?? recorded.find((m) => m.digest === metadataSha256)?.call);
    if (!metadata) throw Error("missing recorded runtime metadata");
    const shapeText = shapeTexts.get(shapeFile) ?? read(join(dirname(fileURLToPath(import.meta.url)), "../..", shapeFile));
    const decoded = decodeBlockEvents({
      specName, specVersion, genesisHash, lastRuntimeUpgrade,
      metadata: metadataBytes(metadata),
      shapeText,
      events: bytes(c.result),
    });
    if (!decoded.decoded) throw Error(decoded.refused);
    if (shapeTexts.size < RECORDING_SHAPES_MAX) shapeTexts.set(shapeFile, shapeText);
    blocks.push({
      height, hash, run: places.get(c.attemptName)!, seq: c.seq, specName, specVersion,
      events: decoded.events.map((e) => ({
        pallet: e.pallet,
        event: e.event,
        fields: e.fields && typeof e.fields === "object" && !Array.isArray(e.fields) ? e.fields as Record<string, unknown> : {},
      })),
    });
  }
  if (recorded.some((m) => m.version === null && !reviewedDigests.has(m.digest))) throw Error("conflicting runtime metadata");
  return blocks.sort((a, b) => compareHeights(a.height, b.height) || a.hash.localeCompare(b.hash));
}

/** The recorded blocks of a folder, each matched against the header chain from the reported finalized head. */
export function readFinalityWindow(dir: string): FinalityWindow {
  const bundle = loadBundle(dir);
  const get = (m: string, ...p: unknown[]) => bundle.index.get(key(m, p))?.result;
  const blocks = decodeObserved(bundle, runPlaces(dir));
  const reported = get("chain_getFinalizedHead");
  const hash = isBlockHash(reported) ? reported : null;
  const head = hash === null ? null : walkHeader(get("chain_getHeader", hash));
  const observation: HeadObservation = {
    finalizedHead: { height: head?.height ?? "UNKNOWN", hash: hash ?? "UNKNOWN" },
    basis: "single_endpoint_rpc_reported",
    consensusFinality: "not checked",
  };
  if (hash === null || head === null) return { observation, blocks: blocks.map((b) => ({ ...b, ...noChain(b.height) })) };
  const chain = headerChain(hash, head, (h) => get("chain_getHeader", h), Math.min(...blocks.map((b) => b.height)));
  return { observation, blocks: blocks.map((b) => ({ ...b, ...headerMatch(b.height, b.hash, head, chain) })) };
}
