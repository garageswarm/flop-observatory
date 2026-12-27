// Offline single-block voucher checker and recorder tests covering:
// 1. Legacy pre-1014042 fixtures (396572, 318078) report unsupported runtime and pre-448897 notice, never 0.
// 2. Unaccompanied 1014042 bundles (456258, 461430) report runtimeSupport with UNKNOWN issuance/campaign fields.
// 3. Complete 1014042 voucher bundles verify Agent buyer + MinerInferenceFee/MinerBlockReward miner separately.
// 4. RetainedMint.VoucherMintSkipped, shared extrinsics, unpaired issuances, swapped earning sources,
//    inactive/closed/paused/pre-cutoff/wrong-chain/expired campaigns, frozen/held assets, balance delta mismatch,
//    ambiguous agent === miner identity, and record-payment optional voucher-state + voucher-instruments stages.
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { NEXT_FEE_MULTIPLIER_KEY } from "../src/channel-cost/recordings.js";
import { feedText } from "../src/feed.js";
import { resetAttempts } from "../src/guard.js";
import { checkPayment, renderPayment } from "../src/payment-check.js";
import {
  ANNOUNCED_VOUCHER_START_BLOCK,
  checkPaymentVoucher,
  scaleUtf8Bytes,
} from "../src/payment-voucher.js";
import { defaultPlanner, TESTNET_RPC_URL, parseRecordPaymentArgs, runRecordPayment } from "../src/record-payment.js";
import { EXIT } from "../src/run-command.js";
import * as block from "../src/scale/block.js";
import { storageKeyOf } from "../src/scale/block.js";
import * as shape from "../src/scale/shape.js";
import type { BlockEvent } from "../src/scale/events.js";
import { canonicalJson } from "../src/store.js";
import type { Transport } from "../src/transport.js";
import { UPGRADE_KEYS } from "../src/upgrade-watch.js";
import { network, type Reply } from "./helpers/answering.js";
import { cat, str, u32 } from "./helpers/scale-write.js";

const OBS_ROOT = new URL("../", import.meta.url).pathname;
const FIXTURES_DIR = join(OBS_ROOT, "fixtures");
const SHAPE_42_TEXT = readFileSync(join(OBS_ROOT, "shapes/flop-testnet-1014042.json"), "utf8");
const SHAPE_47_TEXT = readFileSync(join(OBS_ROOT, "shapes/flop-testnet-1014047.json"), "utf8");

const CH396572 = "0x8ac17ccf172a18e70cf47e93b5885acfb48f21233b9fbbcef8f39b623ea414d9";
const CH318078 = "0xf7baf1ba6dbcedc32cf3a67e370c2260d295bc2a59539487811065c52f638179";
const CH456258 = "0xb9cf90c5cbe33c93aa50e8d97bb270efb78a38e130cfa8ff4095f572aea7f6ba";
const CH461430 = "0x39a494d0f666f033ab8f2a067b9e9791f930406d6db4d37e053a341c23416456";
const CH755675 = "0xf3664ec245dbc1d4dba1be941c8ca61df4f9a805f30d4adc1c8b439f057d39d0";

const INST_AGENT = "0x9eeb574d95c5fec6786b691f65a4b78ca519c5241883113a15418f44f7f076ee";
const INST_MINER_BLOCK = "0x" + "dd".repeat(32);
const INST_MINER_INF = "0xc0c7530b3840cb2e29ac8714fda06d6c1f353bcc20e2dbb156693c772bb4ad14";
const BUYER_456 = "0x45b8d58ee084cf65748ad49dae7972e5e26bbbee2253cd9faf22445f8afb8cd2";
const MINER_456 = "0xa0c6f0fda293fcd7fa6367ac5637a25a48bf1f268fda811faec5f2a7582a514f";
const CLOCK = () => "2026-12-04T08:00:00.000Z";

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.restoreAllMocks();
  resetAttempts();
});

afterAll(() => {
  for (const d of tempDirs) rmSync(d, { recursive: true, force: true });
});

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function hexBytes(hex: string): Uint8Array {
  return Uint8Array.from(Buffer.from(hex.slice(2), "hex"));
}

function bytesHex(bytes: Uint8Array): string {
  return "0x" + Buffer.from(bytes).toString("hex");
}

function leUnsigned(value: bigint, width: number): Uint8Array {
  const out = new Uint8Array(width);
  let rest = value;
  for (let i = 0; i < width; i++) {
    out[i] = Number(rest & 0xffn);
    rest >>= 8n;
  }
  return out;
}

function copyFixture(name: string): string {
  const dir = makeTempDir("obs-voucher-");
  cpSync(join(FIXTURES_DIR, name), dir, { recursive: true });
  return dir;
}

interface FixturePinEnv {
  genesis: string;
  blockHash: string;
  parentHash: string;
  height: number;
  metadataBytes: Uint8Array;
  lruBytes: Uint8Array;
  answers: Map<string, unknown>;
}

function loadBundleEnv(name: string, suffix: string, blockRun = `block-${suffix}`): FixturePinEnv {
  const dir = join(FIXTURES_DIR, name);
  const answers = new Map<string, unknown>();
  for (const runName of readdirSync(join(dir, "runs")).sort()) {
    const rows = readFileSync(join(dir, "runs", runName, "tape.jsonl"), "utf8")
      .trimEnd()
      .split("\n")
      .slice(1)
      .map((l) => JSON.parse(l) as { request: { method: string; params: unknown[] }; answer: { result: unknown } });
    for (const r of rows) {
      answers.set(JSON.stringify([r.request.method, r.request.params]), r.answer.result);
    }
  }
  const blockRows = readFileSync(join(dir, `runs/${blockRun}/tape.jsonl`), "utf8")
    .trimEnd()
    .split("\n")
    .slice(1)
    .map((l) => JSON.parse(l) as { request: { method: string; params: unknown[] }; answer: { result: unknown } });
  const hdrRow = blockRows.find((r) => r.request.method === "chain_getHeader")!;
  const blockHash = hdrRow.request.params[0] as string;
  const hdr = hdrRow.answer.result as { parentHash: string; number: string };
  const parentHash = hdr.parentHash;
  const height = Number(hdr.number);
  const genesis = answers.get(JSON.stringify(["chain_getBlockHash", [0]])) as string;
  const finalizedHead = answers.get(JSON.stringify(["chain_getFinalizedHead", []])) as string;
  answers.set(JSON.stringify(["chain_getBlockHash", [height - 1]]), parentHash);
  answers.set(JSON.stringify(["chain_getHeader", [finalizedHead]]), {
    number: `0x${(height + 1000).toString(16)}`,
    parentHash: "0x" + "1".repeat(64),
  });
  const nextFeeKey = JSON.stringify(["state_getStorage", [NEXT_FEE_MULTIPLIER_KEY, parentHash]]);
  if (!answers.has(nextFeeKey)) {
    answers.set(nextFeeKey, null);
  }
  const metaHex = answers.get(JSON.stringify(["state_getMetadata", [parentHash]])) as string;
  const lruHex = blockRows.find(
    (r) => r.request.method === "state_getStorage" && r.request.params[0] === UPGRADE_KEYS.lastRuntimeUpgrade,
  )!.answer.result as string;
  // The fixtures were recorded before the parent's marker was asked for. Parent and block ran one runtime.
  answers.set(JSON.stringify(["state_getStorage", [UPGRADE_KEYS.lastRuntimeUpgrade, parentHash]]), lruHex);
  return {
    genesis,
    blockHash,
    parentHash,
    height,
    metadataBytes: hexBytes(metaHex),
    lruBytes: hexBytes(lruHex),
    answers,
  };
}

function keyHexFor(
  env: FixturePinEnv,
  pallet: string,
  entry: string,
  keys: readonly Uint8Array[],
  specVersion = 1014042,
  shapeText = SHAPE_42_TEXT,
): string {
  const res = storageKeyOf({
    specName: "flop-testnet",
    specVersion,
    genesisHash: env.genesis,
    metadata: env.metadataBytes,
    lastRuntimeUpgrade: env.lruBytes,
    shapeText,
    pallet,
    entry,
    keys,
  });
  if (!res.derived) throw new Error(res.refused);
  return bytesHex(res.key);
}

function writeSealedStage(
  bundleDir: string,
  runName: string,
  entries: readonly { keyHex: string; hash: string; result: unknown; why?: string }[],
): void {
  const calls = entries.map((e, i) => ({
    method: "state_getStorage",
    params: [e.keyHex, e.hash],
    why: e.why ?? `synthetic voucher call ${i}`,
  }));
  const listText = feedText({ schema: "flop-observatory/requests@0", calls });
  const tapeLines = [
    canonicalJson({ schema: "flop-observatory/tape@0" }),
    ...calls.map((c, seq) =>
      canonicalJson({
        answer: { result: entries[seq]!.result },
        request: { kind: "rpc", method: c.method, params: c.params },
        seq,
      }),
    ),
  ];
  const tapeText = tapeLines.join("\n") + "\n";
  const runText = feedText({
    schema: "flop-observatory/record-run@0",
    started_at: CLOCK(),
    ended_at: CLOCK(),
    source_sha: null,
    endpoint: `rpc ${TESTNET_RPC_URL}`,
    request_list_sha256: sha256(listText),
    calls: { asked: calls.length, answered: calls.length, failed: 0 },
    exit_code: 0,
    exit_reason: `every call was made and recorded: ${calls.length} answered, 0 failed on the way`,
  });
  const sumsText = `${sha256(runText)}  run.json\n${sha256(tapeText)}  tape.jsonl\n`;
  writeFileSync(join(bundleDir, "lists", `${runName}.json`), listText);
  mkdirSync(join(bundleDir, "runs", runName), { recursive: true });
  writeFileSync(join(bundleDir, "runs", runName, "run.json"), runText);
  writeFileSync(join(bundleDir, "runs", runName, "tape.jsonl"), tapeText);
  writeFileSync(join(bundleDir, "runs", runName, "SHA256SUMS"), sumsText);
}

function encodeDeployment(genesisHex: string, envIdx: 0 | 1 | 2 | 3, instruments: readonly [string, string, string]): Uint8Array {
  return cat(
    hexBytes(genesisHex),
    hexBytes("0x" + "11".repeat(32)),
    new Uint8Array([envIdx]),
    hexBytes("0x" + "22".repeat(32)),
    hexBytes("0x" + "33".repeat(32)),
    hexBytes(instruments[0]),
    hexBytes(instruments[1]),
    hexBytes(instruments[2]),
  );
}

function encodeDescriptor(genesisHex: string, sourceIdx: 0 | 1 | 2, modeIdx: 0 | 1): string {
  return bytesHex(
    cat(
      hexBytes(genesisHex),
      hexBytes("0x" + "11".repeat(32)),
      hexBytes("0x" + "77".repeat(32)),
      hexBytes("0x" + "22".repeat(32)),
      hexBytes("0x" + "33".repeat(32)),
      u32(1),
      new Uint8Array([sourceIdx]),
      new Uint8Array([modeIdx]),
      hexBytes("0x" + "44".repeat(32)),
      u32(1),
      hexBytes("0x" + "55".repeat(32)),
      leUnsigned(1_000_000_000_000_000_000n, 16),
      hexBytes("0x" + "66".repeat(32)),
      u32(1),
    ),
  );
}

function encodeAssetDetails(statusIdx: 0 | 1 | 2, minBalance = 1n): string {
  const acct = new Uint8Array(32).fill(0x01);
  return bytesHex(
    cat(
      acct,
      acct,
      acct,
      acct,
      leUnsigned(50_000_000_000_000_000_000n, 16),
      leUnsigned(0n, 16),
      leUnsigned(minBalance, 16),
      new Uint8Array([1]),
      u32(2),
      u32(2),
      u32(0),
      new Uint8Array([statusIdx]),
    ),
  );
}

function encodeAssetMetadata(name: string, symbol: string, decimals = 18): string {
  return bytesHex(cat(leUnsigned(0n, 16), str(name), str(symbol), new Uint8Array([decimals, 0])));
}

function encodeAssetAccount(balance: bigint, statusIdx: 0 | 1 | 2): string {
  return bytesHex(cat(leUnsigned(balance, 16), new Uint8Array([statusIdx]), new Uint8Array([1])));
}

function encodeCampaignActive(genesisHex: string, envIdx: 0 | 1 | 2 | 3, activatedAt: bigint, expiresAt: bigint): string {
  return bytesHex(
    cat(
      new Uint8Array([1]),
      encodeDeployment(genesisHex, envIdx, [INST_AGENT, INST_MINER_BLOCK, INST_MINER_INF]),
      leUnsigned(activatedAt, 8),
      leUnsigned(expiresAt, 8),
    ),
  );
}

function encodeCampaignClosed(genesisHex: string, envIdx: 0 | 1 | 2 | 3, reasonIdx: 0 | 1): string {
  return bytesHex(
    cat(
      new Uint8Array([2]),
      encodeDeployment(genesisHex, envIdx, [INST_AGENT, INST_MINER_BLOCK, INST_MINER_INF]),
      leUnsigned(1_700_000_000_000n, 8),
      leUnsigned(1_800_000_000_000n, 8),
      new Uint8Array([reasonIdx]),
    ),
  );
}

function encodePauseInfo(reason: string, activatedAt: number, expiresAt: number): string {
  return bytesHex(cat(str(reason), u32(activatedAt), u32(expiresAt)));
}

interface HappyOverrides {
  campaignHex?: string | null;
  observedHex?: string | null;
  timestampHex?: string | null;
  cutoffHex?: string | null;
  bootCfgHex?: string | null;
  bootAtHex?: string | null;
  globalPauseHex?: string | null;
  rmPauseHex?: string | null;
  ledgerPauseHex?: string | null;
  agentDescHex?: string | null;
  minerDescHex?: string | null;
  buyerAssetHex?: string | null;
  buyerMetaHex?: string | null;
  buyerBeforeHex?: string | null;
  buyerAfterHex?: string | null;
  buyerHoldHex?: string | null;
  minerAssetHex?: string | null;
  minerMetaHex?: string | null;
  minerBeforeHex?: string | null;
  minerAfterHex?: string | null;
  minerHoldHex?: string | null;
  dropMinerBefore?: boolean;
}

function build1014042VoucherBundle(overrides: HappyOverrides = {}): { dir: string; env: FixturePinEnv } {
  const dir = copyFixture("payment-456258-with-channel");
  const env = loadBundleEnv("payment-456258-with-channel", "456258");
  const cfgBytes = cat(
    encodeDeployment(env.genesis, 3, [INST_AGENT, INST_MINER_BLOCK, INST_MINER_INF]),
    hexBytes(encodeDescriptor(env.genesis, 0, 0)),
    hexBytes(encodeDescriptor(env.genesis, 1, 0)),
    hexBytes(encodeDescriptor(env.genesis, 2, 1)),
  );
  const stateEntries = [
    {
      keyHex: keyHexFor(env, "Campaign", "Campaign", []),
      hash: env.blockHash,
      result:
        overrides.campaignHex !== undefined
          ? overrides.campaignHex
          : encodeCampaignActive(env.genesis, 3, 1_700_000_000_000n, 1_800_000_000_000n),
    },
    {
      keyHex: keyHexFor(env, "Campaign", "ObservedTime", []),
      hash: env.blockHash,
      result:
        overrides.observedHex !== undefined
          ? overrides.observedHex
          : bytesHex(cat(u32(456258), leUnsigned(1_700_050_000_000n, 8))),
    },
    {
      keyHex: keyHexFor(env, "Timestamp", "Now", []),
      hash: env.blockHash,
      result:
        overrides.timestampHex !== undefined
          ? overrides.timestampHex
          : bytesHex(leUnsigned(1_700_050_006_000n, 8)),
    },
    {
      keyHex: keyHexFor(env, "RetainedMint", "Cutoff", []),
      hash: env.blockHash,
      result: overrides.cutoffHex !== undefined ? overrides.cutoffHex : bytesHex(u32(452449)),
    },
    {
      keyHex: keyHexFor(env, "RetainedBootstrap", "Configuration", []),
      hash: env.blockHash,
      result: overrides.bootCfgHex !== undefined ? overrides.bootCfgHex : bytesHex(cfgBytes),
    },
    {
      keyHex: keyHexFor(env, "RetainedBootstrap", "BootstrappedAt", []),
      hash: env.blockHash,
      result: overrides.bootAtHex !== undefined ? overrides.bootAtHex : bytesHex(u32(452448)),
    },
    {
      keyHex: keyHexFor(env, "EmergencyPause", "GlobalPause", []),
      hash: env.blockHash,
      result: overrides.globalPauseHex !== undefined ? overrides.globalPauseHex : null,
    },
    {
      keyHex: keyHexFor(env, "EmergencyPause", "PausedPallets", [scaleUtf8Bytes("RetainedMint")]),
      hash: env.blockHash,
      result: overrides.rmPauseHex !== undefined ? overrides.rmPauseHex : null,
    },
    {
      keyHex: keyHexFor(env, "EmergencyPause", "PausedPallets", [scaleUtf8Bytes("Ledger")]),
      hash: env.blockHash,
      result: overrides.ledgerPauseHex !== undefined ? overrides.ledgerPauseHex : null,
    },
  ];
  writeSealedStage(dir, "voucher-state-456258", stateEntries);

  const instAgentBytes = hexBytes(INST_AGENT);
  const instMinerBytes = hexBytes(INST_MINER_INF);
  const buyerBytes = hexBytes(BUYER_456);
  const minerBytes = hexBytes(MINER_456);
  const instEntries = [
    {
      keyHex: keyHexFor(env, "Ledger", "Instruments", [instAgentBytes]),
      hash: env.blockHash,
      result: overrides.agentDescHex !== undefined ? overrides.agentDescHex : encodeDescriptor(env.genesis, 0, 0),
    },
    {
      keyHex: keyHexFor(env, "Assets", "Asset", [instAgentBytes]),
      hash: env.blockHash,
      result: overrides.buyerAssetHex !== undefined ? overrides.buyerAssetHex : encodeAssetDetails(0),
    },
    {
      keyHex: keyHexFor(env, "Assets", "Metadata", [instAgentBytes]),
      hash: env.blockHash,
      result: overrides.buyerMetaHex !== undefined ? overrides.buyerMetaHex : encodeAssetMetadata("Agent Test Voucher", "TVA"),
    },
    {
      keyHex: keyHexFor(env, "Assets", "Account", [instAgentBytes, buyerBytes]),
      hash: env.parentHash,
      result: overrides.buyerBeforeHex !== undefined ? overrides.buyerBeforeHex : encodeAssetAccount(1_000_000_000_000_000_000n, 0),
    },
    {
      keyHex: keyHexFor(env, "Assets", "Account", [instAgentBytes, buyerBytes]),
      hash: env.blockHash,
      result: overrides.buyerAfterHex !== undefined ? overrides.buyerAfterHex : encodeAssetAccount(4_500_000_000_000_000_000n, 0),
    },
    {
      keyHex: keyHexFor(env, "Holder", "BalancesOnHold", [instAgentBytes, buyerBytes]),
      hash: env.blockHash,
      result: overrides.buyerHoldHex !== undefined ? overrides.buyerHoldHex : null,
    },
    {
      keyHex: keyHexFor(env, "Ledger", "Instruments", [instMinerBytes]),
      hash: env.blockHash,
      result: overrides.minerDescHex !== undefined ? overrides.minerDescHex : encodeDescriptor(env.genesis, 2, 1),
    },
    {
      keyHex: keyHexFor(env, "Assets", "Asset", [instMinerBytes]),
      hash: env.blockHash,
      result: overrides.minerAssetHex !== undefined ? overrides.minerAssetHex : encodeAssetDetails(0),
    },
    {
      keyHex: keyHexFor(env, "Assets", "Metadata", [instMinerBytes]),
      hash: env.blockHash,
      result: overrides.minerMetaHex !== undefined ? overrides.minerMetaHex : encodeAssetMetadata("Miner Inference Voucher", "TVM"),
    },
    {
      keyHex: keyHexFor(env, "Assets", "Account", [instMinerBytes, minerBytes]),
      hash: env.parentHash,
      result: overrides.minerBeforeHex !== undefined ? overrides.minerBeforeHex : null,
    },
    {
      keyHex: keyHexFor(env, "Assets", "Account", [instMinerBytes, minerBytes]),
      hash: env.blockHash,
      result: overrides.minerAfterHex !== undefined ? overrides.minerAfterHex : encodeAssetAccount(2_975_000_000_000_000_000n, 0),
    },
    {
      keyHex: keyHexFor(env, "Holder", "BalancesOnHold", [instMinerBytes, minerBytes]),
      hash: env.blockHash,
      result: overrides.minerHoldHex !== undefined ? overrides.minerHoldHex : null,
    },
  ];
  const dropKey = keyHexFor(env, "Assets", "Account", [instMinerBytes, minerBytes]);
  const finalInstEntries = overrides.dropMinerBefore
    ? instEntries.filter((e) => !(e.hash === env.parentHash && e.keyHex === dropKey))
    : instEntries;
  writeSealedStage(dir, "voucher-instruments-456258", finalInstEntries);
  return { dir, env };
}

describe("offline single-block voucher checking and recording", () => {
  it("case 1: legacy 1014040 fixtures report unsupported runtime and pre-448897 notice without zeros or 1014042 reads", () => {
    for (const [fixture, ch] of [
      ["payment-396572-with-channel", CH396572],
      ["payment-318078", CH318078],
    ] as const) {
      const res = checkPayment(join(FIXTURES_DIR, fixture), ch);
      expect(res.scoring).toBeNull();
      expect(res.voucher.runtimeSupport).toBe(false);
      expect(res.voucher.beforeAnnouncedStart).toBe(true);
      expect(res.voucher.hasVoucherStorageReads).toBe(false);
      expect(res.voucher.maxInstruments).toBeNull();
      expect(res.voucher.campaign.state).toBeNull();
      expect(res.voucher.campaign.eligibleAtBlock).toBe(false);
      expect(res.voucher.pauseState.anyPaused).toBeNull();
      expect(res.voucher.buyerIssuance.status).toBe("unsupported");
      expect(res.voucher.buyerIssuance.unitsRaw).toBeNull();
      expect(res.voucher.minerIssuance.status).toBe("unsupported");
      expect(res.voucher.minerIssuance.unitsRaw).toBeNull();
      expect(res.voucher.independence.status).toBe("not_checked_on_chain");
      expect(res.voucher.evidence).toContain("448897");

      const text = renderPayment(res);
      expect(text).toContain("Voucher evidence unsupported");
      expect(text).toContain("448897");
      expect(text).toContain("not_checked_on_chain");
      expect(text).not.toMatch(/units \(raw\) 0\b/i);
    }
  });

  it("case 2: 1014042 fixtures without voucher storage reads keep campaign and issuance fields null/UNKNOWN", () => {
    for (const [fixture, ch] of [
      ["payment-456258-with-channel", CH456258],
      ["payment-461430-with-channel", CH461430],
    ] as const) {
      const res = checkPayment(join(FIXTURES_DIR, fixture), ch, "2.975");
      expect(res.scoring).toBeNull();
      expect(res.voucher.runtimeSupport).toBe(true);
      expect(res.voucher.beforeAnnouncedStart).toBe(false);
      expect(res.voucher.hasVoucherStorageReads).toBe(false);
      expect(res.voucher.maxInstruments).toBe(3);
      expect(res.voucher.campaign.state).toBeNull();
      expect(res.voucher.campaign.eligibleAtBlock).toBeNull();
      expect(res.voucher.pauseState.anyPaused).toBeNull();
      expect(res.voucher.buyerIssuance.status).toBe("unknown");
      expect(res.voucher.buyerIssuance.unitsRaw).toBeNull();
      expect(res.voucher.minerIssuance.status).toBe("unknown");
      expect(res.voucher.minerIssuance.unitsRaw).toBeNull();
      expect(res.voucher.independence).toMatchObject({ status: "not_checked_on_chain", distinctAccounts: true });

      const text = renderPayment(res);
      expect(text).toContain("Voucher evidence UNKNOWN");
      expect(text).toContain("not_checked_on_chain");
      expect(text).not.toContain("6475000000000000000");
    }
  });

  it("case 3: full 1014042 voucher bundle verifies separate buyer Agent and miner MinerInferenceFee issuances and delta", () => {
    const { dir, env } = build1014042VoucherBundle();
    const res = checkPayment(dir, CH456258, "2.975");
    expect(res.scoring).toBeNull();
    expect(res.fieldEvidence.scoring).toContain("No buyer scoring pallet");
    expect(res.voucher).toMatchObject({
      runtimeSupport: true,
      beforeAnnouncedStart: false,
      hasVoucherStorageReads: true,
      maxInstruments: 3,
      independence: {
        status: "not_checked_on_chain",
        distinctAccounts: true,
      },
    });
    expect(res.voucher.campaign).toMatchObject({
      state: "Active",
      closeReason: null,
      environment: "Testnet",
      deploymentGenesis: env.genesis,
      observedBlock: 456258,
      blockTimestampMs: "1700050006000",
      cutoffBlock: 452449,
      bootstrappedAt: 452448,
      eligibleAtBlock: true,
    });
    expect(res.voucher.pauseState).toMatchObject({
      globalPaused: false,
      retainedMintPaused: false,
      ledgerPaused: false,
      anyPaused: false,
    });
    expect(res.voucher.buyerIssuance).toMatchObject({
      status: "verified",
      instrument: INST_AGENT,
      earningSource: "Agent",
      conversionMode: "Fixed",
      expectedSourceMatch: true,
      inDeployment: true,
      unitsRaw: "3500000000000000000",
      paired: true,
      symbol: "TVA",
      decimals: 18,
      assetStatus: "Live",
      minimumBalanceRaw: "1",
      balanceBeforeRaw: "1000000000000000000",
      balanceAfterRaw: "4500000000000000000",
      balanceDeltaMatches: true,
      accountStatus: "Liquid",
      accountFrozen: false,
      onHoldRaw: null,
      nonTransferableOrHeld: false,
      skippedError: null,
    });
    // Explicitly absent pre-block Assets.Account keeps balanceBeforeRaw: null while still proving delta from empty account.
    expect(res.voucher.minerIssuance).toMatchObject({
      status: "verified",
      instrument: INST_MINER_INF,
      earningSource: "MinerInferenceFee",
      conversionMode: "Floating",
      expectedSourceMatch: true,
      inDeployment: true,
      unitsRaw: "2975000000000000000",
      paired: true,
      symbol: "TVM",
      decimals: 18,
      assetStatus: "Live",
      balanceBeforeRaw: null,
      balanceAfterRaw: "2975000000000000000",
      balanceDeltaMatches: true,
      accountStatus: "Liquid",
      accountFrozen: false,
      onHoldRaw: null,
      nonTransferableOrHeld: false,
      skippedError: null,
    });

    const text = renderPayment(res);
    expect(text).toContain("Voucher evidence verified/verified");
    expect(text).toContain("Voucher campaign Active");
    expect(text).toContain("Voucher pause not paused");
    expect(text).toContain(`Voucher buyer issuance verified instrument ${INST_AGENT} source Agent units (raw) 3500000000000000000`);
    expect(text).toContain(`Voucher miner issuance verified instrument ${INST_MINER_INF} source MinerInferenceFee units (raw) 2975000000000000000`);
    expect(text).toContain("Voucher independence not_checked_on_chain");
    // No prohibited claims: no FLOP on voucher lines, no blended total, no mainnet conversion, no 3:1/25%/validator voucher.
    const voucherLines = text.split("\n").filter((l) => l.startsWith("Voucher "));
    for (const vl of voucherLines) {
      expect(vl).not.toMatch(/\bFLOP\b|tradable|mainnet|validator voucher|3:1|25%|6475000000000000000|1200000/i);
    }
  });

  it("case 4: RetainedMint.VoucherMintSkipped reports exact DispatchError variants without fabricating emitted amounts", () => {
    for (const [errVal, expectedText] of [
      [{ variant: "Arithmetic", fields: { variant: "Overflow", fields: null } }, "Arithmetic::Overflow"],
      [{ variant: "Token", fields: { variant: "BelowMinimum", fields: null } }, "Token::BelowMinimum"],
      [{ variant: "Other", fields: null }, "Other"],
      [{ variant: "Module", fields: { index: 156, error: "0x01000000" } }, "Module(156, 0x01000000)"],
    ] as const) {
      const { dir } = build1014042VoucherBundle();
      const origDecode = block.decodeBlockEvents;
      vi.spyOn(block, "decodeBlockEvents").mockImplementation((input) => {
        const res = origDecode(input);
        if (!res.decoded) return res;
        const settled = res.events.find((e) => e.pallet === "ComputeChannel" && e.event === "Settled")!;
        const filtered = res.events.filter((e) => e.pallet !== "Assets" && e.pallet !== "Ledger");
        filtered.push({
          ...settled,
          index: 201,
          pallet: "RetainedMint",
          event: "VoucherMintSkipped",
          fields: {
            source: { variant: "Agent", fields: null },
            beneficiary: BUYER_456,
            units: "3500000000000000000",
            error: errVal,
          },
        } as unknown as BlockEvent);
        return { ...res, events: filtered };
      });
      const res = checkPayment(dir, CH456258, "2.975");
      expect(res.voucher.buyerIssuance.status).toBe("skipped");
      expect(res.voucher.buyerIssuance.skippedError).toBe(expectedText);
      expect(res.voucher.buyerIssuance.earningSource).toBe("Agent");
      expect(res.voucher.buyerIssuance.expectedSourceMatch).toBe(true);
      expect(res.voucher.buyerIssuance.unitsRaw).toBe("3500000000000000000");
      expect(res.voucher.minerIssuance.status).toBe("not_emitted");
      expect(res.voucher.minerIssuance.unitsRaw).toBeNull();
      expect(renderPayment(res)).toContain(`Voucher buyer issuance skipped source Agent units (raw) 3500000000000000000 error ${expectedText}`);
      vi.restoreAllMocks();
    }
  });

  it("case 5: shared settlement extrinsic refuses voucher attribution and keeps units null", () => {
    const { dir } = build1014042VoucherBundle();
    const origDecode = block.decodeBlockEvents;
    vi.spyOn(block, "decodeBlockEvents").mockImplementation((input) => {
      const res = origDecode(input);
      if (!res.decoded) return res;
      const settled = res.events.find((e) => e.pallet === "ComputeChannel" && e.event === "Settled")!;
      return {
        ...res,
        events: [
          ...res.events,
          {
            ...settled,
            index: 202,
            pallet: "ComputeChannel",
            event: "Closed",
            fields: { channel_id: "0x" + "99".repeat(32) },
          } as unknown as BlockEvent,
        ],
      };
    });
    const res = checkPayment(dir, CH456258, "2.975");
    expect(res.voucher.buyerIssuance.status).toBe("unknown");
    expect(res.voucher.buyerIssuance.unitsRaw).toBeNull();
    expect(res.voucher.minerIssuance.status).toBe("unknown");
    expect(res.voucher.minerIssuance.unitsRaw).toBeNull();
    expect(res.voucher.buyerIssuance.evidence).toContain("shared with another channel");
  });

  it("case 6: unpaired Assets.Issued alone or Ledger.Issued alone is marked unverified with paired=false", () => {
    for (const dropPallet of ["Ledger", "Assets"] as const) {
      const { dir } = build1014042VoucherBundle();
      const origDecode = block.decodeBlockEvents;
      vi.spyOn(block, "decodeBlockEvents").mockImplementation((input) => {
        const res = origDecode(input);
        if (!res.decoded) return res;
        return {
          ...res,
          events: res.events.filter((e) => e.pallet !== dropPallet),
        };
      });
      const res = checkPayment(dir, CH456258, "2.975");
      expect(res.voucher.buyerIssuance.paired).toBe(false);
      expect(res.voucher.buyerIssuance.status).toBe("unverified");
      expect(res.voucher.minerIssuance.paired).toBe(false);
      expect(res.voucher.minerIssuance.status).toBe("unverified");
      vi.restoreAllMocks();
    }
  });

  it("case 7: swapped or mismatched EarningSource (MinerInferenceFee for buyer, Agent for miner) fails expectedSourceMatch", () => {
    const genesis = loadBundleEnv("payment-456258-with-channel", "456258").genesis;
    const { dir, env } = build1014042VoucherBundle({
      agentDescHex: encodeDescriptor(genesis, 2, 1),
      minerDescHex: encodeDescriptor(genesis, 0, 0),
    });
    expect(env.genesis).toBeTruthy();
    const res = checkPayment(dir, CH456258, "2.975");
    expect(res.voucher.buyerIssuance.earningSource).toBe("MinerInferenceFee");
    expect(res.voucher.buyerIssuance.expectedSourceMatch).toBe(false);
    expect(res.voucher.buyerIssuance.status).toBe("unverified");
    expect(res.voucher.minerIssuance.earningSource).toBe("Agent");
    expect(res.voucher.minerIssuance.expectedSourceMatch).toBe(false);
    expect(res.voucher.minerIssuance.status).toBe("unverified");
  });

  it("case 8: NeverEnabled, Closed(Stopped|Expired), pre-Cutoff, paused, wrong-genesis reset, or non-testnet env make campaign ineligible without printing 0 failed", () => {
    const baseEnv = loadBundleEnv("payment-456258-with-channel", "456258");
    const scenarios: readonly [label: string, override: HappyOverrides, expectedState: string | null][] = [
      ["NeverEnabled null", { campaignHex: null }, "NeverEnabled"],
      ["Closed Stopped", { campaignHex: encodeCampaignClosed(baseEnv.genesis, 3, 0) }, "Closed"],
      ["Closed Expired", { campaignHex: encodeCampaignClosed(baseEnv.genesis, 3, 1) }, "Closed"],
      ["pre-Cutoff", { cutoffHex: bytesHex(u32(500000)) }, "Active"],
      ["GlobalPause", { globalPauseHex: encodePauseInfo("maintenance", 456000, 456500) }, "Active"],
      ["PausedPallets(RetainedMint)", { rmPauseHex: encodePauseInfo("mint halted", 456000, 456500) }, "Active"],
      ["PausedPallets(Ledger)", { ledgerPauseHex: encodePauseInfo("ledger halted", 456000, 456500) }, "Active"],
      ["wrong genesis reset", { campaignHex: encodeCampaignActive("0x" + "77".repeat(32), 3, 1_700_000_000_000n, 1_800_000_000_000n) }, "Active"],
      ["devnet env", { campaignHex: encodeCampaignActive(baseEnv.genesis, 1, 1_700_000_000_000n, 1_800_000_000_000n) }, "Active"],
    ];
    for (const [label, override, expectedState] of scenarios) {
      const { dir } = build1014042VoucherBundle(override);
      // Drop issued events to verify silent non-mint on ineligible block stays not_emitted & never says "0 failed" or "0 vouchers".
      const origDecode = block.decodeBlockEvents;
      vi.spyOn(block, "decodeBlockEvents").mockImplementation((input) => {
        const res = origDecode(input);
        if (!res.decoded) return res;
        return { ...res, events: res.events.filter((e) => e.pallet !== "Assets" && e.pallet !== "Ledger") };
      });
      const res = checkPayment(dir, CH456258, "2.975");
      expect(res.voucher.campaign.state, label).toBe(expectedState);
      expect(res.voucher.campaign.eligibleAtBlock, label).toBe(false);
      expect(res.voucher.buyerIssuance.status, label).toBe("not_emitted");
      expect(res.voucher.buyerIssuance.unitsRaw, label).toBeNull();
      const text = renderPayment(res);
      expect(text, label).not.toMatch(/0 failed|0 vouchers/i);
      vi.restoreAllMocks();
    }
  });

  it("case 9: Frozen/Destroying asset, Frozen/Blocked account, or nonzero Holder.BalancesOnHold surfaces nonTransferableOrHeld constraint", () => {
    const constraints: readonly [string, HappyOverrides][] = [
      ["Frozen asset", { buyerAssetHex: encodeAssetDetails(1) }],
      ["Destroying asset", { buyerAssetHex: encodeAssetDetails(2) }],
      ["Frozen account", { buyerAfterHex: encodeAssetAccount(4_500_000_000_000_000_000n, 1) }],
      ["Blocked account", { buyerAfterHex: encodeAssetAccount(4_500_000_000_000_000_000n, 2) }],
      ["Holder hold positive", { buyerHoldHex: bytesHex(leUnsigned(500_000_000_000_000_000n, 16)) }],
    ];
    for (const [label, override] of constraints) {
      const { dir } = build1014042VoucherBundle(override);
      const res = checkPayment(dir, CH456258, "2.975");
      expect(res.voucher.buyerIssuance.nonTransferableOrHeld, label).toBe(true);
      expect(renderPayment(res), label).toContain("[non-transferable/held]");
    }
  });

  it("case 10: Assets.Account pre/post delta mismatch sets balanceDeltaMatches false and unverified status", () => {
    const { dir } = build1014042VoucherBundle({
      buyerAfterHex: encodeAssetAccount(4_000_000_000_000_000_000n, 0),
    });
    const res = checkPayment(dir, CH456258, "2.975");
    expect(res.voucher.buyerIssuance.balanceDeltaMatches).toBe(false);
    expect(res.voucher.buyerIssuance.status).toBe("unverified");
  });

  it("case 11: agent === miner refuses ambiguous beneficiary role and marks independence.distinctAccounts false", () => {
    const { dir } = build1014042VoucherBundle();
    const chanRows = readFileSync(join(dir, "runs/channel-456258/tape.jsonl"), "utf8")
      .trimEnd()
      .split("\n")
      .slice(1)
      .map((l) => JSON.parse(l) as { request: { method: string; params: unknown[] }; answer: { result: string } });
    const oldParentHex = chanRows[0]!.answer.result;
    // Channel record stores agent (0..64) then miner (64..128) after 0x. Replace miner with agent bytes.
    const samePartyHex = "0x" + oldParentHex.slice(2, 66) + oldParentHex.slice(2, 66) + oldParentHex.slice(130);
    const listPath = join(dir, "lists/channel-456258.json");
    const runDir = join(dir, "runs/channel-456258");
    const listObj = JSON.parse(readFileSync(listPath, "utf8")) as { schema: string; calls: unknown[] };
    const rawRows = readFileSync(join(runDir, "tape.jsonl"), "utf8")
      .trimEnd()
      .split("\n")
      .map((l) => JSON.parse(l) as Record<string, unknown>);
    (rawRows[1] as { answer: { result: unknown } }).answer.result = samePartyHex;
    const listText = feedText(listObj);
    const tapeText = rawRows.map((r) => JSON.stringify(r)).join("\n") + "\n";
    const runObj = JSON.parse(readFileSync(join(runDir, "run.json"), "utf8")) as Record<string, unknown>;
    runObj.request_list_sha256 = sha256(listText);
    const runText = feedText(runObj);
    writeFileSync(listPath, listText);
    writeFileSync(join(runDir, "run.json"), runText);
    writeFileSync(join(runDir, "tape.jsonl"), tapeText);
    writeFileSync(join(runDir, "SHA256SUMS"), `${sha256(runText)}  run.json\n${sha256(tapeText)}  tape.jsonl\n`);

    const res = checkPayment(dir, CH456258);
    expect(res.voucher.independence).toMatchObject({ status: "not_checked_on_chain", distinctAccounts: false });
    expect(res.voucher.buyerIssuance.status).toBe("unknown");
    expect(res.voucher.minerIssuance.status).toBe("unknown");
  });

  it("case 12: record-payment --voucher yes records voucher-state and voucher-instruments on 1014042, skips on 1014040, and validates flags", async () => {
    const badVoucherFlag = parseRecordPaymentArgs(["--height", "456258", "--out", "out", "--voucher", "maybe"]);
    expect(badVoucherFlag).toBe("--voucher must be yes or no");
    const okDefault = parseRecordPaymentArgs(["--height", "456258", "--out", "out"]);
    expect(typeof okDefault === "object" && okDefault.voucher).toBe(false);
    const okYes = parseRecordPaymentArgs(["--height", "456258", "--out", "out", "--voucher", "yes"]);
    expect(typeof okYes === "object" && okYes.voucher).toBe(true);

    // 1. Complete 1014042 run with voucher: true
    const { dir: srcBundle, env } = build1014042VoucherBundle();
    const allAnswers = new Map<string, unknown>(env.answers);
    for (const runName of ["voucher-state-456258", "voucher-instruments-456258"]) {
      const rows = readFileSync(join(srcBundle, "runs", runName, "tape.jsonl"), "utf8")
        .trimEnd()
        .split("\n")
        .slice(1)
        .map((l) => JSON.parse(l) as { request: { method: string; params: unknown[] }; answer: { result: unknown } });
      for (const r of rows) {
        allAnswers.set(JSON.stringify([r.request.method, r.request.params]), r.answer.result);
      }
    }
    const asked: { method: string; params: unknown[] }[] = [];
    const factory = (rpcUrl: string): Transport => {
      const { t } = network(
        (method, params): Reply => {
          asked.push({ method, params });
          const key = JSON.stringify([method, params]);
          if (allAnswers.has(key)) return { result: allAnswers.get(key) };
          if (method === "state_getStorage") return { result: null };
          return { error: { code: -32000, message: `unexpected ${method}` } };
        },
        { rpcUrl },
      );
      return t;
    };

    const recOut = join(makeTempDir("obs-rp-v1014042-"), "bundle");
    const recRes = await runRecordPayment(factory, {
      height: 456258,
      out: recOut,
      channel: CH456258,
      rpc: TESTNET_RPC_URL,
      sourceSha: null,
      voucher: true,
      clock: CLOCK,
    });
    expect(recRes.code, recRes.reason).toBe(EXIT.ok);
    expect(recRes.summary?.runs).toEqual([
      "anchor",
      "head-header",
      "block",
      "parent-metadata",
      "channel",
      "voucher-state",
      "voucher-instruments",
    ]);
    expect(existsSync(join(recOut, "runs/voucher-state/tape.jsonl"))).toBe(true);
    expect(existsSync(join(recOut, "runs/voucher-instruments/tape.jsonl"))).toBe(true);
    expect(asked.every((c) => c.method === "state_getStorage" || c.method.startsWith("chain_") || c.method.startsWith("state_get"))).toBe(true);

    const checked = checkPayment(recOut, CH456258, "2.975");
    expect(checked.voucher.buyerIssuance.status).toBe("verified");
    expect(checked.voucher.minerIssuance.status).toBe("verified");

    // With no target settlement the recorder can discover instruments across the valid block.
    const noTarget = await runRecordPayment(factory, {
      height: 456258, out: join(makeTempDir("obs-rp-no-target-"), "bundle"), channel: null,
      rpc: TESTNET_RPC_URL, sourceSha: null, voucher: true, clock: CLOCK,
    });
    expect(noTarget.code, noTarget.reason).toBe(EXIT.ok);
    expect(noTarget.summary?.runs).toContain("voucher-instruments");

    const decode = block.decodeBlockEvents;
    for (const channel of [CH456258, null]) {
      const spy = vi.spyOn(block, "decodeBlockEvents").mockImplementation(input => {
        const result = decode(input);
        if (!result.decoded) return result;
        return { ...result, events: [...result.events, { ...result.events.at(-1)!, pallet: "Other",
          event: "Observed", phase: { variant: "ApplyExtrinsic", fields: -1 } }] };
      });
      const out = join(makeTempDir("obs-rp-bad-index-"), "bundle");
      const instruments = vi.fn(defaultPlanner.voucherInstruments!);
      try {
        const refused = await runRecordPayment(factory, { height: 456258, out, channel, rpc: TESTNET_RPC_URL,
          sourceSha: null, voucher: true, clock: CLOCK, planner: { ...defaultPlanner, voucherInstruments: instruments } });
        expect(refused).toEqual({ code: 1, reason: "block 456258: invalid ApplyExtrinsic index -1", summary: null });
        expect(instruments).not.toHaveBeenCalled();
        expect(existsSync(join(out, "runs"))).toBe(false);
        expect(existsSync(join(out, "lists"))).toBe(false);
      } finally { spy.mockRestore(); }
    }

    // 2. Default voucher: false keeps exact original 5 stages
    const defaultOut = join(makeTempDir("obs-rp-default-"), "bundle");
    const defaultRes = await runRecordPayment(factory, {
      height: 456258,
      out: defaultOut,
      channel: CH456258,
      rpc: TESTNET_RPC_URL,
      sourceSha: null,
      clock: CLOCK,
    });
    expect(defaultRes.code).toBe(EXIT.ok);
    expect(defaultRes.summary?.runs).toEqual(["anchor", "head-header", "block", "parent-metadata", "channel"]);

    // 3. Legacy 1014040 skips voucher stages cleanly even when voucher: true
    const legacyEnv = loadBundleEnv("payment-396572-with-channel", "396572");
    const legacyFactory = (rpcUrl: string): Transport =>
      network(
        (method, params): Reply => {
          const key = JSON.stringify([method, params]);
          if (legacyEnv.answers.has(key)) return { result: legacyEnv.answers.get(key) };
          return { error: { code: -32000, message: `unexpected ${method}` } };
        },
        { rpcUrl },
      ).t;
    const legacyOut = join(makeTempDir("obs-rp-legacy-"), "bundle");
    const legacyRes = await runRecordPayment(legacyFactory, {
      height: 396572,
      out: legacyOut,
      channel: CH396572,
      rpc: TESTNET_RPC_URL,
      sourceSha: null,
      voucher: true,
      clock: CLOCK,
    });
    expect(legacyRes.code).toBe(EXIT.ok);
    expect(legacyRes.summary?.runs).toEqual(["anchor", "head-header", "block", "parent-metadata", "channel"]);
  });

  it("case 13: pins ANNOUNCED_VOUCHER_START_BLOCK at 448897 and marks heights strictly below it ineligible", () => {
    expect(ANNOUNCED_VOUCHER_START_BLOCK).toBe(448897);
    const env = loadBundleEnv("payment-456258-with-channel", "456258");
    const baseInput = {
      calls: [],
      pin: {
        specName: "flop-testnet",
        specVersion: 1014042,
        genesisHash: env.genesis,
        metadata: env.metadataBytes,
        lastRuntimeUpgrade: env.lruBytes,
        shapeText: SHAPE_42_TEXT,
      },
      blockHash: env.blockHash,
      parentHash: env.parentHash,
      sourceSeq: 0,
      settled: undefined,
      settledMixed: false,
      settledGroup: [],
      issuances: null,
      buyer: BUYER_456,
      miner: MINER_456,
    };
    const before = checkPaymentVoucher({ ...baseInput, height: 448896 });
    expect(before.beforeAnnouncedStart).toBe(true);
    expect(before.campaign.eligibleAtBlock).toBe(false);
    const atStart = checkPaymentVoucher({ ...baseInput, height: 448897 });
    expect(atStart.beforeAnnouncedStart).toBe(false);
    expect(atStart.campaign.eligibleAtBlock).toBeNull();
  });

  it("case 14: keeps miner delta unknown and miner issuance unverified when pre-block Assets.Account read is unrecorded", () => {
    const { dir } = build1014042VoucherBundle({ dropMinerBefore: true });
    const res = checkPayment(dir, CH456258, "2.975");
    expect(res.voucher.minerIssuance.balanceBeforeRaw).toBeNull();
    expect(res.voucher.minerIssuance.balanceDeltaMatches).toBeNull();
    expect(res.voucher.minerIssuance.status).toBe("unverified");
  });

  it("case 15: control for case 14 — with absent pre-block account explicitly recorded, miner delta matches and issuance verifies", () => {
    const { dir } = build1014042VoucherBundle();
    const res = checkPayment(dir, CH456258, "2.975");
    expect(res.voucher.minerIssuance.balanceBeforeRaw).toBeNull();
    expect(res.voucher.minerIssuance.balanceDeltaMatches).toBe(true);
    expect(res.voucher.minerIssuance.status).toBe("verified");
  });

  it("case 16: flop-testnet 1014047 fixture checks unaccompanied vs sealed voucher-state and voucher-instruments evidence", () => {
    const basePay = checkPayment(join(FIXTURES_DIR, "payment-755675-with-channel"), CH755675, "35.5555");
    expect(basePay.runtime).toEqual({ specName: "flop-testnet", specVersion: 1014047 });
    expect(basePay.voucher.runtimeSupport).toBe(true);
    expect(basePay.voucher.beforeAnnouncedStart).toBe(false);
    expect(basePay.voucher.hasVoucherStorageReads).toBe(false);
    expect(basePay.voucher.maxInstruments).toBe(3);
    expect(basePay.voucher.campaign.eligibleAtBlock).toBeNull();
    expect(basePay.voucher.buyerIssuance).toMatchObject({
      status: "unknown",
      instrument: null,
      unitsRaw: null,
      paired: null,
      balanceBeforeRaw: null,
      balanceAfterRaw: null,
    });
    expect(basePay.voucher.minerIssuance).toMatchObject({
      status: "unknown",
      instrument: null,
      unitsRaw: null,
      paired: null,
      balanceBeforeRaw: null,
      balanceAfterRaw: null,
    });
    expect(basePay.issuances).toEqual([
      expect.objectContaining({ asset: INST_AGENT, beneficiaryRole: "buyer", unitsRaw: "41830000000000000000", paired: true }),
      expect.objectContaining({ asset: INST_MINER_INF, beneficiaryRole: "miner", unitsRaw: "35555500000000000000", paired: true }),
    ]);

    const buyer = basePay.buyer!;
    const miner = basePay.miner!;
    expect(buyer).not.toBe(miner);

    const dir = copyFixture("payment-755675-with-channel");
    const env = loadBundleEnv("payment-755675-with-channel", "755675", "block");
    const key47 = (pallet: string, entry: string, keys: readonly Uint8Array[]) =>
      keyHexFor(env, pallet, entry, keys, 1014047, SHAPE_47_TEXT);
    const cfgBytes = cat(
      encodeDeployment(env.genesis, 3, [INST_AGENT, INST_MINER_BLOCK, INST_MINER_INF]),
      hexBytes(encodeDescriptor(env.genesis, 0, 0)),
      hexBytes(encodeDescriptor(env.genesis, 1, 0)),
      hexBytes(encodeDescriptor(env.genesis, 2, 0)),
    );
    writeSealedStage(dir, "voucher-state-755675", [
      {
        keyHex: key47("Campaign", "Campaign", []),
        hash: env.blockHash,
        result: encodeCampaignActive(env.genesis, 3, 1_774_900_000_000n, 1_800_000_000_000n),
      },
      {
        keyHex: key47("Campaign", "ObservedTime", []),
        hash: env.blockHash,
        result: bytesHex(cat(u32(755675), leUnsigned(1_774_990_000_000n, 8))),
      },
      {
        keyHex: key47("Timestamp", "Now", []),
        hash: env.blockHash,
        result: bytesHex(leUnsigned(1_775_000_000_000n, 8)),
      },
      {
        keyHex: key47("RetainedMint", "Cutoff", []),
        hash: env.blockHash,
        result: bytesHex(u32(755600)),
      },
      {
        keyHex: key47("RetainedBootstrap", "Configuration", []),
        hash: env.blockHash,
        result: bytesHex(cfgBytes),
      },
      {
        keyHex: key47("RetainedBootstrap", "BootstrappedAt", []),
        hash: env.blockHash,
        result: bytesHex(u32(755500)),
      },
      {
        keyHex: key47("EmergencyPause", "GlobalPause", []),
        hash: env.blockHash,
        result: null,
      },
      {
        keyHex: key47("EmergencyPause", "PausedPallets", [scaleUtf8Bytes("RetainedMint")]),
        hash: env.blockHash,
        result: null,
      },
      {
        keyHex: key47("EmergencyPause", "PausedPallets", [scaleUtf8Bytes("Ledger")]),
        hash: env.blockHash,
        result: null,
      },
    ]);

    const instAgentBytes = hexBytes(INST_AGENT);
    const instMinerBytes = hexBytes(INST_MINER_INF);
    const buyerBytes = hexBytes(buyer);
    const minerBytes = hexBytes(miner);
    const buyerBefore = 100n;
    const minerBefore = 200n;
    const buyerDelta = 41_830_000_000_000_000_000n;
    const minerDelta = 35_555_500_000_000_000_000n;
    writeSealedStage(dir, "voucher-instruments-755675", [
      {
        keyHex: key47("Ledger", "Instruments", [instAgentBytes]),
        hash: env.blockHash,
        result: encodeDescriptor(env.genesis, 0, 0),
      },
      {
        keyHex: key47("Assets", "Asset", [instAgentBytes]),
        hash: env.blockHash,
        result: encodeAssetDetails(0),
      },
      {
        keyHex: key47("Assets", "Metadata", [instAgentBytes]),
        hash: env.blockHash,
        result: encodeAssetMetadata("Agent Voucher", "AVCH"),
      },
      {
        keyHex: key47("Assets", "Account", [instAgentBytes, buyerBytes]),
        hash: env.parentHash,
        result: encodeAssetAccount(buyerBefore, 0),
      },
      {
        keyHex: key47("Assets", "Account", [instAgentBytes, buyerBytes]),
        hash: env.blockHash,
        result: encodeAssetAccount(buyerBefore + buyerDelta, 0),
      },
      {
        keyHex: key47("Holder", "BalancesOnHold", [instAgentBytes, buyerBytes]),
        hash: env.blockHash,
        result: null,
      },
      {
        keyHex: key47("Ledger", "Instruments", [instMinerBytes]),
        hash: env.blockHash,
        result: encodeDescriptor(env.genesis, 2, 0),
      },
      {
        keyHex: key47("Assets", "Asset", [instMinerBytes]),
        hash: env.blockHash,
        result: encodeAssetDetails(0),
      },
      {
        keyHex: key47("Assets", "Metadata", [instMinerBytes]),
        hash: env.blockHash,
        result: encodeAssetMetadata("Miner Voucher", "MVCH"),
      },
      {
        keyHex: key47("Assets", "Account", [instMinerBytes, minerBytes]),
        hash: env.parentHash,
        result: encodeAssetAccount(minerBefore, 0),
      },
      {
        keyHex: key47("Assets", "Account", [instMinerBytes, minerBytes]),
        hash: env.blockHash,
        result: encodeAssetAccount(minerBefore + minerDelta, 0),
      },
      {
        keyHex: key47("Holder", "BalancesOnHold", [instMinerBytes, minerBytes]),
        hash: env.blockHash,
        result: null,
      },
    ]);

    const pay = checkPayment(dir, CH755675, "35.5555");
    expect(pay.runtime).toEqual({ specName: "flop-testnet", specVersion: 1014047 });
    expect(pay.voucher.runtimeSupport).toBe(true);
    expect(pay.voucher.hasVoucherStorageReads).toBe(true);
    expect(pay.voucher.campaign).toMatchObject({
      state: "Active",
      eligibleAtBlock: true,
      environment: "Testnet",
      cutoffBlock: 755600,
    });
    expect(pay.voucher.pauseState.anyPaused).toBe(false);
    expect(pay.voucher.buyerIssuance).toMatchObject({
      status: "verified",
      instrument: INST_AGENT,
      earningSource: "Agent",
      conversionMode: "Fixed",
      expectedSourceMatch: true,
      inDeployment: true,
      unitsRaw: "41830000000000000000",
      paired: true,
      balanceBeforeRaw: "100",
      balanceAfterRaw: "41830000000000000100",
      balanceDeltaMatches: true,
      nonTransferableOrHeld: false,
    });
    expect(pay.voucher.minerIssuance).toMatchObject({
      status: "verified",
      instrument: INST_MINER_INF,
      earningSource: "MinerInferenceFee",
      conversionMode: "Fixed",
      expectedSourceMatch: true,
      inDeployment: true,
      unitsRaw: "35555500000000000000",
      paired: true,
      balanceBeforeRaw: "200",
      balanceAfterRaw: "35555500000000000200",
      balanceDeltaMatches: true,
      nonTransferableOrHeld: false,
    });
    expect(pay.voucher.independence).toMatchObject({
      status: "not_checked_on_chain",
      distinctAccounts: true,
    });
    const rendered = renderPayment(pay);
    expect(rendered).toContain("Runtime flop-testnet 1014047");
    expect(rendered).toContain("Voucher campaign Active");
    expect(rendered).toContain("Voucher buyer issuance verified");
    expect(rendered).toContain("Voucher miner issuance verified");
    expect(rendered).toContain("Voucher independence not_checked_on_chain");
  });

  it("case 17: recordings without voucher storage reads never call pinLine for a voucher storage key", () => {
    const env = loadBundleEnv("payment-456258-with-channel", "456258");
    const derivedChannels = storageKeyOf({
      specName: "flop-testnet",
      specVersion: 1014042,
      genesisHash: env.genesis,
      metadata: env.metadataBytes,
      lastRuntimeUpgrade: env.lruBytes,
      shapeText: SHAPE_42_TEXT,
      pallet: "ComputeChannel",
      entry: "Channels",
      keys: [hexBytes(CH456258)],
    });
    if (!derivedChannels.derived) throw new Error(derivedChannels.refused);
    const expectedChannelsPrefix = bytesHex(derivedChannels.key.subarray(0, 32));
    expect(expectedChannelsPrefix).toBe("0x130ba67ef498736437f36679a246a7547759ccc18de172078306ca5973251a7b");

    for (const [fixtureName, channelId, amount] of [
      ["payment-456258-with-channel", CH456258, "2.975"],
      ["payment-755675-with-channel", CH755675, "35.5555"],
    ] as const) {
      const keySpy = vi.spyOn(block, "storageKeyOf");
      const pinSpy = vi.spyOn(shape, "pinLine");
      const receipt = checkPayment(join(FIXTURES_DIR, fixtureName), channelId, amount);
      expect(receipt.voucher.hasVoucherStorageReads).toBe(false);
      const nonChannelKeyCalls = keySpy.mock.calls.filter(([req]) => req.pallet !== "ComputeChannel");
      expect(nonChannelKeyCalls).toEqual([]);
      expect(pinSpy.mock.calls.length).toBeLessThanOrEqual(7);
      vi.restoreAllMocks();
    }

    const mkCall = (seq: number, keyHex: string, hash: string, result: string) => ({
      attemptName: "block-456258",
      tapeFilename: "tape.jsonl" as const,
      line: seq,
      lineText: "{}",
      seq,
      method: "state_getStorage",
      params: [keyHex, hash],
      why: "",
      result,
    });
    const nonVoucherCalls = [
      mkCall(1, UPGRADE_KEYS.lastRuntimeUpgrade, env.blockHash, bytesHex(env.lruBytes)),
      mkCall(2, "0x26aa394eea5630e07c48ae0c9558cef780d41e5e16056765bc8461851072c9d7", env.blockHash, "0x00"),
      mkCall(3, NEXT_FEE_MULTIPLIER_KEY, env.parentHash, "0x00"),
      mkCall(4, expectedChannelsPrefix + "11".repeat(48), env.blockHash, "0x00"),
    ];
    const directKeySpy = vi.spyOn(block, "storageKeyOf");
    const directPinSpy = vi.spyOn(shape, "pinLine");
    const direct = checkPaymentVoucher({
      calls: nonVoucherCalls,
      pin: {
        specName: "flop-testnet",
        specVersion: 1014042,
        genesisHash: env.genesis,
        metadata: env.metadataBytes,
        lastRuntimeUpgrade: env.lruBytes,
        shapeText: SHAPE_42_TEXT,
      },
      blockHash: env.blockHash,
      parentHash: env.parentHash,
      height: 456258,
      sourceSeq: 1,
      settled: { index: 95, phase: { variant: "ApplyExtrinsic", fields: 1 }, pallet: "ComputeChannel", event: "Settled", fields: {} },
      settledMixed: false,
      settledGroup: [],
      issuances: null,
      buyer: BUYER_456,
      miner: MINER_456,
    });
    expect(direct.hasVoucherStorageReads).toBe(false);
    expect(directKeySpy).toHaveBeenCalledTimes(0);
    // Only Ledger.MaxInstruments constant decode calls pinLine; zero voucher key derivations run.
    expect(directPinSpy).toHaveBeenCalledTimes(1);
  });
});
