// flop-testnet 1014058 joins the reviewed list through the same pin as every earlier row, as a runtime only.
// Carrier 1769695 still executes 1014057. First execution is 1769696. Its channel values stay withheld.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { readShape, shapeDiff } from "../scripts/shape-diff.mjs";
import {
  REVIEWED_CHANNEL_DECODERS,
  channelDecoderApproved,
  classifyReadCandidate,
  decodeBlockEvents,
  decodeStorageValue,
  runtimeOfBlock,
  storageKeyOf,
} from "../src/scale/block.js";
import { parseMetadata } from "../src/scale/metadata.js";
import { deriveShape, lineFor, REVIEWED, type ReviewedShape, type ShapeValue, shapeText } from "../src/scale/shape.js";
import { referenceShape } from "./helpers/reference-shape.js";

const pkgUrl = new URL("../", import.meta.url);
const readPkg = (rel: string): string => readFileSync(new URL(rel, pkgUrl), "utf8");
const bytesOf = (rel: string): Uint8Array => Uint8Array.from(readFileSync(new URL(rel, pkgUrl)));
const hexBytes = (hex: string): Uint8Array => Uint8Array.from(Buffer.from(hex.slice(2), "hex"));
const sha256 = (data: Uint8Array | string): string => createHash("sha256").update(data).digest("hex");

const candidateDir = "fixtures/testnet-1014058-candidate/";
const candidateRow = JSON.parse(readPkg(`${candidateDir}candidate.json`)) as ReviewedShape;
const switchRow = JSON.parse(readPkg(`${candidateDir}switch.json`)) as {
  genesis: string;
  carrier: { height: number; hash: string; lastRuntimeUpgrade: string };
  firstExecution: { height: number; hash: string; parent: string; number: string; lastRuntimeUpgrade: string };
};
const vectors = JSON.parse(readPkg(`${candidateDir}vectors.json`)) as {
  height: number; execution: number; bytes: number; sha256: string; events: number; decodedSha256: string;
}[];

const metadata = bytesOf(`${candidateDir}metadata.scale`);
const shape = readPkg("shapes/flop-testnet-1014058.json");
const metadata57 = bytesOf("fixtures/testnet-1014057-candidate/metadata.scale");
const shape57 = readPkg("shapes/flop-testnet-1014057.json");

/** Everything the pin needs to read a block that the named runtime executed. */
function pinOf(version: 1014057 | 1014058) {
  return {
    specName: "flop-testnet",
    specVersion: version,
    genesisHash: candidateRow.genesisHash,
    metadata: version === 1014058 ? metadata : metadata57,
    shapeText: version === 1014058 ? shape : shape57,
    lastRuntimeUpgrade: hexBytes(version === 1014058 ? switchRow.firstExecution.lastRuntimeUpgrade : switchRow.carrier.lastRuntimeUpgrade),
  };
}
const eventsAt = (height: number): Uint8Array => bytesOf(`${candidateDir}${height}.events`);
const refusalOf = (input: Parameters<typeof decodeBlockEvents>[0]): string => {
  const read = decodeBlockEvents(input);
  return read.decoded ? "decoded" : read.refused;
};

describe("flop-testnet 1014058 reviewed pin, carrier 1769695, first execution 1769696", () => {
  it("admits only the measured metadata and shape, and derives that shape again", () => {
    expect(REVIEWED.filter((r) => r.specName === "flop-testnet" && r.specVersion === 1014058)).toEqual([candidateRow]);
    expect(switchRow.genesis).toBe(candidateRow.genesisHash);
    expect(metadata.length).toBe(candidateRow.metadataBytes);
    expect(sha256(metadata)).toBe(candidateRow.metadataSha256);
    expect(sha256(shape)).toBe(candidateRow.shapeSha256);
    expect(shapeText(deriveShape(parseMetadata(metadata)))).toBe(shape);
    expect(shapeText(referenceShape(metadata) as unknown as ShapeValue)).toBe(shape);
    expect(lineFor("flop-testnet", 1014058, candidateRow.genesisHash)).toEqual(candidateRow);
    expect(classifyReadCandidate("flop-testnet", 1014058, candidateRow.genesisHash)).toBe("ADMITTED");
    const diff = shapeDiff(readShape(shape57, "shapes/flop-testnet-1014057.json"), readShape(shape, "shapes/flop-testnet-1014058.json"));
    expect(diff.join("\n") + "\n").toBe(readPkg("shapes/diff-flop-testnet-1014057-1014058.txt"));
  });

  it("reads the carrier as 1014057 and the next block as 1014058", () => {
    expect(switchRow.firstExecution.height).toBe(switchRow.carrier.height + 1);
    expect(switchRow.firstExecution.parent).toBe(switchRow.carrier.hash);
    expect(Number(switchRow.firstExecution.number)).toBe(switchRow.firstExecution.height);
    const carrier = runtimeOfBlock(hexBytes(switchRow.carrier.lastRuntimeUpgrade), candidateRow.genesisHash);
    const first = runtimeOfBlock(hexBytes(switchRow.firstExecution.lastRuntimeUpgrade), candidateRow.genesisHash);
    expect(carrier).toMatchObject({ found: true, reviewed: { specName: "flop-testnet", specVersion: 1014057 } });
    expect(first).toEqual({ found: true, reviewed: candidateRow });
  });

  it("decodes each captured event vector with its executing runtime, to the recorded events", () => {
    expect(vectors.map((v) => [v.height, v.execution])).toEqual([[1769695, 1014057], [1769696, 1014058], [1885204, 1014058]]);
    for (const vector of vectors) {
      const bytes = eventsAt(vector.height);
      expect(bytes.length).toBe(vector.bytes);
      expect(sha256(bytes)).toBe(vector.sha256);
      const read = decodeBlockEvents({ ...pinOf(vector.execution as 1014057 | 1014058), events: bytes });
      expect(read.decoded, `${vector.height}`).toBe(true);
      if (!read.decoded) return;
      expect(read.events.length).toBe(vector.events);
      expect(sha256(read.events.map((e) => JSON.stringify(e) + "\n").join(""))).toBe(vector.decodedSha256);
    }
  });

  it("never reads a block of one runtime with the other runtime's metadata or marker", () => {
    const later = eventsAt(1885204);
    expect(refusalOf({ ...pinOf(1014057), events: later })).toContain("System.Events");
    expect(refusalOf({ ...pinOf(1014058), metadata: metadata57, events: later })).toContain("not the reviewed");
    expect(refusalOf({ ...pinOf(1014058), shapeText: shape57, events: later })).toContain("not decoded");
    expect(refusalOf({ ...pinOf(1014058), lastRuntimeUpgrade: pinOf(1014057).lastRuntimeUpgrade, events: later })).toContain("LastRuntimeUpgrade names spec");
    const flipped = Uint8Array.from(metadata);
    flipped[flipped.length - 1] = flipped[flipped.length - 1]! ^ 0xff;
    expect(refusalOf({ ...pinOf(1014058), metadata: flipped, events: later })).toContain("not the reviewed");
  });

  it("admits the runtime and no channel decoder, so a channel record stays undecoded", () => {
    expect(REVIEWED_CHANNEL_DECODERS).toEqual([]);
    expect(channelDecoderApproved(candidateRow, REVIEWED_CHANNEL_DECODERS)).toBe(false);
    const channel = { pallet: "ComputeChannel", entry: "Channels", keys: [new Uint8Array(32).fill(0x11)] };
    const derived = storageKeyOf({ ...pinOf(1014058), ...channel });
    expect(derived.derived).toBe(true);
    if (!derived.derived) return;
    const at = { ...pinOf(1014058), ...channel, key: derived.key };
    for (const answer of [Uint8Array.of(0), new Uint8Array(160), new Uint8Array(160).fill(1)]) {
      expect(decodeStorageValue({ ...at, answer })).toEqual({ decoded: false, refused: "ComputeChannel.Channels: unsupported record shape" });
    }
    expect(decodeStorageValue({ ...at, answer: null })).toMatchObject({ decoded: true, stored: false, value: null });
  });
});
