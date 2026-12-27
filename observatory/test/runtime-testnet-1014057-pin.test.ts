// flop-testnet 1014057 joins the reviewed list through the same pin as every earlier row.
// Carrier 1497059 still executes 1014049. First execution is 1497060.
// An unreviewed spec stays refused. The 1014049 shape file and its head event names stay byte equal.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { readShape, shapeDiff } from "../scripts/shape-diff.mjs";
import { decodeBlockEvents, runtimeOfBlock } from "../src/scale/block.js";
import { parseMetadata, type Metadata } from "../src/scale/metadata.js";
import {
  deriveShape,
  lineFor,
  REVIEWED,
  type ReviewedShape,
  type ShapeValue,
  shapeText,
} from "../src/scale/shape.js";
import { referenceShape } from "./helpers/reference-shape.js";
import { cat, compact, le, str, u32, u8 } from "./helpers/scale-write.js";

const pkgUrl = new URL("../", import.meta.url);
const readPkg = (rel: string): string => readFileSync(new URL(rel, pkgUrl), "utf8");
const hexBytes = (hex: string): Uint8Array => Uint8Array.from(Buffer.from(hex.slice(2), "hex"));
const sha256 = (data: Uint8Array | string): string => createHash("sha256").update(data).digest("hex");

const candidateDir = "fixtures/testnet-1014057-candidate/";
const candidateRow = JSON.parse(readPkg(`${candidateDir}candidate.json`)) as ReviewedShape;
const switchRow = JSON.parse(readPkg(`${candidateDir}switch.json`)) as {
  genesis: string;
  carrier: { height: number; hash: string; lastRuntimeUpgrade: string };
  firstExecution: { height: number; hash: string; parent: string; number: string; lastRuntimeUpgrade: string };
};

const metaBytes = Uint8Array.from(readFileSync(new URL(`${candidateDir}metadata.scale`, pkgUrl)));
const shapeFileText = readPkg("shapes/flop-testnet-1014057.json");
const shape49Text = readPkg("shapes/flop-testnet-1014049.json");
const diffText = readPkg("shapes/diff-flop-testnet-1014049-1014057.txt");

const HEAD_1014049_EVENT_NAMES = "dcd4900aba2ec77339b86eed9b182a4fc3037b2c8ab4e516d79ed07bba717fb9";

const EVENT_BLOBS = [
  { height: "1497292", sha256: "eb164ae38fa7d0beb16214282bf9725b22e6d1e8c527e45abd3e111167168f45", bytes: 38849 },
  { height: "1508032", sha256: "bd5d1caded1a24434d97c0a67e96700865e0ff6a025330e3cd68db4e5573d8f4", bytes: 75376 },
  { height: "1518642", sha256: "2bd35282d54ac2d5a906a36ddcf52629c507d99889b67b2fa218e26332be1657", bytes: 23222 },
] as const;

const CREDIT_NAMES = ["CooperativeSettleCreditUpdated", "CooperativeCreditRecorded", "CooperativeCreditSkipped"] as const;
const SKIP_REASONS = ["ForwardChannel", "SelfChannel", "RetiredMiner", "ZeroWeight", "WeightOverflow", "AccumulatorSkipped", "BlacklistedMiner"] as const;
const LAYOUT_WEIGHT = "9007199254740993";

const eventBytes = (height: string): Uint8Array => Uint8Array.from(readFileSync(new URL(`${candidateDir}${height}.events`, pkgUrl)));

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

function digitStrings(value: unknown, out: string[] = []): string[] {
  if (typeof value === "string") {
    if (/^-?[0-9]+$/.test(value)) out.push(value);
    return out;
  }
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value)) throw new Error("a decoded integer is not a safe number and not a decimal string");
    return out;
  }
  if (Array.isArray(value)) {
    for (const item of value) digitStrings(item, out);
    return out;
  }
  if (value !== null && typeof value === "object") {
    for (const item of Object.values(value)) digitStrings(item, out);
  }
  return out;
}

describe("flop-testnet 1014057 reviewed pin, carrier 1497059, first execution 1497060", () => {
  it("admits only the measured metadata and shape, and derives that shape again", () => {
    const row = REVIEWED.find((r) => r.specName === "flop-testnet" && r.specVersion === 1014057);
    expect(row).toEqual(candidateRow);
    expect(switchRow.genesis).toBe(candidateRow.genesisHash);
    expect(metaBytes.length).toBe(candidateRow.metadataBytes);
    expect(sha256(metaBytes)).toBe(candidateRow.metadataSha256);
    expect(sha256(shapeFileText)).toBe(candidateRow.shapeSha256);
    const md = parseMetadata(metaBytes);
    expect(shapeText(deriveShape(md))).toBe(shapeFileText);
    expect(shapeText(referenceShape(metaBytes) as unknown as ShapeValue)).toBe(shapeFileText);
    expect(lineFor("flop-testnet", 1014057, candidateRow.genesisHash)).toEqual(candidateRow);
    expect(shapeDiff(readShape(shape49Text, "shapes/flop-testnet-1014049.json"), readShape(shapeFileText, "shapes/flop-testnet-1014057.json")).join("\n") + "\n").toBe(diffText);
  });

  it("reads the carrier as 1014049 and the next block as 1014057", () => {
    expect(switchRow.carrier.height).toBe(1497059);
    expect(switchRow.firstExecution.height).toBe(1497060);
    expect(switchRow.firstExecution.parent).toBe(switchRow.carrier.hash);
    expect(Number(switchRow.firstExecution.number)).toBe(1497060);
    const carrier = runtimeOfBlock(hexBytes(switchRow.carrier.lastRuntimeUpgrade), candidateRow.genesisHash);
    const first = runtimeOfBlock(hexBytes(switchRow.firstExecution.lastRuntimeUpgrade), candidateRow.genesisHash);
    expect(carrier).toMatchObject({ found: true, reviewed: { specName: "flop-testnet", specVersion: 1014049 } });
    expect(first).toMatchObject({ found: true, reviewed: candidateRow });
  });

  it("keeps 1014049 behaviour byte equal", () => {
    const row49 = REVIEWED.find((r) => r.specName === "flop-testnet" && r.specVersion === 1014049);
    expect(row49).toBeDefined();
    if (!row49) return;
    expect(sha256(shape49Text)).toBe(row49.shapeSha256);
    expect(row49.metadataSha256).toBe("b3cb09f811e244396085f184a266a31293b4d63c43d798ce5b90efe4b289b128");
    expect(row49.metadataBytes).toBe(507590);
    const switch49 = JSON.parse(readPkg("fixtures/testnet-1014049-candidate/switch.json")) as {
      seq: number;
      answer?: { result: string };
    }[];
    const head = switch49.find((r) => r.seq === 10);
    const upgrade = switch49.find((r) => r.seq === 8);
    expect(head?.answer?.result).toBeDefined();
    expect(upgrade?.answer?.result).toBeDefined();
    const meta49 = Uint8Array.from(readFileSync(new URL("fixtures/testnet-1014049-candidate/metadata.scale", pkgUrl)));
    expect(sha256(meta49)).toBe(row49.metadataSha256);
    const decoded = decodeBlockEvents({
      specName: row49.specName,
      specVersion: row49.specVersion,
      genesisHash: row49.genesisHash,
      metadata: meta49,
      shapeText: shape49Text,
      lastRuntimeUpgrade: hexBytes(upgrade!.answer!.result),
      events: hexBytes(head!.answer!.result),
    });
    expect(decoded.decoded).toBe(true);
    if (!decoded.decoded) return;
    expect(decoded.events.length).toBe(113);
    const names = decoded.events.map((e) => `${e.pallet}.${e.event}`).join("\n");
    expect(sha256(names)).toBe(HEAD_1014049_EVENT_NAMES);
  });

  it("refuses an unreviewed spec and a metadata byte that is not the pin", () => {
    for (const unreviewed of [1014050, 1014059]) {
      expect(lineFor("flop-testnet", unreviewed, candidateRow.genesisHash)).toContain("is not a reviewed shape");
      const named = runtimeOfBlock(cat(compact(unreviewed), str("flop-testnet")), candidateRow.genesisHash);
      expect(named.found).toBe(false);
      if (!named.found) {
        expect(named.named).toEqual({ specName: "flop-testnet", specVersion: unreviewed });
        expect(named.refused).toBe(`no reviewed runtime: the block's LastRuntimeUpgrade names spec "flop-testnet" ${unreviewed}, which no reviewed line names`);
      }
    }
    const flipped = Uint8Array.from(metaBytes);
    const last = flipped.length - 1;
    const prior = flipped[last];
    if (prior === undefined) throw new Error("metadata fixture is empty");
    flipped[last] = prior ^ 0xff;
    const refused = decodeBlockEvents({
      specName: candidateRow.specName,
      specVersion: candidateRow.specVersion,
      genesisHash: candidateRow.genesisHash,
      metadata: flipped,
      shapeText: shapeFileText,
      lastRuntimeUpgrade: hexBytes(switchRow.firstExecution.lastRuntimeUpgrade),
      events: Uint8Array.of(0),
    });
    expect(refused.decoded).toBe(false);
    if (!refused.decoded) expect(refused.refused).toContain("not the reviewed");
  });

  it("decodes the captured System.Events blobs and records the three cooperative credit counts as decimal strings", () => {
    const counts = JSON.parse(readPkg(`${candidateDir}cooperative-credit-counts.json`)) as Record<string, Record<string, string>>;
    for (const row of Object.values(counts)) {
      for (const value of Object.values(row)) expect(typeof value).toBe("string");
    }
    for (const blob of EVENT_BLOBS) {
      const bytes = eventBytes(blob.height);
      expect(bytes.length).toBe(blob.bytes);
      expect(sha256(bytes)).toBe(blob.sha256);
      const decoded = decodeBlockEvents({
        specName: candidateRow.specName,
        specVersion: candidateRow.specVersion,
        genesisHash: candidateRow.genesisHash,
        metadata: metaBytes,
        shapeText: shapeFileText,
        lastRuntimeUpgrade: hexBytes(switchRow.firstExecution.lastRuntimeUpgrade),
        events: bytes,
      });
      expect(decoded.decoded).toBe(true);
      if (!decoded.decoded) return;
      const got: Record<string, string> = { events: String(decoded.events.length) };
      for (const name of CREDIT_NAMES) {
        got[name] = String(decoded.events.filter((e) => e.pallet === "ComputeChannel" && e.event === name).length);
      }
      expect(got).toEqual(counts[blob.height]);
      expect(got.CooperativeSettleCreditUpdated).toBe("0");
      expect(got.CooperativeCreditRecorded).toBe("0");
      expect(got.CooperativeCreditSkipped).toBe("0");
      const integers = digitStrings(decoded.events);
      expect(integers.length).toBeGreaterThan(0);
      for (const integer of integers) expect(integer).toMatch(/^-?[0-9]+$/);
    }
  });

  it("decodes a layout vector of the three new events with a u64 weight as a decimal string, and refuses those bytes under 1014049", () => {
    const md = parseMetadata(metaBytes);
    const settle = palletVariant(md, "ComputeChannel", "CooperativeSettleCreditUpdated");
    const recorded = palletVariant(md, "ComputeChannel", "CooperativeCreditRecorded");
    const skipped = palletVariant(md, "ComputeChannel", "CooperativeCreditSkipped");
    expect(settle).toEqual({ palletIndex: 103, eventIndex: 64 });
    expect(recorded).toEqual({ palletIndex: 103, eventIndex: 65 });
    expect(skipped).toEqual({ palletIndex: 103, eventIndex: 66 });
    const apply0 = cat(u8(phaseIndex(md, "ApplyExtrinsic")), u32(0));
    const channel = new Uint8Array(32).fill(0x11);
    const miner = new Uint8Array(32).fill(0x22);
    const channelHex = "0x" + "11".repeat(32);
    const minerHex = "0x" + "22".repeat(32);
    const records = [
      cat(apply0, u8(settle.palletIndex), u8(settle.eventIndex), u8(1), compact(0)),
      cat(apply0, u8(recorded.palletIndex), u8(recorded.eventIndex), channel, miner, le(BigInt(LAYOUT_WEIGHT), 8), compact(0)),
      ...SKIP_REASONS.map((_, index) => cat(apply0, u8(skipped.palletIndex), u8(skipped.eventIndex), channel, miner, u8(index), compact(0))),
    ];
    const vector = cat(compact(records.length), ...records);
    const decoded = decodeBlockEvents({
      specName: candidateRow.specName,
      specVersion: candidateRow.specVersion,
      genesisHash: candidateRow.genesisHash,
      metadata: metaBytes,
      shapeText: shapeFileText,
      lastRuntimeUpgrade: hexBytes(switchRow.firstExecution.lastRuntimeUpgrade),
      events: vector,
    });
    expect(decoded.decoded).toBe(true);
    if (!decoded.decoded) return;
    expect(decoded.events.map((e) => [e.pallet, e.eventIndex, e.event])).toEqual([
      ["ComputeChannel", 64, "CooperativeSettleCreditUpdated"],
      ["ComputeChannel", 65, "CooperativeCreditRecorded"],
      ...SKIP_REASONS.map(() => ["ComputeChannel", 66, "CooperativeCreditSkipped"]),
    ]);
    expect(decoded.events[0]!.fields).toEqual({ enabled: true });
    expect(decoded.events[1]!.fields).toEqual({ channel_id: channelHex, miner: minerHex, weight: LAYOUT_WEIGHT });
    expect(typeof (decoded.events[1]!.fields as { weight: unknown }).weight).toBe("string");
    SKIP_REASONS.forEach((reason, index) => {
      expect(decoded.events[index + 2]!.fields).toEqual({
        channel_id: channelHex,
        miner: minerHex,
        reason: { variant: reason, fields: null },
      });
    });

    const row49 = REVIEWED.find((r) => r.specName === "flop-testnet" && r.specVersion === 1014049);
    expect(row49).toBeDefined();
    if (!row49) return;
    const meta49 = Uint8Array.from(readFileSync(new URL("fixtures/testnet-1014049-candidate/metadata.scale", pkgUrl)));
    const switch49 = JSON.parse(readPkg("fixtures/testnet-1014049-candidate/switch.json")) as { seq: number; answer?: { result: string } }[];
    const upgrade49 = switch49.find((r) => r.seq === 8)?.answer?.result;
    expect(upgrade49).toBeDefined();
    for (const sample of [
      { index: 64, bytes: cat(compact(1), records[0]!) },
      { index: 65, bytes: cat(compact(1), records[1]!) },
      { index: 66, bytes: cat(compact(1), records[2]!) },
    ]) {
      const refused = decodeBlockEvents({
        specName: row49.specName,
        specVersion: row49.specVersion,
        genesisHash: row49.genesisHash,
        metadata: meta49,
        shapeText: shape49Text,
        lastRuntimeUpgrade: hexBytes(upgrade49!),
        events: sample.bytes,
      });
      expect(refused.decoded).toBe(false);
      if (!refused.decoded) expect(refused.refused).toContain(`${sample.index} is not the index of one of its variants`);
    }
  });
});
