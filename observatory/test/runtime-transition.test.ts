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
function changed() { return structuredClone(parseMetadata(oldBytes)); }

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
it("records the reviewed switch change to System.Events while keeping candidate.json as historical switch evidence", () => {
  expect(candidateBytes.length).toBe(row.metadataBytes);
  expect(sha(candidateBytes)).toBe(row.metadataSha256);
  expect(row.shapeSha256).toBe("37fd9b502f34919979c643d3bbc6afbf333e349079adfb42d8e01b6c68ad76e0");
  const shape=deriveShape(candidate), text=shapeText(shape), shapeDigest=sha(text);
  expect(text).toBe(readFileSync(new URL(row.shapeFile,root),"utf8"));
  expect(shapeDigest).not.toBe(row.shapeSha256);
  expect(metadataIdentityRefusal(row,shape)).toBeNull();
  expect(transitionDifferences(before,before)).toEqual([]);
  expect(transitionDifferences(before,candidate)).toEqual([
    "TransactionPayment.NextFeeMultiplier newly stated",
    "Balances.ExistentialDeposit newly stated",
    "Assets.Asset newly stated",
    "Assets.Account newly stated",
    "Assets.Metadata newly stated",
    "Holder.BalancesOnHold newly stated",
    "Ledger.Instruments newly stated",
    "Campaign.Campaign newly stated",
    "Campaign.ObservedTime newly stated",
    "RetainedBootstrap.Configuration newly stated",
    "RetainedBootstrap.BootstrappedAt newly stated",
    "RetainedMint.Cutoff newly stated",
    "Timestamp.Now newly stated",
    "EmergencyPause.GlobalPause newly stated",
    "EmergencyPause.PausedPallets newly stated",
    "Ledger.MaxInstruments newly stated",
    "System.Events value",
  ]);
  expect(lineFor(row.specName,row.specVersion,row.genesisHash)).toEqual({...row,shapeSha256:shapeDigest});
});
it("records the 1014042 to 1014047 switch change to System.Events while refusing skipped and successor specs", () => {
  const folder47="fixtures/testnet-1014047-candidate/";
  const row47: ReviewedShape=JSON.parse(readFileSync(new URL(folder47+"candidate.json",root),"utf8"));
  const bytes47=readFileSync(new URL(folder47+"metadata.scale",root));
  const candidate47=parseMetadata(bytes47);
  expect(bytes47.length).toBe(row47.metadataBytes);
  expect(sha(bytes47)).toBe(row47.metadataSha256);
  const shape47=deriveShape(candidate47), text47=shapeText(shape47), digest47=sha(text47);
  expect(text47).toBe(readFileSync(new URL(row47.shapeFile,root),"utf8"));
  expect(digest47).toBe("893c673d88620dd88637143f088ffdf2c277c8adcf49c6d93fd041ad2c8bfd6a");
  expect(row47.shapeSha256).toBe("7a42abfc94a6f24a81a58f894d18aac84d982a4f2b122ced9791eb9be4646453");
  expect(metadataIdentityRefusal(row47,shape47)).toBeNull();
  expect(metadataIdentityRefusal({...row,specVersion:row47.specVersion},deriveShape(candidate))).toMatch(/System.Version/);
  expect(transitionDifferences(candidate,candidate47)).toEqual(["System.Events value"]);
  expect(lineFor(row47.specName,row47.specVersion,row47.genesisHash)).toEqual({...row47, shapeSha256: digest47});
  for(const unreviewed of [1014043,1014044,1014045,1014046,1014048]){
    expect(lineFor(row47.specName,unreviewed,row47.genesisHash)).toMatch(/is not a reviewed shape/);
  }
});
it("records the 1014047 to 1014049 switch change to System.Events while refusing skipped and successor specs", () => {
  const folder47="fixtures/testnet-1014047-candidate/";
  const row47: ReviewedShape=JSON.parse(readFileSync(new URL(folder47+"candidate.json",root),"utf8"));
  const candidate47=parseMetadata(readFileSync(new URL(folder47+"metadata.scale",root)));

  const folder49="fixtures/testnet-1014049-candidate/";
  const row49: ReviewedShape=JSON.parse(readFileSync(new URL(folder49+"candidate.json",root),"utf8"));
  const bytes49=readFileSync(new URL(folder49+"metadata.scale",root));
  const candidate49=parseMetadata(bytes49);
  expect(bytes49.length).toBe(row49.metadataBytes);
  expect(sha(bytes49)).toBe(row49.metadataSha256);
  const shape49=deriveShape(candidate49), text49=shapeText(shape49), digest49=sha(text49);
  expect(text49).toBe(readFileSync(new URL(row49.shapeFile,root),"utf8"));
  expect(digest49).toBe(row49.shapeSha256);
  expect(metadataIdentityRefusal(row49,shape49)).toBeNull();
  expect(metadataIdentityRefusal({...row47,specVersion:row49.specVersion},deriveShape(candidate47))).toMatch(/System.Version/);
  expect(transitionDifferences(candidate47,candidate49)).toEqual(["System.Events value"]);
  expect(lineFor(row49.specName,row49.specVersion,row49.genesisHash)).toEqual(row49);
  for(const unreviewed of [1014048,1014050]){
    expect(lineFor(row49.specName,unreviewed,row49.genesisHash)).toMatch(/is not a reviewed shape/);
  }
});
