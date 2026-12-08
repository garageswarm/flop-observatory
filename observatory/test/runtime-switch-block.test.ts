import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { decodeBlockEvents, runtimeOfBlock } from "../src/scale/block.js";

const dir = new URL("../fixtures/testnet-1014042-candidate/",import.meta.url);
const rows = JSON.parse(readFileSync(new URL("switch.json",dir),"utf8"));
const pins = JSON.parse(readFileSync(new URL("candidate.json",dir),"utf8"));
const bytes = (hex: string) => Buffer.from(hex.slice(2),"hex");
const version = rows[1].answer.result;
const input = {specName:version.specName,specVersion:version.specVersion,genesisHash:pins.genesisHash,
  metadata:readFileSync(new URL("metadata.scale",dir)),shapeText:readFileSync(new URL("../shapes/flop-testnet-1014042.json",import.meta.url),"utf8"),
  lastRuntimeUpgrade:bytes(rows[2].answer.result),events:bytes(rows[4].answer.result)};
it("decodes all seventeen recorded events of the switch head in order",()=>{
  expect(rows.map((r:{seq:number})=>r.seq)).toEqual([0,1,2,3,4]);
  expect(rows.map((r:{request:{method:string}})=>r.request.method)).toEqual([
    "chain_getHeader","state_getRuntimeVersion","state_getStorage","state_getMetadata","state_getStorage"]);
  const genesis=JSON.parse(readFileSync(new URL("genesis.json",dir),"utf8"));
  expect(genesis.request).toEqual({kind:"rpc",method:"chain_getBlockHash",params:[0]});
  expect(genesis.answer.result).toBe(pins.genesisHash);
  const hash=rows[0].request.params[0];
  expect(Number(rows[0].answer.result.number)).toBe(452448);
  for(const row of rows) expect(row.request.params.at(-1)).toBe(hash);
  // candidate.json keeps the historical pre-voucher switch digest; REVIEWED pins the scoped 1014042 shape file.
  expect(pins.shapeSha256).toBe("37fd9b502f34919979c643d3bbc6afbf333e349079adfb42d8e01b6c68ad76e0");
  const shapeSha256=createHash("sha256").update(input.shapeText).digest("hex");
  expect(shapeSha256).not.toBe(pins.shapeSha256);
  expect(runtimeOfBlock(input.lastRuntimeUpgrade,pins.genesisHash)).toMatchObject({found:true,reviewed:{...pins,shapeSha256}});
  const variants = JSON.parse(input.shapeText).types["RuntimeEvent#21"].variants as {name:string;index:number}[];
  const oldShape=JSON.parse(readFileSync(new URL("../shapes/flop-testnet-1014040.json",import.meta.url),"utf8"));
  const previous=Object.entries(oldShape.types).find(([name])=>name.startsWith("RuntimeEvent#"))![1] as {variants:{name:string}[]};
  expect(variants.filter(v=>!previous.variants.some(old=>old.name===v.name)).map(v=>[v.name,v.index])).toEqual([
    ["Assets",150],["Holder",151],["Ledger",152],["Campaign",153],["RetainedBootstrap",154],["RetainedMint",156]]);
  const block=decodeBlockEvents(input);
  if(!block.decoded)throw Error(block.refused);
  const tx=["Balances.Withdraw","DaRegistry.BlobRegistered","ComputeChannel.SessionEvidenceRegistered",
    "Balances.Deposit","TransactionPayment.TransactionFeePaid","System.ExtrinsicSuccess"];
  expect(block.events.map(e=>e.pallet+"."+e.event)).toEqual(["Balances.Minted","Balances.Minted",
    "FlopSubsidy.SubsidyPaid","System.ExtrinsicSuccess","System.ExtrinsicSuccess",...tx,...tx]);
});
it("refuses the recorded switch events under the previous row",()=>{
  const old=JSON.parse(readFileSync(new URL("../fixtures/testnet-1014040-window/runs/meta-304224/tape.jsonl",import.meta.url),"utf8").trim().split("\n")[1]!);
  const result=decodeBlockEvents({...input,specVersion:1014040,metadata:bytes(old.answer.result),
    shapeText:readFileSync(new URL("../shapes/flop-testnet-1014040.json",import.meta.url),"utf8")});
  expect(result).toMatchObject({decoded:false,refused:expect.stringContaining("LastRuntimeUpgrade")});
});
it("keeps switch carrier 745004 in executing runtime 1014042 while decoding post-switch 1014047 blocks under 1014047",()=>{
  const dir47=new URL("../fixtures/testnet-1014047-candidate/",import.meta.url);
  const rows47=JSON.parse(readFileSync(new URL("switch.json",dir47),"utf8"));
  const pins47=JSON.parse(readFileSync(new URL("candidate.json",dir47),"utf8"));
  const genesis47=JSON.parse(readFileSync(new URL("genesis.json",dir47),"utf8"));
  const meta47=readFileSync(new URL("metadata.scale",dir47));
  const shape47=readFileSync(new URL("../shapes/flop-testnet-1014047.json",import.meta.url),"utf8");
  expect(rows47.map((r:{seq:number})=>r.seq)).toEqual([0,1,2,3,4]);
  expect(genesis47.answer.result).toBe(pins47.genesisHash);
  const carrierHash=rows47[0].request.params[0];
  expect(Number(rows47[0].answer.result.number)).toBe(745004);
  for(const row of rows47) expect(row.request.params.at(-1)).toBe(carrierHash);
  // At carrier 745004 post-state version is already 1014047, while LastRuntimeUpgrade is still 1014042.
  expect(rows47[1].answer.result).toMatchObject({specName:"flop-testnet",specVersion:1014047,transactionVersion:2});
  const carrierUpgrade=bytes(rows47[2].answer.result);
  const carrierEvents=bytes(rows47[4].answer.result);
  expect(runtimeOfBlock(carrierUpgrade,pins47.genesisHash)).toMatchObject({found:true,reviewed:{specName:"flop-testnet",specVersion:1014042}});
  expect(decodeBlockEvents({specName:"flop-testnet",specVersion:1014047,genesisHash:pins47.genesisHash,
    metadata:meta47,shapeText:shape47,lastRuntimeUpgrade:carrierUpgrade,events:carrierEvents})).toMatchObject({
    decoded:false,refused:expect.stringContaining("LastRuntimeUpgrade")});
  const carrierDecoded=decodeBlockEvents({...input,lastRuntimeUpgrade:carrierUpgrade,events:carrierEvents});
  expect(carrierDecoded.decoded).toBe(true);
  // Post-switch block 755683 names 1014047 in LastRuntimeUpgrade: decodes under 1014047 and refuses under 1014042.
  const blk83=readFileSync(new URL("../fixtures/payment-755683-with-channel/runs/block/tape.jsonl",import.meta.url),"utf8").trim().split("\n");
  const events83=bytes(JSON.parse(blk83[3]!).answer.result);
  const upgrade83=bytes(JSON.parse(blk83[4]!).answer.result);
  const shapeSha256=createHash("sha256").update(shape47).digest("hex");
  expect(runtimeOfBlock(upgrade83,pins47.genesisHash)).toMatchObject({found:true,reviewed:{...pins47,shapeSha256}});
  expect(decodeBlockEvents({specName:"flop-testnet",specVersion:1014047,genesisHash:pins47.genesisHash,
    metadata:meta47,shapeText:shape47,lastRuntimeUpgrade:upgrade83,events:events83})).toMatchObject({decoded:true});
  expect(decodeBlockEvents({...input,lastRuntimeUpgrade:upgrade83,events:events83})).toMatchObject({
    decoded:false,refused:expect.stringContaining("LastRuntimeUpgrade")});
});
it("keeps switch carrier 1024892 in executing runtime 1014047 while decoding post-switch 1014049 blocks under 1014049",()=>{
  const dir47=new URL("../fixtures/testnet-1014047-candidate/",import.meta.url);
  const meta47=readFileSync(new URL("metadata.scale",dir47));
  const shape47=readFileSync(new URL("../shapes/flop-testnet-1014047.json",import.meta.url),"utf8");

  const dir49=new URL("../fixtures/testnet-1014049-candidate/",import.meta.url);
  const rows49=JSON.parse(readFileSync(new URL("switch.json",dir49),"utf8"));
  const pins49=JSON.parse(readFileSync(new URL("candidate.json",dir49),"utf8"));
  const genesis49=JSON.parse(readFileSync(new URL("genesis.json",dir49),"utf8"));
  const meta49=readFileSync(new URL("metadata.scale",dir49));
  const shape49=readFileSync(new URL("../shapes/flop-testnet-1014049.json",import.meta.url),"utf8");

  expect(rows49.map((r:{seq:number})=>r.seq)).toEqual([0,1,2,3,4,5,6,7,8,9,10]);
  expect(genesis49.answer.result).toBe(pins49.genesisHash);

  // Carrier 1024892: post-state runtimeVersion is already 1014049, while LastRuntimeUpgrade is still 1014047.
  const carrierHash=rows49[0].answer.result;
  expect(rows49[0].request).toEqual({kind:"rpc",method:"chain_getBlockHash",params:[1024892]});
  expect(Number(rows49[1].answer.result.number)).toBe(1024892);
  for(const row of rows49.slice(1,5)) expect(row.request.params.at(-1)).toBe(carrierHash);
  expect(rows49[2].answer.result).toMatchObject({specName:"flop-testnet",specVersion:1014049,transactionVersion:2});
  const carrierUpgrade=bytes(rows49[3].answer.result);
  const carrierEvents=bytes(rows49[4].answer.result);
  expect(runtimeOfBlock(carrierUpgrade,pins49.genesisHash)).toMatchObject({found:true,reviewed:{specName:"flop-testnet",specVersion:1014047}});
  expect(decodeBlockEvents({specName:"flop-testnet",specVersion:1014049,genesisHash:pins49.genesisHash,
    metadata:meta49,shapeText:shape49,lastRuntimeUpgrade:carrierUpgrade,events:carrierEvents})).toMatchObject({
    decoded:false,refused:expect.stringContaining("LastRuntimeUpgrade")});
  const carrierDecoded=decodeBlockEvents({specName:"flop-testnet",specVersion:1014047,genesisHash:pins49.genesisHash,
    metadata:meta47,shapeText:shape47,lastRuntimeUpgrade:carrierUpgrade,events:carrierEvents});
  if(!carrierDecoded.decoded)throw Error(carrierDecoded.refused);
  expect(carrierDecoded.events.map(e=>e.pallet+"."+e.event)).toEqual([
    "Balances.Minted","Balances.Minted","FlopSubsidy.SubsidyPaid","System.ExtrinsicSuccess",
    "Aleph.FinalizedReported","System.ExtrinsicSuccess","System.CodeUpdated","System.ExtrinsicSuccess",
    "Balances.Withdraw","Balances.Transfer","Balances.Deposit","TransactionPayment.TransactionFeePaid","System.ExtrinsicSuccess",
    "Balances.Withdraw","DaRegistry.BlobRegistered","ComputeChannel.SessionEvidenceRegistered",
    "Balances.Deposit","Balances.Deposit","TransactionPayment.TransactionFeePaid","System.ExtrinsicSuccess"]);

  // First 1014049 block 1024893 names 1014049 in LastRuntimeUpgrade.
  const firstNewHash=rows49[5].answer.result;
  expect(rows49[5].request).toEqual({kind:"rpc",method:"chain_getBlockHash",params:[1024893]});
  expect(rows49[6].request.params[1]).toBe(firstNewHash);
  expect(runtimeOfBlock(bytes(rows49[6].answer.result),pins49.genesisHash)).toMatchObject({found:true,reviewed:pins49});

  // Post-switch head block 1044269 decodes under 1014049 and refuses under 1014047.
  const headHash=rows49[7].request.params[0];
  expect(Number(rows49[7].answer.result.number)).toBe(1044269);
  for(const row of rows49.slice(7)) expect(row.request.params.at(-1)).toBe(headHash);
  const headUpgrade=bytes(rows49[8].answer.result);
  const headEvents=bytes(rows49[10].answer.result);
  expect(runtimeOfBlock(headUpgrade,pins49.genesisHash)).toMatchObject({found:true,reviewed:pins49});
  expect(decodeBlockEvents({specName:"flop-testnet",specVersion:1014049,genesisHash:pins49.genesisHash,
    metadata:meta49,shapeText:shape49,lastRuntimeUpgrade:headUpgrade,events:headEvents})).toMatchObject({decoded:true});
  expect(decodeBlockEvents({specName:"flop-testnet",specVersion:1014047,genesisHash:pins49.genesisHash,
    metadata:meta47,shapeText:shape47,lastRuntimeUpgrade:headUpgrade,events:headEvents})).toMatchObject({
    decoded:false,refused:expect.stringContaining("LastRuntimeUpgrade")});
});
