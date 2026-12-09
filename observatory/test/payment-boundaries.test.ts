import {sample} from "./helpers/payment-sample.js";
import {afterAll} from "vitest";
import {rmSync} from "node:fs";
import { readFileSync } from "node:fs";
import { afterEach, expect, it, vi } from "vitest";
import * as reader from "../src/recording-reader.js";
import * as block from "../src/scale/block.js";
import type { BlockEvent } from "../src/scale/events.js";
import { REVIEWED } from "../src/scale/shape.js";
import { checkPayment, compareFinalizedHeight } from "../src/payment-check.js";

const dir=sample();
afterAll(()=>rmSync(dir,{recursive:true,force:true}));
const fixture = new URL("../fixtures/payment-396572/", import.meta.url);
// The channel is the channel_id of the one ComputeChannel.Settled event of the block the check
// reads, taken from the events the check itself decodes (an unseen channel asked, so nothing else runs).
function recordedChannel(): string {
  const decode = block.decodeBlockEvents;
  const settled: unknown[] = [];
  const spy = vi.spyOn(block,"decodeBlockEvents").mockImplementationOnce(input => {
    const result = decode(input);
    if (!result.decoded) throw Error(result.refused);
    for (const e of result.events)
      if (e.pallet === "ComputeChannel" && e.event === "Settled") settled.push((e.fields as unknown as Record<string, unknown>).channel_id);
    return result;
  });
  try { checkPayment(dir, "0x"+"0".repeat(64), "0"); } finally { spy.mockRestore(); }
  if (settled.length !== 1 || typeof settled[0] !== "string") throw Error("expected one Settled event in the recorded block");
  return settled[0];
}
const channel = recordedChannel();
// Testnet's genesis, from the rows of REVIEWED named flop-testnet, which all name one genesis.
const testnetGenesis = [...new Set(REVIEWED.filter(r => r.specName === "flop-testnet").map(r => r.genesisHash))];
const check = () => checkPayment(dir, channel, "2.975");
afterEach(() => vi.restoreAllMocks());

it("rejects bad IDs and exactly 2^128 raw", () => {
  expect(() => checkPayment(dir, "invalid", "0")).toThrow("32-byte");
  expect(() => checkPayment(dir, channel, "340282366920938463463.374607431768211456")).toThrow("exceeds u128");
});
it("keeps a missing finalized head unknown", () => {
  expect(compareFinalizedHeight(channel, 1, undefined, {number:"0x1"})).toBeNull();
});
it("refuses two event vectors", () => {
  const read = reader.readAnsweredRecording;
  vi.spyOn(reader, "readAnsweredRecording").mockImplementationOnce((...args) => {
    const result = read(...args);
    if (!result.usable) throw Error("unusable fixture");
    const vector = result.calls.find(c => c.method === "state_getStorage" && c.params[0] === "0x26aa394eea5630e07c48ae0c9558cef780d41e5e16056765bc8461851072c9d7")!;
    return {...result, calls:[...result.calls,vector]};
  });
  expect(check).toThrow("single recorded block event vector");
});
it("preserves the reviewed-runtime refusal", () => {
  vi.spyOn(block,"runtimeOfBlock").mockReturnValueOnce({found:false,named:null,refused:"unreviewed runtime"});
  expect(check).toThrow("unreviewed runtime");
});
it("preserves the event decoder refusal", () => {
  vi.spyOn(block,"decodeBlockEvents").mockReturnValueOnce({decoded:false,refused:"invalid event bytes"});
  expect(check).toThrow("invalid event bytes");
});

function appendEvent(make: (events: BlockEvent[]) => BlockEvent) {
  const decode = block.decodeBlockEvents;
  vi.spyOn(block,"decodeBlockEvents").mockImplementationOnce(input => {
    const result = decode(input);
    if (!result.decoded) throw Error(result.refused);
    return {...result, events:[...result.events, make(result.events)]};
  });
}
it("refuses a second settlement of the requested channel", () => {
  appendEvent(events => events.find(e => e.event === "Settled")!);
  expect(check).toThrow("ambiguous settlements");
});
it("excludes fees for another extrinsic and finalization events", () => {
  for (const phase of [{variant:"ApplyExtrinsic", fields:100}, "Finalization"]) {
    appendEvent(events => ({...events.find(e => e.event === "TransactionFeePaid")!, phase}));
    expect(check().fees.filter(f => f.kind === "transaction")).toHaveLength(1);
  }
});
it("withholds the transaction fee in an extrinsic shared with a second channel", () => {
  appendEvent(events => ({...events.find(e => e.event === "Settled")!, fields:{channel_id:"0x"+"1".repeat(64)}}));
  expect(check().fees.map(f => f.kind)).toEqual(["validator","audit earmark"]);
});

function companion(suffix:string) {
  const url = new URL("../payment-396572-head-"+suffix+"/", fixture);
  const read = (file:string) => readFileSync(new URL(file,url),"utf8");
  const files = Object.fromEntries(["SHA256SUMS","run.json","tape.jsonl"].map(f => [f,read(f)]));
  const result = reader.readAnsweredRecording(files,read("requests.json"),"rpc wss://testnet.flop.network","recording");
  if (!result.usable) throw Error(result.refused.join(", "));
  return (method:string,...params:unknown[]) => {
    const matches = result.calls.filter(c => c.method === method && JSON.stringify(c.params) === JSON.stringify(params));
    expect(matches).toHaveLength(1);
    return matches[0]!.result;
  };
}
it("joins the height and finalized hash on tape A to its exact header on C", () => {
  const a = companion("a"), c = companion("c");
  const payment = check();
  expect(testnetGenesis).toHaveLength(1);
  const genesis = testnetGenesis[0];
  expect(a("chain_getBlockHash",0)).toBe(genesis);
  expect(c("chain_getBlockHash",0)).toBe(genesis);
  expect(a("chain_getBlockHash",396572)).toBe(payment.hash);
  const head = a("chain_getFinalizedHead");
  const header = c("chain_getHeader",head);
  expect(header).toMatchObject({number:"0x6a670"});
  expect(Number("0x6a670")).toBe(435824);
  expect(compareFinalizedHeight(payment.hash,payment.height,head,header)).toBeNull();
  expect(payment.atOrUnderFinalizedHead).toBeNull();
});
it("withholds the phase fee for a bare FcuMassSlashPauseSet event", () => {
  appendEvent(events => ({...events.find(e=>e.event==="Settled")!,event:"FcuMassSlashPauseSet",fields:{paused:true}}));
  expect(check().fees.map(f=>f.kind)).toEqual(["validator","audit earmark"]);
});

const bareCases: {name:string;event:string;fields:BlockEvent["fields"];fees:string[];validator?:boolean}[] = [
  {name:"pallet pause",event:"FcuPrimaryAdmissionsPauseSet",fields:{paused:true},fees:["111"]},
  {name:"miner rate",event:"CapacityReservationRateSet",fields:{miner:"0x"+"22".repeat(32)},fees:["222"]},
  {name:"forward bid",event:"ForwardBidPosted",fields:{bid_id:"0x"+"33".repeat(32)},fees:["333"]},
  {name:"channel-tagged validator fee",event:"FcuPrimaryAdmissionsPauseSet",fields:{paused:true},fees:["444"],validator:true},
  {name:"two phase fees",event:"FcuPrimaryAdmissionsPauseSet",fields:{paused:true},fees:["10","20"]},
];
for (const c of bareCases) it("mixed phase with "+c.name+" retains only channel-tagged fees",()=>{
  const decode=block.decodeBlockEvents;
  vi.spyOn(block,"decodeBlockEvents").mockImplementationOnce(input=>{
    const result=decode(input);
    if(!result.decoded)throw Error(result.refused);
    const settled=result.events.find(e=>e.event==="Settled")!;
    const tx=result.events.find(e=>e.event==="TransactionFeePaid")!;
    const validator=result.events.find(e=>e.event==="ValidatorFeeAccrued")!;
    const bare={...settled,event:c.event,fields:c.fields};
    const events=[settled,bare,...(c.validator?[{...validator,fields:{...validator.fields as object,amount:"49"}}]:[]),
      ...c.fees.map(actual_fee=>({...tx,phase:settled.phase,fields:{...tx.fields as object,actual_fee}}))];
    return {...result,events};
  });
  expect(check().fees.map(f=>[f.kind,f.raw])).toEqual(c.validator?[["validator","49"]]:[]);
});

it("names the execution runtime and measured GN with recording evidence",()=>{
 const p=check();
 expect(p.runtime).toEqual({specName:'flop-testnet',specVersion:1014040});
 expect(p.measuredCompute).toMatch(/^\d+$/);
 expect(p.fieldEvidence.measuredCompute).toContain('ComputeChannel.Settled.aggregate_gn');
 for(const k of ['buyer','miner','escrowRaw','refundRaw','scoring'] as const){
   expect(p[k]).toBeNull();expect(p.fieldEvidence[k]).toMatch(/missing|no |absent/i);
 }
 expect(p.voucher.runtimeSupport).toBe(false);
 expect(p.voucher.beforeAnnouncedStart).toBe(true);
 expect(p.voucher.buyerIssuance.unitsRaw).toBeNull();
 expect(p.voucher.minerIssuance.unitsRaw).toBeNull();
 expect(p.fieldEvidence.voucher).toMatch(/missing|no |absent/i);
});
it("reads buyer, miner and escrow only from the matching opening",()=>{
 const fields={channel_id:channel,agent:'0x'+'11'.repeat(32),miner:'0x'+'22'.repeat(32),escrow:'17'};
 appendEvent(events=>({...events.find(e=>e.event==='Settled')!,event:'ChannelOpened',fields}));
 expect(check()).toMatchObject({buyer:fields.agent,miner:fields.miner,escrowRaw:'17'});
 appendEvent(events=>({...events.find(e=>e.event==='Settled')!,event:'ChannelOpened',fields:{...fields,channel_id:'0x'+'33'.repeat(32)}}));
 expect(check().buyer).toBeNull();
});
it("distinguishes a recorded zero refund from missing refund evidence",()=>{
 appendEvent(events=>({...events.find(e=>e.event==='Settled')!,event:'TimedOutRefunded',fields:{channel_id:channel,refunded:'0'}}));
 const p=check();expect(p.reportedRefundRaw).toBe('0');expect(p.refundRaw).toBeNull();expect(p.fieldEvidence.refundRaw).toContain('TimedOutRefunded.refunded');
});
it("records metadata provenance for the runtime",()=>expect(check().fieldEvidence.runtime).toContain('parent metadata at'));
it("names the recorded escrow sovereign account",()=>expect(check()).toMatchObject({escrowAccount:'0x6d6f646c666c6f702f63686e'+'00'.repeat(20)}));
it("does not infer ancestry from a taller unrelated header",()=>expect(compareFinalizedHeight(channel,5,'0x'+'aa'.repeat(32),{number:'0x9'})).toBeNull());
it("separates the reported settlement from verified miner payment",()=>expect(check()).toMatchObject({reportedMinerRaw:'2975000000000000000',minerPaidRaw:null,matchesExpected:null}));
it("reads a degraded refund claim",()=>{
 appendEvent(es=>({...es.find(e=>e.event==='Settled')!,event:'DegradedRefunded',fields:{channel_id:channel,refunded:'777'}}));
 expect(check()).toMatchObject({reportedRefundRaw:'777'});
});

import { renderPayment } from '../src/payment-check.js';
const agent='0x'+'33'.repeat(32), miner='0x'+'44'.repeat(32);
function changeEvents(f:(es:BlockEvent[])=>BlockEvent[]){
 const decode=block.decodeBlockEvents;
 vi.spyOn(block,'decodeBlockEvents').mockImplementationOnce(input=>{
  const result=decode(input);if(!result.decoded)throw Error(result.refused);
  return {...result,events:f(result.events)};
 });
}
function opening(es:BlockEvent[]):BlockEvent{
 return {...es.find(e=>e.event==='Settled')!,event:'ChannelOpened',fields:{channel_id:channel,agent,miner,escrow:'100'}};
}
for(const k of ['buyer','miner','escrowRaw'] as const)it(k+' requires an extrinsic opening',()=>{
 appendEvent(es=>({...opening(es),phase:'Finalization'}));expect(check()[k]).toBeNull();
});
it('uses the later recorded top-up total',()=>{
 changeEvents(es=>[...es,{...opening(es),index:20},{...opening(es),index:21,event:'EscrowToppedUp',fields:{channel_id:channel,total:'150',added:'50'}}]);
 expect(check().escrowRaw).toBe('150');
});
it('refund without transfer stays unconfirmed',()=>{
 changeEvents(es=>[...es.filter(e=>e.event!=='Transfer'),{...opening(es),event:'TimedOutRefunded',fields:{channel_id:channel,refunded:'50'}}]);expect(check().refundRaw).toBeNull();
});
it('records the degraded refund without claiming a transfer',()=>{
 appendEvent(es=>({...opening(es),event:'DegradedRefunded',fields:{channel_id:channel,refunded:'55'}}));
 expect(check()).toMatchObject({reportedRefundRaw:'55',refundRaw:null});
});
it('discloses the recorded parent source on the printed runtime line',()=>expect(renderPayment(check()).split('\n').find(s=>s.startsWith('Runtime '))).toContain('parent metadata at'));
it('refuses a non-testnet execution row',()=>{
 const original=block.runtimeOfBlock;
 vi.spyOn(block,'runtimeOfBlock').mockImplementationOnce((...a)=>{const v=original(...a);if(!v.found)throw Error('fixture');return {...v,reviewed:{...v.reviewed,specName:'tzkv-runtime'}}});
 expect(check).toThrow(/testnet recording/);
});
it('a transfer to someone else does not establish miner payment',()=>{
 changeEvents(es=>[...es.filter(e=>e.event!=='Transfer'),opening(es)]);expect(check().matchesExpected).toBeNull();
});
it('labels the event amount as reported',()=>expect(renderPayment(check())).toContain('Reported miner amount'));
it('labels the comparison as a verified transfer comparison',()=>expect(renderPayment(check())).toContain('Verified miner transfer matches caller amount'));

it('compares the verified escrow transfer to the exact caller amount',()=>{
 const escrow=check().escrowAccount;
 for(const [amount,expected] of [['2.975',true],['2.975000000000000001',false]] as const){
  changeEvents(es=>{
   const settled=es.find(e=>e.event==='Settled')!;
   const transfer={...settled,pallet:'Balances',event:'Transfer',fields:{from:escrow,to:miner,amount:'2975000000000000000'}};
   return [...es.filter(e=>e.event!=='Transfer'),opening(es),transfer];
  });
  expect(checkPayment(dir,channel,amount).matchesExpected).toBe(expected);
 }
});

it('compares nothing without an amount, even beside a verified transfer',()=>{
 const {escrowAccount:escrow,reportedMinerRaw:paid}=check();
 changeEvents(es=>{
  const settled=es.find(e=>e.event==='Settled')!;
  const transfer={...settled,pallet:'Balances',event:'Transfer',fields:{from:escrow,to:miner,amount:paid}};
  return [...es.filter(e=>e.event!=='Transfer'),opening(es),transfer];
 });
 const p=checkPayment(dir,channel);
 expect([p.minerPaidRaw,p.expectedMinerRaw,p.matchesExpected]).toEqual([paid,null,null]);
 expect(renderPayment(p).split('\n').find(l=>l.startsWith('Verified miner transfer'))).toBe('Verified miner transfer matches caller amount UNKNOWN (no --amount given)');
});

it('documents the required parent metadata and the direct-child evidence',()=>{
 const readme=readFileSync(new URL('../README.md',import.meta.url),'utf8');
 expect(readme).toContain('Supply a recording that includes `state_getMetadata` at the exact parent hash.');
 expect(readme).toContain('A direct child naming the payment block as parent supports ancestry.');
 expect(readme).toContain('A second settlement for the same role needs a separate escrow transfer.');
});

it("validates every extrinsic index before selecting a channel or a settlement", () => {
  const height = check().height;
  const decode = block.decodeBlockEvents;
  for (const [bad, shown] of [[-1, "-1"], [0.25, "0.25"], [2 ** 53, "9007199254740992"],
    [NaN, "NaN"], [Infinity, "Infinity"], ["0", '"0"'], [null, "null"], [undefined, "<missing>"]] as const) {
    for (const id of [channel, "0x" + "00".repeat(32)]) {
      const spy = vi.spyOn(block, "decodeBlockEvents").mockImplementationOnce(input => {
        const result = decode(input);
        if (!result.decoded) throw Error(result.refused);
        const phase = bad === undefined ? { variant: "ApplyExtrinsic" } : { variant: "ApplyExtrinsic", fields: bad };
        return { ...result, events: [...result.events, { ...result.events[0]!, pallet: "Other", event: "Observed", phase: phase as BlockEvent["phase"] }] };
      });
      try { expect(() => checkPayment(dir, id)).toThrowError(new Error(`block ${height}: invalid ApplyExtrinsic index ${shown}`)); }
      finally { spy.mockRestore(); }
    }
  }
});

it("gives the documented settlement refusal for a Finalization settlement", () => {
  const decode = block.decodeBlockEvents;
  vi.spyOn(block, "decodeBlockEvents").mockImplementationOnce(input => {
    const result = decode(input);
    if (!result.decoded) throw Error(result.refused);
    return { ...result, events: result.events.map(e => e.event === "Settled" ? { ...e, phase: "Finalization" } : e) };
  });
  expect(check).toThrowError(new Error("settlement phase unknown"));
});

it("rejects non-extrinsic top-ups and refuses to match null-index refund transfers", () => {
  const escrowAccount = check().escrowAccount!;
  changeEvents(es => [
    ...es,
    { ...opening(es), index: 20 },
    { ...opening(es), index: 21, phase: "Finalization", pallet: "ComputeChannel", event: "EscrowToppedUp",
      fields: { channel_id: channel, added: "50", total: "150" } },
  ]);
  const topUpPayment = check();
  expect(topUpPayment.escrowRaw).toBeNull();
  expect(topUpPayment.fieldEvidence.escrowRaw).toContain("Inconsistent opening and top-up evidence.");

  changeEvents(es => {
    const base = opening(es);
    const refundEv: BlockEvent = { ...base, index: 998, phase: "Finalization", pallet: "ComputeChannel", event: "TimedOutRefunded",
      fields: { channel_id: channel, refunded: "100" } };
    const transferEv: BlockEvent = { ...base, index: 999, phase: "Finalization", pallet: "Balances", event: "Transfer",
      fields: { from: escrowAccount, to: agent, amount: "100" } };
    return [...es.filter(e => e.event !== "Transfer"), { ...base, index: 20 }, refundEv, transferEv];
  });
  const refundPayment = check();
  expect(refundPayment.reportedRefundRaw).toBe("100");
  expect(refundPayment.refundRaw).toBeNull();
});
