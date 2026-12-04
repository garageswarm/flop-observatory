// One-command testnet payment recorder (offline-testable via injected transport factory).
// Builds anchor, block, parent-metadata, and optional channel runs through runRecord and its
// read-only guard, deriving every hash and storage key from earlier recorded answers.
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { NEXT_FEE_MULTIPLIER_KEY, SYSTEM_EVENTS_KEY } from "./channel-cost/recordings.js";
import { readRegularFile } from "./files.js";
import { readyOutFolder, runRecord } from "./record-run.js";
import { readAnsweredRecording, requestListText, type AnsweredCall, type RequestCall } from "./recording-reader.js";
import { offRpcList } from "./rpc-address.js";
import { EXIT, readFlags } from "./run-command.js";
import { runtimeOfBlock, storageKeyOf } from "./scale/block.js";
import type { Transport } from "./transport.js";
import { UPGRADE_KEYS } from "./upgrade-watch.js";

const PKG_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
export const TESTNET_RPC_URL = "wss://testnet.flop.network";

const HASH32 = /^0x[0-9a-f]{64}$/;
const HEX_BYTES = /^0x(?:[0-9a-f]{2})+$/;
const HEADER_NUM = /^0x[0-9a-f]{1,8}$/i;
const U32_MAX = 0xffffffff;

function hex(value: unknown): Uint8Array {
  if (typeof value !== "string" || !HEX_BYTES.test(value)) throw Error("invalid recorded bytes");
  return Uint8Array.from(Buffer.from(value.slice(2), "hex"));
}

function record(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw Error("expected a recorded object");
  return value as Record<string, unknown>;
}

function toHexBytes(bytes: Uint8Array): string {
  return "0x" + Buffer.from(bytes).toString("hex");
}

function validHeight(raw: string): number | null {
  if (!/^[1-9][0-9]*$/.test(raw)) return null;
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < 1 || n > U32_MAX) return null;
  return n;
}

export interface RecordPaymentArgs {
  height: number;
  out: string;
  channel: string | null;
  rpc: string;
  sourceSha: string | null;
}

export function parseRecordPaymentArgs(argv: readonly string[]): RecordPaymentArgs | string {
  const got = readFlags(argv, ["--height", "--out", "--channel", "--rpc", "--source-sha"], "record-payment");
  if (typeof got === "string") return got;
  const rawHeight = got.get("--height");
  if (rawHeight === undefined) return "missing --height";
  const height = validHeight(rawHeight);
  if (height === null) return "--height must be an integer between 1 and 4294967295";
  const out = got.get("--out");
  if (out === undefined) return "missing --out";
  const channel = got.get("--channel") ?? null;
  if (channel !== null && !HASH32.test(channel)) return "expected a 32-byte channel ID (0x plus 64 lower case hex digits)";
  const rpc = got.get("--rpc") ?? TESTNET_RPC_URL;
  const off = offRpcList(rpc);
  if (off !== null || rpc !== TESTNET_RPC_URL) {
    return `--rpc ${JSON.stringify(rpc)} is not the testnet rpc address record-payment calls (${TESTNET_RPC_URL})`;
  }
  return {
    height,
    out,
    channel,
    rpc,
    sourceSha: got.get("--source-sha") ?? null,
  };
}

export interface PaymentPlanner {
  anchor(height: number): RequestCall[];
  finalizedHeadHeader(finalizedHead: string): RequestCall[];
  block(blockHash: string): RequestCall[];
  parentMetadata(parentHash: string): RequestCall[];
  channel(storageKeyHex: string, parentHash: string, blockHash: string, channelId: string): RequestCall[];
}

export const defaultPlanner: PaymentPlanner = {
  anchor(height: number): RequestCall[] {
    return [
      { method: "chain_getBlockHash", params: [0], why: "Read the genesis hash, so the recording names its chain." },
      { method: "chain_getFinalizedHead", params: [], why: "Hold the head reported by this node." },
      { method: "chain_getBlockHash", params: [height], why: `Read the hash this node gives for height ${height}.` },
      { method: "chain_getBlockHash", params: [height - 1], why: `Read the hash this node gives for parent height ${height - 1}.` },
    ];
  },
  finalizedHeadHeader(finalizedHead: string): RequestCall[] {
    return [
      {
        method: "chain_getHeader",
        params: [finalizedHead],
        why: "Read the header of the finalized head reported by the anchor run.",
      },
    ];
  },
  block(blockHash: string): RequestCall[] {
    return [
      { method: "chain_getHeader", params: [blockHash], why: "Read the header for its number and parent." },
      { method: "chain_getBlock", params: [blockHash], why: "Read all extrinsics in order." },
      { method: "state_getStorage", params: [SYSTEM_EVENTS_KEY, blockHash], why: "Read the full event vector including phase and fees." },
      { method: "state_getStorage", params: [UPGRADE_KEYS.lastRuntimeUpgrade, blockHash], why: "Read LastRuntimeUpgrade." },
      { method: "state_getRuntimeVersion", params: [blockHash], why: "Identify the runtime at this state." },
    ];
  },
  parentMetadata(parentHash: string): RequestCall[] {
    return [
      { method: "state_getMetadata", params: [parentHash], why: "Read metadata at this exact parent state." },
      { method: "state_getRuntimeVersion", params: [parentHash], why: "Identify the runtime at this exact parent state." },
      { method: "state_getStorage", params: [NEXT_FEE_MULTIPLIER_KEY, parentHash], why: "Read TransactionPayment.NextFeeMultiplier at the parent that prices this block." },
    ];
  },
  channel(storageKeyHex: string, parentHash: string, blockHash: string, channelId: string): RequestCall[] {
    return [
      {
        method: "state_getStorage",
        params: [storageKeyHex, parentHash],
        why: `Read ComputeChannel.Channels at parent hash for channel ${channelId}.`,
      },
      {
        method: "state_getStorage",
        params: [storageKeyHex, blockHash],
        why: `Read ComputeChannel.Channels at block hash for channel ${channelId}.`,
      },
    ];
  },
};

export interface RecordPaymentOptions extends RecordPaymentArgs {
  clock: () => string;
  planner?: PaymentPlanner;
}

export interface RecordPaymentSummary {
  out: string;
  height: number;
  blockHash: string;
  parentHash: string;
  genesis: string;
  rpc: string;
  channel: string | null;
  runs: readonly string[];
}

function extractAnchorHashes(
  anchorCalls: readonly AnsweredCall[],
  height: number,
): { genesis: string; blockHash: string; prevHash: string; finalizedHead: string } | null {
  const genesis = anchorCalls.find((c) => c.method === "chain_getBlockHash" && c.params[0] === 0)?.result;
  const blockHash = anchorCalls.find((c) => c.method === "chain_getBlockHash" && c.params[0] === height)?.result;
  const prevHash = anchorCalls.find((c) => c.method === "chain_getBlockHash" && c.params[0] === height - 1)?.result;
  const finalizedHead = anchorCalls.find((c) => c.method === "chain_getFinalizedHead")?.result;
  if (
    typeof genesis !== "string" ||
    !HASH32.test(genesis) ||
    typeof blockHash !== "string" ||
    !HASH32.test(blockHash) ||
    typeof prevHash !== "string" ||
    !HASH32.test(prevHash) ||
    typeof finalizedHead !== "string" ||
    !HASH32.test(finalizedHead)
  ) {
    return null;
  }
  return { genesis, blockHash, prevHash, finalizedHead };
}

export interface RecordPaymentResult {
  code: number;
  reason: string;
  summary: RecordPaymentSummary | null;
}

export async function runRecordPayment(
  makeTransport: (rpcUrl: string) => Transport,
  opts: RecordPaymentOptions,
): Promise<RecordPaymentResult> {
  if (!Number.isSafeInteger(opts.height) || opts.height < 1 || opts.height > U32_MAX) {
    return { code: EXIT.usage, reason: "height must be an integer between 1 and 4294967295", summary: null };
  }
  if (opts.channel !== null && !HASH32.test(opts.channel)) {
    return { code: EXIT.usage, reason: "expected a 32-byte channel ID (0x plus 64 lower case hex digits)", summary: null };
  }
  const off = offRpcList(opts.rpc);
  if (off !== null || opts.rpc !== TESTNET_RPC_URL) {
    return {
      code: EXIT.usage,
      reason: `--rpc ${JSON.stringify(opts.rpc)} is not the testnet rpc address record-payment calls (${TESTNET_RPC_URL})`,
      summary: null,
    };
  }
  const unusable = readyOutFolder(opts.out);
  if (unusable !== null) {
    return { code: EXIT.usage, reason: unusable, summary: null };
  }

  const planner = opts.planner ?? defaultPlanner;
  const listsDir = join(opts.out, "lists");
  const runsDir = join(opts.out, "runs");
  const readUtf8 = (p: string) => readRegularFile(p).toString("utf8");
  const cleanup = () => {
    rmSync(listsDir, { recursive: true, force: true });
    rmSync(runsDir, { recursive: true, force: true });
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

    const anchorRes = await recordStage("anchor", planner.anchor(opts.height));
    if (!anchorRes.ok) {
      cleanup();
      return { code: anchorRes.code, reason: anchorRes.reason, summary: null };
    }
    const anchors = extractAnchorHashes(anchorRes.calls, opts.height);
    if (!anchors) {
      cleanup();
      return { code: EXIT.crashed, reason: "anchor did not return valid genesis, block, parent, and finalized head hashes", summary: null };
    }

    const { genesis, blockHash, prevHash, finalizedHead } = anchors;
    const headHeaderRes = await recordStage("head-header", planner.finalizedHeadHeader(finalizedHead));
    if (!headHeaderRes.ok) {
      cleanup();
      return { code: headHeaderRes.code, reason: headHeaderRes.reason, summary: null };
    }
    const headHeaderCall = headHeaderRes.calls.find((c) => c.method === "chain_getHeader" && c.params[0] === finalizedHead);
    if (!headHeaderCall || headHeaderCall.result === null || typeof headHeaderCall.result !== "object" || Array.isArray(headHeaderCall.result)) {
      cleanup();
      return { code: EXIT.crashed, reason: "head-header stage did not return a valid finalized head header", summary: null };
    }
    const headHeader = record(headHeaderCall.result);
    if (typeof headHeader.number !== "string" || !HEADER_NUM.test(headHeader.number)) {
      cleanup();
      return { code: EXIT.crashed, reason: "head-header stage did not return a valid finalized head header", summary: null };
    }

    const blockRes = await recordStage("block", planner.block(blockHash));
    if (!blockRes.ok) {
      cleanup();
      return { code: blockRes.code, reason: blockRes.reason, summary: null };
    }
    const blockCalls = blockRes.calls;
    const headerCall = blockCalls.find((c) => c.method === "chain_getHeader" && c.params[0] === blockHash);
    if (!headerCall) {
      cleanup();
      return { code: EXIT.crashed, reason: "missing chain_getHeader call in block stage", summary: null };
    }
    const header = record(headerCall.result);
    if (typeof header.number !== "string" || !HEADER_NUM.test(header.number) || Number(header.number) !== opts.height) {
      cleanup();
      return { code: EXIT.crashed, reason: `recorded header height does not match requested height ${opts.height}`, summary: null };
    }
    if (typeof header.parentHash !== "string" || !HASH32.test(header.parentHash) || header.parentHash !== prevHash) {
      cleanup();
      return { code: EXIT.crashed, reason: "recorded header parentHash disagrees with previous block hash", summary: null };
    }
    const parentHash = header.parentHash;
    const eventsResult = blockCalls.find((c) => c.method === "state_getStorage" && c.params[0] === SYSTEM_EVENTS_KEY && c.params[1] === blockHash)?.result;
    const lruResult = blockCalls.find((c) => c.method === "state_getStorage" && c.params[0] === UPGRADE_KEYS.lastRuntimeUpgrade && c.params[1] === blockHash)?.result;
    if (typeof eventsResult !== "string" || !HEX_BYTES.test(eventsResult) || typeof lruResult !== "string" || !HEX_BYTES.test(lruResult)) {
      cleanup();
      return { code: EXIT.crashed, reason: "block stage missing valid System.Events or LastRuntimeUpgrade bytes", summary: null };
    }
    const execution = runtimeOfBlock(hex(lruResult), genesis);
    if (!execution.found) {
      cleanup();
      return { code: EXIT.crashed, reason: execution.refused, summary: null };
    }
    if (execution.reviewed.specName !== "flop-testnet" || execution.reviewed.genesisHash !== genesis) {
      cleanup();
      return { code: EXIT.crashed, reason: "recorded block runtime is not reviewed for testnet", summary: null };
    }

    const metaRes = await recordStage("parent-metadata", planner.parentMetadata(parentHash));
    if (!metaRes.ok) {
      cleanup();
      return { code: metaRes.code, reason: metaRes.reason, summary: null };
    }
    const metaResult = metaRes.calls.find((c) => c.method === "state_getMetadata" && c.params[0] === parentHash)?.result;
    if (typeof metaResult !== "string" || !HEX_BYTES.test(metaResult)) {
      cleanup();
      return { code: EXIT.crashed, reason: "parent-metadata stage did not return valid metadata bytes", summary: null };
    }

    const runs = ["anchor", "head-header", "block", "parent-metadata"];
    if (opts.channel !== null) {
      const shapeText = readUtf8(join(PKG_ROOT, execution.reviewed.shapeFile));
      const derivedKey = storageKeyOf({
        specName: execution.reviewed.specName,
        specVersion: execution.reviewed.specVersion,
        genesisHash: genesis,
        metadata: hex(metaResult),
        lastRuntimeUpgrade: hex(lruResult),
        shapeText,
        pallet: "ComputeChannel",
        entry: "Channels",
        keys: [hex(opts.channel)],
      });
      if (!derivedKey.derived) {
        cleanup();
        return { code: EXIT.crashed, reason: derivedKey.refused, summary: null };
      }
      const keyHex = toHexBytes(derivedKey.key);
      const chanRes = await recordStage("channel", planner.channel(keyHex, parentHash, blockHash, opts.channel));
      if (!chanRes.ok) {
        cleanup();
        return { code: chanRes.code, reason: chanRes.reason, summary: null };
      }
      const chanValue = chanRes.calls.find((c) => c.method === "state_getStorage" && c.params[0] === keyHex && c.params[1] === parentHash)?.result;
      if (chanValue !== null && (typeof chanValue !== "string" || !HEX_BYTES.test(chanValue))) {
        cleanup();
        return { code: EXIT.crashed, reason: "channel stage returned invalid storage bytes", summary: null };
      }
      const afterValue = chanRes.calls.find((c) => c.method === "state_getStorage" && c.params[0] === keyHex && c.params[1] === blockHash)?.result;
      if (afterValue !== null && (typeof afterValue !== "string" || !HEX_BYTES.test(afterValue))) {
        cleanup();
        return { code: EXIT.crashed, reason: "channel stage returned invalid storage bytes at block hash", summary: null };
      }
      runs.push("channel");
    }

    return {
      code: EXIT.ok,
      reason: "recorded payment bundle",
      summary: {
        out: opts.out,
        height: opts.height,
        blockHash,
        parentHash,
        genesis,
        rpc: opts.rpc,
        channel: opts.channel,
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
