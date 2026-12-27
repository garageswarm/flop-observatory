import { heightFromText, isBoundedInteger } from "./height.js";
import { eventsInBlock } from "./extrinsic-events.js";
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
import { scaleUtf8Bytes } from "./payment-voucher.js";
import {
  REVIEWED_CHANNEL_DECODERS,
  STATE_CLEANUP_VERSION,
  channelDecoderApproved,
  decodeBlockEvents,
  decodeStorageValue,
  runtimeOfBlock,
  statesTestnetVoucher,
  storageKeyOf,
} from "./scale/block.js";
import type { Transport } from "./transport.js";
import { UPGRADE_KEYS } from "./upgrade-watch.js";

const PKG_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
export const VOUCHER_CHOICES: readonly string[] = Object.freeze(["yes", "no"]);
export const TESTNET_RPC_URL = "wss://testnet.flop.network";

const HASH32 = /^0x[0-9a-f]{64}$/;
const HEX_BYTES = /^0x(?:[0-9a-f]{2})+$/;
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
  return heightFromText(raw, "decimal", 1, U32_MAX);
}

export interface RecordPaymentArgs {
  height: number;
  out: string;
  channel: string | null;
  rpc: string;
  sourceSha: string | null;
  voucher?: boolean;
}

export function parseRecordPaymentArgs(argv: readonly string[]): RecordPaymentArgs | string {
  const got = readFlags(argv, ["--height", "--out", "--channel", "--rpc", "--source-sha", "--voucher"], "record-payment");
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
  const rawVoucher = got.get("--voucher");
  if (rawVoucher !== undefined && !VOUCHER_CHOICES.includes(rawVoucher)) {
    return "--voucher must be yes or no";
  }
  return {
    height,
    out,
    channel,
    rpc,
    sourceSha: got.get("--source-sha") ?? null,
    voucher: rawVoucher === "yes",
  };
}

export interface VoucherStateKeySpec {
  pallet: string;
  entry: string;
  keyHex: string;
}

export interface VoucherInstrumentReadSpec {
  pallet: string;
  entry: string;
  keyHex: string;
  atHash: string;
  label: string;
}

export interface PaymentPlanner {
  anchor(height: number): RequestCall[];
  finalizedHeadHeader(finalizedHead: string): RequestCall[];
  block(blockHash: string): RequestCall[];
  parentMetadata(parentHash: string): RequestCall[];
  channel(storageKeyHex: string, parentHash: string, blockHash: string, channelId: string): RequestCall[];
  voucherState?(keys: readonly VoucherStateKeySpec[], blockHash: string): RequestCall[];
  voucherInstruments?(reads: readonly VoucherInstrumentReadSpec[]): RequestCall[];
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
      { method: "state_getStorage", params: [UPGRADE_KEYS.lastRuntimeUpgrade, parentHash], why: "Read LastRuntimeUpgrade at the parent, which names the runtime its channel record is encoded in." },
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
  voucherState(keys: readonly VoucherStateKeySpec[], blockHash: string): RequestCall[] {
    return keys.map((k) => ({
      method: "state_getStorage",
      params: [k.keyHex, blockHash],
      why: `Read ${k.pallet}.${k.entry} at block hash for single-block voucher state.`,
    }));
  },
  voucherInstruments(reads: readonly VoucherInstrumentReadSpec[]): RequestCall[] {
    return reads.map((r) => ({
      method: "state_getStorage",
      params: [r.keyHex, r.atHash],
      why: `Read ${r.pallet}.${r.entry} (${r.label}) for single-block voucher instrument verification.`,
    }));
  },
};

function grandparentHashCalls(height: number): RequestCall[] {
  return [{ method: "chain_getBlockHash", params: [height - 2], why: `Read the hash this node gives for grandparent height ${height - 2}.` }];
}

function grandparentMetadataCalls(grandparentHash: string): RequestCall[] {
  return [
    { method: "state_getRuntimeVersion", params: [grandparentHash], why: "Identify the runtime at this exact grandparent state." },
    { method: "state_getMetadata", params: [grandparentHash], why: "Read metadata at this exact grandparent state, which the parent block ran with." },
  ];
}

function namesRuntimeVersion(value: unknown): boolean {
  // A list, a text or a number has neither member, so only null needs a stand in.
  const { specName, specVersion } = (value ?? {}) as Record<string, unknown>;
  return typeof specName === "string" && specName.trim().length > 0 && isBoundedInteger(specVersion, 0, U32_MAX);
}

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

export interface VoucherPinInput {
  specName: string;
  specVersion: number;
  genesisHash: string;
  metadata: Uint8Array;
  lastRuntimeUpgrade: Uint8Array;
  shapeText: string;
}

function collectDeploymentInstruments(value: unknown, target: Set<string>): void {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return;
  const obj = value as Record<string, unknown>;
  let deploymentObj: Record<string, unknown> | null = null;
  if (obj.variant === "Active" && typeof obj.fields === "object" && obj.fields !== null) {
    const act = obj.fields as Record<string, unknown>;
    if (typeof act.deployment === "object" && act.deployment !== null) {
      deploymentObj = act.deployment as Record<string, unknown>;
    }
  } else if (obj.variant === "Closed" && typeof obj.fields === "object" && obj.fields !== null) {
    const closed = obj.fields as Record<string, unknown>;
    const act = typeof closed.activation === "object" && closed.activation !== null ? (closed.activation as Record<string, unknown>) : null;
    if (act && typeof act.deployment === "object" && act.deployment !== null) {
      deploymentObj = act.deployment as Record<string, unknown>;
    }
  } else if (typeof obj.deployment === "object" && obj.deployment !== null) {
    deploymentObj = obj.deployment as Record<string, unknown>;
  }
  const inst = deploymentObj?.instruments;
  if (!Array.isArray(inst)) return;
  for (const h of inst) {
    if (typeof h === "string" && HASH32.test(h)) target.add(h);
  }
}

function validOptionalHexAnswers(calls: readonly AnsweredCall[]): boolean {
  for (const c of calls) {
    if (c.result !== null && (typeof c.result !== "string" || !HEX_BYTES.test(c.result))) {
      return false;
    }
  }
  return true;
}

export function collectVoucherContext(
  height: number,
  pin: VoucherPinInput,
  eventsBytes: Uint8Array,
  channelId: string | null,
  parentChannelHex: string | null,
  parentChannelKeyHex: string | null,
  voucherStateCalls: readonly AnsweredCall[],
  campKeyHex: string,
  cfgKeyHex: string,
  blockHash: string,
): { instruments: string[]; accounts: string[] } {
  const instruments = new Set<string>();
  const accounts = new Set<string>();

  for (const [keyHex, pallet, entry] of [
    [campKeyHex, "Campaign", "Campaign"],
    [cfgKeyHex, "RetainedBootstrap", "Configuration"],
  ] as const) {
    const call = voucherStateCalls.find(
      (c) => c.method === "state_getStorage" && c.params.at(0) === keyHex && c.params.at(1) === blockHash,
    );
    if (call && typeof call.result === "string" && HEX_BYTES.test(call.result)) {
      const dec = decodeStorageValue({
        specName: pin.specName,
        specVersion: pin.specVersion,
        genesisHash: pin.genesisHash,
        metadata: pin.metadata,
        lastRuntimeUpgrade: pin.lastRuntimeUpgrade,
        shapeText: pin.shapeText,
        pallet,
        entry,
        keys: [],
        key: hex(keyHex),
        answer: hex(call.result),
      });
      if (dec.decoded && dec.stored) {
        collectDeploymentInstruments(dec.value, instruments);
      }
    }
  }

  if (parentChannelHex !== null && parentChannelKeyHex !== null) {
    const decChan = decodeStorageValue({
      specName: pin.specName,
      specVersion: pin.specVersion,
      genesisHash: pin.genesisHash,
      metadata: pin.metadata,
      lastRuntimeUpgrade: pin.lastRuntimeUpgrade,
      shapeText: pin.shapeText,
      pallet: "ComputeChannel",
      entry: "Channels",
      keys: channelId ? [hex(channelId)] : [],
      key: hex(parentChannelKeyHex),
      answer: hex(parentChannelHex),
    });
    if (decChan.decoded && decChan.stored && typeof decChan.value === "object" && decChan.value !== null && !Array.isArray(decChan.value)) {
      const chRec = decChan.value as Record<string, unknown>;
      if (typeof chRec.agent === "string" && HASH32.test(chRec.agent)) accounts.add(chRec.agent);
      if (typeof chRec.miner === "string" && HASH32.test(chRec.miner)) accounts.add(chRec.miner);
    }
  }

  const decodedEvents = decodeBlockEvents({
    specName: pin.specName,
    specVersion: pin.specVersion,
    genesisHash: pin.genesisHash,
    metadata: pin.metadata,
    lastRuntimeUpgrade: pin.lastRuntimeUpgrade,
    shapeText: pin.shapeText,
    events: eventsBytes,
  });
  if (decodedEvents.decoded) {
    const indexed = Array.from(eventsInBlock(decodedEvents.events, height));
    let targetExt: number | null = null;
    if (channelId !== null) {
      const settled = indexed.find(
        ({ event: e }) =>
          e.pallet === "ComputeChannel" &&
          e.event === "Settled" &&
          typeof e.fields === "object" &&
          e.fields !== null &&
          (e.fields as Record<string, unknown>).channel_id === channelId,
      );
      targetExt = settled?.index ?? null;
    }
    for (const { event: ev, index } of indexed) {
      const f = typeof ev.fields === "object" && ev.fields !== null ? (ev.fields as Record<string, unknown>) : null;
      if (!f) continue;
      if (channelId !== null && ev.pallet === "ComputeChannel" && ev.event === "ChannelOpened" && f.channel_id === channelId) {
        if (typeof f.agent === "string" && HASH32.test(f.agent)) accounts.add(f.agent);
        if (typeof f.miner === "string" && HASH32.test(f.miner)) accounts.add(f.miner);
      }
      if (targetExt !== null && index !== targetExt) continue;
      if (ev.pallet === "Assets" && ev.event === "Issued") {
        if (typeof f.asset_id === "string" && HASH32.test(f.asset_id)) instruments.add(f.asset_id);
        if (typeof f.owner === "string" && HASH32.test(f.owner)) accounts.add(f.owner);
      } else if (ev.pallet === "Ledger" && ev.event === "Issued") {
        if (typeof f.instrument === "string" && HASH32.test(f.instrument)) instruments.add(f.instrument);
        if (typeof f.beneficiary === "string" && HASH32.test(f.beneficiary)) accounts.add(f.beneficiary);
      } else if (ev.pallet === "RetainedMint" && ev.event === "VoucherMintSkipped") {
        if (typeof f.beneficiary === "string" && HASH32.test(f.beneficiary)) accounts.add(f.beneficiary);
      }
    }
  }

  return { instruments: [...instruments], accounts: [...accounts] };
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
  if (!isBoundedInteger(opts.height, 1, U32_MAX)) {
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
    if (heightFromText(headHeader.number) === null) {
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
    if (heightFromText(header.number) !== opts.height) {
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
    // The parent's channel record names accounts to ask about only where its channel decoder is reviewed and the
    // parent ran the runtime whose metadata is read here. A plan that does not ask for the parent's marker is
    // read as the payment check reads it: with the block's own runtime, up to the state cleanup runtime.
    const parentMarker = metaRes.calls.find((c) => c.method === "state_getStorage" && c.params[0] === UPGRADE_KEYS.lastRuntimeUpgrade && c.params[1] === parentHash)?.result;
    const parentRuntime = typeof parentMarker === "string" && HEX_BYTES.test(parentMarker) ? runtimeOfBlock(hex(parentMarker), genesis) : null;
    const { specVersion } = execution.reviewed;
    const readsParentChannel = channelDecoderApproved(execution.reviewed, REVIEWED_CHANNEL_DECODERS) &&
      (parentMarker === undefined ? specVersion < STATE_CLEANUP_VERSION : parentRuntime?.found === true && parentRuntime.reviewed.specVersion === specVersion);

    const runs = ["anchor", "head-header", "block", "parent-metadata"];
    let parentChannelHex: string | null = null;
    let parentChannelKeyHex: string | null = null;
    const shapeText = readUtf8(join(PKG_ROOT, execution.reviewed.shapeFile));
    const pinInput: VoucherPinInput = {
      specName: execution.reviewed.specName,
      specVersion: execution.reviewed.specVersion,
      genesisHash: genesis,
      metadata: hex(metaResult),
      lastRuntimeUpgrade: hex(lruResult),
      shapeText,
    };

    if (opts.channel !== null) {
      const derivedKey = storageKeyOf({
        specName: pinInput.specName,
        specVersion: pinInput.specVersion,
        genesisHash: pinInput.genesisHash,
        metadata: pinInput.metadata,
        lastRuntimeUpgrade: pinInput.lastRuntimeUpgrade,
        shapeText: pinInput.shapeText,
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
      parentChannelKeyHex = keyHex;
      parentChannelHex = typeof chanValue === "string" ? chanValue : null;
      runs.push("channel");

      // The state at a block holds the metadata the next block runs with. In the first block after an upgrade the
      // parent's state already holds the new runtime's, so the metadata that reads the parent's channel record is
      // asked for one block earlier.
      if (
        parentChannelHex !== null && opts.height >= 2 && parentRuntime?.found === true &&
        parentRuntime.reviewed.specVersion < STATE_CLEANUP_VERSION && parentRuntime.reviewed.specVersion !== specVersion
      ) {
        const hashRes = await recordStage("grandparent-hash", grandparentHashCalls(opts.height));
        if (!hashRes.ok) {
          cleanup();
          return { code: hashRes.code, reason: hashRes.reason, summary: null };
        }
        const grandparentHash = hashRes.calls[0]!.result;
        if (typeof grandparentHash !== "string" || !HASH32.test(grandparentHash)) {
          cleanup();
          return { code: EXIT.crashed, reason: "grandparent-hash stage did not return a valid block hash", summary: null };
        }
        runs.push("grandparent-hash");

        const grandparentRes = await recordStage("grandparent-metadata", grandparentMetadataCalls(grandparentHash));
        if (!grandparentRes.ok) {
          cleanup();
          return { code: grandparentRes.code, reason: grandparentRes.reason, summary: null };
        }
        if (!namesRuntimeVersion(grandparentRes.calls[0]!.result)) {
          cleanup();
          return { code: EXIT.crashed, reason: "grandparent-metadata stage did not return a valid runtime version", summary: null };
        }
        const grandparentMetadata = grandparentRes.calls[1]!.result;
        if (typeof grandparentMetadata !== "string" || !HEX_BYTES.test(grandparentMetadata)) {
          cleanup();
          return { code: EXIT.crashed, reason: "grandparent-metadata stage did not return valid metadata bytes", summary: null };
        }
        runs.push("grandparent-metadata");
      }
    }

    if (opts.voucher === true && statesTestnetVoucher(pinInput.specName, pinInput.specVersion)) {
      const stateSpecs: readonly { pallet: string; entry: string; keys: readonly Uint8Array[] }[] = [
        { pallet: "Campaign", entry: "Campaign", keys: [] },
        { pallet: "Campaign", entry: "ObservedTime", keys: [] },
        { pallet: "Timestamp", entry: "Now", keys: [] },
        { pallet: "RetainedMint", entry: "Cutoff", keys: [] },
        { pallet: "RetainedBootstrap", entry: "Configuration", keys: [] },
        { pallet: "RetainedBootstrap", entry: "BootstrappedAt", keys: [] },
        { pallet: "EmergencyPause", entry: "GlobalPause", keys: [] },
        { pallet: "EmergencyPause", entry: "PausedPallets", keys: [scaleUtf8Bytes("RetainedMint")] },
        { pallet: "EmergencyPause", entry: "PausedPallets", keys: [scaleUtf8Bytes("Ledger")] },
      ];
      const stateKeys: VoucherStateKeySpec[] = [];
      for (const spec of stateSpecs) {
        const derivedKey = storageKeyOf({
          specName: pinInput.specName,
          specVersion: pinInput.specVersion,
          genesisHash: pinInput.genesisHash,
          metadata: pinInput.metadata,
          lastRuntimeUpgrade: pinInput.lastRuntimeUpgrade,
          shapeText: pinInput.shapeText,
          pallet: spec.pallet,
          entry: spec.entry,
          keys: spec.keys,
        });
        if (!derivedKey.derived) {
          cleanup();
          return { code: EXIT.crashed, reason: derivedKey.refused, summary: null };
        }
        stateKeys.push({ pallet: spec.pallet, entry: spec.entry, keyHex: toHexBytes(derivedKey.key) });
      }
      const makeStateCalls = planner.voucherState ?? defaultPlanner.voucherState!;
      const voucherStateRes = await recordStage("voucher-state", makeStateCalls(stateKeys, blockHash));
      if (!voucherStateRes.ok) {
        cleanup();
        return { code: voucherStateRes.code, reason: voucherStateRes.reason, summary: null };
      }
      if (!validOptionalHexAnswers(voucherStateRes.calls)) {
        cleanup();
        return { code: EXIT.crashed, reason: "voucher-state stage returned invalid storage bytes", summary: null };
      }
      runs.push("voucher-state");

      const ctx = collectVoucherContext(
        opts.height,
        pinInput,
        hex(eventsResult),
        opts.channel,
        readsParentChannel ? parentChannelHex : null,
        parentChannelKeyHex,
        voucherStateRes.calls,
        stateKeys[0]!.keyHex,
        stateKeys[4]!.keyHex,
        blockHash,
      );
      const seenInstReads = new Set<string>();
      const instReads: VoucherInstrumentReadSpec[] = [];
      const addInstRead = (pallet: string, entry: string, keys: readonly Uint8Array[], atHash: string, label: string): string | null => {
        if (instReads.length >= 64) return null;
        const derived = storageKeyOf({
          specName: pinInput.specName,
          specVersion: pinInput.specVersion,
          genesisHash: pinInput.genesisHash,
          metadata: pinInput.metadata,
          lastRuntimeUpgrade: pinInput.lastRuntimeUpgrade,
          shapeText: pinInput.shapeText,
          pallet,
          entry,
          keys,
        });
        if (!derived.derived) return derived.refused;
        const keyHex = toHexBytes(derived.key);
        const dedupKey = `${keyHex}:${atHash}`;
        if (!seenInstReads.has(dedupKey)) {
          seenInstReads.add(dedupKey);
          instReads.push({ pallet, entry, keyHex, atHash, label });
        }
        return null;
      };

      for (const instHex of ctx.instruments) {
        const instBytes = hex(instHex);
        for (const [pallet, entry] of [
          ["Ledger", "Instruments"],
          ["Assets", "Asset"],
          ["Assets", "Metadata"],
        ] as const) {
          const err = addInstRead(pallet, entry, [instBytes], blockHash, instHex);
          if (err !== null) {
            cleanup();
            return { code: EXIT.crashed, reason: err, summary: null };
          }
        }
        for (const acctHex of ctx.accounts) {
          const acctBytes = hex(acctHex);
          for (const [pallet, entry, atHash, suffix] of [
            ["Assets", "Account", parentHash, "before"],
            ["Assets", "Account", blockHash, "after"],
            ["Holder", "BalancesOnHold", blockHash, "hold"],
          ] as const) {
            const err = addInstRead(pallet, entry, [instBytes, acctBytes], atHash, `${instHex}:${suffix}`);
            if (err !== null) {
              cleanup();
              return { code: EXIT.crashed, reason: err, summary: null };
            }
          }
        }
      }

      if (instReads.length > 0) {
        const makeInstCalls = planner.voucherInstruments ?? defaultPlanner.voucherInstruments!;
        const voucherInstRes = await recordStage("voucher-instruments", makeInstCalls(instReads));
        if (!voucherInstRes.ok) {
          cleanup();
          return { code: voucherInstRes.code, reason: voucherInstRes.reason, summary: null };
        }
        if (!validOptionalHexAnswers(voucherInstRes.calls)) {
          cleanup();
          return { code: EXIT.crashed, reason: "voucher-instruments stage returned invalid storage bytes", summary: null };
        }
        runs.push("voucher-instruments");
      }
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
