// The blocks of a channel cost view, read from saved recordings (see src/channel-cost/index.ts). Offline: every
// answer comes from a recording that readAnsweredRecording judged, and every block's events are decoded through
// the reviewed decoder in src/scale/block.ts, in the runtime that executed the block.
import { createHash } from "node:crypto";
import { readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { readRegularFile } from "../files.js";
import { type AnsweredCall, readAnsweredRecording } from "../recording-reader.js";
import { decodeBlockEvents, decodeConstantValue, decodeStorageValue, escrowAccountOf, runtimeOfBlock } from "../scale/block.js";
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

const evidenceRef = (call: AnsweredCall) => call.attemptName + "/tape.jsonl seq " + call.seq;

function term(value: unknown, source: string | null, reason: string | null): Term {
  if (reason === null && typeof value === "string" && /^(0|[1-9]\d{0,38})$/.test(value) && BigInt(value) < 1n << 128n)
    return { raw: value, source, reason: null };
  return { raw: null, source, reason: reason ?? "invalid decoded u128" };
}

function walletTerms(input: Parameters<typeof decodeBlockEvents>[0], parent: string, metadata: AnsweredCall | undefined,
    multiplier: AnsweredCall | undefined, properties: AnsweredCall | undefined): WalletTerms {
  const metaRef = metadata ? evidenceRef(metadata) : null;
  const prop = properties?.result;
  const props = prop && typeof prop === "object" && !Array.isArray(prop) ? object(prop) : undefined;
  const decimals = props?.tokenDecimals;
  const knownUnits = props?.tokenSymbol === "FLOP" && typeof decimals === "number" &&
    Number.isSafeInteger(decimals) && decimals >= 0 && decimals <= 255;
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
export function readBlocks(dir: string, withWallet = false): CostBlock[] {
  const index = new Map<string, AnsweredCall>();
  const vectors: AnsweredCall[] = [];
  const shapeCache = new Map<string, string>();
  const names = readdirSync(join(dir, "lists"))
    .sort()
    .filter((n) => n.endsWith(".json"))
    .map((n) => n.slice(0, -5));
  const runs = readdirSync(join(dir, "runs"));
  if (runs.some((n) => !names.includes(n))) throw Error("recording missing its original list");
  for (const name of names) {
    const files = Object.fromEntries(["SHA256SUMS", "tape.jsonl", "run.json"].map((f) => [f, read(join(dir, "runs", name, f))]));
    const result = readAnsweredRecording(files, read(join(dir, "lists", name + ".json")), "rpc wss://testnet.flop.network", name);
    if (!result.usable) throw Error(name + ": " + result.refused.join(", "));
    for (const c of result.calls) {
      const k = key(c.method, c.params);
      const prev = index.get(k);
      if (prev && JSON.stringify(prev.result) !== JSON.stringify(c.result)) throw Error("conflicting recorded answer " + k);
      index.set(k, c);
      if (c.method === "state_getStorage" && c.params[0] === SYSTEM_EVENTS_KEY) vectors.push(c);
    }
  }
  const get = (m: string, ...p: unknown[]) => index.get(key(m, p))?.result;
  const genesisHash = text(get("chain_getBlockHash", 0));
  const metadataByVersion = new Map<string, AnsweredCall>();
  const metadataBySha = new Map<string, AnsweredCall>();
  const unversionedDigests: string[] = [];
  for (const call of index.values()) {
    if (call.method !== "state_getMetadata") continue;
    if (call.params.length !== 1) throw Error("state_getMetadata needs one block hash");
    const metaHash = text(call.params[0]);
    const digest = createHash("sha256").update(bytes(call.result)).digest("hex");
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
      const height = Number(header?.number);
      if (!Number.isSafeInteger(height)) throw Error("invalid recorded header height");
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
      const metadata = exact ?? metadataByVersion.get(JSON.stringify([specName, specVersion])) ?? metadataBySha.get(metadataSha256);
      if (!metadata) throw Error("missing recorded runtime metadata");
      if (!shapeCache.has(shapeFile)) shapeCache.set(shapeFile, read(join(dirname(fileURLToPath(import.meta.url)), "../..", shapeFile)));
      const input = {
        specName,
        specVersion,
        genesisHash,
        metadata: bytes(metadata.result),
        shapeText: shapeCache.get(shapeFile)!,
        lastRuntimeUpgrade,
        events: bytes(c.result),
      };
      const decoded = decodeBlockEvents(input);
      if (!decoded.decoded) throw Error(decoded.refused);
      return {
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
    .sort((a, b) => a.height - b.height);
  for (const digest of unversionedDigests) {
    if (!reviewedDigests.has(digest)) throw Error("conflicting runtime metadata");
  }
  return blocks;
}
