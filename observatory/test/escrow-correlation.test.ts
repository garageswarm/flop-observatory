import {test,expect} from 'vitest';
import {view} from '../src/channel-cost/index.js';
const id='0x'+'12'.repeat(32);
const event=(event:string,fields:Record<string,unknown>,pallet='ComputeChannel')=>({pallet,event,fields:{...fields,...(pallet==='ComputeChannel'?{channel_id:id}:{})},phase:{variant:'ApplyExtrinsic',fields:1},index:0});
const opened=(agent='buyer')=>event('ChannelOpened',{agent,miner:'miner',escrow:'50'});
const paid=event('Settled',{miner_paid:'100'});
const transfer=(from:string,to='miner',amount='100')=>event('Transfer',{from,to,amount},'Balances');
const block=(height:number,events:ReturnType<typeof event>[],escrowAccount='escrow')=>({hash:'h'+height,height,run:'r',seq:1,exactParent:true,specVersion:height,escrowAccount,events});
const receipt=(events:ReturnType<typeof event>[],acct='escrow')=>view([block(1,[opened()]),block(2,events,acct)],id).parties.find(p=>p.account==='miner')?.received;
test('unrelated transfer beside settlement',()=>expect(receipt([paid,transfer('other')])).toBeNull());
test('a top up is not a payout',()=>expect(receipt([paid,event('EscrowToppedUp',{added:'100',new_total:'150'}),transfer('buyer')])).toBeNull());
test('shared miner and refund account retains both roles',()=>{
 const p=view([block(1,[opened('miner')]),block(2,[paid,transfer('escrow')]),block(3,[event('TimedOutRefunded',{refunded:'50'}),transfer('escrow','miner','50')])],id).parties.find(p=>p.account==='miner');
 expect(p).toMatchObject({received:'150',role:null});
});
test('account follows each block runtime',()=>{expect(receipt([paid,transfer('escrow')],'new')).toBeNull();expect(receipt([paid,transfer('new')],'new')).toBe('100')});
test('empty sender cannot support a payment',()=>expect(receipt([paid,transfer('')])).toBeNull());
test('later unmatched payment invalidates total',()=>expect(view([block(1,[opened(),paid,transfer('escrow')]),block(2,[paid])],id).parties.find(p=>p.account==='miner')?.received).toBeNull());
test('opening escrow is reported apart from miner receipts',()=>{
 const r=view([block(1,[opened()]),block(2,[paid,transfer('other')])],id);
 expect(r).toMatchObject({escrowEvents:[{event:'ChannelOpened',amount:'50',height:1}]});
});
test('two settlements need two receipts even within one phase',()=>{
 const p=view([block(1,[opened(),paid,paid,transfer('escrow')])],id).parties.find(p=>p.account==='miner');
 expect(p).toMatchObject({received:null,net:null,receiptReason:'missing unique escrow transfer'});
});
