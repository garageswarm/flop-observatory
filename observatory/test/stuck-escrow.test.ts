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
  REVIEWED_POPULATIONS,
  STUCK_ESCROW_BUNDLE_SCHEMA,
  STUCK_ESCROW_SCHEMA,
  checkStuckEscrow,
  readBatchAnswer,
  renderStuckEscrow,
} from "../src/stuck-escrow.js";
import { sumsOf } from "../src/sums.js";
import { network, type Reply } from "./helpers/answering.js";
import {
  base1014049Pin,
  encodeAccountInfo,
  encodeSyntheticChannel,
  fill32,
  FINALIZED_HASH,
  FINALIZED_HEIGHT,
  hexBytes,
  id32,
  loadRealChannelsSample,
  MAX_UNCONSENTED,
  mutateSingleCallStage,
  PARENT_HASH,
  resealBundleTop,
  resealStage,
  runCliInProcess,
  setupMockResponder,
  stateBytes,
  toHex,
} from "./helpers/escrow-bundle.js";
import { cat, le, none, u32, u8 } from "./helpers/scale-write.js";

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

    const report = checkStuckEscrow(outDir, REVIEWED_POPULATIONS);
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
    // What this page holds. Real 1014049 open channel (9990000000000000000) + synthetic 0x08 (1100) + 0x09 (1300) + 0x0a (1700)
    const seen = report.listing_observations;
    expect(seen.pending_ack).toEqual({ keys_listed: 2, opening_deposits_sum_raw: "700" });
    expect(seen.settling).toEqual({ keys_listed: 2, opening_deposits_sum_raw: "1000" });
    expect(seen.open).toEqual({ keys_listed: 4, opening_deposits_sum_raw: "9990000000000004100" });
    expect(seen.closed.keys_listed).toBe(2);
    expect(BigInt(seen.closed.opening_deposits_sum_raw!)).toBeGreaterThan(50_000_000_000_000_000_000n);
    // Exact deadline & Open boundary counts (strict '>' and zero-disabled checks pinned).
    expect(seen.expiry_buckets).toEqual({
      pending_ack_past_deadline: { keys_listed: 1, opening_deposits_sum_raw: "500" },
      settling_past_challenge_end: { keys_listed: 1, opening_deposits_sum_raw: "700" },
      open_past_sla_max_duration: { keys_listed: 1, opening_deposits_sum_raw: "1100" },
      open_past_reattest_every: { keys_listed: 2, opening_deposits_sum_raw: "9990000000000001100" },
      open_past_max_unconsented: { keys_listed: 1, opening_deposits_sum_raw: "1100" },
    });

    // A complete page is not every channel there was, so no total has a value.
    const none = { count: null, opening_deposit_raw: null };
    expect(report.retention).toBe("unresolved");
    expect(report.by_state).toEqual({ pending_ack: none, open: none, settling: none, closed: { ...none, excluded_from_held: true }, non_closed: none });
    expect(report.expiry_buckets).toEqual({
      pending_ack_past_deadline: { ...none, rule_status: "deadline_field_in_state", rule_detail: "finalized_height > state.ack_deadline" },
      settling_past_challenge_end: { ...none, rule_status: "deadline_field_in_state", rule_detail: "finalized_height > state.challenge_end" },
      open_past_sla_max_duration: {
        ...none,
        rule_status: "observable_boundary_runtime_rule_unknown",
        rule_detail: "sla.max_duration > 0 and finalized_height > opened_at + sla.max_duration",
      },
      open_past_reattest_every: {
        ...none,
        rule_status: "observable_boundary_runtime_rule_unknown",
        rule_detail: "sla.reattest_every > 0 and finalized_height > last_attested_at + sla.reattest_every",
      },
      open_past_max_unconsented: {
        ...none,
        rule_status: "observable_boundary_runtime_rule_unknown",
        rule_detail: "finalized_height > opened_at + ComputeChannel.MaxUnconsentedSessionBlocks",
      },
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
    const withIds = checkStuckEscrow(outDir, REVIEWED_POPULATIONS, { listExpiredIds: true });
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
    const report = checkStuckEscrow(outDir, REVIEWED_POPULATIONS, { listExpiredIds: true });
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
    const repAbs = checkStuckEscrow(absentDir, REVIEWED_POPULATIONS, { listExpiredIds: true });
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
    const repBad = checkStuckEscrow(badDir, REVIEWED_POPULATIONS);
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
    expect(() => checkStuckEscrow(subRebuild, REVIEWED_POPULATIONS)).toThrow(/storageKeyOf rebuild/);

    // 2. Tamper bundle.json without updating SHA256SUMS -> verifyBundleSums catches it.
    const subNoSeal = await freshBundle("stuck-tamper-");
    const bNoSeal = JSON.parse(readFileSync(join(subNoSeal, "bundle.json"), "utf8")) as Record<string, unknown>;
    bNoSeal.keys_returned = 99;
    writeFileSync(join(subNoSeal, "bundle.json"), JSON.stringify(bNoSeal, null, 2) + "\n");
    expect(() => checkStuckEscrow(subNoSeal, REVIEWED_POPULATIONS)).toThrow(/top-level SHA256SUMS mismatch/);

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
      expect(() => checkStuckEscrow(subProv, REVIEWED_POPULATIONS)).toThrow();
    }

    // 4. Extra unlisted key queried in channels stage -> rejected (valueByKey.size !== channelKeys.length).
    const subExtraKey = await freshBundle("stuck-xkey-");
    mutateSingleCallStage(subExtraKey, "channels", (rec, listCall) => {
      rec.request.params[0] = [k1, k2];
      listCall.params[0] = [k1, k2];
      rec.answer.result = [{ block: FINALIZED_HASH, changes: [[k1, v1], [k2, null]] }];
    });
    expect(() => checkStuckEscrow(subExtraKey, REVIEWED_POPULATIONS)).toThrow(/queried 2 keys, expected 1/);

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
        expect(() => checkStuckEscrow(s, REVIEWED_POPULATIONS)).toThrow(/1\.\.1000/);
      } else if (kind === "dup") {
        expect(() => checkStuckEscrow(s, REVIEWED_POPULATIONS)).toThrow(/duplicate key in listing/);
      } else {
        expect(() => checkStuckEscrow(s, REVIEWED_POPULATIONS)).toThrow();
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
    expect(() => checkStuckEscrow(subNoChan, REVIEWED_POPULATIONS)).toThrow(/missing channels stage/);

    // 7. Symlink or unexpected file inside bundle -> collectBundleFiles refuses.
    const subSym = await freshBundle("stuck-sym-");
    const symTarget = join(makeTempDir("stuck-sym-tgt-"), "bundle.json");
    writeFileSync(symTarget, readFileSync(join(subSym, "bundle.json")));
    rmSync(join(subSym, "bundle.json"));
    symlinkSync(symTarget, join(subSym, "bundle.json"));
    expect(() => checkStuckEscrow(subSym, REVIEWED_POPULATIONS)).toThrow(/regular non-symlink/);

    const subUnexpected = await freshBundle("stuck-unexp-");
    writeFileSync(join(subUnexpected, "unexpected-extra"), "x\n");
    expect(() => checkStuckEscrow(subUnexpected, REVIEWED_POPULATIONS)).toThrow(/unexpected entry/);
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

    const repMulti = checkStuckEscrow(multiDir, REVIEWED_POPULATIONS);
    expect(repMulti.scan.complete).toBe(true);
    expect(repMulti.scan.keys_listed).toBe(65);
    expect(repMulti.listing_observations.closed).toEqual({ keys_listed: 65, opening_deposits_sum_raw: "650" });
    expect(repMulti.by_state.closed).toEqual({ count: null, opening_deposit_raw: null, excluded_from_held: true });
    expect(repMulti.by_state.non_closed).toEqual({ count: null, opening_deposit_raw: null });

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

import { readSampledClosures, sampledResultText, type SampleSource } from "../src/close-read.js";

describe("sampled channel boundaries", () => {
  const id = (n: number) => "0x" + n.toString(16).padStart(64, "0");
  const channel = id(500);
  const request = [{ channel }];
  function recorder(): SampleSource {
    return {
      async finalized() { return { height: 24, hash: id(24) }; },
      async probe(key, height) {
        return { channel: key, height, hash: id(height), parent: id(height - 1),
          value: height < 5 ? null : { agent: id(300), miner: id(301),
            opened_at: height < 10 ? 2 : 4,
            state: { variant: height < 10 ? "PendingAck" : height < 17 ? "Open" : "Settling" } } };
      },
      async block(hash) {
        return { hash, events: [
          { pallet: "Other", name: "Noise", fields: { channel_id: channel }, index: 0 },
          { pallet: "ComputeChannel", name: "Noise", fields: { topic: channel }, index: 0 },
          { pallet: "ComputeChannel", name: "CloseRequested", fields: { channel_id: channel }, index: 1 },
          { pallet: "Balances", name: "Transfer", fields: { amount: "9007199254740993" }, index: 1 },
          { pallet: "Balances", name: "Transfer", fields: { amount: "1" }, index: 0 }
        ], calls: [
          { pallet: "Other", call: "other", signer: null, encoding: "Unsigned" },
          { pallet: "Utility", call: "batch", signer: null, encoding: "Address20" }
        ] };
      }
    };
  }
  it("records sampled creation, acknowledgement and exit across an opened_at change", async () => {
    const source = recorder();
    const [row, next] = await readSampledClosures([...request, { channel: id(501), start: 11 }], source);
    expect(row).toMatchObject({ creationBoundary: { from: 4, height: 5 }, ackBoundary: { from: 9, height: 10 },
      boundary: { from: 16, height: 17, hash: id(17), parent: id(16) } });
    expect(row!.events.map(e => e.name)).toEqual(["CloseRequested"]);
    expect(row!.extrinsics).toEqual([{ index: 1, pallet: "Utility", call: "batch", signer: null, encoding: "Address20",
      balances: [{ pallet: "Balances", name: "Transfer", fields: { amount: "9007199254740993" }, index: 1 }] }]);
    expect(row!.scope).toContain("sampled");
    expect(row!.scope).toContain("node supplied");
    expect(next).toMatchObject({ creationBoundary: null, ackBoundary: null, events: [], extrinsics: [] });
    expect(row!.probes.length).toBeLessThanOrEqual(92);
  });
  it("keeps a sampled pending lower probe with a different earlier opening height", async () => {
    const [row] = await readSampledClosures([{ channel, start: 7 }], recorder());
    expect(row).toMatchObject({ creationBoundary: null, ackBoundary: { height: 10 }, boundary: { height: 17 } });
  });
  for (const fault of ["missing", "reversion", "parent", "agent", "miner", "opening", "head", "height", "channel", "phase", "body", "index"]) {
    it("refuses inconsistent sampled " + fault, async () => {
      const source = recorder();
      const { probe, block } = source;
      source.probe = async (key, h) => {
        const row = await probe(key, h);
        if (h === 24 && fault === "head") row.hash = id(99);
        if (h === 17 && fault === "parent") row.parent = id(99);
        if (h === 17 && row.value) {
          if (fault === "missing") row.value = null;
          else if (fault === "agent") row.value.agent = id(33);
          else if (fault === "miner") row.value.miner = id(33);
          else if (fault === "opening") row.value.opened_at++;
          else if (fault === "height") row.height++;
          else if (fault === "channel") row.channel = id(33);
          else if (fault === "phase") row.value.state.variant = "Other";
          else if (fault === "reversion") row.value.state.variant = "PendingAck";
        }
        return row;
      };
      source.block = async hash => {
        const body = await block(hash);
        if (fault === "body") body.hash = id(20);
        if (fault === "index") body.events[2]!.index = 2;
        return body;
      };
      await expect(readSampledClosures([{ channel, start: 11 }], source)).rejects.toThrow(/sampled/);
    });
  }
  it("limits sampled work and rejects malformed or repeated requests before reading", async () => {
    const source = recorder();
    const head = vi.spyOn(source, "finalized");
    for (const bad of [[], [...request, ...request], [{ channel: "0x11" }], [{ channel, start: 1.1 }],
      Array.from({ length: 17 }, (_, i) => ({ channel: id(i) }))]) {
      await expect(readSampledClosures(bad, source)).rejects.toThrow(/sampled/);
    }
    expect(head).not.toHaveBeenCalled();
  });
  it("rejects sampled pending to exit without an open bracket", async () => {
    const source = recorder();
    const { probe } = source;
    source.probe = async (key, h) => {
      const row = await probe(key, h);
      if (row.value?.state.variant === "Open") {
        row.value.state.variant = "PendingAck";
        row.value.opened_at = 2;
      }
      return row;
    };
    await expect(readSampledClosures(request, source)).rejects.toThrow(/sampled/);
  });
  it("logs a sampled closed edge without inventing a signer or charging a call twice", async () => {
    const source = recorder();
    const { probe, block } = source;
    source.probe = async (key, h) => {
      const row = await probe(key, h);
      if (row.value?.state.variant === "Settling") row.value.state.variant = "Closed";
      return row;
    };
    source.block = async hash => {
      const body = await block(hash);
      body.events.push(body.events[2]!, { ...body.events[2]!, index: null });
      body.calls[1] = { pallet: "Utility", call: "batch", signer: id(22), encoding: "Id" };
      return body;
    };
    const answer = readSampledClosures(request, source);
    await expect(answer).resolves.toMatchObject([{ channel }]);
    const [row] = await answer;
    expect(row!.events).toHaveLength(3);
    expect(row!.extrinsics).toHaveLength(1);
    expect(row!.extrinsics[0]?.signer).toEqual(id(22));
    expect(row!.probes.map(p => p.height)).toEqual([...new Set(row!.probes.map(p => p.height))]);
  });
  it("preserves the sampled pending opening value before acknowledgement", async () => {
    const source = recorder();
    source.finalized = async () => ({ height: 1335001, hash: id(1335001) });
    source.probe = async (key, h) => ({
      channel: key, height: h, hash: id(h), parent: id(h - 1),
      value: { agent: id(1), miner: id(2), opened_at: h < 1334883 ? 1334591 : 1334882,
        state: { variant: h < 1334883 ? "PendingAck" : h < 1335000 ? "Open" : "Closed" } }
    });
    const answer = readSampledClosures(request, source);
    await expect(answer).resolves.toMatchObject([{ channel }]);
    const [row] = await answer;
    expect(row).toMatchObject({ ackBoundary: { from: 1334882, height: 1334883 }, boundary: { height: 1335000 } });
  });
  it("takes sampled absent storage at the stored opening height as a lower guess", async () => {
    const source = recorder();
    source.finalized = async () => ({ height: 1335610, hash: id(1335610) });
    source.probe = async (key, h) => ({
      channel: key, height: h, hash: id(h), parent: id(h - 1),
      value: h === 1335605 ? null : { agent: id(1), miner: id(2), opened_at: 1335605,
        state: { variant: h < 1335608 ? "Open" : "Settling" } }
    });
    const answer = readSampledClosures(request, source);
    await expect(answer).resolves.toMatchObject([{ channel }]);
    const [row] = await answer;
    expect(row).toMatchObject({ creationBoundary: { from: 1335605, height: 1335606 }, ackBoundary: null,
      boundary: { from: 1335607, height: 1335608 } });
  });
  it("limits a sampled reopened channel to its later interval", async () => {
    const source = recorder();
    source.finalized = async () => ({ height: 130, hash: id(130) });
    source.probe = async (key, h) => ({
      channel: key, height: h, hash: id(h), parent: id(h - 1),
      value: { agent: id(1), miner: id(2), opened_at: h < 120 ? 100 : 120,
        state: { variant: h === 130 || (h >= 110 && h < 120) ? "Closed" : "Open" } }
    });
    const answer = readSampledClosures(request, source);
    await expect(answer).resolves.toMatchObject([{ channel }]);
    const [row] = await answer;
    expect(row!.boundary.height).toBe(130);
    expect(Math.min(...row!.probes.map(r => r.height))).toBe(120);
    expect(row!.scope).toBe("sampled interval only, gaps may hide changes, node supplied body without a root check");
    await expect(readSampledClosures([{ channel, start: 100 }], source)).rejects.toThrow(/sampled/);
  });
  const incomplete = (detail: string) => new Error("Incomplete sampled evidence for " + detail);
  it("checks sampled input types and limits before any read", async () => {
    const src = recorder();
    const head = vi.spyOn(src, "finalized");
    const invalidList = { length: 1, [Symbol.iterator]: () => request.values() };
    await expect(readSampledClosures(invalidList as never, src)).rejects.toThrow(incomplete("list size"));
    for (const bad of ["0x" + "AF".repeat(32), "z" + channel, channel + "z", "0x" + "g".repeat(64), channel + "0", [channel]]) {
      await expect(readSampledClosures([{ channel: bad as string }], src)).rejects.toThrow(incomplete("distinct channel IDs"));
    }
    await expect(readSampledClosures([...request, ...request], src)).rejects.toThrow(incomplete("distinct channel IDs"));
    await expect(readSampledClosures([{ channel, start: 0 }], src)).rejects.toThrow(incomplete("lower bound"));
    await expect(readSampledClosures([{ channel, start: 2 ** 53 }], src)).rejects.toThrow(incomplete("lower bound"));
    expect(head).not.toHaveBeenCalled();
    const keys = Array.from({ length: 16 }, (_, n) => ({ channel: id(100 + n) }));
    await expect(readSampledClosures(keys, src).then(rows => rows.map(r => r.channel))).resolves.toEqual(keys.map(k => k.channel));
  });
  it("requires a positive integral sampled head before probing", async () => {
    const noHeight = recorder();
    noHeight.finalized = async () => ({ hash: id(24) } as never);
    await expect(readSampledClosures(request, noHeight)).rejects.toThrow(incomplete("head height"));
    for (const n of [0, 1.5, 2 ** 53]) {
      const src = recorder();
      src.finalized = async () => ({ height: n, hash: id(24) });
      const probe = vi.spyOn(src, "probe");
      await expect(readSampledClosures(request, src)).rejects.toThrow(incomplete("head height"));
      expect(probe).not.toHaveBeenCalled();
    }
  });
  it("respects sampled interval endpoints and depth", async () => {
    const src = recorder();
    const end = 2 ** 30 + 12;
    src.finalized = async () => ({ height: end, hash: id(end) });
    for (const start of [11, end, end + 1]) {
      await expect(readSampledClosures([{ channel, start }], src)).rejects.toThrow(incomplete("search interval"));
    }
    await expect(readSampledClosures([{ channel, start: 12 }], src)).resolves.toMatchObject([{ boundary: { height: 17 } }]);
    await expect(readSampledClosures([{ channel, start: end - 1 }], src)).rejects.toThrow(incomplete("open bracket"));
  });
  it("makes each sampled probe once and uses lower midpoints", async () => {
    const src = recorder(), read = src.probe;
    const seen = new Set<number>();
    src.probe = async (key, h) => {
      if (seen.has(h)) throw new Error("repeat sampled probe");
      seen.add(h);
      return read(key, h);
    };
    await expect(readSampledClosures(request, src)).resolves.toMatchObject([{ channel }]);
    expect([...seen].slice(0, 4)).toEqual([24, 4, 14, 9]);
    await expect(readSampledClosures([{ channel, start: 11 }], recorder()).then(rows =>
      rows[0]!.probes.map(r => r.height))).resolves.toEqual([24, 11, 17, 14, 15, 16]);
  });
  type Probe = Awaited<ReturnType<SampleSource["probe"]>>;
  const sampleFaults: [string, number, (r: Probe) => void, string][] = [
    ["phase", 24, r => { r.value!.state.variant = "Other"; }, "unknown"],
    ["absent", 17, r => { r.value = null; }, "phase order"],
    ["pending", 17, r => { r.value!.state.variant = "PendingAck"; }, "phase order"],
    ["agent", 11, r => { r.value!.agent = id(9); }, "parties"],
    ["opening", 11, r => { r.value!.opened_at = 5; }, "opening height"],
    ["identity", 11, r => { r.height = 12; }, "probe identity"],
    ["parent", 11, r => { r.parent = "bad"; }, "header consistency"],
    ["parent mismatch", 17, r => { r.parent = id(33); }, "header consistency"],
    ["opening zero", 24, r => { r.value!.opened_at = 0; }, "storage"],
    ["opening fraction", 24, r => { r.value!.opened_at = 1.5; }, "storage"],
    ["future", 24, r => { r.value!.opened_at = 25; }, "storage"],
    ["bad agent", 24, r => { r.value!.agent = "bad"; }, "storage"],
    ["bad miner", 24, r => { r.value!.miner = "bad"; }, "storage"],
    ["absent head", 24, r => { r.value = null; }, "exit at head"],
    ["pending head", 24, r => { r.value!.state.variant = "PendingAck"; }, "exit at head"],
    ["open head", 24, r => { r.value!.state.variant = "Open"; }, "exit at head"],
  ];
  for (const [name, n, edit, reason] of sampleFaults) {
    it("identifies sampled " + name + " failure", async () => {
      const src = recorder(), read = src.probe;
      src.probe = async (key, h) => {
        const r = await read(key, h);
        if (h === n) edit(r);
        return r;
      };
      const error = reason === "unknown" ? new Error("Unknown sampled channel phase") : incomplete(reason);
      await expect(readSampledClosures([{ channel, start: 11 }], src)).rejects.toThrow(error);
    });
  }
  it("allows equal sampled opening heights but rejects a decrease or a change within pending", async () => {
    for (const mode of ["equal", "decrease", "drift"]) {
      const src = recorder(), read = src.probe;
      src.probe = async (key, h) => {
        const r = await read(key, h);
        if (h < 10) r.value!.opened_at = mode === "equal" ? 4 : mode === "decrease" ? 5 : h - 5;
        return r;
      };
      const answer = readSampledClosures([{ channel, start: 6 }], src);
      if (mode === "equal") await expect(answer).resolves.toMatchObject([{ ackBoundary: { height: 10 } }]);
      else await expect(answer).rejects.toThrow(incomplete("opening height"));
    }
  });
  type Body = Awaited<ReturnType<SampleSource["block"]>>;
  const bodyFaults: [string, (b: Body) => void, string][] = [
    ["body", b => { b.hash = id(6); }, "body hash"],
    ["negative", b => { b.events[2]!.index = -1; }, "call index"],
    ["fraction", b => { b.events[2]!.index = 1.5; }, "call index"],
    ["past", b => { b.events[2]!.index = 2; }, "call index"],
    ["pallet", b => { b.calls[1]!.pallet = ""; }, "call data"],
    ["method", b => { b.calls[1]!.call = ""; }, "call data"],
    ["encoding", b => { b.calls[1]!.encoding = ""; }, "call data"],
    ["missing signer", b => { b.calls[1]!.encoding = "Id"; }, "signer encoding"],
    ["bad signer", b => { Object.assign(b.calls[1]!, { encoding: "Id", signer: "bad" }); }, "signer encoding"],
    ["unsigned", b => { Object.assign(b.calls[1]!, { encoding: "Unsigned", signer: id(4) }); }, "signer encoding"],
  ];
  for (const [name, edit, reason] of bodyFaults) {
    it("identifies sampled body " + name + " failure", async () => {
      const src = recorder(), read = src.block;
      src.block = async hash => { const b = await read(hash); edit(b); return b; };
      await expect(readSampledClosures(request, src)).rejects.toThrow(incomplete(reason));
    });
  }
  it("retains sampled Address32 calls at index zero", async () => {
    const src = recorder(), read = src.block;
    src.block = async hash => {
      const b = await read(hash);
      b.events[2]!.index = 0;
      Object.assign(b.calls[0]!, { encoding: "Address32", signer: id(31) });
      return b;
    };
    await expect(readSampledClosures(request, src)).resolves.toMatchObject([{ extrinsics: [{ index: 0, signer: id(31) }] }]);
  });
  it("writes only sampled evidence lines to result.txt", async () => {
    const missing = recorder();
    const block = missing.block;
    missing.block = async hash => {
      const body = await block(hash);
      Object.assign(body.calls[1]!, { call: undefined });
      return body;
    };
    await expect(readSampledClosures(request, missing)).rejects.toThrow(incomplete("call data"));
    const rows = await readSampledClosures([...request, { channel: id(501) }], recorder());
    expect(() => sampledResultText(rows)).not.toThrow();
    const text = sampledResultText(rows);
    const encoded = new TextEncoder().encode(text);
    expect(encoded.at(-1)).toBe(10);
    expect(encoded.filter(byte => byte === 10).length).toBe(rows.length);
    expect(text).not.toContain("\\n");
    expect(text).toBe(rows.map(row => JSON.stringify(row) + "\n").join(""));
    expect(text.trimEnd().split("\n").every(line => line.includes("sampled"))).toBe(true);
    const one = [rows[0]!];
    expect(() => sampledResultText(one)).not.toThrow();
    expect(sampledResultText(one)).toBe(JSON.stringify(one[0]) + "\n");
    expect(() => sampledResultText([])).toThrow(/^Incomplete sampled evidence for result list$/);
    const fields = rows[0]!.events[0]!.fields;
    const prior = { ...fields };
    fields.reward = 9007199254740995n;
    fields.parts = [1n, 9007199254740997n];
    fields.optional = undefined;
    expect(() => sampledResultText(one)).not.toThrow();
    const expected = { ...rows[0]!, events: rows[0]!.events.map((event, i) => i === 0
      ? { ...event, fields: { ...prior, reward: "9007199254740995", parts: ["1", "9007199254740997"] } }
      : event) };
    expect(sampledResultText(one)).toBe(JSON.stringify(expected) + "\n");
    const refusal = /^Incomplete sampled evidence for result list$/;
    expect(() => sampledResultText([rows[0]!, { ...rows[0]! }])).toThrow(refusal);
    expect(() => sampledResultText([...rows, { ...rows[1]!, channel: rows[0]!.channel }])).toThrow(refusal);
    const format = sampledResultText as (input?: unknown) => string;
    const bytes = Uint8Array.of(97, 98, 99);
    for (const bad of [bytes, "abc", null, undefined, { length: 1 }, { length: -1 }, { length: NaN },
      [null], [undefined], [one[0], null], Array(1), [bytes], [{}], [{ channel: "bad" }]]) {
      expect.soft(() => format(bad)).toThrow(refusal);
    }
    expect(() => format()).toThrow(refusal);
    rows[0]!.events[0]!.fields.amount = 9007199254740993n;
    expect(() => sampledResultText(rows)).not.toThrow();
    const firstLine = sampledResultText(rows).split("\n")[0]!;
    expect(JSON.parse(firstLine).events[0].fields.amount).toBe("9007199254740993");
  });
});
