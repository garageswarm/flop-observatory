// Runtime flop-testnet 1014049 shape, switch, transition, and added ModelRegistry event review checks:
// 1. Independent reference derivation of shapes/flop-testnet-1014049.json from 507,590 metadata bytes
//    and differential decode of post-switch block 1044269 events, LastRuntimeUpgrade, and constants against polkadot-api.
// 2. Committed shape diff shapes/diff-flop-testnet-1014047-1014049.txt held to a fresh shapeDiff run.
// 3. Switch boundary verification: carrier 1024892 decodes under 1014047 and refuses 1014049, first new block 1024893
//    resolves to 1014049, post-switch head 1044269 decodes under 1014049 and refuses under 1014047.
// 4. Transition differences (["System.Events value"]) and whole refusal on unreviewed specs 1014048 and 1014050.
// 5. Decoding System.Events for all three added 1014049 ModelRegistry variants (#35 ModelWeightSegmentsSet,
//    #36 WeightHoldRenewed, #37 WeightHoldReleased across Active/Lapsed/Withdrawn), matching polkadot-api and
//    refusing each whole under 1014047.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { getDynamicBuilder, getLookupFn } from "@polkadot-api/metadata-builders";
import { decAnyMetadata, unifyMetadata } from "@polkadot-api/substrate-bindings";
import { describe, expect, it } from "vitest";
import { readShape, shapeDiff } from "../scripts/shape-diff.mjs";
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
  deriveShape,
  isStatedConstantFor,
  isStatedEntryFor,
  lineFor,
  metadataIdentityRefusal,
  REVIEWED,
  type ReviewedShape,
  STATED_CONSTANTS,
  type ShapeValue,
  shapeText,
  statedConstantsOf,
  statedEntriesOf,
  statesTestnetVoucher,
  tablesFor,
  transitionDifferences,
} from "../src/scale/shape.js";
import { DEVNET_GENESIS } from "../src/status.js";
import { plain } from "./helpers/plain.js";
import { referenceShape } from "./helpers/reference-shape.js";
import { cat, compact, str, u32, u8 } from "./helpers/scale-write.js";

const pkgUrl = new URL("../", import.meta.url);
const readPkg = (rel: string): string => readFileSync(new URL(rel, pkgUrl), "utf8");
const hexBytes = (hex: string): Uint8Array => Uint8Array.from(Buffer.from(hex.slice(2), "hex"));
const sha256 = (data: Uint8Array | string): string => createHash("sha256").update(data).digest("hex");

const candidateDir = "fixtures/testnet-1014049-candidate/";
const candidateRow = JSON.parse(readPkg(`${candidateDir}candidate.json`)) as ReviewedShape;
const genesisRow = JSON.parse(readPkg(`${candidateDir}genesis.json`)) as {
  answer: { result: string };
  request: { kind: string; method: string; params: unknown[] };
};
const switchRows = JSON.parse(readPkg(`${candidateDir}switch.json`)) as {
  seq: number;
  request: { kind: string; method: string; params: unknown[] };
  answer?: { result: unknown };
  metadataFile?: string;
}[];

const meta49Bytes = Uint8Array.from(readFileSync(new URL(`${candidateDir}metadata.scale`, pkgUrl)));
const shape49Text = readPkg("shapes/flop-testnet-1014049.json");

const meta47Bytes = Uint8Array.from(readFileSync(new URL("fixtures/testnet-1014047-candidate/metadata.scale", pkgUrl)));
const shape47Text = readPkg("shapes/flop-testnet-1014047.json");

const md49 = parseMetadata(meta49Bytes);
const md47 = parseMetadata(meta47Bytes);
const ref49 = decAnyMetadata(meta49Bytes);
const builder49 = getDynamicBuilder(getLookupFn(unifyMetadata(ref49)));
const ref47 = decAnyMetadata(meta47Bytes);
const builder47 = getDynamicBuilder(getLookupFn(unifyMetadata(ref47)));

function upgradeHexFor(specVersion: number, specName: string): string {
  return toHex(cat(compact(specVersion), str(specName)));
}

const upgrade49Bytes = hexBytes(upgradeHexFor(1014049, "flop-testnet"));
const upgrade47Bytes = hexBytes(upgradeHexFor(1014047, "flop-testnet"));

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

describe("flop-testnet 1014049 reviewed shape row, switch carrier 1024892, and added ModelRegistry events", () => {
  it("derives shapes/flop-testnet-1014049.json from both deriveShape and referenceShape and decodes block 1044269 events and constants identically", () => {
    const row = REVIEWED.find((r) => r.specName === "flop-testnet" && r.specVersion === 1014049);
    expect(row).toEqual(candidateRow);
    expect(genesisRow.request).toEqual({ kind: "rpc", method: "chain_getBlockHash", params: [0] });
    expect(genesisRow.answer.result).toBe(candidateRow.genesisHash);
    expect(switchRows[9]?.metadataFile).toBe("metadata.scale");
    expect(meta49Bytes.length).toBe(candidateRow.metadataBytes);
    expect(sha256(meta49Bytes)).toBe(candidateRow.metadataSha256);
    expect(shapeText(deriveShape(md49))).toBe(shape49Text);
    expect(shapeText(referenceShape(meta49Bytes) as unknown as ShapeValue)).toBe(shape49Text);
    expect(sha256(shape49Text)).toBe(candidateRow.shapeSha256);

    // Scoped voucher tables remain identical between 1014047 and 1014049.
    expect(statesTestnetVoucher("flop-testnet", 1014049)).toBe(true);
    const t47 = tablesFor("flop-testnet", 1014047);
    const t49 = tablesFor("flop-testnet", 1014049);
    expect(statedEntriesOf(t49.entries)).toEqual(statedEntriesOf(t47.entries));
    expect(statedConstantsOf(t49.constants)).toEqual(statedConstantsOf(t47.constants));
    expect(isStatedEntryFor("flop-testnet", 1014049, "Ledger", "Instruments")).toBe(true);
    expect(isStatedConstantFor("flop-testnet", 1014049, "Ledger", "MaxInstruments")).toBe(true);

    const headEventsBytes = hexBytes((switchRows[10]!.answer as { result: string }).result);
    const headLruBytes = hexBytes((switchRows[8]!.answer as { result: string }).result);
    expect(headLruBytes).toEqual(upgrade49Bytes);

    const eventsTypeId = md49.pallets.find((p) => p.name === "System")!.storage!.entries.find((e) => e.name === "Events")!.value;
    const recDef = md49.types.at(eventsTypeId)!.def;
    if (recDef.kind !== "sequence") throw new Error("expected sequence for System.Events");
    const recTypeId = recDef.type;
    const oursRaw = decodeValue(md49, eventsTypeId, headEventsBytes) as {
      phase: unknown;
      event: { variant: string; fields: { variant: string; fields: Record<string, unknown> | null } };
      topics: unknown;
    }[];
    const refRaw = builder49.buildStorage("System", "Events").value.dec(headEventsBytes) as {
      phase: unknown;
      event: { type: string; value: { type: string; value: Record<string, unknown> } };
      topics: unknown;
    }[];
    expect(oursRaw.length).toBe(113);
    expect(refRaw.length).toBe(113);
    for (let i = 0; i < oursRaw.length; i++) {
      const o = oursRaw[i]!;
      const r = refRaw[i]!;
      if (o.event.variant === "System" && o.event.fields.variant === "ExtrinsicFailed" && (o.event.fields.fields?.dispatch_error as { variant?: string } | undefined)?.variant === "Module") {
        // polkadot-api resolves sp_runtime::ModuleError { index: 103, error: 0x00000000 } to the pallet's named Error variant.
        expect(o.event.fields.fields?.dispatch_error).toEqual({
          variant: "Module",
          fields: { index: 103, error: "0x00000000" },
        });
        const p103 = md49.pallets.find((p) => p.index === 103)!;
        const errDef = md49.types.at(p103.error!)!.def;
        const err0Name = errDef.kind === "variant" ? errDef.variants.find((v) => v.index === 0)?.name : undefined;
        expect(r.event.value.value.dispatch_error).toMatchObject({
          type: "Module",
          value: { type: p103.name, value: { type: err0Name } },
        });
      } else {
        expect(plain(md49, "ours", recTypeId, o), `event ${i}`).toEqual(plain(md49, "reference", recTypeId, r));
      }
    }

    const lruTypeId = md49.pallets.find((p) => p.name === "System")!.storage!.entries.find((e) => e.name === "LastRuntimeUpgrade")!.value;
    expect(plain(md49, "ours", lruTypeId, decodeValue(md49, lruTypeId, upgrade49Bytes))).toEqual(
      plain(md49, "reference", lruTypeId, builder49.buildStorage("System", "LastRuntimeUpgrade").value.dec(upgrade49Bytes)),
    );

    const basePin = {
      specName: candidateRow.specName,
      specVersion: candidateRow.specVersion,
      genesisHash: candidateRow.genesisHash,
      metadata: meta49Bytes,
      shapeText: shape49Text,
      lastRuntimeUpgrade: upgrade49Bytes,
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

    // Pin refusals on corrupted events, genesis, shape file, and metadata bytes/length.
    expect(decodeBlockEvents({ ...basePin, events: cat(headEventsBytes, u8(0)) })).toMatchObject({
      decoded: false,
      refused: expect.stringContaining("bytes before the end"),
    });
    expect(decodeBlockEvents({ ...basePin, genesisHash: DEVNET_GENESIS, events: headEventsBytes })).toMatchObject({
      decoded: false,
      refused: expect.stringContaining(DEVNET_GENESIS),
    });
    expect(decodeBlockEvents({ ...basePin, shapeText: shape47Text, events: headEventsBytes })).toMatchObject({
      decoded: false,
      refused: expect.stringContaining("shapes/flop-testnet-1014049.json"),
    });
    expect(decodeBlockEvents({ ...basePin, metadata: meta47Bytes, events: headEventsBytes })).toMatchObject({
      decoded: false,
    });
    expect(decodeBlockEvents({ ...basePin, metadata: cat(meta49Bytes, u8(0)), events: headEventsBytes })).toMatchObject({
      decoded: false,
      refused: expect.stringContaining("507590"),
    });
  });

  it("holds shapes/diff-flop-testnet-1014047-1014049.txt equal to a fresh shapeDiff run", () => {
    const committed = readPkg("shapes/diff-flop-testnet-1014047-1014049.txt");
    const fresh = `${shapeDiff(
      readShape(shape47Text, "shapes/flop-testnet-1014047.json"),
      readShape(shape49Text, "shapes/flop-testnet-1014049.json"),
    ).join("\n")}\n`;
    expect(committed).toBe(fresh);
    expect(committed.trim().split("\n")).toEqual([
      "specs: flop-testnet 1014047 to flop-testnet 1014049",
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
      "System.Events value each.event variant ModelRegistry: variant ModelWeightSegmentsSet added at index 35 (model_hash: H256, table: H256, segments: u32)",
      "System.Events value each.event variant ModelRegistry: variant WeightHoldReleased added at index 37 (model_hash: H256, state: WeightHoldState)",
      "System.Events value each.event variant ModelRegistry: variant WeightHoldRenewed added at index 36 (model_hash: H256, until: u32)",
      "Timestamp: no difference in what the shapes state",
      "TransactionPayment: no difference in what the shapes state",
    ]);
  });

  it("verifies carrier 1024892 under 1014047, first post-switch block 1024893, and head block 1044269 under 1014049", () => {
    expect(switchRows.map((r) => r.seq)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);

    // 1. Carrier block 1024892: post-state runtimeVersion is 1014049, while LastRuntimeUpgrade is 1014047 and its 20 events decode under 1014047.
    const carrierHash = (switchRows[0]!.answer as { result: string }).result;
    expect(carrierHash).toMatch(/^0x[0-9a-f]{64}$/);
    expect(switchRows[0]!.request).toEqual({ kind: "rpc", method: "chain_getBlockHash", params: [1024892] });
    for (const row of switchRows.slice(1, 5)) expect(row.request.params.at(-1)).toBe(carrierHash);

    const carrierHeader = (switchRows[1]!.answer as { result: { number: string; parentHash: string } }).result;
    expect(switchRows[1]!.request).toEqual({ kind: "rpc", method: "chain_getHeader", params: [carrierHash] });
    expect(Number(carrierHeader.number)).toBe(1024892);
    expect(carrierHeader.parentHash).toMatch(/^0x[0-9a-f]{64}$/);

    expect(switchRows[2]!.request).toEqual({ kind: "rpc", method: "state_getRuntimeVersion", params: [carrierHash] });
    expect(switchRows[2]!.answer?.result).toMatchObject({
      specName: "flop-testnet",
      specVersion: 1014049,
      transactionVersion: 2,
    });
    const carrierUpgrade = hexBytes((switchRows[3]!.answer as { result: string }).result);
    expect(carrierUpgrade).toEqual(upgrade47Bytes);
    expect(runtimeOfBlock(carrierUpgrade, candidateRow.genesisHash)).toMatchObject({
      found: true,
      reviewed: { specName: "flop-testnet", specVersion: 1014047 },
    });
    const lru47TypeId = md47.pallets.find((p) => p.name === "System")!.storage!.entries.find((e) => e.name === "LastRuntimeUpgrade")!.value;
    expect(plain(md47, "ours", lru47TypeId, decodeValue(md47, lru47TypeId, carrierUpgrade))).toEqual(
      plain(md47, "reference", lru47TypeId, builder47.buildStorage("System", "LastRuntimeUpgrade").value.dec(carrierUpgrade)),
    );

    const carrierEvents = hexBytes((switchRows[4]!.answer as { result: string }).result);
    expect(carrierEvents.length).toBe(981);
    const decodedCarrier = decodeBlockEvents({
      specName: "flop-testnet",
      specVersion: 1014047,
      genesisHash: candidateRow.genesisHash,
      metadata: meta47Bytes,
      shapeText: shape47Text,
      lastRuntimeUpgrade: carrierUpgrade,
      events: carrierEvents,
    });
    expect(decodedCarrier.decoded).toBe(true);
    if (decodedCarrier.decoded) {
      expect(decodedCarrier.events.map((e) => `${e.pallet}.${e.event}`)).toEqual([
        "Balances.Minted",
        "Balances.Minted",
        "FlopSubsidy.SubsidyPaid",
        "System.ExtrinsicSuccess",
        "Aleph.FinalizedReported",
        "System.ExtrinsicSuccess",
        "System.CodeUpdated",
        "System.ExtrinsicSuccess",
        "Balances.Withdraw",
        "Balances.Transfer",
        "Balances.Deposit",
        "TransactionPayment.TransactionFeePaid",
        "System.ExtrinsicSuccess",
        "Balances.Withdraw",
        "DaRegistry.BlobRegistered",
        "ComputeChannel.SessionEvidenceRegistered",
        "Balances.Deposit",
        "Balances.Deposit",
        "TransactionPayment.TransactionFeePaid",
        "System.ExtrinsicSuccess",
      ]);
    }
    const ev47TypeId = md47.pallets.find((p) => p.name === "System")!.storage!.entries.find((e) => e.name === "Events")!.value;
    expect(plain(md47, "ours", ev47TypeId, decodeValue(md47, ev47TypeId, carrierEvents))).toEqual(
      plain(md47, "reference", ev47TypeId, builder47.buildStorage("System", "Events").value.dec(carrierEvents)),
    );
    expect(
      decodeBlockEvents({
        specName: "flop-testnet",
        specVersion: 1014049,
        genesisHash: candidateRow.genesisHash,
        metadata: meta49Bytes,
        shapeText: shape49Text,
        lastRuntimeUpgrade: carrierUpgrade,
        events: carrierEvents,
      }),
    ).toMatchObject({
      decoded: false,
      refused: expect.stringContaining("LastRuntimeUpgrade"),
    });

    // 2. First 1014049 block 1024893: LastRuntimeUpgrade advances to 1014049.
    const firstNewHash = (switchRows[5]!.answer as { result: string }).result;
    expect(firstNewHash).toMatch(/^0x[0-9a-f]{64}$/);
    expect(switchRows[5]!.request).toEqual({ kind: "rpc", method: "chain_getBlockHash", params: [1024893] });
    expect(switchRows[6]!.request.params[1]).toBe(firstNewHash);
    const firstNewUpgrade = hexBytes((switchRows[6]!.answer as { result: string }).result);
    expect(firstNewUpgrade).toEqual(upgrade49Bytes);
    expect(runtimeOfBlock(firstNewUpgrade, candidateRow.genesisHash)).toMatchObject({
      found: true,
      reviewed: candidateRow,
    });

    // 3. Post-switch head block 1044269: decodes under 1014049 and refuses under 1014047.
    const headHeader = (switchRows[7]!.answer as { result: { number: string; parentHash: string } }).result;
    const headHash = switchRows[7]!.request.params[0] as string;
    expect(headHash).toMatch(/^0x[0-9a-f]{64}$/);
    expect(Number(headHeader.number)).toBe(1044269);
    for (const row of switchRows.slice(7)) expect(row.request.params.at(-1)).toBe(headHash);
    const headUpgrade = hexBytes((switchRows[8]!.answer as { result: string }).result);
    const headEvents = hexBytes((switchRows[10]!.answer as { result: string }).result);

    const decodedHead = decodeBlockEvents({
      specName: "flop-testnet",
      specVersion: 1014049,
      genesisHash: candidateRow.genesisHash,
      metadata: meta49Bytes,
      shapeText: shape49Text,
      lastRuntimeUpgrade: headUpgrade,
      events: headEvents,
    });
    expect(decodedHead.decoded).toBe(true);
    if (decodedHead.decoded) {
      expect(decodedHead.events.length).toBe(113);
      expect(decodedHead.events.some((e) => e.pallet === "TransactionPayment" && e.event === "TransactionFeePaid")).toBe(true);
    }

    expect(
      decodeBlockEvents({
        specName: "flop-testnet",
        specVersion: 1014047,
        genesisHash: candidateRow.genesisHash,
        metadata: meta47Bytes,
        shapeText: shape47Text,
        lastRuntimeUpgrade: headUpgrade,
        events: headEvents,
      }),
    ).toMatchObject({
      decoded: false,
      refused: expect.stringContaining("LastRuntimeUpgrade"),
    });
  });

  it("reports transitionDifferences [\"System.Events value\"] from 1014047 to 1014049 and refuses skipped 1014048 and successor 1014050", () => {
    const row47 = REVIEWED.find((r) => r.specName === "flop-testnet" && r.specVersion === 1014047)!;
    expect(transitionDifferences(md47, md49)).toEqual(["System.Events value"]);
    expect(metadataIdentityRefusal(candidateRow, deriveShape(md49))).toBeNull();
    expect(metadataIdentityRefusal({ ...row47, specVersion: 1014049 }, deriveShape(md47))).toMatch(/System.Version/);
    expect(lineFor("flop-testnet", 1014049, candidateRow.genesisHash)).toEqual(candidateRow);

    for (const unreviewed of [1014048, 1014050]) {
      expect(lineFor("flop-testnet", unreviewed, candidateRow.genesisHash)).toContain("is not a reviewed shape");
      expect(runtimeOfBlock(hexBytes(upgradeHexFor(unreviewed, "flop-testnet")), candidateRow.genesisHash)).toMatchObject({
        found: false,
        refused: expect.stringContaining(String(unreviewed)),
      });
    }
  });

  it("decodes all three added 1014049 ModelRegistry event encodings, matches polkadot-api, and refuses each whole under 1014047", () => {
    const apply0 = cat(u8(phaseIndex(md49, "ApplyExtrinsic")), u32(0));
    const fill32 = (byte: number) => new Uint8Array(32).fill(byte);

    const segmentsSet = palletVariant(md49, "ModelRegistry", "ModelWeightSegmentsSet");
    const holdRenewed = palletVariant(md49, "ModelRegistry", "WeightHoldRenewed");
    const holdReleased = palletVariant(md49, "ModelRegistry", "WeightHoldReleased");

    const records: { label: string; expectedIndex: number; bytes: Uint8Array }[] = [
      {
        label: "ModelRegistry.ModelWeightSegmentsSet",
        expectedIndex: 35,
        bytes: cat(apply0, u8(segmentsSet.palletIndex), u8(segmentsSet.eventIndex), fill32(0x35), fill32(0xa5), u32(16), compact(0)),
      },
      {
        label: "ModelRegistry.WeightHoldRenewed",
        expectedIndex: 36,
        bytes: cat(apply0, u8(holdRenewed.palletIndex), u8(holdRenewed.eventIndex), fill32(0x36), u32(1_100_000), compact(0)),
      },
      {
        label: "ModelRegistry.WeightHoldReleased(Active)",
        expectedIndex: 37,
        bytes: cat(apply0, u8(holdReleased.palletIndex), u8(holdReleased.eventIndex), fill32(0x37), u8(0), compact(0)),
      },
      {
        label: "ModelRegistry.WeightHoldReleased(Lapsed)",
        expectedIndex: 37,
        bytes: cat(apply0, u8(holdReleased.palletIndex), u8(holdReleased.eventIndex), fill32(0x38), u8(1), compact(0)),
      },
      {
        label: "ModelRegistry.WeightHoldReleased(Withdrawn)",
        expectedIndex: 37,
        bytes: cat(apply0, u8(holdReleased.palletIndex), u8(holdReleased.eventIndex), fill32(0x39), u8(2), compact(0)),
      },
    ];

    const vector = cat(compact(records.length), ...records.map((r) => r.bytes));
    const got = decodeBlockEvents({
      specName: candidateRow.specName,
      specVersion: candidateRow.specVersion,
      genesisHash: candidateRow.genesisHash,
      metadata: meta49Bytes,
      shapeText: shape49Text,
      lastRuntimeUpgrade: upgrade49Bytes,
      events: vector,
    });
    if (!got.decoded) throw new Error(got.refused);
    expect(got.events.map((e) => [e.pallet, e.palletIndex, e.event, e.eventIndex])).toEqual([
      ["ModelRegistry", 101, "ModelWeightSegmentsSet", 35],
      ["ModelRegistry", 101, "WeightHoldRenewed", 36],
      ["ModelRegistry", 101, "WeightHoldReleased", 37],
      ["ModelRegistry", 101, "WeightHoldReleased", 37],
      ["ModelRegistry", 101, "WeightHoldReleased", 37],
    ]);
    expect(got.events[0]!.fields).toEqual({
      model_hash: toHex(fill32(0x35)),
      table: toHex(fill32(0xa5)),
      segments: 16,
    });
    expect(got.events[1]!.fields).toEqual({
      model_hash: toHex(fill32(0x36)),
      until: 1_100_000,
    });
    expect(got.events[2]!.fields).toEqual({
      model_hash: toHex(fill32(0x37)),
      state: { variant: "Active", fields: null },
    });
    expect(got.events[3]!.fields).toEqual({
      model_hash: toHex(fill32(0x38)),
      state: { variant: "Lapsed", fields: null },
    });
    expect(got.events[4]!.fields).toEqual({
      model_hash: toHex(fill32(0x39)),
      state: { variant: "Withdrawn", fields: null },
    });

    const eventsTypeId = md49.pallets.find((p) => p.name === "System")!.storage!.entries.find((e) => e.name === "Events")!.value;
    expect(plain(md49, "ours", eventsTypeId, decodeValue(md49, eventsTypeId, vector))).toEqual(
      plain(md49, "reference", eventsTypeId, builder49.buildStorage("System", "Events").value.dec(vector)),
    );

    // Invalid WeightHoldState discriminant (#3) refuses whole under 1014049.
    const badState = cat(compact(1), apply0, u8(holdReleased.palletIndex), u8(holdReleased.eventIndex), fill32(0x3a), u8(3), compact(0));
    expect(
      decodeBlockEvents({
        specName: candidateRow.specName,
        specVersion: candidateRow.specVersion,
        genesisHash: candidateRow.genesisHash,
        metadata: meta49Bytes,
        shapeText: shape49Text,
        lastRuntimeUpgrade: upgrade49Bytes,
        events: badState,
      }),
    ).toMatchObject({
      decoded: false,
      refused: expect.stringContaining("3 is not the index of one of its variants"),
    });

    // Under 1014047, all three new ModelRegistry variant discriminants (#35, #36, #37) refuse whole.
    for (const r of records.slice(0, 3)) {
      const single = cat(compact(1), r.bytes);
      const refused = decodeBlockEvents({
        specName: "flop-testnet",
        specVersion: 1014047,
        genesisHash: candidateRow.genesisHash,
        metadata: meta47Bytes,
        shapeText: shape47Text,
        lastRuntimeUpgrade: upgrade47Bytes,
        events: single,
      });
      expect(refused.decoded, r.label).toBe(false);
      if (!refused.decoded) {
        expect(refused.refused, r.label).toContain(`${r.expectedIndex} is not the index of one of its variants`);
      }
    }
  });

  it("README.md lists 1014049 among the reviewed testnet rows and prints its shape and metadata digests", () => {
    const readme = readPkg("README.md");
    expect(readme).toContain("This tree includes testnet 1014035, 1014039, 1014040, 1014042, 1014047 and 1014049.");
    expect(readme).not.toContain("The separate 1014049 row is absent here.");
    const collapsed = readme.replace(/\s+/g, " ");
    expect(collapsed).toContain(
      `The flop-testnet 1014049 shape is shapes/flop-testnet-1014049.json, SHA-256 ${candidateRow.shapeSha256} (${candidateRow.shapeSha256.slice(0, 8)}...${candidateRow.shapeSha256.slice(-4)}). Its ${candidateRow.metadataBytes} metadata bytes have SHA-256 ${candidateRow.metadataSha256}.`,
    );
  });
});
