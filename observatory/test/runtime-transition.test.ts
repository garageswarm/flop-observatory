import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { parseMetadata } from "../src/scale/metadata.js";
import { deriveShape, lineFor, metadataIdentityRefusal, REVIEWED, shapeText, transitionDifferences, type ReviewedShape } from "../src/scale/shape.js";

const root = new URL("../", import.meta.url);
const folder = "fixtures/testnet-1014042-candidate/";
const row: ReviewedShape = JSON.parse(readFileSync(new URL(folder+"candidate.json",root),"utf8"));
const seq = readFileSync(new URL("fixtures/testnet-1014040-window/runs/meta-304224/tape.jsonl",root),"utf8").trim().split("\n")[1]!;
const oldBytes = Buffer.from(JSON.parse(seq).answer.result.slice(2),"hex");
const before = parseMetadata(oldBytes);
const candidateBytes = readFileSync(new URL(folder+"metadata.scale",root));
const candidate = parseMetadata(candidateBytes);
const previous = REVIEWED.find(r=>r.specName===row.specName && r.specVersion===1014040 && r.genesisHash===row.genesisHash)!;
const sha = (b: Uint8Array|string) => createHash("sha256").update(b).digest("hex");
function changed() { return parseMetadata(oldBytes); }

it("refuses a reviewed nested type whose name stays and field changes", () => {
  const next=changed(), account=next.pallets.find(p=>p.name==="System")!.storage!.entries.find(e=>e.name==="Account")!;
  const def=next.types[account.value]!.def;
  if(def.kind!=="composite")throw Error("expected System.Account composite");
  def.fields[0]!.name="renamed";
  expect(transitionDifferences(before,next)).toContain("System.Account value");
});
it("refuses a moved ComputeChannel event index", () => {
  const next=changed(), cc=next.pallets.find(p=>p.name==="ComputeChannel")!;
  const def=next.types[cc.event!]!.def;
  if(def.kind!=="variant")throw Error("expected ComputeChannel events");
  def.variants.find(v=>v.name==="Settled")!.index=250;
  expect(transitionDifferences(before,next)).toContain("ComputeChannel.Settled index");
});
it("refuses old metadata and matching old digests on the next spec version", () => {
  expect(sha(oldBytes)).toBe(previous.metadataSha256);
  expect(sha(shapeText(deriveShape(before)))).toBe(previous.shapeSha256);
  expect(metadataIdentityRefusal({...previous,specVersion:row.specVersion},deriveShape(before))).toMatch(/System.Version/);
});
it("refuses a moved stated pallet", () => {
  const next=changed();
  next.pallets.find(p=>p.name==="ComputeChannel")!.index=250;
  expect(transitionDifferences(before,next)).toContain("ComputeChannel index");
});
it("refuses two reviewed rows with one identity even if both pins match", () => {
  const identities=REVIEWED.map(r=>JSON.stringify([r.specName,r.specVersion,r.genesisHash]));
  expect(new Set(identities).size).toBe(identities.length);
  expect(lineFor(row.specName,row.specVersion,row.genesisHash,[row,{...row}])).toMatch(/duplicate/i);
});
it("records the reviewed switch change to System.Events", () => {
  expect(candidateBytes.length).toBe(row.metadataBytes);
  expect(sha(candidateBytes)).toBe(row.metadataSha256);
  const shape=deriveShape(candidate), text=shapeText(shape);
  expect(text).toBe(readFileSync(new URL(row.shapeFile,root),"utf8"));
  expect(sha(text)).toBe(row.shapeSha256);
  expect(metadataIdentityRefusal(row,shape)).toBeNull();
  expect(transitionDifferences(before,before)).toEqual([]);
  expect(transitionDifferences(before,candidate)).toEqual(["System.Events value"]);
  expect(lineFor(row.specName,row.specVersion,row.genesisHash)).toEqual(row);
});
