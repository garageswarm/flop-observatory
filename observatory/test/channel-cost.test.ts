import {test} from 'vitest';
import type {CostEvent} from '../src/channel-cost/index.js';
import {readFileSync} from 'node:fs';
import assert from 'node:assert/strict';
import {view,render} from '../src/channel-cost/index.js';
import {readBlocks} from '../src/channel-cost/index.js';
import { SYSTEM_EVENTS_KEY } from "../src/channel-cost/recordings.js";
import { toHex } from "../src/scale/reader.js";
import { twox128 } from "../src/scale/storage-key.js";
import { cat } from "./helpers/scale-write.js";
const [id,other]=JSON.parse(readFileSync(new URL('../fixtures/issue-1987-ids.json',import.meta.url),'utf8')) as [string,string];
const event=(pallet:string,event:string,fields:Record<string,unknown>,i=2)=>({pallet,event,fields,index:1,phase:{variant:'ApplyExtrinsic',fields:i}});
const opened=event('ComputeChannel','ChannelOpened',{channel_id:id,miner:'miner',agent:'buyer'});
const fee=event('TransactionPayment','TransactionFeePaid',{who:'buyer',actual_fee:'12',tip:'2'});
const block=(events:CostEvent[])=>({escrowAccount:'escrow',height:1,hash:'block',events,run:'scan',seq:1,exactParent:false});
test('joins once per phase and payer; preserves missing costs and missing assurance',()=>{
 const b=block([opened,opened,fee,event('TransactionPayment','TransactionFeePaid',fee.fields,3)]);
 const r=view([b],id);assert.equal(r.transactions.length,1);assert.equal(r.transactions[0]!.fees[0]!.amount,'12');assert.equal(r.transactions[0]!.fees[0]!.payer,'buyer')!;
 assert.deepEqual(r.unattributed,{count:1,amount:'12'});assert.equal(r.parties.find(x=>x.account==='buyer')!.net,null);
 assert.match(render(r),/This level is UNKNOWN. UNKNOWN is never 0/);
 assert.throws(()=>view([b,b],id),/duplicate/);
});
test('a mixed-channel phase retains its unknown fee once',()=>{
 const r=view([block([opened,event('ComputeChannel','Settled',{channel_id:other,miner_paid:'1'}),fee])],id);
 assert.equal(r.transactions[0]!.fees.length,0);assert.equal(r.unattributed.count,1);
});
test('a transfer to another account cannot be credited to the named miner',()=>{
 const r=view([block([opened,event('ComputeChannel','Settled',{channel_id:id,miner_paid:'20'}),event('Balances','Transfer',{from:'escrow',to:'buyer',amount:'20'}),fee])],id);
 assert.equal(r.parties.find(x=>x.account==='miner')!.received,null);
});
const issue=[['issue-1987-first','0xf7baf1ba6dbcedc32cf3a67e370c2260d295bc2a59539487811065c52f638179','2631919576460000000','85000000000000000'],['issue-1987-second','0xc3f813249d880e2dbf9f9cf369e292032dd16c0bf86026a86e562349a67fc675','2631919576485000000','361292162689857300']] as const;
for(const [env,channel,fees,received] of issue)test(env+' five recorded phases',()=>{
 const r=view(readBlocks(new URL('../fixtures/'+env,import.meta.url).pathname),channel);assert.equal(r.transactions.length,5);
 const m=r.parties.find(x=>x.role==='miner')!;assert.equal(m.feesSeen,fees);assert.equal(m.received,received);
 assert.equal(m.net,String(BigInt(received)-BigInt(fees)));assert.equal(r.coverage.exactParent,1);
 assert.ok(r.transactions.every(t=>t.run==='block-'+t.height && t.seq===1));assert.match(render(r),new RegExp(m.net!));
});
// The window is read and decoded once for the file, by the first test that asks. readBlocks decodes 600 blocks,
// each through the pinned door, and is nearly all the time of the two tests below; view is a few hundredths of it.
let windowRead:ReturnType<typeof readBlocks>|undefined;
const windowBlocks=()=>windowRead??=readBlocks(new URL('../fixtures/testnet-1014040-window/',import.meta.url).pathname);
const settledChannels=()=>windowBlocks().flatMap(b=>b.events.filter(e=>e.pallet==='ComputeChannel'&&e.event==='Settled').map(e=>e.fields.channel_id));
test('window counts include all 600 heights and distinguish rate settings without channel IDs',()=>{
 const blocks=windowBlocks();
 const r=view(blocks,id);assert.equal(r.coverage.blocks,600);
 assert.deepEqual(r.counts,{fees:5756,channelPhase:612,channelId:564});
 assert.equal(r.unattributed.amount,'15370272683919485911');
// A fixture wide test of 600 blocks: its time is decoding them, and its claims do not depend on speed. A runner timed
// out at the 20000 ms default, so it has 120000 ms.
},120000);
test('each of the 72 Settled channels of the window has a view, and 52 show a negative miner net',()=>{
 const blocks=windowBlocks();
 const channels=settledChannels();
 assert.equal(channels.length,72);
 let negative=0;
 for(const channel of channels){
   assert.equal(typeof channel,"string");
   const result=view(blocks,String(channel));
   if(result.parties.some(p=>p.role==='miner'&&p.net!==null&&BigInt(p.net)<0n))negative++;
 }
 assert.equal(negative,52);
});

for(const invalid of ['0x'+'A'.repeat(64),id.slice(1),id.slice(0,-1)]){
 test('rejects malformed channel '+invalid,()=>assert.throws(()=>view([],invalid),/channel id/));
}
test('two different hashes at one height refuse',()=>{
 assert.throws(()=>view([block([]),{...block([]),hash:'fork'}],id),/conflicting height/);
});
for(const variant of ['Initialization','Finalization']){
 test(variant+' cannot carry an attributable transaction fee',()=>{
   const r=view([block([opened,{...fee,phase:{variant,fields:null}}])],id);
   assert.equal(r.counts.fees,0);assert.equal(r.unattributed.count,0);
 });
}
const refund=event('ComputeChannel','TimedOutRefunded',{channel_id:id,refunded:'20'});
const transfer=event('Balances','Transfer',{from:'escrow',to:'buyer',amount:'20'});
test('a uniquely matched refund credits the named agent',()=>{
 const r=view([block([opened,refund,transfer,fee])],id);
 const agent=r.parties.find(p=>p.account==='buyer')!;
 assert.equal(agent.role,'agent');assert.equal(agent.received,'20');assert.equal(agent.net,'8');
 assert.equal(r.settlements[0]!.event,'TimedOutRefunded');
});
test('two matching transfer events leave received unknown',()=>{
 const r=view([block([opened,refund,transfer,{...transfer,index:3}])],id);
 assert.equal(r.parties.find(p=>p.account==='buyer')!.received,null);
});
test('a zero seen fee is scoped to the supplied blocks in both formats',()=>{
 const r=view([block([opened,{...fee,fields:{...fee.fields,actual_fee:"0",tip:"0"}}]),{...block([]),hash:'second',height:2}],id);
 const agent=r.parties.find(p=>p.account==='buyer')!;
 assert.equal(agent.feesSeen,'0');assert.equal(agent.feesSeenScope,'in these 2 recorded blocks');
 assert.ok(render(r).includes('fees seen in these 2 recorded blocks 0'));
});
test("SYSTEM_EVENTS_KEY is twox128 of System then of Events", () => {
  const text = (s: string) => new TextEncoder().encode(s);
  assert.equal(SYSTEM_EVENTS_KEY, toHex(cat(twox128(text("System")), twox128(text("Events")))));
});

test('records AuditFeeEarmarked in settlements',()=>{
 const r=view([block([opened,event('ComputeChannel','AuditFeeEarmarked',{channel_id:id,amount:'35'})])],id);
 assert.deepEqual(r.settlements.map(s=>s.event),['AuditFeeEarmarked']);
 assert.equal(r.settlements[0]!.fields.amount,'35');
});
test('credits validator fee account on unique matching transfer',()=>{
 const vf=event('ComputeChannel','ValidatorFeeAccrued',{channel_id:id,fee_account:'val_acct',amount:'49'});
 const tr=event('Balances','Transfer',{from:'escrow',to:'val_acct',amount:'49'});
 const r=view([block([opened,vf,tr])],id);
 const val=r.parties.find(p=>p.role==='validator fee account');
 assert.equal(val?.account,'val_acct');
 assert.equal(val?.received,'49');
});
test('rejects duplicate block hash even at a different height',()=>{
 assert.throws(()=>view([block([]),{...block([]),height:2}],id),/duplicate block/);
});
test('a mixed-channel phase never credits a settlement transfer',()=>{
 const settled=event('ComputeChannel','Settled',{channel_id:id,miner_paid:'20'});
 const otherSettled=event('ComputeChannel','Settled',{channel_id:other,miner_paid:'20'});
 const tr=event('Balances','Transfer',{from:'escrow',to:'miner',amount:'20'});
 const r=view([block([opened,settled,otherSettled,tr])],id);
 assert.equal(r.parties.find(p=>p.role==='miner')!.received,null);
});
test('preserves non-zero tip on attributed fee',()=>{
 const r=view([block([opened,fee])],id);
 assert.equal(r.transactions[0]!.fees[0]!.tip,'2');
});
test('CC-1: one transfer is credited once, without assigning an ambiguous role',()=>{
 const settled=event('ComputeChannel','Settled',{channel_id:id,miner_paid:'20'});
 const accrued=event('ComputeChannel','ValidatorFeeAccrued',{channel_id:id,fee_account:'miner',amount:'20'});
 const tr=event('Balances','Transfer',{from:'escrow',to:'miner',amount:'20'});
 const r=view([block([opened,settled,accrued,tr])],id);
 const miner=r.parties.find(p=>p.account==='miner')!;
 assert.deepEqual({role:miner.role,received:miner.received},{role:null,received:'20'});
 assert.equal(r.parties.filter(p=>p.role==='validator fee account').length,0);
 // control: two events of one amount, each with its own transfer, are each credited once.
 const toVal=event('ComputeChannel','ValidatorFeeAccrued',{channel_id:id,fee_account:'val',amount:'20'});
 const two=view([block([opened,settled,toVal,tr,event('Balances','Transfer',{from:'escrow',to:'val',amount:'20'})])],id);
 assert.deepEqual(two.parties.filter(p=>p.received!==null).map(p=>[p.account,p.received]),[['miner','20'],['val','20']]);
});
test('CC-2: a ComputeChannel event with no channel_id makes its phase mixed: its fee is unattributed and no party is credited from it',()=>{
 const bare=event('ComputeChannel','ChannelOpened',{miner:'other',agent:'other'});
 const r=view([block([opened,bare,fee])],id);
 assert.deepEqual({fees:r.transactions[0]!.fees.length,unattributed:r.unattributed,channelId:r.counts.channelId},{fees:0,unattributed:{count:1,amount:'12'},channelId:0});
 assert.equal(r.parties.find(p=>p.account==='buyer')!.feesSeen,null);
 assert.equal(r.feeReason,'fee in a phase without a unique channel');
 // the same as an event of another channel in the phase.
 const foreign=view([block([opened,event('ComputeChannel','ChannelOpened',{channel_id:other,miner:'other',agent:'other'}),fee])],id);
 assert.deepEqual(foreign.unattributed,r.unattributed);
});
test('CC-3: an event whose fields carry an amount_unit is refused whole, as a unit the view does not read',()=>{
 const settled=event('ComputeChannel','Settled',{channel_id:id,miner_paid:'20',amount_unit:'base'});
 const scaled=event('TransactionPayment','TransactionFeePaid',{...fee.fields,amount_unit:'flop'});
 const elsewhere={...event('Balances','Transfer',{from:'escrow',to:'miner',amount:'20',amount_unit:'base'}),phase:{variant:'Finalization',fields:null}};
 for(const events of [[opened,settled],[opened,scaled],[opened,elsewhere]]){
   assert.throws(()=>view([block(events)],id),/amount_unit.*not the unit this view reads/);
 }
 assert.doesNotThrow(()=>view([block([opened,fee])],id));
});
test('CC-4: a fee the view could not attribute in a phase that names this channel leaves every party\'s fees seen and net unknown, never 0; the limits say one RPC node',()=>{
 const settled=event('ComputeChannel','Settled',{channel_id:id,miner_paid:'20'});
 const tr=event('Balances','Transfer',{from:'escrow',to:'miner',amount:'20'});
 const credited=[opened,settled,tr];
 const later=(events:CostEvent[])=>({...block(events),hash:'later',height:2});
 const mixed=later([{...opened,phase:{variant:'ApplyExtrinsic',fields:4}},{...event('ComputeChannel','Settled',{channel_id:other,miner_paid:'1'}),phase:{variant:'ApplyExtrinsic',fields:4}},{...fee,phase:{variant:'ApplyExtrinsic',fields:4}}]);
 const bare=later([{...opened,phase:{variant:'ApplyExtrinsic',fields:4}},{...event('ComputeChannel','ChannelOpened',{miner:'other',agent:'other'}),phase:{variant:'ApplyExtrinsic',fields:4}},{...fee,phase:{variant:'ApplyExtrinsic',fields:4}}]);
 for(const second of [mixed,bare]){
   const r=view([block(credited),second],id);
   assert.deepEqual(r.parties.map(p=>[p.account,p.received,p.feesSeen,p.net]),[['miner','20',null,null],['buyer',null,null,null]]);
   const json=JSON.parse(JSON.stringify(r));
   assert.deepEqual(json.parties.map((p:{feesSeen:unknown;net:unknown})=>[p.feesSeen,p.net]),[[null,null],[null,null]]);
   const text=render(r);
   assert.ok(text.includes('miner miner · received 20 · fees seen in these 2 recorded blocks UNKNOWN · net UNKNOWN'),text);
   assert.ok(!/fees seen in these 2 recorded blocks 0/.test(text),text);
 }
 // control: a mixed phase that does not name this channel leaves its figures known.
 const elsewhere=later([{...event('ComputeChannel','Settled',{channel_id:other,miner_paid:'1'}),phase:{variant:'ApplyExtrinsic',fields:4}},{...event('ComputeChannel','ChannelOpened',{miner:'other',agent:'other'}),phase:{variant:'ApplyExtrinsic',fields:4}},{...fee,phase:{variant:'ApplyExtrinsic',fields:4}}]);
 const known=view([block([...credited,fee]),elsewhere],id);
 assert.deepEqual(known.parties.map(p=>[p.account,p.feesSeen,p.net]),[['buyer','12',null],['miner','0','20']]);
 assert.match(render(known),/one RPC node/);
});

test('a selected phase without fee evidence cannot price the miner net',()=>{
 const settled=event('ComputeChannel','Settled',{channel_id:id,miner_paid:'20'});
 const transfer=event('Balances','Transfer',{from:'escrow',to:'miner',amount:'20'});
 const r=view([block([opened,settled,transfer])],id);
 const miner=r.parties.find(p=>p.account==='miner')!;
 assert.equal(miner.feesSeen,null);assert.equal(miner.net,null);
 assert.match(render(r),/missing TransactionFeePaid/);
});

test('competing validator and miner claims cannot label the transfer by event order',()=>{
 const settled=event('ComputeChannel','Settled',{channel_id:id,miner_paid:'20'});
 const accrued=event('ComputeChannel','ValidatorFeeAccrued',{channel_id:id,fee_account:'miner',amount:'20'});
 const transfer=event('Balances','Transfer',{from:'escrow',to:'miner',amount:'20'});
 for(const claims of [[accrued,settled],[settled,accrued]]){
   const r=view([block([opened,...claims,transfer,fee])],id);
   const miner=r.parties.find(p=>p.account==='miner')!;
   assert.equal(miner.role,null);assert.equal(miner.received,'20');
   assert.match(render(r),/role UNKNOWN/);
 }
});

test('two roles on one account keep its receipts at account scope',()=>{
 const same='same';
 const settled=event('ComputeChannel','Settled',{channel_id:id,miner:same,miner_paid:'20'});
 const refund=event('ComputeChannel','TimedOutRefunded',{channel_id:id,agent:same,refunded:'12'});
 const t1=event('Balances','Transfer',{from:'escrow',to:same,amount:'20'});
 const t2=event('Balances','Transfer',{from:'escrow',to:same,amount:'12'});
 const r=view([block([settled,refund,t1,t2,fee])],id);
 const p=r.parties.find(p=>p.account===same)!;
 assert.equal(p.role,null);assert.equal(p.received,'32');
 assert.doesNotMatch(render(r),/(?:miner|agent) same · received 32/);
});
test('a miner self-transfer supplies no receipt for a settlement',()=>{
 const self=event('Balances','Transfer',{from:'miner',to:'miner',amount:'20'});
 const r=view([block([opened,event('ComputeChannel','Settled',{channel_id:id,miner_paid:'20'}),self,fee])],id);
 const miner=r.parties.find(p=>p.account==='miner')!;
 assert.equal(miner.received,null);assert.equal(miner.net,null);
});
test('raw amount label reports the unverified token scale',()=>{
 assert.match(render(view([block([opened,fee])],id)),/per FLOP: UNKNOWN/);
});
test('names the genesis and each block\'s runtime and metadata source, and refuses blocks of two genesis hashes',()=>{
 type Extra={genesis?:string;specName?:string;specVersion?:number;metadataSource?:{run:string;seq:number;at:string}};
 const at=(height:number,hash:string,exactParent:boolean,extra:Extra)=>({...block([opened,fee]),height,hash,exactParent,...extra});
 const a=at(1,'a',true,{genesis:'g1',specName:'flop-testnet',specVersion:1014040,metadataSource:{run:'run-a',seq:3,at:'h0'}});
 const b=at(2,'b',false,{genesis:'g1'});
 const lines=render(view([a,b],id)).split('\n');
 assert.ok(lines.includes('Genesis: g1'),lines.join('\n'));
 assert.ok(lines.includes('Block 1 runtime flop-testnet 1014040 · exact parent metadata: run-a/tape.jsonl seq 3 at h0'),lines.join('\n'));
 assert.ok(lines.includes('Block 2 runtime UNKNOWN UNKNOWN · fallback metadata: UNKNOWN'),lines.join('\n'));
 assert.ok(render(view([block([opened,fee])],id)).split('\n').includes('Genesis: UNKNOWN'));
 assert.throws(()=>view([a,{...b,genesis:'g2'}],id),/conflicting genesis/);
});
