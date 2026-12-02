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
  expect(runtimeOfBlock(input.lastRuntimeUpgrade,pins.genesisHash)).toMatchObject({found:true,reviewed:pins});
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
