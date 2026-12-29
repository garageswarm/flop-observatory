// Accepted flop-testnet 1014057 metadata, upgrade and shape, plus one trailing space.
// The pin refuses at the shape file hash. The derived text check is later.
// Mutant shape-file-hash-unchecked skips the hash check, so this expect fails on the later sentence.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { pinShape, type ReviewedShape } from "../src/scale/shape.js";

const pkgUrl = new URL("../", import.meta.url);
const readPkg = (rel: string): string => readFileSync(new URL(rel, pkgUrl), "utf8");
const hexBytes = (hex: string): Uint8Array => Uint8Array.from(Buffer.from(hex.slice(2), "hex"));
const sha256 = (data: Uint8Array | string): string => createHash("sha256").update(data).digest("hex");

const candidateDir = "fixtures/testnet-1014057-candidate/";
const candidateRow = JSON.parse(readPkg(`${candidateDir}candidate.json`)) as ReviewedShape;
const switchRow = JSON.parse(readPkg(`${candidateDir}switch.json`)) as {
  firstExecution: { lastRuntimeUpgrade: string };
};
const metadata = Uint8Array.from(readFileSync(new URL(`${candidateDir}metadata.scale`, pkgUrl)));
const shapeFileText = readPkg("shapes/flop-testnet-1014057.json");

describe("the shape file hash", () => {
  it("refuses one extra space on the accepted 1014057 shape before the derived text is compared", () => {
    expect(candidateRow.specName).toBe("flop-testnet");
    expect(candidateRow.specVersion).toBe(1014057);
    expect(candidateRow.shapeFile).toBe("shapes/flop-testnet-1014057.json");
    expect(metadata.length).toBe(candidateRow.metadataBytes);
    expect(sha256(metadata)).toBe(candidateRow.metadataSha256);
    expect(sha256(shapeFileText)).toBe(candidateRow.shapeSha256);
    const read = pinShape({
      specName: candidateRow.specName,
      specVersion: candidateRow.specVersion,
      genesisHash: candidateRow.genesisHash,
      metadata,
      shapeText: `${shapeFileText} `,
      lastRuntimeUpgrade: hexBytes(switchRow.firstExecution.lastRuntimeUpgrade),
    });
    expect(read.pinned).toBe(false);
    if (read.pinned) return;
    expect(read.refused).toBe("the shape file given is not the reviewed shapes/flop-testnet-1014057.json");
  });
});
