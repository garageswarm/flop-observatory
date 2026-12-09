import { createHash } from "node:crypto";
import {
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { SYSTEM_EVENTS_KEY } from "../src/channel-cost/recordings.js";
import { resetAttempts } from "../src/guard.js";
import {
  TESTNET_RPC_URL,
  parseRecordStuckEscrowArgs,
  runRecordStuckEscrow,
} from "../src/record-stuck-escrow.js";
import { DEVNET_RPC_URL } from "../src/rpc-address.js";
import { EXIT } from "../src/run-command.js";
import {
  escrowAccountOf,
  storageKeyOf,
  storagePrefixOf,
} from "../src/scale/block.js";
import { REVIEWED } from "../src/scale/shape.js";
import {
  STUCK_ESCROW_BUNDLE_SCHEMA,
  STUCK_ESCROW_SCHEMA,
  checkStuckEscrow,
  readBatchAnswer,
  renderStuckEscrow,
} from "../src/stuck-escrow.js";
import { sumsOf } from "../src/sums.js";
import { network, type Reply } from "./helpers/answering.js";
import { cat, le, none, u32, u8 } from "./helpers/scale-write.js";

const OBS_ROOT = new URL("../", import.meta.url).pathname;
const NOTE_DIR = join(OBS_ROOT, "fixtures/testnet-1014049-note");

const GENESIS = "0x918abd58fb16306b30ef3886514cfaebffecb4de43e82b6f8ec4795c43cfd800";
const PARENT_HASH = "0x" + "11".repeat(32);
const FINALIZED_HASH = "0x" + "22".repeat(32);
const FINALIZED_HEIGHT = 1_064_200;
const LRU_1014049_HEX = "0x86e43d0030666c6f702d746573746e6574";
const MAX_UNCONSENTED = 14_400;

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(d);
  return d;
}

afterEach(() => {
  resetAttempts();
});

afterAll(() => {
  for (const d of tempDirs) rmSync(d, { recursive: true, force: true });
});

function load1014049MetaHex(): string {
  const lines = readFileSync(join(NOTE_DIR, "fees/head/tape.jsonl"), "utf8").split("\n").filter(Boolean);
  for (const line of lines.slice(1)) {
    const obj = JSON.parse(line) as { request?: { method?: string }; answer?: { result?: string } };
    if (obj.request?.method === "state_getMetadata" && typeof obj.answer?.result === "string") {
      return obj.answer.result;
    }
  }
  throw new Error("missing state_getMetadata in testnet-1014049-note/fees/head/tape.jsonl");
}

function loadRealChannelsSample(): { openHex: string; settledHex: string } {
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

function hexBytes(hex: string): Uint8Array {
  return Uint8Array.from(Buffer.from(hex.slice(2), "hex"));
}

function toHex(bytes: Uint8Array): string {
  return "0x" + Buffer.from(bytes).toString("hex");
}

function fill32(byteVal: number): Uint8Array {
  return new Uint8Array(32).fill(byteVal);
}

function id32(n: number): Uint8Array {
  const out = new Uint8Array(32).fill(0x55);
  out[0] = (n >> 8) & 0xff;
  out[1] = n & 0xff;
  return out;
}

function encodeSyntheticChannel(opts: {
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

function encodeAccountInfo(free: bigint, reserved: bigint, frozen: bigint): string {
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

const stateBytes = {
  open: (): Uint8Array => u8(0),
  settling: (challengeEnd: number): Uint8Array => cat(u8(1), fill32(0xee), le(100n, 16), u32(challengeEnd)),
  closed: (): Uint8Array => u8(2),
  pendingAck: (ackDeadline: number): Uint8Array => cat(u8(3), u32(ackDeadline)),
};

function setupMockResponder(
  channels: Map<string, string | null>,
  acctKeyHex: string,
  acctValHex: string | null,
  overrides?: {
    headHeightHash?: string;
    extraRawKeys?: readonly string[];
    eventsHex?: string;
  },
) {
  const metaHex = load1014049MetaHex();
  const keysList = overrides?.extraRawKeys ? [...overrides.extraRawKeys] : [...channels.keys()];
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
        return { result: LRU_1014049_HEX };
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

function base1014049Pin() {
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

function resealStage(bundleDir: string, stage: string): void {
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

function resealBundleTop(bundleDir: string): void {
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

function mutateSingleCallStage(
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

async function runCliInProcess(...args: string[]): Promise<{ out: string; err: string; exits: number[] }> {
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
    await import("../src/cli.js");
    await new Promise((r) => setImmediate(r));
  } finally {
    process.argv = saved;
    spyExit.mockRestore();
    spyOut.mockRestore();
    spyErr.mockRestore();
  }
  return { out: out.join(""), err: err.join(""), exits };
}

describe("Phase 1 stuck-escrow recorder and offline reader", () => {
  it("storagePrefixOf derives ComputeChannel.Channels prefix + hashers, copies reviewed safely, and refuses unstated/bad-pin/plain entries", () => {
    const pin = base1014049Pin();
    const res = storagePrefixOf({ ...pin, pallet: "ComputeChannel", entry: "Channels" });
    expect(res.derived).toBe(true);
    if (res.derived) {
      expect(toHex(res.prefix)).toBe("0x130ba67ef498736437f36679a246a7547759ccc18de172078306ca5973251a7b");
      expect(res.hashers).toEqual(["Blake2_128Concat"]);
      (res.reviewed as { specName: string }).specName = "tampered";
      expect(REVIEWED.find((r) => r.specVersion === 1014049)?.specName).toBe("flop-testnet");
    }
    const plain = storagePrefixOf({ ...pin, pallet: "System", entry: "LastRuntimeUpgrade" });
    expect(plain.derived).toBe(false);
    if (!plain.derived) expect(plain.refused).toContain("is a plain value, not a map");

    expect(storagePrefixOf({ ...pin, pallet: "System", entry: "DoesNotExist" })).toEqual({
      derived: false,
      refused: 'not derived: "System"."DoesNotExist" is not a storage entry the reviewed shape states',
    });
    expect(storagePrefixOf({ ...pin, genesisHash: PARENT_HASH, pallet: "ComputeChannel", entry: "Channels" }).derived).toBe(false);
    const outOfScope = storagePrefixOf({ ...pin, pallet: "ModelRegistry", entry: "MarketStates" });
    expect(outOfScope.derived).toBe(false);
    if (!outOfScope.derived) expect(outOfScope.refused).toContain("outside this runtime");
  });

  it("readBatchAnswer enforces strict single-set, block hash, shape, and asked/returned key invariants", () => {
    const ok = readBatchAnswer([{ block: FINALIZED_HASH, changes: [["0x01", "0xaa"]] }], ["0x01"], FINALIZED_HASH);
    expect(ok.read).toBe(true);
    const dupAsked = readBatchAnswer([{ block: FINALIZED_HASH, changes: [["0x01", "0xaa"]] }], ["0x01", "0x01"], FINALIZED_HASH);
    expect(dupAsked.read).toBe(false);
    expect(readBatchAnswer("not-array", ["0x01"], FINALIZED_HASH).read).toBe(false);
    expect(readBatchAnswer([], ["0x01"], FINALIZED_HASH).read).toBe(false);
    expect(readBatchAnswer([{ block: FINALIZED_HASH, changes: [], extra: 1 }], [], FINALIZED_HASH).read).toBe(false);

    const wrongBlock = readBatchAnswer([{ block: PARENT_HASH, changes: [["0x01", "0xaa"]] }], ["0x01"], FINALIZED_HASH);
    expect(wrongBlock.read).toBe(false);
    if (!wrongBlock.read) expect(wrongBlock.refused).toContain("not the block asked");

    const dup = readBatchAnswer(
      [{ block: FINALIZED_HASH, changes: [["0x01", "0xaa"], ["0x01", "0xbb"]] }],
      ["0x01"],
      FINALIZED_HASH,
    );
    expect(dup.read).toBe(false);
    expect(readBatchAnswer([{ block: FINALIZED_HASH, changes: [["0x02", "0xaa"]] }], ["0x01"], FINALIZED_HASH).read).toBe(false);
    const unlisted = readBatchAnswer(
      [{ block: FINALIZED_HASH, changes: [["0x01", "0xaa"], ["0x02", "0xbb"]] }],
      ["0x01"],
      FINALIZED_HASH,
    );
    expect(unlisted.read).toBe(false);
    if (!unlisted.read) expect(unlisted.refused).toContain("not asked");
    expect(readBatchAnswer([{ block: FINALIZED_HASH, changes: [["0x01", "not-hex"]] }], ["0x01"], FINALIZED_HASH).read).toBe(false);
    expect(readBatchAnswer([{ block: FINALIZED_HASH, changes: [] }], ["0x01"], FINALIZED_HASH).read).toBe(false);
  });

  it("records a sealed multi-run bundle and partitions Closed, PendingAck, Settling, and Open expiry buckets with exact boundaries", async () => {
    const pin = base1014049Pin();
    const real = loadRealChannelsSample();
    const mkKey = (idByte: number): string => {
      const r = storageKeyOf({ ...pin, pallet: "ComputeChannel", entry: "Channels", keys: [fill32(idByte)] });
      if (!r.derived) throw new Error(r.refused);
      return toHex(r.key);
    };

    const channels = new Map<string, string | null>([
      // 1. Real 1014049 Open channel (opened_at = 1_064_134; max_duration / reattest / max_unconsented checked cleanly)
      [mkKey(0x01), real.openHex],
      // 2. Real 1014049 settled (Closed) channel
      [mkKey(0x02), real.settledHex],
      // 3. Synthetic Closed channel with large opening deposit -> MUST be excluded from non_closed
      [
        mkKey(0x03),
        encodeSyntheticChannel({
          agentByte: 0x31,
          minerByte: 0x41,
          escrow: 50_000_000_000_000_000_000n,
          maxDuration: 100,
          reattestEvery: 50,
          openedAt: 1_000_000,
          lastAttestedAt: 1_000_000,
          stateBytes: stateBytes.closed(),
        }),
      ],
      // 4. PendingAck strictly past deadline (ack_deadline = H - 10)
      [
        mkKey(0x04),
        encodeSyntheticChannel({
          agentByte: 0x32,
          minerByte: 0x42,
          escrow: 500n,
          maxDuration: 1000,
          reattestEvery: 200,
          openedAt: 1_063_000,
          lastAttestedAt: 1_063_000,
          stateBytes: stateBytes.pendingAck(FINALIZED_HEIGHT - 10),
        }),
      ],
      // 5. PendingAck at equality boundary (ack_deadline === H -> NOT expired)
      [
        mkKey(0x05),
        encodeSyntheticChannel({
          agentByte: 0x33,
          minerByte: 0x43,
          escrow: 200n,
          maxDuration: 1000,
          reattestEvery: 200,
          openedAt: 1_064_000,
          lastAttestedAt: 1_064_000,
          stateBytes: stateBytes.pendingAck(FINALIZED_HEIGHT),
        }),
      ],
      // 6. Settling strictly past challenge_end (challenge_end = H - 1)
      [
        mkKey(0x06),
        encodeSyntheticChannel({
          agentByte: 0x34,
          minerByte: 0x44,
          escrow: 700n,
          maxDuration: 1000,
          reattestEvery: 200,
          openedAt: 1_063_000,
          lastAttestedAt: 1_063_000,
          stateBytes: stateBytes.settling(FINALIZED_HEIGHT - 1),
        }),
      ],
      // 7. Settling at equality boundary (challenge_end === H -> NOT expired)
      [
        mkKey(0x07),
        encodeSyntheticChannel({
          agentByte: 0x35,
          minerByte: 0x45,
          escrow: 300n,
          maxDuration: 1000,
          reattestEvery: 200,
          openedAt: 1_063_000,
          lastAttestedAt: 1_063_000,
          stateBytes: stateBytes.settling(FINALIZED_HEIGHT),
        }),
      ],
      // 8. Open strictly past all three bounds (max_duration=500, reattest_every=100, openedAt=H-20000, lastAttested=H-200)
      [
        mkKey(0x08),
        encodeSyntheticChannel({
          agentByte: 0x36,
          minerByte: 0x46,
          escrow: 1_100n,
          maxDuration: 500,
          reattestEvery: 100,
          openedAt: FINALIZED_HEIGHT - 20_000,
          lastAttestedAt: FINALIZED_HEIGHT - 200,
          stateBytes: stateBytes.open(),
        }),
      ],
      // 9. Open with disabled SLA zeros (maxDuration=0, reattestEvery=0) AND at equality boundary openedAt = H - MAX_UNCONSENTED
      [
        mkKey(0x09),
        encodeSyntheticChannel({
          agentByte: 0x37,
          minerByte: 0x47,
          escrow: 1_300n,
          maxDuration: 0,
          reattestEvery: 0,
          openedAt: FINALIZED_HEIGHT - MAX_UNCONSENTED,
          lastAttestedAt: FINALIZED_HEIGHT - MAX_UNCONSENTED,
          stateBytes: stateBytes.open(),
        }),
      ],
      // 10. Open at SLA equality boundaries (openedAt+maxDuration === H, lastAttested+reattestEvery === H, openedAt = H-100)
      [
        mkKey(0x0a),
        encodeSyntheticChannel({
          agentByte: 0x38,
          minerByte: 0x48,
          escrow: 1_700n,
          maxDuration: 100,
          reattestEvery: 50,
          openedAt: FINALIZED_HEIGHT - 100,
          lastAttestedAt: FINALIZED_HEIGHT - 50,
          stateBytes: stateBytes.open(),
        }),
      ],
    ]);

    const acct = escrowAccountOf(pin)!;
    const acctKeyRes = storageKeyOf({ ...pin, pallet: "System", entry: "Account", keys: [hexBytes(acct)] });
    if (!acctKeyRes.derived) throw new Error(acctKeyRes.refused);
    const acctKeyHex = toHex(acctKeyRes.key);
    const { reply, rpcCalls } = setupMockResponder(channels, acctKeyHex, encodeAccountInfo(12_345n, 678n, 0n));

    const outDir = join(makeTempDir("stuck-rec-"), "bundle");
    const recRes = await runRecordStuckEscrow(
      (rpcUrl) => network(reply, { rpcUrl }).t,
      {
        out: outDir,
        rpc: TESTNET_RPC_URL,
        count: 20,
        chunkSize: 3,
        events: false,
        sourceSha: "92522086",
        clock: () => "2026-12-09T00:00:00.000Z",
      },
    );
    expect(recRes.code).toBe(EXIT.ok);
    expect(recRes.summary?.complete).toBe(true);
    expect(recRes.summary?.keysReturned).toBe(10);

    const pagedCall = rpcCalls.find((c) => c.method === "state_getKeysPaged");
    expect(pagedCall?.params).toEqual([
      "0x130ba67ef498736437f36679a246a7547759ccc18de172078306ca5973251a7b",
      20,
      null,
      FINALIZED_HASH,
    ]);

    const report = checkStuckEscrow(outDir);
    expect(report.schema).toBe(STUCK_ESCROW_SCHEMA);
    expect(report.expired_channels).toBeUndefined();
    expect(report.scan).toEqual({
      complete: true,
      count_limit: 20,
      keys_listed: 10,
      keys_decoded: 10,
      keys_absent: 0,
      keys_undecodable: 0,
      truncation_reason: null,
    });
    expect(report.by_state.pending_ack).toEqual({ count: 2, opening_deposit_raw: "700" });
    expect(report.by_state.settling).toEqual({ count: 2, opening_deposit_raw: "1000" });
    // Real 1014049 open channel (9990000000000000000) + synthetic 0x08 (1100) + 0x09 (1300) + 0x0a (1700)
    expect(report.by_state.open).toEqual({ count: 4, opening_deposit_raw: "9990000000000004100" });
    expect(report.by_state.closed.count).toBe(2);
    expect(report.by_state.closed.excluded_from_held).toBe(true);
    expect(report.by_state.non_closed).toEqual({ count: 8, opening_deposit_raw: "9990000000000005800" });
    expect(BigInt(report.by_state.closed.opening_deposit_raw!)).toBeGreaterThan(50_000_000_000_000_000_000n);

    // Exact deadline & Open boundary counts (strict '>' and zero-disabled checks pinned).
    expect(report.expiry_buckets.pending_ack_past_deadline).toEqual({
      count: 1,
      opening_deposit_raw: "500",
      rule_status: "deadline_field_in_state",
      rule_detail: "finalized_height > state.ack_deadline",
    });
    expect(report.expiry_buckets.settling_past_challenge_end).toEqual({
      count: 1,
      opening_deposit_raw: "700",
      rule_status: "deadline_field_in_state",
      rule_detail: "finalized_height > state.challenge_end",
    });
    expect(report.expiry_buckets.open_past_sla_max_duration).toEqual({
      count: 1,
      opening_deposit_raw: "1100",
      rule_status: "observable_boundary_runtime_rule_unknown",
      rule_detail: "sla.max_duration > 0 and finalized_height > opened_at + sla.max_duration",
    });
    expect(report.expiry_buckets.open_past_reattest_every).toEqual({
      count: 2,
      opening_deposit_raw: "9990000000000001100",
      rule_status: "observable_boundary_runtime_rule_unknown",
      rule_detail: "sla.reattest_every > 0 and finalized_height > last_attested_at + sla.reattest_every",
    });
    expect(report.expiry_buckets.open_past_max_unconsented).toEqual({
      count: 1,
      opening_deposit_raw: "1100",
      rule_status: "observable_boundary_runtime_rule_unknown",
      rule_detail: "finalized_height > opened_at + ComputeChannel.MaxUnconsentedSessionBlocks",
    });

    expect(report.escrow_account_balance.free_raw).toBe("12345");
    expect(report.totals).toBeNull();
    expect(report.totals_reason).toContain("UNKNOWN");

    // Privacy check: zero agent or miner raw hex keys appear in serialized public report or text.
    const serialized = JSON.stringify(report) + "\n" + renderStuckEscrow(report);
    expect(serialized).not.toContain("31".repeat(32));
    expect(serialized).not.toContain("41".repeat(32));
    expect(serialized).not.toContain("36".repeat(32));
    expect(serialized).not.toContain("46".repeat(32));

    // listExpiredIds: true includes sorted channel_ids (still without agent/miner addresses).
    const withIds = checkStuckEscrow(outDir, { listExpiredIds: true });
    expect(withIds.expired_channels?.length).toBe(4);
    const ids = withIds.expired_channels!.map((c) => c.channel_id);
    expect(ids).toEqual([...ids].sort());
    expect(JSON.stringify(withIds.expired_channels)).not.toContain("36".repeat(32));
  });

  it("gates recorder channels stage on complete and lets reader accept cut listings with no channels stage as UNKNOWN", async () => {
    const pin = base1014049Pin();
    const k1 = toHex((storageKeyOf({ ...pin, pallet: "ComputeChannel", entry: "Channels", keys: [fill32(0x11)] }) as { derived: true; key: Uint8Array }).key);
    const k2 = toHex((storageKeyOf({ ...pin, pallet: "ComputeChannel", entry: "Channels", keys: [fill32(0x12)] }) as { derived: true; key: Uint8Array }).key);
    const v = encodeSyntheticChannel({
      agentByte: 0x31,
      minerByte: 0x41,
      escrow: 500n,
      maxDuration: 100,
      reattestEvery: 50,
      openedAt: 1_000_000,
      lastAttestedAt: 1_000_000,
      stateBytes: stateBytes.pendingAck(1_000_100),
    });
    const channels = new Map<string, string | null>([[k1, v], [k2, v]]);
    const acct = escrowAccountOf(pin)!;
    const acctKeyHex = toHex((storageKeyOf({ ...pin, pallet: "System", entry: "Account", keys: [hexBytes(acct)] }) as { derived: true; key: Uint8Array }).key);
    const { reply, rpcCalls } = setupMockResponder(channels, acctKeyHex, encodeAccountInfo(500n, 0n, 0n));

    const outDir = join(makeTempDir("stuck-trunc-"), "bundle");
    const recRes = await runRecordStuckEscrow(
      (rpcUrl) => network(reply, { rpcUrl }).t,
      { out: outDir, rpc: TESTNET_RPC_URL, count: 2, chunkSize: 10, events: false, sourceSha: null, clock: () => "2026-12-09T00:00:00.000Z" },
    );
    expect(recRes.code).toBe(EXIT.ok);
    expect(recRes.summary?.complete).toBe(false);
    // A cut listing must not start a channels stage or issue state_queryStorageAt.
    expect(rpcCalls.filter((c) => c.method === "state_queryStorageAt")).toHaveLength(0);
    expect(recRes.summary?.runs.some((r) => r === "channels" || r.startsWith("channels-"))).toBe(false);

    // Reader must accept a cut listing that has no channels stage, leaving aggregates UNKNOWN.
    const report = checkStuckEscrow(outDir, { listExpiredIds: true });
    expect(report.scan.complete).toBe(false);
    expect(report.scan.keys_listed).toBe(2);
    expect(report.scan.keys_decoded).toBe(0);
    expect(report.scan.truncation_reason).toContain("full count (2)");
    expect(report.by_state.non_closed).toEqual({ count: null, opening_deposit_raw: null });
    expect(report.by_state.pending_ack).toEqual({ count: null, opening_deposit_raw: null });
    expect(report.expiry_buckets.pending_ack_past_deadline.count).toBeNull();
    expect(report.expiry_buckets.pending_ack_past_deadline.opening_deposit_raw).toBeNull();
    expect(report.expired_channels).toBeUndefined();
    expect(renderStuckEscrow(report)).toContain("UNKNOWN");
  });

  it("fails closed to UNKNOWN when listed keys return absent at F or channel bytes fail decode", async () => {
    const pin = base1014049Pin();
    const k1 = toHex((storageKeyOf({ ...pin, pallet: "ComputeChannel", entry: "Channels", keys: [fill32(0x11)] }) as { derived: true; key: Uint8Array }).key);
    const acct = escrowAccountOf(pin)!;
    const acctKeyHex = toHex((storageKeyOf({ ...pin, pallet: "System", entry: "Account", keys: [hexBytes(acct)] }) as { derived: true; key: Uint8Array }).key);

    // 1. A listed key absent at the same block F must leave aggregates UNKNOWN.
    const absentDir = join(makeTempDir("stuck-abs-"), "bundle");
    const rAbs = setupMockResponder(new Map([[k1, null]]), acctKeyHex, encodeAccountInfo(0n, 0n, 0n));
    const recAbs = await runRecordStuckEscrow(
      (rpcUrl) => network(rAbs.reply, { rpcUrl }).t,
      { out: absentDir, rpc: TESTNET_RPC_URL, count: 10, chunkSize: 10, events: false, sourceSha: null, clock: () => "2026-12-09T00:00:00.000Z" },
    );
    expect(recAbs.code).toBe(EXIT.ok);
    const repAbs = checkStuckEscrow(absentDir, { listExpiredIds: true });
    expect(repAbs.scan.complete).toBe(false);
    expect(repAbs.scan.keys_absent).toBe(1);
    expect(repAbs.scan.truncation_reason).toContain("absent");
    expect(repAbs.by_state.non_closed).toEqual({ count: null, opening_deposit_raw: null });
    expect(repAbs.expired_channels).toBeUndefined();

    // 2. Undecodable bytes must leave aggregates UNKNOWN.
    const badDir = join(makeTempDir("stuck-undec-"), "bundle");
    const rBad = setupMockResponder(new Map([[k1, "0xdeadbeef"]]), acctKeyHex, encodeAccountInfo(0n, 0n, 0n));
    const recBad = await runRecordStuckEscrow(
      (rpcUrl) => network(rBad.reply, { rpcUrl }).t,
      { out: badDir, rpc: TESTNET_RPC_URL, count: 10, chunkSize: 10, events: false, sourceSha: null, clock: () => "2026-12-09T00:00:00.000Z" },
    );
    expect(recBad.code).toBe(EXIT.ok);
    const repBad = checkStuckEscrow(badDir);
    expect(repBad.scan.complete).toBe(false);
    expect(repBad.scan.keys_undecodable).toBe(1);
    expect(repBad.scan.truncation_reason).toContain("failed decode");
    expect(repBad.by_state.non_closed).toEqual({ count: null, opening_deposit_raw: null });
  });

  it("refuses key rebuild failure, nested sum tamper, provenance mismatch, extra channel keys, and invalid listing/layout", async () => {
    const pin = base1014049Pin();
    const k1 = toHex((storageKeyOf({ ...pin, pallet: "ComputeChannel", entry: "Channels", keys: [fill32(0x11)] }) as { derived: true; key: Uint8Array }).key);
    const k2 = toHex((storageKeyOf({ ...pin, pallet: "ComputeChannel", entry: "Channels", keys: [fill32(0x12)] }) as { derived: true; key: Uint8Array }).key);
    const v1 = encodeSyntheticChannel({
      agentByte: 0x31,
      minerByte: 0x41,
      escrow: 500n,
      maxDuration: 100,
      reattestEvery: 50,
      openedAt: 1_000_000,
      lastAttestedAt: 1_000_000,
      stateBytes: stateBytes.pendingAck(FINALIZED_HEIGHT - 1),
    });
    const acct = escrowAccountOf(pin)!;
    const acctKeyHex = toHex((storageKeyOf({ ...pin, pallet: "System", entry: "Account", keys: [hexBytes(acct)] }) as { derived: true; key: Uint8Array }).key);
    const { reply } = setupMockResponder(new Map([[k1, v1]]), acctKeyHex, encodeAccountInfo(0n, 0n, 0n));

    const freshBundle = async (label: string): Promise<string> => {
      const sub = join(makeTempDir(label), "b");
      const res = await runRecordStuckEscrow(
        (rpcUrl) => network(reply, { rpcUrl }).t,
        { out: sub, rpc: TESTNET_RPC_URL, count: 10, chunkSize: 10, events: false, sourceSha: null, clock: () => "2026-12-09T00:00:00.000Z" },
      );
      expect(res.code).toBe(EXIT.ok);
      return sub;
    };

    // 1. Corrupt key digest byte -> byte-for-byte storageKeyOf rebuild MUST catch it.
    const subRebuild = await freshBundle("stuck-badkey-");
    const bogusKey = k1.slice(0, 68) + (k1.slice(68, 70) === "ff" ? "00" : "ff") + k1.slice(70);
    for (const rel of ["runs/keys/tape.jsonl", "runs/channels/tape.jsonl", "lists/channels.json"]) {
      const p = join(subRebuild, rel);
      writeFileSync(p, readFileSync(p, "utf8").split(k1).join(bogusKey));
    }
    resealStage(subRebuild, "keys");
    resealStage(subRebuild, "channels");
    resealBundleTop(subRebuild);
    expect(() => checkStuckEscrow(subRebuild)).toThrow(/storageKeyOf rebuild/);

    // 2. Tamper bundle.json without updating SHA256SUMS -> verifyBundleSums catches it.
    const subNoSeal = await freshBundle("stuck-tamper-");
    const bNoSeal = JSON.parse(readFileSync(join(subNoSeal, "bundle.json"), "utf8")) as Record<string, unknown>;
    bNoSeal.keys_returned = 99;
    writeFileSync(join(subNoSeal, "bundle.json"), JSON.stringify(bNoSeal, null, 2) + "\n");
    expect(() => checkStuckEscrow(subNoSeal)).toThrow(/top-level SHA256SUMS mismatch/);

    // 3. Re-sealed bundle.json with incorrect provenance must be refused.
    const provMut: [string, unknown][] = [
      ["schema", "wrong/schema"],
      ["rpc", DEVNET_RPC_URL],
      ["network", "devnet"],
      ["genesis", PARENT_HASH],
      ["finalized_height", FINALIZED_HEIGHT + 1],
      ["finalized_hash", PARENT_HASH],
      ["parent_hash", FINALIZED_HASH],
      ["count_limit", 99],
      ["keys_returned", 99],
      ["complete", false],
    ];
    const subProv = await freshBundle("stuck-prov-");
    const origBundleText = readFileSync(join(subProv, "bundle.json"), "utf8");
    for (const [field, badVal] of provMut) {
      const doc = JSON.parse(origBundleText) as Record<string, unknown>;
      doc[field] = badVal;
      writeFileSync(join(subProv, "bundle.json"), JSON.stringify(doc, null, 2) + "\n");
      resealBundleTop(subProv);
      expect(() => checkStuckEscrow(subProv)).toThrow();
    }

    // 4. Extra unlisted key queried in channels stage -> rejected (valueByKey.size !== channelKeys.length).
    const subExtraKey = await freshBundle("stuck-xkey-");
    mutateSingleCallStage(subExtraKey, "channels", (rec, listCall) => {
      rec.request.params[0] = [k1, k2];
      listCall.params[0] = [k1, k2];
      rec.answer.result = [{ block: FINALIZED_HASH, changes: [[k1, v1], [k2, null]] }];
    });
    expect(() => checkStuckEscrow(subExtraKey)).toThrow(/queried 2 keys, expected 1/);

    // 5. keys stage RULES violations: non-null startKey, count > 1000, wrong prefix, wrong blockHash, duplicate key, >count, bad length.
    for (const kind of ["start", "count", "prefix", "block", "dup", "len"] as const) {
      const s = await freshBundle(`stuck-k-${kind}-`);
      mutateSingleCallStage(s, "keys", (rec, listCall) => {
        if (kind === "start") {
          rec.request.params[2] = k1;
          listCall.params[2] = k1;
        } else if (kind === "count") {
          rec.request.params[1] = 1001;
          listCall.params[1] = 1001;
        } else if (kind === "prefix") {
          rec.request.params[0] = PARENT_HASH;
          listCall.params[0] = PARENT_HASH;
        } else if (kind === "block") {
          rec.request.params[3] = PARENT_HASH;
          listCall.params[3] = PARENT_HASH;
        } else if (kind === "dup") {
          rec.answer.result = [k1, k1];
        } else {
          rec.answer.result = ["0x1234"];
        }
      });
      if (kind === "count" || kind === "dup") {
        const bd = JSON.parse(readFileSync(join(s, "bundle.json"), "utf8")) as Record<string, unknown>;
        if (kind === "count") bd.count_limit = 1001;
        if (kind === "dup") bd.keys_returned = 2;
        writeFileSync(join(s, "bundle.json"), JSON.stringify(bd, null, 2) + "\n");
        resealBundleTop(s);
      }
      if (kind === "count") {
        expect(() => checkStuckEscrow(s)).toThrow(/1\.\.1000/);
      } else if (kind === "dup") {
        expect(() => checkStuckEscrow(s)).toThrow(/duplicate key in listing/);
      } else {
        expect(() => checkStuckEscrow(s)).toThrow();
      }
    }

    // 6. Complete non-empty listing missing channels stage -> refuses cleanly.
    const subNoChan = await freshBundle("stuck-nochan-");
    const bdNoChan = JSON.parse(readFileSync(join(subNoChan, "bundle.json"), "utf8")) as { runs: string[] };
    expect(STUCK_ESCROW_BUNDLE_SCHEMA).toBe("flop-observatory/stuck-escrow-bundle@0");
    bdNoChan.runs = bdNoChan.runs.filter((r) => r !== "channels");
    writeFileSync(join(subNoChan, "bundle.json"), JSON.stringify(bdNoChan, null, 2) + "\n");
    rmSync(join(subNoChan, "lists/channels.json"));
    rmSync(join(subNoChan, "runs/channels"), { recursive: true, force: true });
    resealBundleTop(subNoChan);
    expect(() => checkStuckEscrow(subNoChan)).toThrow(/missing channels stage/);

    // 7. Symlink or unexpected file inside bundle -> collectBundleFiles refuses.
    const subSym = await freshBundle("stuck-sym-");
    const symTarget = join(makeTempDir("stuck-sym-tgt-"), "bundle.json");
    writeFileSync(symTarget, readFileSync(join(subSym, "bundle.json")));
    rmSync(join(subSym, "bundle.json"));
    symlinkSync(symTarget, join(subSym, "bundle.json"));
    expect(() => checkStuckEscrow(subSym)).toThrow(/regular non-symlink/);

    const subUnexpected = await freshBundle("stuck-unexp-");
    writeFileSync(join(subUnexpected, "unexpected-extra"), "x\n");
    expect(() => checkStuckEscrow(subUnexpected)).toThrow(/unexpected entry/);
  });

  it("enforces recorder bounds, handles >64 batch calls via multi-stage split and --events yes, and wires CLI", async () => {
    expect(parseRecordStuckEscrowArgs([])).toContain("missing --out");
    expect(parseRecordStuckEscrowArgs(["--out", "/tmp/x", "--count", "1001"])).toContain("1 and 1000");
    expect(parseRecordStuckEscrowArgs(["--out", "/tmp/x", "--chunk-size", "0"])).toContain("1 and 64");
    expect(parseRecordStuckEscrowArgs(["--out", "/tmp/x", "--chunk-size", "65"])).toContain("1 and 64");
    expect(parseRecordStuckEscrowArgs(["--out", "/tmp/x", "--rpc", DEVNET_RPC_URL])).toContain("not the testnet rpc");
    expect(parseRecordStuckEscrowArgs(["--out", "/tmp/x", "--events", "maybe"])).toContain("yes or no");
    const ok = parseRecordStuckEscrowArgs(["--out", "/tmp/x"]);
    expect(typeof ok).toBe("object");
    if (typeof ok === "object") {
      expect(ok.count).toBe(1000);
      expect(ok.chunkSize).toBe(32);
      expect(ok.rpc).toBe(TESTNET_RPC_URL);
      expect(ok.events).toBe(false);
    }

    const pin = base1014049Pin();
    const acct = escrowAccountOf(pin)!;
    const acctKeyHex = toHex((storageKeyOf({ ...pin, pallet: "System", entry: "Account", keys: [hexBytes(acct)] }) as { derived: true; key: Uint8Array }).key);
    const noopTransport = () => {
      throw new Error("should not open transport");
    };

    const rBadCount = await runRecordStuckEscrow(noopTransport, {
      out: makeTempDir("rec-badc-"),
      rpc: TESTNET_RPC_URL,
      count: 1001,
      chunkSize: 32,
      events: false,
      sourceSha: null,
      clock: () => "2026-12-09T00:00:00.000Z",
    });
    expect(rBadCount.code).toBe(EXIT.usage);

    const rBadRpc = await runRecordStuckEscrow(noopTransport, {
      out: makeTempDir("rec-badr-"),
      rpc: DEVNET_RPC_URL,
      count: 10,
      chunkSize: 32,
      events: false,
      sourceSha: null,
      clock: () => "2026-12-09T00:00:00.000Z",
    });
    expect(rBadRpc.code).toBe(EXIT.usage);

    // headHeightHash !== finalizedHash refused during recordStage("head").
    const badHead = setupMockResponder(new Map(), acctKeyHex, encodeAccountInfo(0n, 0n, 0n), { headHeightHash: PARENT_HASH });
    const rBadHead = await runRecordStuckEscrow(
      (rpcUrl) => network(badHead.reply, { rpcUrl }).t,
      { out: join(makeTempDir("rec-badh-"), "b"), rpc: TESTNET_RPC_URL, count: 10, chunkSize: 10, events: false, sourceSha: null, clock: () => "2026-12-09T00:00:00.000Z" },
    );
    expect(rBadHead.code).toBe(EXIT.crashed);
    expect(rBadHead.reason).toContain("disagrees with finalized head");

    // Multi-stage splitting (65 keys with chunkSize=1 -> 65 batch calls -> channels-000 + channels-001) + --events yes!
    const manyChannels = new Map<string, string | null>();
    const vClosed = encodeSyntheticChannel({
      agentByte: 0x31,
      minerByte: 0x41,
      escrow: 10n,
      maxDuration: 100,
      reattestEvery: 50,
      openedAt: 1_000_000,
      lastAttestedAt: 1_000_000,
      stateBytes: stateBytes.closed(),
    });
    for (let idx = 1; idx <= 65; idx++) {
      const kr = storageKeyOf({ ...pin, pallet: "ComputeChannel", entry: "Channels", keys: [id32(idx)] });
      if (!kr.derived) throw new Error(kr.refused);
      manyChannels.set(toHex(kr.key), vClosed);
    }
    const multiMock = setupMockResponder(manyChannels, acctKeyHex, encodeAccountInfo(123n, 0n, 0n));
    const multiDir = join(makeTempDir("stuck-multi-"), "bundle");
    const recMulti = await runRecordStuckEscrow(
      (rpcUrl) => network(multiMock.reply, { rpcUrl }).t,
      { out: multiDir, rpc: TESTNET_RPC_URL, count: 100, chunkSize: 1, events: true, sourceSha: null, clock: () => "2026-12-09T00:00:00.000Z" },
    );
    expect(recMulti.code).toBe(EXIT.ok);
    expect(recMulti.summary?.runs).toContain("channels-000");
    expect(recMulti.summary?.runs).toContain("channels-001");
    expect(recMulti.summary?.runs).toContain("block-events");

    const repMulti = checkStuckEscrow(multiDir);
    expect(repMulti.scan.complete).toBe(true);
    expect(repMulti.scan.keys_listed).toBe(65);
    expect(repMulti.by_state.closed.count).toBe(65);
    expect(repMulti.by_state.non_closed).toEqual({ count: 0, opening_deposit_raw: "0" });

    // CLI dispatcher tests for check-stuck-escrow and record-stuck-escrow error handling.
    const badNet = await runCliInProcess("check-stuck-escrow", "--recording", multiDir, "--network", "devnet");
    expect(badNet.exits[0]).toBe(2);
    expect(badNet.err).toContain("check-stuck-escrow requires a testnet recording");

    const badFmt = await runCliInProcess("check-stuck-escrow", "--recording", multiDir, "--format", "yaml");
    expect(badFmt.exits[0]).toBe(2);
    expect(badFmt.err).toContain("expected text or json output");

    const okText = await runCliInProcess("check-stuck-escrow", "--recording", multiDir, "--format", "text");
    expect(okText.exits).toEqual([]);
    expect(okText.out).toContain("Stuck-escrow check (testnet");

    const nonEmptyCliDir = makeTempDir("cli-rec-");
    writeFileSync(join(nonEmptyCliDir, "marker.txt"), "keep\n");
    const badRecCli = await runCliInProcess("record-stuck-escrow", "--out", nonEmptyCliDir);
    expect(badRecCli.exits[0]).toBe(EXIT.usage);
    expect(badRecCli.err).toContain("is not empty");
  });
});
