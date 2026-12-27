// Runtime flop-testnet 1014047 event, admission, and payment recording reader checks:
// 1. Independent reference derivation of shapes/flop-testnet-1014047.json and differential decode of
//    metadata, recorded 1014047 block events, LastRuntimeUpgrade, and constants against polkadot-api.
// 2. Committed shape diff shapes/diff-flop-testnet-1014042-1014047.txt held to a fresh shapeDiff run.
// 3. Decoding System.Events for all three changed 1014047 HwCalibration event encodings
//    (BenchmarkCapInvalidated.reason = DeclaredGpuInventoryChanged #2, HardwareRevalidationAttested #7,
//    RecoveryRenewalRequested #8), matching the reference and refusing each whole under 1014042.
// 4. Offline runRecordPayment admission replay and replay of both products (check-payment and
//    channel-cost) on the three recorded 1014047 settlements (755675, 755677, 755683), plus whole
//    refusal on skipped specs (1014043..1014046), unreviewed successor (1014048), wrong genesis or
//    digests, and missing exact parent metadata, and UNKNOWN (never 0) on incomplete evidence.
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getDynamicBuilder, getLookupFn } from "@polkadot-api/metadata-builders";
import { decAnyMetadata, unifyMetadata } from "@polkadot-api/substrate-bindings";
import { describe, expect, it, onTestFinished } from "vitest";
import { readShape, shapeDiff } from "../scripts/shape-diff.mjs";
import { readBlocks, render, view } from "../src/channel-cost/index.js";
import { NEXT_FEE_MULTIPLIER_KEY, SYSTEM_EVENTS_KEY } from "../src/channel-cost/recordings.js";
import { feedText } from "../src/feed.js";
import { checkPayment, renderPayment } from "../src/payment-check.js";
import { defaultPlanner, runRecordPayment, TESTNET_RPC_URL } from "../src/record-payment.js";
import {
  decodeBlockEvents,
  decodeConstantValue,
  escrowAccountOf,
  runtimeOfBlock,
} from "../src/scale/block.js";
import { decodeValue } from "../src/scale/decode.js";
import { type Metadata, parseMetadata } from "../src/scale/metadata.js";
import { toHex } from "../src/scale/reader.js";
import {
  lineFor,
  REVIEWED,
  type ReviewedShape,
  STATED_CONSTANTS,
  type ShapeValue,
  shapeText,
} from "../src/scale/shape.js";
import { DEVNET_GENESIS } from "../src/status.js";
import { canonicalJson } from "../src/store.js";
import { sumsOf } from "../src/sums.js";
import type { Transport } from "../src/transport.js";
import { UPGRADE_KEYS } from "../src/upgrade-watch.js";
import { plain } from "./helpers/plain.js";
import { referenceShape } from "./helpers/reference-shape.js";
import { cat, compact, str, u32, u8 } from "./helpers/scale-write.js";

const pkgUrl = new URL("../", import.meta.url);
const pkgRoot = new URL("../", import.meta.url).pathname;
const readPkg = (rel: string): string => readFileSync(new URL(rel, pkgUrl), "utf8");
const hexBytes = (hex: string): Uint8Array => Uint8Array.from(Buffer.from(hex.slice(2), "hex"));
const sha256 = (data: Uint8Array | string): string => createHash("sha256").update(data).digest("hex");

const candidateDir = "fixtures/testnet-1014047-candidate/";
const candidateRow = JSON.parse(readPkg(`${candidateDir}candidate.json`)) as ReviewedShape;
const genesisRow = JSON.parse(readPkg(`${candidateDir}genesis.json`)) as {
  answer: { result: string };
  request: { method: string; params: unknown[] };
};
const switchRows = JSON.parse(readPkg(`${candidateDir}switch.json`)) as {
  seq: number;
  request: { method: string; params: unknown[] };
  answer?: { result: unknown };
  metadataFile?: string;
}[];

const meta47Bytes = Uint8Array.from(readFileSync(new URL(`${candidateDir}metadata.scale`, pkgUrl)));
const meta47Hex = toHex(meta47Bytes);
const shape47Text = readPkg("shapes/flop-testnet-1014047.json");

const meta42Bytes = Uint8Array.from(readFileSync(new URL("fixtures/testnet-1014042-candidate/metadata.scale", pkgUrl)));
const shape42Text = readPkg("shapes/flop-testnet-1014042.json");

const md47 = parseMetadata(meta47Bytes);
const md42 = parseMetadata(meta42Bytes);
const ref47 = decAnyMetadata(meta47Bytes);
const builder47 = getDynamicBuilder(getLookupFn(unifyMetadata(ref47)));

function upgradeHexFor(specVersion: number, specName: string): string {
  return toHex(cat(compact(specVersion), str(specName)));
}

const upgrade47Hex = upgradeHexFor(1014047, "flop-testnet");
const upgrade47Bytes = hexBytes(upgrade47Hex);
const upgrade42Bytes = hexBytes(upgradeHexFor(1014042, "flop-testnet"));

function palletVariant(md: Metadata, palletName: string, eventName: string): { palletIndex: number; eventIndex: number } {
  const pallet = md.pallets.find((p) => p.name === palletName);
  if (!pallet || pallet.event === null) throw new Error(`missing pallet ${palletName}`);
  const evDef = md.types.at(pallet.event)?.def;
  if (evDef?.kind !== "variant") throw new Error(`pallet ${palletName} event is not variant`);
  const variant = evDef.variants.find((v) => v.name === eventName);
  if (!variant) throw new Error(`missing event ${palletName}.${eventName}`);
  return { palletIndex: pallet.index, eventIndex: variant.index };
}

function phaseIndex(md: Metadata, variantName: string): number {
  const eventsEntry = md.pallets.find((p) => p.name === "System")?.storage?.entries.find((e) => e.name === "Events");
  const seqDef = eventsEntry ? md.types.at(eventsEntry.value)?.def : undefined;
  const recDef = seqDef?.kind === "sequence" ? md.types.at(seqDef.type)?.def : undefined;
  const phaseType = recDef?.kind === "composite" ? recDef.fields.find((f) => f.name === "phase")?.type : undefined;
  const phaseDef = phaseType !== undefined ? md.types.at(phaseType)?.def : undefined;
  if (phaseDef?.kind !== "variant") throw new Error("missing Phase enum");
  const found = phaseDef.variants.find((v) => v.name === variantName);
  if (!found) throw new Error(`missing Phase.${variantName}`);
  return found.index;
}

function leUnsigned(value: bigint, width: number): Uint8Array {
  const out = new Uint8Array(width);
  let rest = value;
  for (let i = 0; i < width; i++) {
    out[i] = Number(rest & 0xffn);
    rest >>= 8n;
  }
  if (rest !== 0n) throw new Error(`overflow encoding width ${width}`);
  return out;
}

interface SpecCall {
  method: string;
  params: unknown[];
  result: unknown;
}

function writeRun(runDir: string, listPath: string | null, calls: readonly SpecCall[], endpoint = "rpc wss://testnet.flop.network"): void {
  mkdirSync(runDir, { recursive: true });
  const listObj = {
    schema: "flop-observatory/requests@0",
    calls: calls.map((c, idx) => ({ method: c.method, params: c.params, why: `recorded call ${idx}` })),
  };
  const requestsText = feedText(listObj);
  if (listPath !== null) writeFileSync(listPath, requestsText);
  else writeFileSync(join(runDir, "requests.json"), requestsText);
  const tapeLines = [
    canonicalJson({ schema: "flop-observatory/tape@0" }),
    ...calls.map((c, seq) =>
      canonicalJson({
        answer: { result: c.result },
        request: { kind: "rpc", method: c.method, params: c.params },
        seq,
      }),
    ),
  ];
  const tapeText = `${tapeLines.join("\n")}\n`;
  const runObj = {
    calls: { answered: calls.length, asked: calls.length, failed: 0 },
    ended_at: "2026-12-04T10:13:10.000Z",
    endpoint,
    exit_code: 0,
    exit_reason: `every call was made and recorded: ${calls.length} answered, 0 failed on the way`,
    request_list_sha256: sha256(requestsText),
    schema: "flop-observatory/record-run@0",
    source_sha: null,
    started_at: "2026-12-04T10:13:09.000Z",
  };
  const runText = feedText(runObj);
  const sumsText = sumsOf([
    ["run.json", runText],
    ["tape.jsonl", tapeText],
  ]);
  writeFileSync(join(runDir, "run.json"), runText);
  writeFileSync(join(runDir, "tape.jsonl"), tapeText);
  writeFileSync(join(runDir, "SHA256SUMS"), sumsText);
}

function makeCostBundle(runs: Record<string, readonly SpecCall[]>, endpoint = "rpc wss://testnet.flop.network"): string {
  const dir = mkdtempSync(join(tmpdir(), "obs-1014047-cost-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, "lists"), { recursive: true });
  mkdirSync(join(dir, "runs"), { recursive: true });
  for (const [name, calls] of Object.entries(runs)) {
    writeRun(join(dir, "runs", name), join(dir, "lists", `${name}.json`), calls, endpoint);
  }
  return dir;
}

function makePaymentDir(calls: readonly SpecCall[]): string {
  const dir = mkdtempSync(join(tmpdir(), "obs-1014047-pay-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  writeRun(dir, null, calls);
  return dir;
}

const RECORDED_JOBS = [
  {
    height: 755675,
    fixture: "fixtures/payment-755675-with-channel",
    channel: "0xf3664ec245dbc1d4dba1be941c8ca61df4f9a805f30d4adc1c8b439f057d39d0",
    expectedMinerFlop: "35.5555",
    grossRaw: "41830000000000000000",
    minerRaw: "35555500000000000000",
    validatorRaw: "5856200000000000000",
    auditRaw: "418300000000000000",
    txFeeRaw: "3405769335366157258",
    exact85_14_1_0: true,
  },
  {
    height: 755677,
    fixture: "fixtures/payment-755677-with-channel",
    channel: "0xa7e98f97918e112d9d9769918bb0d502568aeb0fee9481bd74835890db25c000",
    expectedMinerFlop: "0.000061557000000002",
    grossRaw: "72420000000002",
    minerRaw: "61557000000002",
    validatorRaw: "10138800000000",
    auditRaw: "724200000000",
    txFeeRaw: "3032884687211424863",
    exact85_14_1_0: false,
  },
  {
    height: 755683,
    fixture: "fixtures/payment-755683-with-channel",
    channel: "0xa9a4bbb35c3bf299fd9e5f2efb04990cd3660e69d307e707d9204b51b1e3a6b4",
    expectedMinerFlop: "4.4455",
    grossRaw: "5230000000000000000",
    minerRaw: "4445500000000000000",
    validatorRaw: "732200000000000000",
    auditRaw: "52300000000000000",
    txFeeRaw: "2840179410490249448",
    exact85_14_1_0: true,
  },
] as const;

describe("flop-testnet 1014047 decoder row, changed HwCalibration events, and payment readers", () => {
  it("derives shapes/flop-testnet-1014047.json from the reference parse and decodes recorded 1014047 events and constants identically", () => {
    const row = REVIEWED.find((r) => r.specName === "flop-testnet" && r.specVersion === 1014047);
    expect(row).toEqual({ ...candidateRow, shapeSha256: sha256(shape47Text) });
    expect(genesisRow.request).toEqual({ kind: "rpc", method: "chain_getBlockHash", params: [0] });
    expect(genesisRow.answer.result).toBe(candidateRow.genesisHash);
    expect(switchRows[3]?.metadataFile).toBe("metadata.scale");
    expect(meta47Bytes.length).toBe(candidateRow.metadataBytes);
    expect(sha256(meta47Bytes)).toBe(candidateRow.metadataSha256);
    expect(shapeText(referenceShape(meta47Bytes) as unknown as ShapeValue)).toBe(shape47Text);
    expect(candidateRow.shapeSha256).toBe("7a42abfc94a6f24a81a58f894d18aac84d982a4f2b122ced9791eb9be4646453");
    expect(sha256(shape47Text)).toBe("893c673d88620dd88637143f088ffdf2c277c8adcf49c6d93fd041ad2c8bfd6a");

    const eventsTypeId = md47.pallets.find((p) => p.name === "System")!.storage!.entries.find((e) => e.name === "Events")!.value;
    for (const job of RECORDED_JOBS) {
      const blkLines = readPkg(`${job.fixture}/runs/block/tape.jsonl`).trim().split("\n");
      const evBytes = hexBytes((JSON.parse(blkLines[3]!) as { answer: { result: string } }).answer.result);
      const lruBytes = hexBytes((JSON.parse(blkLines[4]!) as { answer: { result: string } }).answer.result);
      expect(lruBytes).toEqual(upgrade47Bytes);
      const oursEvents = plain(md47, "ours", eventsTypeId, decodeValue(md47, eventsTypeId, evBytes));
      const refEvents = plain(md47, "reference", eventsTypeId, builder47.buildStorage("System", "Events").value.dec(evBytes));
      expect(oursEvents, `block ${job.height}`).toEqual(refEvents);
    }

    const lruTypeId = md47.pallets.find((p) => p.name === "System")!.storage!.entries.find((e) => e.name === "LastRuntimeUpgrade")!.value;
    expect(plain(md47, "ours", lruTypeId, decodeValue(md47, lruTypeId, upgrade47Bytes))).toEqual(
      plain(md47, "reference", lruTypeId, builder47.buildStorage("System", "LastRuntimeUpgrade").value.dec(upgrade47Bytes)),
    );

    const basePin = {
      specName: candidateRow.specName,
      specVersion: candidateRow.specVersion,
      genesisHash: candidateRow.genesisHash,
      metadata: meta47Bytes,
      shapeText: shape47Text,
      lastRuntimeUpgrade: upgrade47Bytes,
    };
    expect(escrowAccountOf(basePin)).toBe(`0x6d6f646c666c6f702f63686e${"00".repeat(20)}`);
    for (const [pallet, constant] of [...STATED_CONSTANTS, ["Ledger", "MaxInstruments"] as const]) {
      const got = decodeConstantValue({ ...basePin, pallet, constant });
      expect(got.decoded, `${pallet}.${constant}`).toBe(true);
    }
    expect(decodeConstantValue({ ...basePin, pallet: "Ledger", constant: "MaxInstruments" })).toMatchObject({
      decoded: true,
      value: 3,
    });

    // Verify ComputeChannel fee rates and the new SessionEvidenceInclusionFeeCap (0.012 FLOP = 12e15 raw) in 1014047 metadata.
    const cc = md47.pallets.find((p) => p.name === "ComputeChannel")!;
    const readCcConst = (name: string) => {
      const c = cc.constants.find((entry) => entry.name === name)!;
      return decodeValue(md47, c.type, c.value);
    };
    expect(readCcConst("InferenceFeeMinerSharePpt")).toBe(850);
    expect(readCcConst("InferenceFeeValidatorSharePpt")).toBe(150);
    expect(readCcConst("AuditFeeSplitPpm")).toBe(10000);
    expect(readCcConst("SessionEvidenceInclusionFeeCap")).toBe("12000000000000000");

    const sampleEvents = hexBytes(
      (JSON.parse(readPkg("fixtures/payment-755677-with-channel/runs/block/tape.jsonl").trim().split("\n")[3]!) as { answer: { result: string } }).answer.result,
    );
    expect(decodeBlockEvents({ ...basePin, events: cat(sampleEvents, u8(0)) })).toMatchObject({
      decoded: false,
      refused: expect.stringContaining("bytes before the end"),
    });
    expect(decodeBlockEvents({ ...basePin, genesisHash: DEVNET_GENESIS, events: sampleEvents })).toMatchObject({
      decoded: false,
      refused: expect.stringContaining(DEVNET_GENESIS),
    });
    expect(decodeBlockEvents({ ...basePin, shapeText: shape42Text, events: sampleEvents })).toMatchObject({
      decoded: false,
      refused: expect.stringContaining("shapes/flop-testnet-1014047.json"),
    });
    expect(decodeBlockEvents({ ...basePin, metadata: meta42Bytes, events: sampleEvents })).toMatchObject({
      decoded: false,
    });
    expect(decodeBlockEvents({ ...basePin, metadata: cat(meta47Bytes, u8(0)), events: sampleEvents })).toMatchObject({
      decoded: false,
      refused: expect.stringContaining("503668"),
    });

    // Skipped intermediate specs (1014043..1014046) and unreviewed successor (1014048) stay refused.
    for (const unreviewed of [1014043, 1014044, 1014045, 1014046, 1014048]) {
      expect(lineFor("flop-testnet", unreviewed, candidateRow.genesisHash)).toContain("is not a reviewed shape");
      expect(runtimeOfBlock(hexBytes(upgradeHexFor(unreviewed, "flop-testnet")), candidateRow.genesisHash)).toMatchObject({
        found: false,
        refused: expect.stringContaining(String(unreviewed)),
      });
    }
  });

  it("holds shapes/diff-flop-testnet-1014042-1014047.txt equal to a fresh shapeDiff run", () => {
    const committed = readPkg("shapes/diff-flop-testnet-1014042-1014047.txt");
    const fresh = `${shapeDiff(
      readShape(shape42Text, "shapes/flop-testnet-1014042.json"),
      readShape(shape47Text, "shapes/flop-testnet-1014047.json"),
    ).join("\n")}\n`;
    expect(committed).toBe(fresh);
    expect(committed.trim().split("\n")).toEqual([
      "specs: flop-testnet 1014042 to flop-testnet 1014047",
      "Aleph: no difference in what the shapes state",
      "Assets: no difference in what the shapes state",
      "Balances: no difference in what the shapes state",
      "Campaign: no difference in what the shapes state",
      "ComputeChannel: no difference in what the shapes state",
      "EmergencyPause: no difference in what the shapes state",
      "FlopSessionKeys: no difference in what the shapes state",
      "Holder: no difference in what the shapes state",
      "HwCalibration: no difference in what the shapes state",
      "Ledger: no difference in what the shapes state",
      "MinerStaking: no difference in what the shapes state",
      "ModelRegistry: no difference in what the shapes state",
      "RetainedBootstrap: no difference in what the shapes state",
      "RetainedMint: no difference in what the shapes state",
      "System.Events value each.event variant HwCalibration variant BenchmarkCapInvalidated.reason: variant DeclaredGpuInventoryChanged added at index 2 ()",
      "System.Events value each.event variant HwCalibration: variant HardwareRevalidationAttested added at index 7 (who: AccountId32, fingerprint: H256)",
      "System.Events value each.event variant HwCalibration: variant RecoveryRenewalRequested added at index 8 (who: AccountId32, requested_at: u32)",
      "Timestamp: no difference in what the shapes state",
      "TransactionPayment: no difference in what the shapes state",
    ]);
  });

  it("decodes all three changed 1014047 HwCalibration event encodings, matches polkadot-api, and refuses each whole under 1014042", () => {
    const apply0 = cat(u8(phaseIndex(md47, "ApplyExtrinsic")), u32(0));
    const fill32 = (byte: number) => new Uint8Array(32).fill(byte);

    const capInvalidated = palletVariant(md47, "HwCalibration", "BenchmarkCapInvalidated");
    const hwAttested = palletVariant(md47, "HwCalibration", "HardwareRevalidationAttested");
    const renewalRequested = palletVariant(md47, "HwCalibration", "RecoveryRenewalRequested");

    const records: { label: string; expectedIndex: number; bytes: Uint8Array }[] = [
      {
        label: "HwCalibration.BenchmarkCapInvalidated(DeclaredGpuInventoryChanged)",
        expectedIndex: 2,
        bytes: cat(apply0, u8(capInvalidated.palletIndex), u8(capInvalidated.eventIndex), fill32(0x51), u8(2), compact(0)),
      },
      {
        label: "HwCalibration.HardwareRevalidationAttested",
        expectedIndex: 7,
        bytes: cat(apply0, u8(hwAttested.palletIndex), u8(hwAttested.eventIndex), fill32(0x52), fill32(0xf7), compact(0)),
      },
      {
        label: "HwCalibration.RecoveryRenewalRequested",
        expectedIndex: 8,
        bytes: cat(apply0, u8(renewalRequested.palletIndex), u8(renewalRequested.eventIndex), fill32(0x53), u32(755683), compact(0)),
      },
    ];

    const vector = cat(compact(records.length), ...records.map((r) => r.bytes));
    const got = decodeBlockEvents({
      specName: candidateRow.specName,
      specVersion: candidateRow.specVersion,
      genesisHash: candidateRow.genesisHash,
      metadata: meta47Bytes,
      shapeText: shape47Text,
      lastRuntimeUpgrade: upgrade47Bytes,
      events: vector,
    });
    if (!got.decoded) throw new Error(got.refused);
    expect(got.events.map((e) => [e.pallet, e.palletIndex, e.event, e.eventIndex])).toEqual([
      ["HwCalibration", 87, "BenchmarkCapInvalidated", 4],
      ["HwCalibration", 87, "HardwareRevalidationAttested", 7],
      ["HwCalibration", 87, "RecoveryRenewalRequested", 8],
    ]);
    expect(got.events[0]!.fields).toEqual({
      who: toHex(fill32(0x51)),
      reason: { variant: "DeclaredGpuInventoryChanged", fields: null },
    });
    expect(got.events[1]!.fields).toEqual({
      who: toHex(fill32(0x52)),
      fingerprint: toHex(fill32(0xf7)),
    });
    expect(got.events[2]!.fields).toEqual({
      who: toHex(fill32(0x53)),
      requested_at: 755683,
    });

    const eventsTypeId = md47.pallets.find((p) => p.name === "System")!.storage!.entries.find((e) => e.name === "Events")!.value;
    expect(plain(md47, "ours", eventsTypeId, decodeValue(md47, eventsTypeId, vector))).toEqual(
      plain(md47, "reference", eventsTypeId, builder47.buildStorage("System", "Events").value.dec(vector)),
    );

    // Under 1014042, all three new variant discriminants (reason #2, event #7, event #8) refuse whole.
    for (const r of records) {
      const single = cat(compact(1), r.bytes);
      const refused = decodeBlockEvents({
        specName: "flop-testnet",
        specVersion: 1014042,
        genesisHash: candidateRow.genesisHash,
        metadata: meta42Bytes,
        shapeText: shape42Text,
        lastRuntimeUpgrade: upgrade42Bytes,
        events: single,
      });
      expect(refused.decoded, r.label).toBe(false);
      if (!refused.decoded) {
        expect(refused.refused, r.label).toContain(`${r.expectedIndex} is not the index of one of its variants`);
      }
    }
  });

  it("replays runRecordPayment offline on raw 1014047 tape answers and matches all three committed payment fixtures byte for byte", async () => {
    const stages = ["anchor", "head-header", "block", "parent-metadata", "channel"] as const;
    for (const job of RECORDED_JOBS) {
      const outDir = join(mkdtempSync(join(tmpdir(), `obs-rt47-admit-${job.height}-`)), "bundle");
      onTestFinished(() => rmSync(join(outDir, ".."), { recursive: true, force: true }));

      const clocks: string[] = [];
      let sourceSha: string | null = null;
      const stageQueues = stages.map((stage) => {
        const runMeta = JSON.parse(readPkg(`${job.fixture}/runs/${stage}/run.json`)) as {
          source_sha: string | null;
          started_at: string;
          ended_at: string;
        };
        sourceSha = runMeta.source_sha;
        clocks.push(runMeta.started_at, runMeta.ended_at);
        const entries = readPkg(`${job.fixture}/runs/${stage}/tape.jsonl`)
          .trim()
          .split("\n")
          .slice(1)
          .map((l) => JSON.parse(l) as { seq: number; request: { method: string; params: unknown[] }; answer: { result: unknown } });
        return { stage, entries };
      });

      let stageIdx = 0;
      let clockIdx = 0;
      const makeTransport = (rpcUrl: string): Transport => {
        const current = stageQueues[stageIdx++]!;
        let callIdx = 0;
        return {
          trust: "trusted RPC",
          label: `rpc ${rpcUrl}`,
          async rpc(method, params) {
            const expected = current.entries[callIdx++];
            if (!expected) throw new Error(`unexpected extra RPC ${method}`);
            expect([method, params]).toEqual([expected.request.method, expected.request.params]);
            return expected.answer.result;
          },
          async httpGet() {
            throw new Error("unexpected httpGet");
          },
          now: () => "2026-12-04T10:12:00.000Z",
          close: () => undefined,
        };
      };

      const res = await runRecordPayment(makeTransport, {
        height: job.height,
        out: outDir,
        channel: job.channel,
        rpc: TESTNET_RPC_URL,
        sourceSha,
        clock: () => clocks[clockIdx++]!,
        planner: {
          ...defaultPlanner,
          parentMetadata(parentHash) {
            // Replay the two reads actually made. Check the current plan adds only the two later exact-parent reads.
            const current = defaultPlanner.parentMetadata(parentHash);
            const historical = current.slice(0, -2);
            expect(historical).toEqual(JSON.parse(readPkg(`${job.fixture}/lists/parent-metadata.json`)).calls);
            expect(current.at(-2)).toMatchObject({ method: "state_getStorage", params: [NEXT_FEE_MULTIPLIER_KEY, parentHash] });
            expect(current.at(-1)).toMatchObject({ method: "state_getStorage", params: [UPGRADE_KEYS.lastRuntimeUpgrade, parentHash] });
            return historical;
          },
        },
      });
      expect(res.code).toBe(0);
      for (const stage of stages) {
        expect(readFileSync(join(outDir, "lists", `${stage}.json`), "utf8")).toBe(readPkg(`${job.fixture}/lists/${stage}.json`));
        for (const f of ["SHA256SUMS", "run.json", "tape.jsonl"]) {
          expect(readFileSync(join(outDir, "runs", stage, f), "utf8")).toBe(readPkg(`${job.fixture}/runs/${stage}/${f}`));
        }
      }
    }
  });

  it("replays check-payment and channel-cost on all three admitted 1014047 settlement fixtures and verifies legs, fees, and voucher issuances", () => {
    const capRaw = 12_000_000_000_000_000n;
    for (const job of RECORDED_JOBS) {
      const fixtureDir = join(pkgRoot, job.fixture);
      const payment = checkPayment(fixtureDir, job.channel, job.expectedMinerFlop);
      expect(payment.runtime).toEqual({ specName: "flop-testnet", specVersion: 1014047 });
      expect(payment.status).toBe("settled");
      expect(payment.matchesExpected).toBe(true);
      expect(payment.grossSettlementRaw).toBe(job.grossRaw);
      expect(payment.minerPaidRaw).toBe(job.minerRaw);
      expect(payment.reportedMinerRaw).toBe(job.minerRaw);
      expect(payment.refundRaw).toBeNull();
      expect(payment.channelAfter?.state).toBe("Closed");
      expect(payment.channelAfter?.openingDepositRaw).toBe(job.grossRaw);

      const valFee = payment.fees.find((f) => f.kind === "validator");
      const audFee = payment.fees.find((f) => f.kind === "audit earmark");
      const txFee = payment.fees.find((f) => f.kind === "transaction");
      expect(valFee?.raw).toBe(job.validatorRaw);
      expect(audFee?.raw).toBe(job.auditRaw);
      expect(txFee?.raw).toBe(job.txFeeRaw);
      expect(txFee?.payerRole).toBe("miner");
      // Settlement transaction fee is standard weight/length fee, well above the 0.012 FLOP register_session_evidence cap.
      expect(BigInt(txFee!.raw) > capRaw).toBe(true);

      const g = BigInt(job.grossRaw);
      const m = BigInt(job.minerRaw);
      const v = BigInt(job.validatorRaw);
      const a = BigInt(job.auditRaw);
      expect(m + v + a).toBe(g);
      expect(m * 100n === g * 85n && v * 100n === g * 14n && a * 100n === g * 1n).toBe(job.exact85_14_1_0);
      if (!job.exact85_14_1_0) {
        // Block 755677 gross is 72420000000002 raw (2 mod 100); floor protocol legs leave 2 raw units in miner payout.
        expect(v).toBe((g * 150n) / 1000n - (g * 10000n) / 1000000n);
        expect(a).toBe((g * 10000n) / 1000000n);
        expect(m).toBe(g - v - a);
      }

      const buyerIss = payment.issuances?.find((i) => i.beneficiaryRole === "buyer");
      const minerIss = payment.issuances?.find((i) => i.beneficiaryRole === "miner");
      expect(buyerIss).toMatchObject({ unitsRaw: job.grossRaw, paired: true, pallets: ["Assets", "Ledger"] });
      expect(minerIss).toMatchObject({ unitsRaw: job.minerRaw, paired: true, pallets: ["Assets", "Ledger"] });

      const renderedPay = renderPayment(payment);
      expect(renderedPay).toContain("Runtime flop-testnet 1014047");
      expect(renderedPay).toContain(
        `Issuance asset ${buyerIss!.asset} beneficiary ${payment.buyer} (buyer (${buyerIss!.beneficiaryRoleEvidence})) units (raw) ${job.grossRaw} [paired] (${buyerIss!.evidence})`,
      );
      expect(renderedPay).toContain(
        `Issuance asset ${minerIss!.asset} beneficiary ${payment.miner} (miner (${minerIss!.beneficiaryRoleEvidence})) units (raw) ${job.minerRaw} [paired] (${minerIss!.evidence})`,
      );

      // Also replay channel-cost on the same admitted 1014047 bundle (single close block without ChannelOpened keeps parties unknown, never 0).
      const costBlocks = readBlocks(fixtureDir);
      expect(costBlocks).toHaveLength(1);
      expect(costBlocks[0]?.events.some((e) => e.pallet === "ComputeChannel" && e.event === "Settled")).toBe(true);
      const costView = view(costBlocks, job.channel);
      expect(costView.coverage.decoding).toEqual([
        expect.objectContaining({
          height: job.height,
          exactParent: true,
          specName: "flop-testnet",
          specVersion: 1014047,
        }),
      ]);
      const costRendered = render(costView);
      expect(costRendered).toContain(`Block ${job.height} runtime flop-testnet 1014047 · exact parent metadata:`);
    }
  });

  it("prints UNKNOWN with its reason and never 0 on incomplete 1014047 evidence, and refuses missing exact parent metadata", () => {
    const blkLines = readPkg("fixtures/payment-755683-with-channel/runs/block/tape.jsonl").trim().split("\n");
    const header = JSON.parse(blkLines[1]!) as { answer: { result: { number: string; parentHash: string } }; request: { params: string[] } };
    const blockHash = header.request.params[0]!;
    const parentHash = header.answer.result.parentHash;
    const fill32 = (byte: number) => new Uint8Array(32).fill(byte);
    const channelId = toHex(fill32(0xc9));
    const agentBytes = fill32(0xa9);
    const minerBytes = fill32(0xb9);
    const rootBytes = fill32(0xd9);
    const apply1 = cat(u8(phaseIndex(md47, "ApplyExtrinsic")), u32(1));
    const ccOpened = palletVariant(md47, "ComputeChannel", "ChannelOpened");
    const settled = palletVariant(md47, "ComputeChannel", "Settled");
    const hwAttested = palletVariant(md47, "HwCalibration", "HardwareRevalidationAttested");

    // Incomplete 1014047 block: includes ChannelOpened, a 1014047-only HwCalibration.HardwareRevalidationAttested event,
    // and ComputeChannel.Settled without an escrow transfer or TransactionFeePaid.
    const eventsHex = toHex(
      cat(
        compact(3),
        cat(
          apply1,
          u8(ccOpened.palletIndex),
          u8(ccOpened.eventIndex),
          hexBytes(channelId),
          agentBytes,
          minerBytes,
          leUnsigned(100_000_000_000_000_000n, 16),
          rootBytes,
          compact(0),
        ),
        cat(apply1, u8(hwAttested.palletIndex), u8(hwAttested.eventIndex), fill32(0x61), fill32(0x62), compact(0)),
        cat(
          apply1,
          u8(settled.palletIndex),
          u8(settled.eventIndex),
          hexBytes(channelId),
          leUnsigned(85_000_000_000_000_000n, 16),
          leUnsigned(0n, 16),
          leUnsigned(100n, 16),
          u8(1),
          compact(0),
        ),
      ),
    );

    const costDir = makeCostBundle({
      anchor: [
        { method: "chain_getBlockHash", params: [0], result: candidateRow.genesisHash },
        { method: "chain_getBlockHash", params: [755682], result: parentHash },
        { method: "chain_getBlockHash", params: [755683], result: blockHash },
      ],
      block: [
        { method: "chain_getHeader", params: [blockHash], result: header.answer.result },
        { method: "state_getMetadata", params: [parentHash], result: meta47Hex },
        { method: "state_getStorage", params: [UPGRADE_KEYS.lastRuntimeUpgrade, blockHash], result: upgrade47Hex },
        { method: "state_getStorage", params: [SYSTEM_EVENTS_KEY, blockHash], result: eventsHex },
      ],
    });
    const costView = view(readBlocks(costDir), channelId);
    const costText = render(costView);
    expect(costText).toContain("Block 755683 runtime flop-testnet 1014047 · exact parent metadata:");
    expect(costText).toContain("Fee UNKNOWN (no uniquely attributable TransactionFeePaid)");
    expect(costText).not.toMatch(/received 0\b|fees seen in these 1 recorded blocks 0\b|net 0\b/);

    const payDir = makePaymentDir([
      { method: "chain_getBlockHash", params: [0], result: candidateRow.genesisHash },
      { method: "chain_getHeader", params: [blockHash], result: header.answer.result },
      { method: "state_getMetadata", params: [parentHash], result: meta47Hex },
      { method: "state_getStorage", params: [UPGRADE_KEYS.lastRuntimeUpgrade, blockHash], result: upgrade47Hex },
      { method: "state_getStorage", params: [SYSTEM_EVENTS_KEY, blockHash], result: eventsHex },
    ]);
    const payment = checkPayment(payDir, channelId, "0.085");
    expect(payment).toMatchObject({
      runtime: { specName: "flop-testnet", specVersion: 1014047 },
      status: "settled",
      minerPaidRaw: null,
      matchesExpected: null,
    });
    const payText = renderPayment(payment);
    expect(payText).toContain("Miner payout (raw) UNKNOWN");
    expect(payText).toContain("Fees UNKNOWN (no attributable fee recorded)");

    // Metadata recorded at blockHash rather than parentHash is refused by checkPayment.
    const wrongMetaHashDir = makePaymentDir([
      { method: "chain_getBlockHash", params: [0], result: candidateRow.genesisHash },
      { method: "chain_getHeader", params: [blockHash], result: header.answer.result },
      { method: "state_getMetadata", params: [blockHash], result: meta47Hex },
      { method: "state_getStorage", params: [UPGRADE_KEYS.lastRuntimeUpgrade, blockHash], result: upgrade47Hex },
      { method: "state_getStorage", params: [SYSTEM_EVENTS_KEY, blockHash], result: eventsHex },
    ]);
    expect(() => checkPayment(wrongMetaHashDir, channelId, "0.085")).toThrow(`missing recorded parent metadata at ${parentHash}`);
  });

  it("README.md lists 1014047 among the reviewed testnet rows and prints its shape and metadata digests", () => {
    const readme = readPkg("README.md");
    expect(readme).toContain("This tree includes testnet 1014035, 1014039, 1014040, 1014042, 1014047 and 1014049.");
    expect(readme).not.toContain("The separate 1014047 row is absent here.");
    const collapsed = readme.replace(/\s+/g, " ");
    expect(collapsed).toContain(
      `The flop-testnet 1014047 shape is shapes/flop-testnet-1014047.json, SHA-256 ${sha256(shape47Text)} (${sha256(shape47Text).slice(0, 8)}...${sha256(shape47Text).slice(-4)}). Its ${candidateRow.metadataBytes} metadata bytes have SHA-256 ${candidateRow.metadataSha256}.`,
    );
  });
});
