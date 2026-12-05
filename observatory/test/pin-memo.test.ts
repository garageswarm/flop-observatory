import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { parseMetadata } from "../src/scale/metadata.js";
import { ScaleError } from "../src/scale/reader.js";
import { type PinInput, deriveShape, pinShape, shapeText } from "../src/scale/shape.js";
import { recorded } from "./helpers/recorded.js";
import { cat, def, metadata, str, u32 } from "./helpers/scale-write.js";

const R = recorded();
const SHAPE = readFileSync(new URL("../shapes/tzkv-runtime-1014014.json", import.meta.url), "utf8");
const INPUT: PinInput = {
  specName: String(R.runtimeVersion.specName),
  specVersion: Number(R.runtimeVersion.specVersion),
  genesisHash: R.genesis,
  metadata: R.metadata,
  lastRuntimeUpgrade: R.blocks.at(4)?.lastRuntimeUpgrade ?? new Uint8Array(),
  shapeText: SHAPE,
};

function syntheticMetadata(specVersion: number, fallbackBytes: Uint8Array = new Uint8Array([0xaa, 0xbb, 0xcc, 0xdd])): Uint8Array {
  return metadata(
    [
      { def: def.primitive("u8") },
      { def: def.primitive("str") },
      { def: def.primitive("u32") },
      { path: ["RuntimeVersion"], def: def.composite([{ name: "spec_name", type: 1 }, { name: "spec_version", type: 2 }]) },
    ],
    [
      {
        name: "System",
        index: 0,
        entries: [{ name: "Tag", map: { hashers: ["Twox64Concat"], key: 0, value: 0 }, fallback: fallbackBytes }],
        constants: [{ name: "Version", type: 3, value: cat(str("tzkv-runtime"), u32(specVersion)) }],
      },
    ],
  );
}

describe("pinLine and parseMetadata memo rules", () => {
  it("returns the same frozen object for identical bytes, separates one changed byte, and isolates caller buffer edits", () => {
    const firstBytes = syntheticMetadata(900_001);
    const secondCopy = Uint8Array.from(firstBytes);
    const md1 = parseMetadata(firstBytes);
    const md2 = parseMetadata(secondCopy);
    expect(md2).toBe(md1);
    expect(Object.isFrozen(md1)).toBe(true);

    const oneBitFlipped = syntheticMetadata(900_002);
    const md3 = parseMetadata(oneBitFlipped);
    expect(md3).not.toBe(md1);

    const lastByteIdx = firstBytes.length - 1;
    firstBytes[lastByteIdx] = (firstBytes[lastByteIdx]! + 1) & 0xff;
    expect(parseMetadata(secondCopy)).toBe(md1);
    expect(() => parseMetadata(firstBytes)).toThrow(ScaleError);
  });

  it("never caches a parse refusal or pin refusal, and keeps checking every pin rule after warming", () => {
    const badBytes = Uint8Array.from([0x00, 0x01, 0x02, 0x03]);
    expect(() => parseMetadata(badBytes)).toThrow(ScaleError);
    expect(() => parseMetadata(Uint8Array.from(badBytes))).toThrow(ScaleError);

    const badShape = pinShape({ ...INPUT, shapeText: "{}" });
    const badShape2 = pinShape({ ...INPUT, shapeText: "{}" });
    expect(badShape.pinned).toBe(false);
    expect(badShape2).toEqual(badShape);

    const p1 = pinShape(INPUT);
    const p2 = pinShape(INPUT);
    expect(p1.pinned).toBe(true);
    expect(p2.pinned).toBe(true);
    if (!p1.pinned || !p2.pinned) throw new Error("expected both pins to succeed");
    expect(p2.metadata).toBe(p1.metadata);
    expect(p2.reviewed).toEqual(p1.reviewed);
    expect(p2.reviewed).not.toBe(p1.reviewed);

    const badUpgrade = pinShape({ ...INPUT, lastRuntimeUpgrade: Uint8Array.from([0x01]) });
    expect(badUpgrade.pinned).toBe(false);
    if (!badUpgrade.pinned) expect(badUpgrade.refused).toContain("LastRuntimeUpgrade");

    const p3 = pinShape(INPUT);
    expect(p3.pinned).toBe(true);
  });

  it("deeply freezes Pin.metadata objects and arrays against in-place mutation", () => {
    const p = pinShape(INPUT);
    expect(p.pinned).toBe(true);
    if (!p.pinned) throw new Error("expected pin to succeed");
    const md = p.metadata;
    expect(Object.isFrozen(md)).toBe(true);
    expect(Object.isFrozen(md.pallets)).toBe(true);
    expect(() => {
      (md as { runtimeType: number }).runtimeType = 999;
    }).toThrow(TypeError);
    expect(() => {
      md.pallets[0]!.index = 250;
    }).toThrow(TypeError);
    expect(() => {
      md.pallets[0]!.constants[0]!.type = 0;
    }).toThrow(TypeError);
    expect(() => {
      md.types[0]!.path.push("mutated");
    }).toThrow(TypeError);
  });

  it("copies metadata byte arrays (Constant.value and StorageEntry.fallback) on handout so caller writes do not leak", () => {
    const p1 = pinShape(INPUT);
    const p2 = pinShape(INPUT);
    expect(p1.pinned && p2.pinned).toBe(true);
    if (!p1.pinned || !p2.pinned) throw new Error("expected pins to succeed");

    const verConst1 = p1.metadata.pallets.find((pl) => pl.name === "System")!.constants.find((c) => c.name === "Version")!;
    const vReadA = verConst1.value;
    const vReadB = verConst1.value;
    expect(vReadA).not.toBe(vReadB);
    const origFirstByte = vReadA[0]!;
    vReadA[0] = (origFirstByte + 1) & 0xff;
    expect(verConst1.value[0]).toBe(origFirstByte);
    expect(p2.metadata.pallets.find((pl) => pl.name === "System")!.constants.find((c) => c.name === "Version")!.value[0]).toBe(origFirstByte);
    expect(shapeText(deriveShape(p1.metadata))).toBe(SHAPE);

    const synBytes = syntheticMetadata(900_003, new Uint8Array([0x11, 0x22, 0x33, 0x44]));
    const synMd = parseMetadata(synBytes);
    const entry = synMd.pallets[0]!.storage!.entries[0]!;
    const fbA = entry.fallback;
    const fbB = entry.fallback;
    expect(fbA).not.toBe(fbB);
    fbA[0] = 0xff;
    fbA[1] = 0xee;
    expect(Array.from(entry.fallback)).toEqual([0x11, 0x22, 0x33, 0x44]);
  });

  it("evicts only after N = 16 distinct cached metadata parses (LRU, newest kept)", () => {
    const batches = Array.from({ length: 16 }, (_, idx) => syntheticMetadata(910_000 + idx));
    const parsed = batches.map((b) => parseMetadata(b));
    for (let idx = 0; idx < 16; idx++) {
      expect(parseMetadata(batches[idx]!)).toBe(parsed[idx]);
    }
    const extra = syntheticMetadata(910_099);
    const mdExtra = parseMetadata(extra);
    expect(parseMetadata(extra)).toBe(mdExtra);
    for (let idx = 1; idx < 16; idx++) {
      expect(parseMetadata(batches[idx]!)).toBe(parsed[idx]);
    }
    expect(parseMetadata(batches[0]!)).not.toBe(parsed[0]);
  });

  it("refuses a detached Uint8Array with ScaleError rather than a native TypeError", () => {
    const owned = Uint8Array.of(1);
    structuredClone(owned.buffer, { transfer: [owned.buffer] });
    expect(() => parseMetadata(owned)).toThrow(ScaleError);
  });

  it("copies caller bytes through typed-array internal slots without calling Symbol.iterator on cold miss", async () => {
    vi.resetModules();
    const { parseMetadata: freshParse } = await import("../src/scale/metadata.js");
    let calls = 0;
    const sample = Uint8Array.from(R.metadata);
    Object.defineProperty(sample, Symbol.iterator, {
      value() {
        calls++;
        return Uint8Array.prototype.values.call(this);
      },
    });
    expect(freshParse(sample).version).toBe(14);
    expect(calls).toBe(0);
  });

  it("compares warm repeat bytes without reading the input buffer getter", async () => {
    vi.resetModules();
    const { parseMetadata: freshParse } = await import("../src/scale/metadata.js");
    const baseline = freshParse(R.metadata);
    const sample = Uint8Array.from(R.metadata);
    const buffer = sample.buffer;
    let calls = 0;
    Object.defineProperty(sample, "buffer", {
      get() {
        calls++;
        return buffer;
      },
    });
    expect(freshParse(sample)).toBe(baseline);
    expect(calls).toBe(0);
  });
});
