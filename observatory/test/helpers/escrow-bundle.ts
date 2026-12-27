// One stuck-escrow recording made by the recorder itself from scripted answers, and the ways a test changes and
// seals it again. Runtime 1014049's metadata and two of its channels are recorded; every other value is made up.
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { vi } from "vitest";
import { SYSTEM_EVENTS_KEY } from "../../src/channel-cost/recordings.js";
import { REVIEWED } from "../../src/scale/shape.js";
import { sumsOf } from "../../src/sums.js";
import type { Reply } from "./answering.js";
import { cat, le, none, u32, u8 } from "./scale-write.js";

export const OBS_ROOT = new URL("../../", import.meta.url).pathname;
export const NOTE_DIR = join(OBS_ROOT, "fixtures/testnet-1014049-note");

export const GENESIS = "0x918abd58fb16306b30ef3886514cfaebffecb4de43e82b6f8ec4795c43cfd800";
export const PARENT_HASH = "0x" + "11".repeat(32);
export const FINALIZED_HASH = "0x" + "22".repeat(32);
export const FINALIZED_HEIGHT = 1_064_200;
export const LRU_1014049_HEX = "0x86e43d0030666c6f702d746573746e6574";
export const MAX_UNCONSENTED = 14_400;

export function load1014049MetaHex(): string {
  const lines = readFileSync(join(NOTE_DIR, "fees/head/tape.jsonl"), "utf8").split("\n").filter(Boolean);
  for (const line of lines.slice(1)) {
    const obj = JSON.parse(line) as { request?: { method?: string }; answer?: { result?: string } };
    if (obj.request?.method === "state_getMetadata" && typeof obj.answer?.result === "string") {
      return obj.answer.result;
    }
  }
  throw new Error("missing state_getMetadata in testnet-1014049-note/fees/head/tape.jsonl");
}

export function loadRealChannelsSample(): { openHex: string; settledHex: string } {
  const readChan = (bundleName: string, blockPrefix: string): string => {
    const lines = readFileSync(join(NOTE_DIR, "bundles", bundleName, "runs/channel/tape.jsonl"), "utf8")
      .split("\n")
      .filter(Boolean);
    for (const line of lines.slice(1)) {
      const obj = JSON.parse(line) as { request?: { params?: unknown[] }; answer?: { result?: string } };
      const b = obj.request?.params?.[1];
      if (typeof b === "string" && b.startsWith(blockPrefix) && typeof obj.answer?.result === "string") {
        return obj.answer.result;
      }
    }
    throw new Error(`missing real channel bytes for ${bundleName} at ${blockPrefix}`);
  };
  return {
    openHex: readChan("open-1064137", "0xac832645"),
    settledHex: readChan("settle-1064136", "0xf1b03329"),
  };
}

export function hexBytes(hex: string): Uint8Array {
  return Uint8Array.from(Buffer.from(hex.slice(2), "hex"));
}

export function toHex(bytes: Uint8Array): string {
  return "0x" + Buffer.from(bytes).toString("hex");
}

export function fill32(byteVal: number): Uint8Array {
  return new Uint8Array(32).fill(byteVal);
}

export function id32(n: number): Uint8Array {
  const out = new Uint8Array(32).fill(0x55);
  out[0] = (n >> 8) & 0xff;
  out[1] = n & 0xff;
  return out;
}

export function encodeSyntheticChannel(opts: {
  agentByte: number;
  minerByte: number;
  escrow: bigint;
  maxDuration: number;
  reattestEvery: number;
  openedAt: number;
  lastAttestedAt: number;
  stateBytes: Uint8Array;
}): string {
  const bytes = cat(
    fill32(opts.agentByte), // agent: AccountId32
    fill32(opts.minerByte), // miner: AccountId32
    fill32(0xaa), // model_hash: H256
    fill32(0xbb), // measured_root: H256
    u8(1), // precision: FP16
    fill32(0xcc), // enclave_key: [u8; 32]
    fill32(0xdd), // agent_key: [u8; 32]
    le(opts.escrow, 16), // escrow: u128
    u32(10), // sla.max_turns
    u32(opts.maxDuration), // sla.max_duration
    u32(opts.reattestEvery), // sla.reattest_every
    le(1n, 8), // nonce: u64
    u32(opts.openedAt), // opened_at: u32
    u32(opts.lastAttestedAt), // last_attested_at: u32
    opts.stateBytes, // state: ChannelState<u32>
    none(), // transcript_ref: Option<DataRef>
    none(), // weights_pin: Option<H256>
    le(0n, 16), // locked_compute_consumed: u128
  );
  return toHex(bytes);
}

export function encodeAccountInfo(free: bigint, reserved: bigint, frozen: bigint): string {
  const bytes = cat(
    u32(0), // nonce
    u32(1), // consumers
    u32(1), // providers
    u32(0), // sufficients
    le(free, 16),
    le(reserved, 16),
    le(frozen, 16),
    le(0x80000000000000000000000000000000n, 16), // flags (ExtraFlags)
  );
  return toHex(bytes);
}

export const stateBytes = {
  open: (): Uint8Array => u8(0),
  settling: (challengeEnd: number): Uint8Array => cat(u8(1), fill32(0xee), le(100n, 16), u32(challengeEnd)),
  closed: (): Uint8Array => u8(2),
  pendingAck: (ackDeadline: number): Uint8Array => cat(u8(3), u32(ackDeadline)),
};

export function setupMockResponder(
  channels: Map<string, string | null>,
  acctKeyHex: string,
  acctValHex: string | null,
  overrides?: {
    headHeightHash?: string;
    extraRawKeys?: readonly string[];
    eventsHex?: string;
    markerHex?: string;
  },
) {
  const metaHex = load1014049MetaHex();
  // A node lists storage keys in the order of their bytes.
  const keysList = overrides?.extraRawKeys ? [...overrides.extraRawKeys] : [...channels.keys()].sort();
  const rpcCalls: { method: string; params: unknown[] }[] = [];

  const reply = (method: string, params: unknown[]): Reply => {
    rpcCalls.push({ method, params });
    if (method === "chain_getBlockHash" && params[0] === 0) return { result: GENESIS };
    if (method === "chain_getFinalizedHead") return { result: FINALIZED_HASH };
    if (method === "chain_getHeader" && params[0] === FINALIZED_HASH) {
      return { result: { number: `0x${FINALIZED_HEIGHT.toString(16)}`, parentHash: PARENT_HASH } };
    }
    if (method === "chain_getBlockHash" && params[0] === FINALIZED_HEIGHT) {
      return { result: overrides?.headHeightHash ?? FINALIZED_HASH };
    }
    if (method === "state_getRuntimeVersion") return { result: { specName: "flop-testnet", specVersion: 1014049 } };
    if (method === "state_getMetadata" && params[0] === PARENT_HASH) return { result: metaHex };
    if (method === "state_getStorage" && params[1] === FINALIZED_HASH) {
      if (params[0] === "0x26aa394eea5630e07c48ae0c9558cef7f9cce9c888469bb1a0dceaa129672ef8") {
        return { result: overrides?.markerHex ?? LRU_1014049_HEX };
      }
      if (params[0] === acctKeyHex) return { result: acctValHex };
      if (params[0] === SYSTEM_EVENTS_KEY) return { result: overrides?.eventsHex ?? "0x00" };
    }
    if (method === "state_getKeysPaged" && params[2] === null && params[3] === FINALIZED_HASH) {
      const count = params[1] as number;
      if (overrides?.extraRawKeys) return { result: [...keysList] };
      return { result: keysList.slice(0, count) };
    }
    if (method === "state_queryStorageAt" && params[1] === FINALIZED_HASH) {
      const asked = params[0] as string[];
      return {
        result: [
          {
            block: FINALIZED_HASH,
            changes: asked.map((k) => [k, channels.get(k) ?? null]),
          },
        ],
      };
    }
    return { error: { code: -32000, message: `unexpected mock rpc call: ${method}` } };
  };

  return { reply, rpcCalls };
}

export function base1014049Pin() {
  const row = REVIEWED.find((r) => r.specName === "flop-testnet" && r.specVersion === 1014049)!;
  return {
    specName: row.specName,
    specVersion: row.specVersion,
    genesisHash: row.genesisHash,
    metadata: hexBytes(load1014049MetaHex()),
    lastRuntimeUpgrade: hexBytes(LRU_1014049_HEX),
    shapeText: readFileSync(join(OBS_ROOT, row.shapeFile), "utf8"),
  };
}

export function resealStage(bundleDir: string, stage: string): void {
  const listBytes = readFileSync(join(bundleDir, "lists", `${stage}.json`));
  const stDir = join(bundleDir, "runs", stage);
  const runJson = JSON.parse(readFileSync(join(stDir, "run.json"), "utf8")) as { request_list_sha256: string };
  runJson.request_list_sha256 = createHash("sha256").update(listBytes).digest("hex");
  writeFileSync(join(stDir, "run.json"), JSON.stringify(runJson, null, 2) + "\n");
  writeFileSync(
    join(stDir, "SHA256SUMS"),
    sumsOf([
      ["run.json", readFileSync(join(stDir, "run.json"))],
      ["tape.jsonl", readFileSync(join(stDir, "tape.jsonl"))],
    ]),
  );
}

export function resealBundleTop(bundleDir: string): void {
  const bundleObj = JSON.parse(readFileSync(join(bundleDir, "bundle.json"), "utf8")) as { runs: string[] };
  const topFiles: [string, Uint8Array][] = [["bundle.json", readFileSync(join(bundleDir, "bundle.json"))]];
  for (const st of bundleObj.runs) {
    topFiles.push([`lists/${st}.json`, readFileSync(join(bundleDir, "lists", `${st}.json`))]);
    topFiles.push([`runs/${st}/SHA256SUMS`, readFileSync(join(bundleDir, "runs", st, "SHA256SUMS"))]);
    topFiles.push([`runs/${st}/run.json`, readFileSync(join(bundleDir, "runs", st, "run.json"))]);
    topFiles.push([`runs/${st}/tape.jsonl`, readFileSync(join(bundleDir, "runs", st, "tape.jsonl"))]);
  }
  topFiles.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  writeFileSync(join(bundleDir, "SHA256SUMS"), sumsOf(topFiles));
}

export function mutateSingleCallStage(
  bundleDir: string,
  stage: string,
  mutator: (callObj: { request: { method: string; params: unknown[] }; answer: { result: unknown } }, listCall: { method: string; params: unknown[]; why: string }) => void,
): void {
  const listPath = join(bundleDir, "lists", `${stage}.json`);
  const listDoc = JSON.parse(readFileSync(listPath, "utf8")) as {
    calls: { method: string; params: unknown[]; why: string }[];
  };
  const tapePath = join(bundleDir, "runs", stage, "tape.jsonl");
  const lines = readFileSync(tapePath, "utf8").split("\n").filter(Boolean);
  const rec = JSON.parse(lines[1]!) as { request: { method: string; params: unknown[] }; answer: { result: unknown } };
  mutator(rec, listDoc.calls[0]!);
  writeFileSync(listPath, JSON.stringify(listDoc, null, 2) + "\n");
  writeFileSync(tapePath, [lines[0]!, JSON.stringify(rec), ...lines.slice(2)].join("\n") + "\n");
  resealStage(bundleDir, stage);
  resealBundleTop(bundleDir);
}

export async function runCliInProcess(...args: string[]): Promise<{ out: string; err: string; exits: number[] }> {
  const saved = process.argv;
  const out: string[] = [];
  const err: string[] = [];
  const exits: number[] = [];
  process.argv = [saved[0]!, "cli.js", ...args];
  const spyExit = vi.spyOn(process, "exit").mockImplementation(((c?: number) => {
    exits.push(c ?? 0);
  }) as never);
  const spyOut = vi.spyOn(process.stdout, "write").mockImplementation(((t: unknown) => {
    out.push(String(t));
    return true;
  }) as never);
  const spyErr = vi.spyOn(process.stderr, "write").mockImplementation(((t: unknown) => {
    err.push(String(t));
    return true;
  }) as never);
  try {
    vi.resetModules();
    await import("../../src/cli.js");
    await new Promise((r) => setImmediate(r));
  } finally {
    process.argv = saved;
    spyExit.mockRestore();
    spyOut.mockRestore();
    spyErr.mockRestore();
  }
  return { out: out.join(""), err: err.join(""), exits };
}
