// Phase 1 read-only testnet recorder for escrow stuck in expired compute channels.
// Follows STUCK-ESCROW-RECORDER-PLAN-1-r2: each dependent stage runs in its own runRecord call
// with a fresh transport, uses single-page state_getKeysPaged([prefix, count, null, F]) with
// count <= 1000 (RULES.md:977-985 unchanged), and seals the nested bundle with sumsOf.
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { SYSTEM_EVENTS_KEY } from "./channel-cost/recordings.js";
import { feedText } from "./feed.js";
import { readRegularFile } from "./files.js";
import { TESTNET_RPC_URL } from "./network-profile.js";
export { TESTNET_RPC_URL };
import { own } from "./own.js";
import { readyOutFolder, runRecord } from "./record-run.js";
import { readAnsweredRecording, requestListText, type AnsweredCall, type RequestCall } from "./recording-reader.js";
import { offRpcList } from "./rpc-address.js";
import { EXIT, readFlags } from "./run-command.js";
import { escrowAccountOf, runtimeOfBlock, storageKeyOf, storagePrefixOf } from "./scale/block.js";
import {
  STUCK_ESCROW_BUNDLE_SCHEMA,
  collectBundleFiles,
  readBatchAnswer,
} from "./stuck-escrow.js";
import { sumsOf } from "./sums.js";
import type { Transport } from "./transport.js";
import { UPGRADE_KEYS } from "./upgrade-watch.js";

const PKG_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));

export const STUCK_ESCROW_EVENTS_CHOICES: readonly string[] = Object.freeze(["yes", "no"]);
export const DEFAULT_KEYS_COUNT = 1000;
export const DEFAULT_CHUNK_SIZE = 32;

const HASH32 = /^0x[0-9a-f]{64}$/;
const HEX_BYTES = /^0x(?:[0-9a-f]{2})*$/;
const HEADER_NUM = /^0x[0-9a-f]{1,8}$/i;

function hexBytes(value: string): Uint8Array {
  if (!HEX_BYTES.test(value)) throw new Error("expected even lowercase 0x hex bytes");
  return Uint8Array.from(Buffer.from(value.slice(2), "hex"));
}

function toHex(bytes: Uint8Array): string {
  return "0x" + Buffer.from(bytes).toString("hex");
}

function parseBoundedInt(raw: string, min: number, max: number): number | null {
  if (!/^[1-9][0-9]*$/.test(raw)) return null;
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < min || n > max) return null;
  return n;
}

export interface RecordStuckEscrowArgs {
  out: string;
  rpc: string;
  count: number;
  chunkSize: number;
  events: boolean;
  sourceSha: string | null;
}

/** Parses CLI flags for record-stuck-escrow. */
export function parseRecordStuckEscrowArgs(argv: readonly string[]): RecordStuckEscrowArgs | string {
  const got = readFlags(argv, ["--out", "--rpc", "--count", "--chunk-size", "--events", "--source-sha"], "record-stuck-escrow");
  if (typeof got === "string") return got;
  const out = got.get("--out");
  if (out === undefined) return "missing --out";
  const rpc = got.get("--rpc") ?? TESTNET_RPC_URL;
  const off = offRpcList(rpc);
  if (off !== null || rpc !== TESTNET_RPC_URL) {
    return `--rpc ${JSON.stringify(rpc)} is not the testnet rpc address record-stuck-escrow calls (${TESTNET_RPC_URL})`;
  }
  let count = DEFAULT_KEYS_COUNT;
  const rawCount = got.get("--count");
  if (rawCount !== undefined) {
    const parsed = parseBoundedInt(rawCount, 1, 1000);
    if (parsed === null) return "--count must be an integer between 1 and 1000";
    count = parsed;
  }
  let chunkSize = DEFAULT_CHUNK_SIZE;
  const rawChunk = got.get("--chunk-size");
  if (rawChunk !== undefined) {
    const parsed = parseBoundedInt(rawChunk, 1, 64);
    if (parsed === null) return "--chunk-size must be an integer between 1 and 64";
    chunkSize = parsed;
  }
  const rawEvents = got.get("--events");
  if (rawEvents !== undefined && !STUCK_ESCROW_EVENTS_CHOICES.includes(rawEvents)) {
    return "--events must be yes or no";
  }
  return {
    out,
    rpc,
    count,
    chunkSize,
    events: rawEvents === "yes",
    sourceSha: got.get("--source-sha") ?? null,
  };
}

export interface RecordStuckEscrowOptions extends RecordStuckEscrowArgs {
  clock: () => string;
}

export interface RecordStuckEscrowSummary {
  out: string;
  network: "testnet";
  rpc: string;
  genesis: string;
  finalizedHeight: number;
  finalizedHash: string;
  parentHash: string;
  countLimit: number;
  keysReturned: number;
  complete: boolean;
  runs: readonly string[];
}

export interface RecordStuckEscrowResult {
  code: number;
  reason: string;
  summary: RecordStuckEscrowSummary | null;
}

const isRecord = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);

/** Runs the sequential read-only sub-runs and seals a nested bundle folder via sumsOf. */
export async function runRecordStuckEscrow(
  makeTransport: (rpcUrl: string) => Transport,
  opts: RecordStuckEscrowOptions,
): Promise<RecordStuckEscrowResult> {
  if (!Number.isSafeInteger(opts.count) || opts.count < 1 || opts.count > 1000) {
    return { code: EXIT.usage, reason: "--count must be an integer between 1 and 1000", summary: null };
  }
  if (!Number.isSafeInteger(opts.chunkSize) || opts.chunkSize < 1 || opts.chunkSize > 64) {
    return { code: EXIT.usage, reason: "--chunk-size must be an integer between 1 and 64", summary: null };
  }
  const off = offRpcList(opts.rpc);
  if (off !== null || opts.rpc !== TESTNET_RPC_URL) {
    return {
      code: EXIT.usage,
      reason: `--rpc ${JSON.stringify(opts.rpc)} is not the testnet rpc address record-stuck-escrow calls (${TESTNET_RPC_URL})`,
      summary: null,
    };
  }
  const unusable = readyOutFolder(opts.out);
  if (unusable !== null) {
    return { code: EXIT.usage, reason: unusable, summary: null };
  }

  const listsDir = join(opts.out, "lists");
  const runsDir = join(opts.out, "runs");
  const readUtf8 = (p: string) => readRegularFile(p).toString("utf8");
  const cleanup = () => {
    rmSync(listsDir, { recursive: true, force: true });
    rmSync(runsDir, { recursive: true, force: true });
    rmSync(join(opts.out, "bundle.json"), { force: true });
    rmSync(join(opts.out, "SHA256SUMS"), { force: true });
  };

  try {
    mkdirSync(listsDir);
    mkdirSync(runsDir);

    const recordStage = async (
      name: string,
      calls: RequestCall[],
    ): Promise<{ ok: true; calls: AnsweredCall[] } | { ok: false; code: number; reason: string }> => {
      const listPath = join(listsDir, `${name}.json`);
      const runOut = join(runsDir, name);
      const listText = requestListText(calls);
      writeFileSync(listPath, listText);
      const runRes = await runRecord(makeTransport(opts.rpc), {
        requests: listPath,
        out: runOut,
        sourceSha: opts.sourceSha,
        clock: opts.clock,
      });
      if (runRes.code !== EXIT.ok) {
        return { ok: false, code: runRes.code, reason: `${name}: ${runRes.reason}` };
      }
      const files = {
        SHA256SUMS: readUtf8(join(runOut, "SHA256SUMS")),
        "run.json": readUtf8(join(runOut, "run.json")),
        "tape.jsonl": readUtf8(join(runOut, "tape.jsonl")),
      };
      const judged = readAnsweredRecording(files, listText, `rpc ${opts.rpc}`, name);
      if (!judged.usable) {
        return { ok: false, code: EXIT.crashed, reason: `${name}: ${judged.refused.join(", ")}` };
      }
      return { ok: true, calls: judged.calls };
    };

    const fail = (code: number, reason: string): RecordStuckEscrowResult => {
      cleanup();
      return { code, reason, summary: null };
    };

    // 1. anchor: genesis + finalized head hash.
    const anchorRes = await recordStage("anchor", [
      { method: "chain_getBlockHash", params: [0], why: "Read the genesis hash, so the recording names its chain." },
      { method: "chain_getFinalizedHead", params: [], why: "Hold the finalized head reported by this node." },
    ]);
    if (!anchorRes.ok) return fail(anchorRes.code, anchorRes.reason);
    const genesis = anchorRes.calls.find((c) => c.method === "chain_getBlockHash" && c.params.at(0) === 0)?.result;
    const finalizedHash = anchorRes.calls.find((c) => c.method === "chain_getFinalizedHead")?.result;
    if (typeof genesis !== "string" || !HASH32.test(genesis) || typeof finalizedHash !== "string" || !HASH32.test(finalizedHash)) {
      return fail(EXIT.crashed, "anchor did not return valid genesis and finalized head hashes");
    }

    // 2. head-header: finalized height and parent hash.
    const headerRes = await recordStage("head-header", [
      { method: "chain_getHeader", params: [finalizedHash], why: "Read finalized header height and parent hash." },
    ]);
    if (!headerRes.ok) return fail(headerRes.code, headerRes.reason);
    const hdr = headerRes.calls.at(0)?.result;
    if (!isRecord(hdr)) return fail(EXIT.crashed, "head-header did not return a header object");
    const hdrNum = own(hdr, "number");
    const parentHash = own(hdr, "parentHash");
    if (typeof hdrNum !== "string" || !HEADER_NUM.test(hdrNum) || typeof parentHash !== "string" || !HASH32.test(parentHash)) {
      return fail(EXIT.crashed, "head-header returned invalid block number or parentHash");
    }
    const finalizedHeight = Number(hdrNum);
    if (!Number.isSafeInteger(finalizedHeight) || finalizedHeight < 1) {
      return fail(EXIT.crashed, `invalid finalized height: ${finalizedHeight}`);
    }

    // 3. head: height hash verification, System.LastRuntimeUpgrade, runtime version at F.
    const headRes = await recordStage("head", [
      { method: "chain_getBlockHash", params: [finalizedHeight], why: `Confirm block hash at height ${finalizedHeight}.` },
      { method: "state_getStorage", params: [UPGRADE_KEYS.lastRuntimeUpgrade, finalizedHash], why: "Read System.LastRuntimeUpgrade at finalized head." },
      { method: "state_getRuntimeVersion", params: [finalizedHash], why: "Identify runtime version at finalized head." },
    ]);
    if (!headRes.ok) return fail(headRes.code, headRes.reason);
    const heightHash = headRes.calls.find((c) => c.method === "chain_getBlockHash" && c.params.at(0) === finalizedHeight)?.result;
    if (heightHash !== finalizedHash) {
      return fail(EXIT.crashed, "head block hash for finalized height disagrees with finalized head");
    }
    const lruResult = headRes.calls.find((c) => c.method === "state_getStorage" && c.params.at(0) === UPGRADE_KEYS.lastRuntimeUpgrade)?.result;
    if (typeof lruResult !== "string" || !HEX_BYTES.test(lruResult) || lruResult === "0x") {
      return fail(EXIT.crashed, "head stage missing valid System.LastRuntimeUpgrade bytes");
    }
    const lruBytes = hexBytes(lruResult);
    const execRuntime = runtimeOfBlock(lruBytes, genesis);
    if (!execRuntime.found) return fail(EXIT.crashed, execRuntime.refused);
    if (execRuntime.reviewed.specName !== "flop-testnet" || execRuntime.reviewed.genesisHash !== genesis) {
      return fail(EXIT.crashed, "recorded finalized block runtime is not reviewed for flop-testnet");
    }

    // 4. parent-metadata: metadata and runtime version at parentHash P = header(F).parentHash.
    const metaRes = await recordStage("parent-metadata", [
      { method: "state_getMetadata", params: [parentHash], why: "Read metadata at parent hash for pinned decoding of finalized head." },
      { method: "state_getRuntimeVersion", params: [parentHash], why: "Identify runtime version at parent hash." },
    ]);
    if (!metaRes.ok) return fail(metaRes.code, metaRes.reason);
    const metaResult = metaRes.calls.find((c) => c.method === "state_getMetadata" && c.params.at(0) === parentHash)?.result;
    if (typeof metaResult !== "string" || !HEX_BYTES.test(metaResult) || metaResult === "0x") {
      return fail(EXIT.crashed, "parent-metadata stage did not return valid metadata bytes");
    }
    const shapeText = readUtf8(join(PKG_ROOT, execRuntime.reviewed.shapeFile));
    const pinInput = {
      specName: execRuntime.reviewed.specName,
      specVersion: execRuntime.reviewed.specVersion,
      genesisHash: genesis,
      metadata: hexBytes(metaResult),
      lastRuntimeUpgrade: lruBytes,
      shapeText,
    };

    const prefixRes = storagePrefixOf({ ...pinInput, pallet: "ComputeChannel", entry: "Channels" });
    if (!prefixRes.derived) return fail(EXIT.crashed, prefixRes.refused);
    const prefixHex = toHex(prefixRes.prefix);
    const escrowAccount = escrowAccountOf(pinInput);
    if (escrowAccount === null) return fail(EXIT.crashed, "ComputeChannel.PalletId unavailable in pinned metadata");
    const acctKeyRes = storageKeyOf({
      ...pinInput,
      pallet: "System",
      entry: "Account",
      keys: [hexBytes(escrowAccount)],
    });
    if (!acctKeyRes.derived) return fail(EXIT.crashed, acctKeyRes.refused);
    const acctKeyHex = toHex(acctKeyRes.key);

    // 5. keys: single-page listing [prefix, count, null, F] (RULES.md:977-985 unchanged).
    const keysRes = await recordStage("keys", [
      {
        method: "state_getKeysPaged",
        params: [prefixHex, opts.count, null, finalizedHash],
        why: `List up to ${opts.count} ComputeChannel.Channels Blake2_128Concat keys at finalized head.`,
      },
    ]);
    if (!keysRes.ok) return fail(keysRes.code, keysRes.reason);
    const rawKeys = keysRes.calls.at(0)?.result;
    if (!Array.isArray(rawKeys)) return fail(EXIT.crashed, "keys stage result is not a list");
    if (rawKeys.length > opts.count) {
      return fail(EXIT.crashed, `keys stage returned ${rawKeys.length} keys, exceeding count ${opts.count}`);
    }
    const keys: string[] = [];
    const seen = new Set<string>();
    for (const k of rawKeys) {
      if (typeof k !== "string" || !HEX_BYTES.test(k) || hexBytes(k).length !== 80 || !k.startsWith(prefixHex)) {
        return fail(EXIT.crashed, `keys stage returned invalid ComputeChannel.Channels key: ${String(k)}`);
      }
      if (seen.has(k)) return fail(EXIT.crashed, `keys stage returned duplicate key: ${k}`);
      seen.add(k);
      keys.push(k);
    }

    const complete = keys.length < opts.count;
    const runs: string[] = ["anchor", "head-header", "head", "parent-metadata", "keys"];

    // 6. channels (only if listing is complete / < count; multi-stage channels-000.. if > 64 calls).
    if (complete && keys.length > 0) {
      const batchCalls: RequestCall[] = [];
      for (let i = 0; i < keys.length; i += opts.chunkSize) {
        const chunk = keys.slice(i, i + opts.chunkSize);
        batchCalls.push({
          method: "state_queryStorageAt",
          params: [chunk, finalizedHash],
          why: `Batch read ${chunk.length} ComputeChannel.Channels records at finalized head.`,
        });
      }
      const needMultiStage = batchCalls.length > 64;
      for (let i = 0; i < batchCalls.length; i += 64) {
        const subCalls = batchCalls.slice(i, i + 64);
        const stageName = needMultiStage ? `channels-${String(Math.floor(i / 64)).padStart(3, "0")}` : "channels";
        const chRes = await recordStage(stageName, subCalls);
        if (!chRes.ok) return fail(chRes.code, chRes.reason);
        for (const call of chRes.calls) {
          const asked = call.params.at(0) as string[];
          const batch = readBatchAnswer(call.result, asked, finalizedHash);
          if (!batch.read) return fail(EXIT.crashed, batch.refused);
        }
        runs.push(stageName);
      }
    }

    // 7. escrow-account: System.Account(ComputeChannel.PalletId) at F.
    const acctRes = await recordStage("escrow-account", [
      { method: "state_getStorage", params: [acctKeyHex, finalizedHash], why: "Read System.Account balance for ComputeChannel escrow account." },
    ]);
    if (!acctRes.ok) return fail(acctRes.code, acctRes.reason);
    const acctRaw = acctRes.calls.at(0)?.result;
    if (acctRaw !== null && (typeof acctRaw !== "string" || !HEX_BYTES.test(acctRaw))) {
      return fail(EXIT.crashed, "escrow-account returned invalid storage bytes");
    }
    runs.push("escrow-account");

    // 8. Optional block-events at F.
    if (opts.events) {
      const evRes = await recordStage("block-events", [
        { method: "state_getStorage", params: [SYSTEM_EVENTS_KEY, finalizedHash], why: "Read System.Events at finalized head for optional event correlation." },
      ]);
      if (!evRes.ok) return fail(evRes.code, evRes.reason);
      runs.push("block-events");
    }

    // Write manifest + seal nested bundle with sumsOf (never sumsText, which throws on subdirectories).
    writeFileSync(
      join(opts.out, "bundle.json"),
      feedText({
        complete,
        count_limit: opts.count,
        finalized_hash: finalizedHash,
        finalized_height: finalizedHeight,
        genesis,
        keys_returned: keys.length,
        network: "testnet",
        parent_hash: parentHash,
        rpc: opts.rpc,
        runs,
        schema: STUCK_ESCROW_BUNDLE_SCHEMA,
        source_sha: opts.sourceSha,
      }),
    );
    writeFileSync(join(opts.out, "SHA256SUMS"), sumsOf(collectBundleFiles(opts.out)));

    return {
      code: EXIT.ok,
      reason: complete ? "recorded stuck-escrow bundle" : "recorded truncated stuck-escrow bundle (listing hit count limit)",
      summary: {
        out: opts.out,
        network: "testnet",
        rpc: opts.rpc,
        genesis,
        finalizedHeight,
        finalizedHash,
        parentHash,
        countLimit: opts.count,
        keysReturned: keys.length,
        complete,
        runs,
      },
    };
  } catch (err) {
    cleanup();
    return {
      code: EXIT.crashed,
      reason: err instanceof Error ? err.message : String(err),
      summary: null,
    };
  }
}
