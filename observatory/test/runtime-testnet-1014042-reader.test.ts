// Runtime flop-testnet 1014042 event and recording reader checks:
// 1. Independent reference derivation of shapes/flop-testnet-1014042.json and differential decode of
//    metadata, switch events, LastRuntimeUpgrade and stated constants against polkadot-api.
// 2. Committed shape diff shapes/diff-flop-testnet-1014040-1014042.txt held to a fresh shapeDiff run.
// 3. Decoding System.Events for all six added 1014042 pallet variants (Assets, Holder, Ledger,
//    Campaign, RetainedBootstrap, RetainedMint), with wide integers as decimal strings and whole
//    refusal under 1014040.
// 4. Channel cost recording reader (src/channel-cost/recordings.ts) choosing each block's runtime by
//    System.LastRuntimeUpgrade through runtimeOfBlock, matching fallback metadata by reviewed sha256
//    without requiring state_getRuntimeVersion at parentHash, keeping carrier blocks in their
//    executing runtime, and refusing whole on unreviewed shapes, foreign runtimes, parent version
//    disagreement, null bytes or unverified metadata.
// 5. Channel cost and payment check views on 1014042 blocks printing UNKNOWN with its reason, never 0.
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getDynamicBuilder, getLookupFn } from "@polkadot-api/metadata-builders";
import { decAnyMetadata, unifyMetadata } from "@polkadot-api/substrate-bindings";
import { describe, expect, it, onTestFinished } from "vitest";
import { readShape, shapeDiff } from "../scripts/shape-diff.mjs";
import { readBlocks, render, view } from "../src/channel-cost/index.js";
import { SYSTEM_EVENTS_KEY } from "../src/channel-cost/recordings.js";
import { feedText } from "../src/feed.js";
import { checkPayment, renderPayment } from "../src/payment-check.js";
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
  REVIEWED,
  type ReviewedShape,
  STATED_CONSTANTS,
  type ShapeValue,
  shapeText,
} from "../src/scale/shape.js";
import { DEVNET_GENESIS } from "../src/status.js";
import { canonicalJson } from "../src/store.js";
import { sumsOf } from "../src/sums.js";
import { UPGRADE_KEYS } from "../src/upgrade-watch.js";
import { plain } from "./helpers/plain.js";
import { referenceShape } from "./helpers/reference-shape.js";
import { cat, compact, str, u32, u8 } from "./helpers/scale-write.js";

const pkgUrl = new URL("../", import.meta.url);
const readPkg = (rel: string): string => readFileSync(new URL(rel, pkgUrl), "utf8");
const hexBytes = (hex: string): Uint8Array => Uint8Array.from(Buffer.from(hex.slice(2), "hex"));
const sha256 = (data: Uint8Array | string): string => createHash("sha256").update(data).digest("hex");

const candidateDir = "fixtures/testnet-1014042-candidate/";
const candidateRow = JSON.parse(readPkg(`${candidateDir}candidate.json`)) as ReviewedShape;
const genesisRow = JSON.parse(readPkg(`${candidateDir}genesis.json`)) as {
  answer: { result: string };
  request: { method: string; params: unknown[] };
};
const switchRows = JSON.parse(readPkg(`${candidateDir}switch.json`)) as {
  seq: number;
  request: { method: string; params: unknown[] };
  answer?: { result: unknown };
}[];

const meta42Bytes = Uint8Array.from(readFileSync(new URL(`${candidateDir}metadata.scale`, pkgUrl)));
const meta42Hex = toHex(meta42Bytes);
const shape42Text = readPkg("shapes/flop-testnet-1014042.json");
const shape40Text = readPkg("shapes/flop-testnet-1014040.json");
const windowMetaLine = readPkg("fixtures/testnet-1014040-window/runs/meta-304224/tape.jsonl").trim().split("\n")[1]!;
const meta40Hex = (JSON.parse(windowMetaLine) as { answer: { result: string } }).answer.result;
const meta40Bytes = hexBytes(meta40Hex);

const md42 = parseMetadata(meta42Bytes);
const md40 = parseMetadata(meta40Bytes);
const ref42 = decAnyMetadata(meta42Bytes);
const builder42 = getDynamicBuilder(getLookupFn(unifyMetadata(ref42)));

const switchHeader = switchRows[0]!.answer!.result as {
  number: string;
  parentHash: string;
  stateRoot: string;
  extrinsicsRoot: string;
  digest: unknown;
};
const switchHash = String(switchRows[0]!.request.params[0]);
const switchHeight = Number(switchHeader.number);
const switchParentHash = switchHeader.parentHash;
const switchUpgradeHex = String(switchRows[2]!.answer!.result);
const switchUpgradeBytes = hexBytes(switchUpgradeHex);
const switchEventsHex = String(switchRows[4]!.answer!.result);
const switchEventsBytes = hexBytes(switchEventsHex);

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

function upgradeHexFor(specVersion: number, specName: string): string {
  return toHex(cat(compact(specVersion), str(specName)));
}

interface SpecCall {
  method: string;
  params: unknown[];
  result: unknown;
}

/** Writes one judged recorder run (requests.json, run.json, tape.jsonl, SHA256SUMS). */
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
    ended_at: "2026-11-30T08:51:16.000Z",
    endpoint,
    exit_code: 0,
    exit_reason: `every call was made and recorded: ${calls.length} answered, 0 failed on the way`,
    request_list_sha256: sha256(requestsText),
    schema: "flop-observatory/record-run@0",
    source_sha: "587fa658c7a2bfe60b8e5c7161808899fdf96401",
    started_at: "2026-11-30T08:51:15.000Z",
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
  const dir = mkdtempSync(join(tmpdir(), "obs-1014042-cost-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, "lists"), { recursive: true });
  mkdirSync(join(dir, "runs"), { recursive: true });
  for (const [name, calls] of Object.entries(runs)) {
    writeRun(join(dir, "runs", name), join(dir, "lists", `${name}.json`), calls, endpoint);
  }
  return dir;
}

function makePaymentDir(calls: readonly SpecCall[]): string {
  const dir = mkdtempSync(join(tmpdir(), "obs-1014042-pay-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  writeRun(dir, null, calls);
  return dir;
}

describe("flop-testnet 1014042 decoder row, new event variants and recording readers", () => {
  it("derives shapes/flop-testnet-1014042.json from the reference parse and decodes switch metadata, events and constants identically", () => {
    const row = REVIEWED.find((r) => r.specName === "flop-testnet" && r.specVersion === 1014042);
    // candidate.json stays untouched as the historical pre-voucher switch shape record.
    expect(candidateRow.shapeSha256).toBe("37fd9b502f34919979c643d3bbc6afbf333e349079adfb42d8e01b6c68ad76e0");
    const shape42Sha = sha256(shape42Text);
    expect(shape42Sha).not.toBe(candidateRow.shapeSha256);
    expect(row).toEqual({ ...candidateRow, shapeSha256: shape42Sha });
    expect(shapeText(referenceShape(meta42Bytes) as unknown as ShapeValue)).toBe(shape42Text);
    expect(sha256(shape42Text)).toBe(row!.shapeSha256);

    const eventsTypeId = md42.pallets.find((p) => p.name === "System")!.storage!.entries.find((e) => e.name === "Events")!.value;
    const oursEvents = plain(md42, "ours", eventsTypeId, decodeValue(md42, eventsTypeId, switchEventsBytes));
    const refEvents = plain(md42, "reference", eventsTypeId, builder42.buildStorage("System", "Events").value.dec(switchEventsBytes));
    expect(oursEvents).toEqual(refEvents);
    expect((oursEvents as unknown[]).length).toBe(17);

    const lruTypeId = md42.pallets.find((p) => p.name === "System")!.storage!.entries.find((e) => e.name === "LastRuntimeUpgrade")!.value;
    expect(plain(md42, "ours", lruTypeId, decodeValue(md42, lruTypeId, switchUpgradeBytes))).toEqual(
      plain(md42, "reference", lruTypeId, builder42.buildStorage("System", "LastRuntimeUpgrade").value.dec(switchUpgradeBytes)),
    );

    const basePin = {
      specName: candidateRow.specName,
      specVersion: candidateRow.specVersion,
      genesisHash: candidateRow.genesisHash,
      metadata: meta42Bytes,
      shapeText: shape42Text,
      lastRuntimeUpgrade: switchUpgradeBytes,
    };
    expect(escrowAccountOf(basePin)).toBe(`0x6d6f646c666c6f702f63686e${"00".repeat(20)}`);
    for (const [pallet, constant] of STATED_CONSTANTS) {
      const got = decodeConstantValue({ ...basePin, pallet, constant });
      expect(got.decoded, `${pallet}.${constant}`).toBe(true);
    }
    expect(decodeBlockEvents({ ...basePin, events: cat(switchEventsBytes, u8(0)) })).toMatchObject({
      decoded: false,
      refused: expect.stringContaining("bytes before the end"),
    });
    expect(decodeBlockEvents({ ...basePin, genesisHash: DEVNET_GENESIS, events: switchEventsBytes })).toMatchObject({
      decoded: false,
      refused: expect.stringContaining(DEVNET_GENESIS),
    });
    expect(decodeBlockEvents({ ...basePin, shapeText: shape40Text, events: switchEventsBytes })).toMatchObject({
      decoded: false,
      refused: expect.stringContaining("shapes/flop-testnet-1014042.json"),
    });
  });

  it("holds shapes/diff-flop-testnet-1014040-1014042.txt equal to a fresh shapeDiff run", () => {
    const committed = readPkg("shapes/diff-flop-testnet-1014040-1014042.txt");
    const fresh = `${shapeDiff(
      readShape(shape40Text, "shapes/flop-testnet-1014040.json"),
      readShape(shape42Text, "shapes/flop-testnet-1014042.json"),
    ).join("\n")}\n`;
    expect(committed).toBe(fresh);
    expect(committed.trim().split("\n")).toEqual([
      "specs: flop-testnet 1014040 to flop-testnet 1014042",
      "Aleph: no difference in what the shapes state",
      "Assets.Account: newly stated in the reviewed shape",
      "Assets.Asset: newly stated in the reviewed shape",
      "Assets.Metadata: newly stated in the reviewed shape",
      "Balances.ExistentialDeposit constant: newly stated in the reviewed shape",
      "Campaign.Campaign: newly stated in the reviewed shape",
      "Campaign.ObservedTime: newly stated in the reviewed shape",
      "ComputeChannel: no difference in what the shapes state",
      "EmergencyPause.GlobalPause: newly stated in the reviewed shape",
      "EmergencyPause.PausedPallets: newly stated in the reviewed shape",
      "FlopSessionKeys: no difference in what the shapes state",
      "Holder.BalancesOnHold: newly stated in the reviewed shape",
      "HwCalibration: no difference in what the shapes state",
      "Ledger.Instruments: newly stated in the reviewed shape",
      "Ledger.MaxInstruments constant: newly stated in the reviewed shape",
      "MinerStaking: no difference in what the shapes state",
      "ModelRegistry: no difference in what the shapes state",
      "RetainedBootstrap.BootstrappedAt: newly stated in the reviewed shape",
      "RetainedBootstrap.Configuration: newly stated in the reviewed shape",
      "RetainedMint.Cutoff: newly stated in the reviewed shape",
      "System.Events value each.event: variant Assets added at index 150 (_: Event)",
      "System.Events value each.event: variant Campaign added at index 153 (_: Event)",
      "System.Events value each.event: variant Holder added at index 151 (_: Event)",
      "System.Events value each.event: variant Ledger added at index 152 (_: Event)",
      "System.Events value each.event: variant RetainedBootstrap added at index 154 (_: Event)",
      "System.Events value each.event: variant RetainedMint added at index 156 (_: Event)",
      "Timestamp.Now: newly stated in the reviewed shape",
      "TransactionPayment.NextFeeMultiplier: newly stated in the reviewed shape",
    ]);
  });

  it("decodes System.Events for all six added 1014042 pallet variants, matches the reference, and refuses each under 1014040", () => {
    const apply0 = cat(u8(phaseIndex(md42, "ApplyExtrinsic")), u32(0));
    const init = u8(phaseIndex(md42, "Initialization"));
    const fin = u8(phaseIndex(md42, "Finalization"));
    const fill32 = (byte: number) => new Uint8Array(32).fill(byte);

    const deploymentBytes = cat(
      hexBytes(candidateRow.genesisHash),
      fill32(0xc1),
      u8(3),
      fill32(0xc2),
      fill32(0xc3),
      fill32(0xd1),
      fill32(0xd2),
      fill32(0xd3),
    );

    const assetsIssued = palletVariant(md42, "Assets", "Issued");
    const holderHeld = palletVariant(md42, "Holder", "Held");
    const ledgerCredited = palletVariant(md42, "Ledger", "Credited");
    const campaignActivated = palletVariant(md42, "Campaign", "Activated");
    const bootstrapDone = palletVariant(md42, "RetainedBootstrap", "ValuelessBootstrapped");
    const mintSkipped = palletVariant(md42, "RetainedMint", "VoucherMintSkipped");

    const records: { label: string; index: number; bytes: Uint8Array }[] = [
      {
        label: "Assets.Issued",
        index: assetsIssued.palletIndex,
        bytes: cat(
          apply0,
          u8(assetsIssued.palletIndex),
          u8(assetsIssued.eventIndex),
          fill32(0xa1),
          fill32(0x11),
          leUnsigned(9007199254740993n, 16),
          compact(0),
        ),
      },
      {
        label: "Holder.Held",
        index: holderHeld.palletIndex,
        bytes: cat(
          apply0,
          u8(holderHeld.palletIndex),
          u8(holderHeld.eventIndex),
          fill32(0x22),
          fill32(0xa2),
          u8(0),
          leUnsigned(18014398509481985n, 16),
          compact(0),
        ),
      },
      {
        label: "Ledger.Credited",
        index: ledgerCredited.palletIndex,
        bytes: cat(
          apply0,
          u8(ledgerCredited.palletIndex),
          u8(ledgerCredited.eventIndex),
          fill32(0xa3),
          fill32(0x33),
          leUnsigned(36028797018963969n, 16),
          fill32(0xb3),
          compact(0),
        ),
      },
      {
        label: "Campaign.Activated",
        index: campaignActivated.palletIndex,
        bytes: cat(
          init,
          u8(campaignActivated.palletIndex),
          u8(campaignActivated.eventIndex),
          deploymentBytes,
          leUnsigned(9007199254740995n, 8),
          leUnsigned(9007199254741995n, 8),
          u32(switchHeight),
          compact(0),
        ),
      },
      {
        label: "RetainedBootstrap.ValuelessBootstrapped",
        index: bootstrapDone.palletIndex,
        bytes: cat(init, u8(bootstrapDone.palletIndex), u8(bootstrapDone.eventIndex), deploymentBytes, compact(0)),
      },
      {
        label: "RetainedMint.VoucherMintSkipped",
        index: mintSkipped.palletIndex,
        bytes: cat(
          fin,
          u8(mintSkipped.palletIndex),
          u8(mintSkipped.eventIndex),
          u8(0),
          fill32(0x44),
          leUnsigned(72057594037927937n, 16),
          u8(12),
          compact(0),
        ),
      },
    ];

    const vector = cat(compact(records.length), ...records.map((r) => r.bytes));
    const got = decodeBlockEvents({
      specName: candidateRow.specName,
      specVersion: candidateRow.specVersion,
      genesisHash: candidateRow.genesisHash,
      metadata: meta42Bytes,
      shapeText: shape42Text,
      lastRuntimeUpgrade: switchUpgradeBytes,
      events: vector,
    });
    if (!got.decoded) throw new Error(got.refused);
    expect(got.events.map((e) => [e.pallet, e.palletIndex, e.event, e.eventIndex])).toEqual([
      ["Assets", 150, "Issued", 1],
      ["Holder", 151, "Held", 0],
      ["Ledger", 152, "Credited", 1],
      ["Campaign", 153, "Activated", 0],
      ["RetainedBootstrap", 154, "ValuelessBootstrapped", 0],
      ["RetainedMint", 156, "VoucherMintSkipped", 0],
    ]);
    expect((got.events[0]!.fields as { amount: string }).amount).toBe("9007199254740993");
    expect((got.events[1]!.fields as { amount: string; reason: { variant: string } })).toMatchObject({
      amount: "18014398509481985",
      reason: { variant: "Escrow", fields: null },
    });
    expect((got.events[2]!.fields as { units: string }).units).toBe("36028797018963969");
    expect((got.events[3]!.fields as { activation: { activated_at: string; expires_at: string }; block: number })).toMatchObject({
      activation: { activated_at: "9007199254740995", expires_at: "9007199254741995" },
      block: switchHeight,
    });
    expect((got.events[5]!.fields as { units: string; source: { variant: string }; error: { variant: string } })).toMatchObject({
      units: "72057594037927937",
      source: { variant: "Agent", fields: null },
      error: { variant: "Unavailable", fields: null },
    });

    const eventsTypeId = md42.pallets.find((p) => p.name === "System")!.storage!.entries.find((e) => e.name === "Events")!.value;
    expect(plain(md42, "ours", eventsTypeId, decodeValue(md42, eventsTypeId, vector))).toEqual(
      plain(md42, "reference", eventsTypeId, builder42.buildStorage("System", "Events").value.dec(vector)),
    );

    // Under 1014040, every one of the six new pallet indices is refused whole, never skipped.
    const lru40 = hexBytes(upgradeHexFor(1014040, "flop-testnet"));
    for (const r of records) {
      const single = cat(compact(1), r.bytes);
      const refused = decodeBlockEvents({
        specName: "flop-testnet",
        specVersion: 1014040,
        genesisHash: candidateRow.genesisHash,
        metadata: meta40Bytes,
        shapeText: shape40Text,
        lastRuntimeUpgrade: lru40,
        events: single,
      });
      expect(refused.decoded, r.label).toBe(false);
      if (!refused.decoded) {
        expect(refused.refused, r.label).toContain(`${r.index} is not the index of one of its variants`);
      }
    }
  });

  it("readBlocks decodes the 1014042 switch block by System.LastRuntimeUpgrade without parent runtime version, matching metadata by reviewed sha256", () => {
    expect(genesisRow.request).toEqual({ kind: "rpc", method: "chain_getBlockHash", params: [0] });
    const dir = makeCostBundle({
      anchor: [
        { method: "chain_getBlockHash", params: [0], result: genesisRow.answer.result },
        { method: "chain_getBlockHash", params: [switchHeight - 1], result: switchParentHash },
        { method: "chain_getBlockHash", params: [switchHeight], result: switchHash },
      ],
      switch: [
        { method: "chain_getHeader", params: [switchHash], result: switchHeader },
        { method: "state_getStorage", params: [UPGRADE_KEYS.lastRuntimeUpgrade, switchHash], result: switchUpgradeHex },
        { method: "state_getMetadata", params: [switchHash], result: meta42Hex },
        { method: "state_getStorage", params: [SYSTEM_EVENTS_KEY, switchHash], result: switchEventsHex },
      ],
    });
    const blocks = readBlocks(dir);
    expect(blocks).toHaveLength(1);
    const b = blocks[0]!;
    expect(b).toMatchObject({
      height: switchHeight,
      hash: switchHash,
      genesis: candidateRow.genesisHash,
      specName: "flop-testnet",
      specVersion: 1014042,
      exactParent: false,
      metadataSource: { run: "switch", seq: 2, at: switchHash },
      escrowAccount: `0x6d6f646c666c6f702f63686e${"00".repeat(20)}`,
    });
    expect(b.events).toHaveLength(17);
    expect(b.events.filter((e) => e.pallet === "ComputeChannel" && e.event === "SessionEvidenceRegistered")).toHaveLength(2);
  });

  it("readBlocks decodes an upgrade carrier block in 1014040 and its child in 1014042 by each block's own System.LastRuntimeUpgrade", () => {
    const carrierHeight = switchHeight - 1;
    const carrierParentHash = `0x${"ab".repeat(32)}`;
    const carrierHeader = {
      ...switchHeader,
      number: `0x${carrierHeight.toString(16)}`,
      parentHash: carrierParentHash,
    };
    const emptyEventsHex = toHex(compact(0));
    const dir = makeCostBundle({
      anchor: [
        { method: "chain_getBlockHash", params: [0], result: candidateRow.genesisHash },
        { method: "chain_getBlockHash", params: [carrierHeight - 1], result: carrierParentHash },
        { method: "chain_getBlockHash", params: [carrierHeight], result: switchParentHash },
        { method: "chain_getBlockHash", params: [switchHeight], result: switchHash },
      ],
      carrier: [
        { method: "chain_getHeader", params: [switchParentHash], result: carrierHeader },
        // At the carrier block itself, state_getRuntimeVersion and state_getMetadata already answer 1014042,
        // while System.LastRuntimeUpgrade at the carrier still names 1014040, the runtime that executed it.
        { method: "state_getRuntimeVersion", params: [switchParentHash], result: { specName: "flop-testnet", specVersion: 1014042, transactionVersion: 2 } },
        { method: "state_getMetadata", params: [switchParentHash], result: meta42Hex },
        { method: "state_getStorage", params: [UPGRADE_KEYS.lastRuntimeUpgrade, switchParentHash], result: upgradeHexFor(1014040, "flop-testnet") },
        { method: "state_getStorage", params: [SYSTEM_EVENTS_KEY, switchParentHash], result: emptyEventsHex },
      ],
      oldmeta: [
        // 1014040 metadata recorded at an earlier block hash without state_getRuntimeVersion at that hash.
        { method: "state_getMetadata", params: [`0x${"cd".repeat(32)}`], result: meta40Hex },
      ],
      child: [
        { method: "chain_getHeader", params: [switchHash], result: switchHeader },
        { method: "state_getStorage", params: [UPGRADE_KEYS.lastRuntimeUpgrade, switchHash], result: switchUpgradeHex },
        { method: "state_getStorage", params: [SYSTEM_EVENTS_KEY, switchHash], result: switchEventsHex },
      ],
    });
    const blocks = readBlocks(dir);
    expect(blocks.map((b) => [b.height, b.specName, b.specVersion, b.exactParent, b.events.length])).toEqual([
      [carrierHeight, "flop-testnet", 1014040, false, 0],
      [switchHeight, "flop-testnet", 1014042, true, 17],
    ]);
    expect(blocks[0]!.metadataSource).toEqual({ run: "oldmeta", seq: 0, at: `0x${"cd".repeat(32)}` });
    expect(blocks[1]!.metadataSource).toEqual({ run: "carrier", seq: 2, at: switchParentHash });
  });

  it("readBlocks refuses whole on unreviewed runtimes, non-testnet rows, parent version disagreement, null bytes and unverified metadata", () => {
    const baseAnchor: SpecCall[] = [
      { method: "chain_getBlockHash", params: [0], result: candidateRow.genesisHash },
      { method: "chain_getBlockHash", params: [switchHeight - 1], result: switchParentHash },
      { method: "chain_getBlockHash", params: [switchHeight], result: switchHash },
    ];

    // 1. Unreviewed runtime (1014043) refuses via runtimeOfBlock, never ENOENT on shapes/flop-testnet-1014043.json.
    const unreviewed = makeCostBundle({
      anchor: baseAnchor,
      block: [
        { method: "chain_getHeader", params: [switchHash], result: switchHeader },
        { method: "state_getRuntimeVersion", params: [switchParentHash], result: { specName: "flop-testnet", specVersion: 1014043 } },
        { method: "state_getMetadata", params: [switchParentHash], result: meta42Hex },
        { method: "state_getStorage", params: [UPGRADE_KEYS.lastRuntimeUpgrade, switchHash], result: upgradeHexFor(1014043, "flop-testnet") },
        { method: "state_getStorage", params: [SYSTEM_EVENTS_KEY, switchHash], result: switchEventsHex },
      ],
    });
    expect(() => readBlocks(unreviewed)).toThrow(/no reviewed runtime: .*1014043/);

    // 2. Reviewed devnet row (tzkv-runtime 1014038 on devnet genesis) refuses as non-testnet.
    const devnet = makeCostBundle({
      anchor: [
        { method: "chain_getBlockHash", params: [0], result: DEVNET_GENESIS },
        { method: "chain_getBlockHash", params: [switchHeight - 1], result: switchParentHash },
        { method: "chain_getBlockHash", params: [switchHeight], result: switchHash },
      ],
      block: [
        { method: "chain_getHeader", params: [switchHash], result: switchHeader },
        { method: "state_getMetadata", params: [switchParentHash], result: meta42Hex },
        { method: "state_getStorage", params: [UPGRADE_KEYS.lastRuntimeUpgrade, switchHash], result: upgradeHexFor(1014038, "tzkv-runtime") },
        { method: "state_getStorage", params: [SYSTEM_EVENTS_KEY, switchHash], result: switchEventsHex },
      ],
    });
    expect(() => readBlocks(devnet)).toThrow(/channel-cost requires a testnet recording/);

    // 3. Recorded parent runtime version disagrees with System.LastRuntimeUpgrade (specVersion and specName).
    const mismatchVersion = makeCostBundle({
      anchor: baseAnchor,
      block: [
        { method: "chain_getHeader", params: [switchHash], result: switchHeader },
        { method: "state_getRuntimeVersion", params: [switchParentHash], result: { specName: "flop-testnet", specVersion: 1014040 } },
        { method: "state_getMetadata", params: [switchParentHash], result: meta42Hex },
        { method: "state_getStorage", params: [UPGRADE_KEYS.lastRuntimeUpgrade, switchHash], result: switchUpgradeHex },
        { method: "state_getStorage", params: [SYSTEM_EVENTS_KEY, switchHash], result: switchEventsHex },
      ],
    });
    expect(() => readBlocks(mismatchVersion)).toThrow(/recorded parent runtime version disagrees with LastRuntimeUpgrade/);

    const mismatchName = makeCostBundle({
      anchor: baseAnchor,
      block: [
        { method: "chain_getHeader", params: [switchHash], result: switchHeader },
        { method: "state_getRuntimeVersion", params: [switchParentHash], result: { specName: "tzkv-runtime", specVersion: 1014042 } },
        { method: "state_getMetadata", params: [switchParentHash], result: meta42Hex },
        { method: "state_getStorage", params: [UPGRADE_KEYS.lastRuntimeUpgrade, switchHash], result: switchUpgradeHex },
        { method: "state_getStorage", params: [SYSTEM_EVENTS_KEY, switchHash], result: switchEventsHex },
      ],
    });
    expect(() => readBlocks(mismatchName)).toThrow(/recorded parent runtime version disagrees with LastRuntimeUpgrade/);

    // 4. Null System.Events answer is refused whole, never read as 0 events.
    const nullEvents = makeCostBundle({
      anchor: baseAnchor,
      block: [
        { method: "chain_getHeader", params: [switchHash], result: switchHeader },
        { method: "state_getMetadata", params: [switchParentHash], result: meta42Hex },
        { method: "state_getStorage", params: [UPGRADE_KEYS.lastRuntimeUpgrade, switchHash], result: switchUpgradeHex },
        { method: "state_getStorage", params: [SYSTEM_EVENTS_KEY, switchHash], result: null },
      ],
    });
    expect(() => readBlocks(nullEvents)).toThrow(/expected recorded bytes/);

    // 5. Unverified extra state_getMetadata answer without state_getRuntimeVersion refuses whole.
    const extraBogusMeta = makeCostBundle({
      anchor: baseAnchor,
      block: [
        { method: "chain_getHeader", params: [switchHash], result: switchHeader },
        { method: "state_getMetadata", params: [switchHash], result: meta42Hex },
        { method: "state_getMetadata", params: [`0x${"ee".repeat(32)}`], result: "0xdeadbeef" },
        { method: "state_getStorage", params: [UPGRADE_KEYS.lastRuntimeUpgrade, switchHash], result: switchUpgradeHex },
        { method: "state_getStorage", params: [SYSTEM_EVENTS_KEY, switchHash], result: switchEventsHex },
      ],
    });
    expect(() => readBlocks(extraBogusMeta)).toThrow(/conflicting runtime metadata/);

    // 6. Null state_getRuntimeVersion at metadata hash, unpinned state_getMetadata [], and 3-param System.Events refuse whole.
    const nullMetaVersion = makeCostBundle({
      anchor: baseAnchor,
      block: [
        { method: "chain_getHeader", params: [switchHash], result: switchHeader },
        { method: "state_getRuntimeVersion", params: [switchHash], result: null },
        { method: "state_getMetadata", params: [switchHash], result: meta42Hex },
        { method: "state_getStorage", params: [UPGRADE_KEYS.lastRuntimeUpgrade, switchHash], result: switchUpgradeHex },
        { method: "state_getStorage", params: [SYSTEM_EVENTS_KEY, switchHash], result: switchEventsHex },
      ],
    });
    expect(() => readBlocks(nullMetaVersion)).toThrow(/expected a recorded object/);

    const unpinnedMeta = makeCostBundle({
      anchor: baseAnchor,
      block: [
        { method: "chain_getHeader", params: [switchHash], result: switchHeader },
        { method: "state_getMetadata", params: [], result: meta42Hex },
        { method: "state_getStorage", params: [UPGRADE_KEYS.lastRuntimeUpgrade, switchHash], result: switchUpgradeHex },
        { method: "state_getStorage", params: [SYSTEM_EVENTS_KEY, switchHash], result: switchEventsHex },
      ],
    });
    expect(() => readBlocks(unpinnedMeta)).toThrow(/state_getMetadata needs one block hash/);

    const extraEventsParam = makeCostBundle({
      anchor: baseAnchor,
      block: [
        { method: "chain_getHeader", params: [switchHash], result: switchHeader },
        { method: "state_getMetadata", params: [switchParentHash], result: meta42Hex },
        { method: "state_getStorage", params: [UPGRADE_KEYS.lastRuntimeUpgrade, switchHash], result: switchUpgradeHex },
        { method: "state_getStorage", params: [SYSTEM_EVENTS_KEY, switchHash, "extra"], result: switchEventsHex },
      ],
    });
    expect(() => readBlocks(extraEventsParam)).toThrow(/System\.Events read needs key and block hash/);
  });

  it("prints UNKNOWN with its reason and never 0 on incomplete 1014042 channel evidence across channel-cost and check-payment", () => {
    const channelId = `0x${"55".repeat(32)}`;
    const apply1 = cat(u8(phaseIndex(md42, "ApplyExtrinsic")), u32(1));
    const ccOpened = palletVariant(md42, "ComputeChannel", "ChannelOpened");
    const ccSettled = palletVariant(md42, "ComputeChannel", "Settled");
    const holderHeld = palletVariant(md42, "Holder", "Held");

    const agentBytes = new Uint8Array(32).fill(0x11);
    const minerBytes = new Uint8Array(32).fill(0x22);
    const assetBytes = new Uint8Array(32).fill(0xaa);
    const rootBytes = new Uint8Array(32).fill(0xbb);

    // One ApplyExtrinsic(1) phase on 1014042 with ChannelOpened, Holder.Held (pallet 151) and Settled,
    // but NO Balances.Transfer receipt and NO TransactionFeePaid.
    const eventsBytes = cat(
      compact(3),
      cat(
        apply1,
        u8(ccOpened.palletIndex),
        u8(ccOpened.eventIndex),
        hexBytes(channelId),
        agentBytes,
        minerBytes,
        leUnsigned(100000000000000000n, 16),
        rootBytes,
        compact(0),
      ),
      cat(
        apply1,
        u8(holderHeld.palletIndex),
        u8(holderHeld.eventIndex),
        agentBytes,
        assetBytes,
        u8(0),
        leUnsigned(85000000000000000n, 16),
        compact(0),
      ),
      cat(
        apply1,
        u8(ccSettled.palletIndex),
        u8(ccSettled.eventIndex),
        hexBytes(channelId),
        leUnsigned(85000000000000000n, 16),
        leUnsigned(0n, 16),
        leUnsigned(42n, 16),
        u8(1),
        compact(0),
      ),
    );
    const eventsHex = toHex(eventsBytes);

    const costDir = makeCostBundle({
      anchor: [
        { method: "chain_getBlockHash", params: [0], result: candidateRow.genesisHash },
        { method: "chain_getBlockHash", params: [switchHeight - 1], result: switchParentHash },
        { method: "chain_getBlockHash", params: [switchHeight], result: switchHash },
      ],
      block: [
        { method: "chain_getHeader", params: [switchHash], result: switchHeader },
        { method: "state_getMetadata", params: [switchParentHash], result: meta42Hex },
        { method: "state_getStorage", params: [UPGRADE_KEYS.lastRuntimeUpgrade, switchHash], result: switchUpgradeHex },
        { method: "state_getStorage", params: [SYSTEM_EVENTS_KEY, switchHash], result: eventsHex },
      ],
    });
    const costView = view(readBlocks(costDir), channelId);
    expect(costView.coverage.decoding).toEqual([
      {
        height: switchHeight,
        exactParent: true,
        metadata: { run: "block", seq: 1, at: switchParentHash },
        specName: "flop-testnet",
        specVersion: 1014042,
      },
    ]);
    const minerParty = costView.parties.find((p) => p.role === "miner")!;
    expect([minerParty.received, minerParty.feesSeen, minerParty.net]).toEqual([null, null, null]);
    expect(minerParty.receiptReason).toBe("missing unique escrow transfer");
    expect(costView.feeReason).toBe("missing TransactionFeePaid in a selected phase");
    const costText = render(costView);
    expect(costText).toContain(`Block ${switchHeight} runtime flop-testnet 1014042 · exact parent metadata:`);
    expect(costText).toContain("Fee UNKNOWN (no uniquely attributable TransactionFeePaid)");
    expect(costText).toContain(
      `miner ${toHex(minerBytes)} · received UNKNOWN (missing unique escrow transfer) · fees seen in these 1 recorded blocks UNKNOWN · net UNKNOWN (missing TransactionFeePaid in a selected phase)`,
    );
    expect(costText).not.toMatch(/received 0\b|fees seen in these 1 recorded blocks 0\b|net 0\b/);

    // Payment check on the same 1014042 block: decodes with parent metadata, prints UNKNOWN with reasons, never 0,
    // and refuses when parent metadata is absent or runtime is unreviewed.
    const payDir = makePaymentDir([
      { method: "chain_getBlockHash", params: [0], result: candidateRow.genesisHash },
      { method: "chain_getHeader", params: [switchHash], result: switchHeader },
      { method: "state_getMetadata", params: [switchParentHash], result: meta42Hex },
      { method: "state_getStorage", params: [UPGRADE_KEYS.lastRuntimeUpgrade, switchHash], result: switchUpgradeHex },
      { method: "state_getStorage", params: [SYSTEM_EVENTS_KEY, switchHash], result: eventsHex },
    ]);
    const payment = checkPayment(payDir, channelId, "0.085");
    expect(payment).toMatchObject({
      runtime: { specName: "flop-testnet", specVersion: 1014042 },
      status: "settled",
      reportedMinerRaw: "85000000000000000",
      minerPaidRaw: null,
      matchesExpected: null,
      refundRaw: null,
      scoring: null,
      voucher: expect.objectContaining({
        runtimeSupport: true,
        hasVoucherStorageReads: false,
      }),
      atOrUnderFinalizedHead: null,
    });
    const payText = renderPayment(payment);
    expect(payText).toContain("Runtime flop-testnet 1014042");
    expect(payText).toContain("Miner payout (raw) UNKNOWN (Missing unique escrow transfer to the recorded miner.)");
    expect(payText).toContain("Fees UNKNOWN (no attributable fee recorded)");
    expect(payText).toContain("Verified miner transfer matches caller amount UNKNOWN (missing verified miner transfer)");
    expect(payText).toContain("Ancestry to reported finalized head UNKNOWN (missing recorded ancestry)");

    const noParentMetaDir = makePaymentDir([
      { method: "chain_getBlockHash", params: [0], result: candidateRow.genesisHash },
      { method: "chain_getHeader", params: [switchHash], result: switchHeader },
      { method: "state_getMetadata", params: [switchHash], result: meta42Hex },
      { method: "state_getStorage", params: [UPGRADE_KEYS.lastRuntimeUpgrade, switchHash], result: switchUpgradeHex },
      { method: "state_getStorage", params: [SYSTEM_EVENTS_KEY, switchHash], result: eventsHex },
    ]);
    expect(() => checkPayment(noParentMetaDir, channelId, "0.085")).toThrow(`missing recorded parent metadata at ${switchParentHash}`);

    const unreviewedPayDir = makePaymentDir([
      { method: "chain_getBlockHash", params: [0], result: candidateRow.genesisHash },
      { method: "chain_getHeader", params: [switchHash], result: switchHeader },
      { method: "state_getMetadata", params: [switchParentHash], result: meta42Hex },
      { method: "state_getStorage", params: [UPGRADE_KEYS.lastRuntimeUpgrade, switchHash], result: upgradeHexFor(1014043, "flop-testnet") },
      { method: "state_getStorage", params: [SYSTEM_EVENTS_KEY, switchHash], result: eventsHex },
    ]);
    expect(() => checkPayment(unreviewedPayDir, channelId, "0.085")).toThrow(/no reviewed runtime: .*1014043/);
  });

  it("README.md lists 1014042 among the reviewed testnet rows", () => {
    const readme = readPkg("README.md");
    expect(readme).toContain("This tree includes testnet 1014035, 1014039, 1014040, 1014042, 1014047 and 1014049.");
    expect(readme).not.toContain("The separate 1014042 row is absent here.");
  });
});
