import {strict as assert} from 'node:assert';
import {test} from 'vitest';
import {view} from '../src/channel-cost/index.js';
const id='0x'+'01'.repeat(32);
const event=(pallet:string,event:string,fields:Record<string,unknown>)=>({pallet,event,fields,index:1,phase:{variant:'ApplyExtrinsic',fields:2}});
function block(height:number,amount:string,from?:string){
 const events=[event('ComputeChannel','ChannelOpened',{channel_id:id,miner:'miner',agent:'buyer'}),event('ComputeChannel','Settled',{channel_id:id,miner_paid:amount}),event('TransactionPayment','TransactionFeePaid',{who:'buyer',actual_fee:'12',tip:'0'})];
 if(from!==undefined)events.push(event('Balances','Transfer',{from,to:'miner',amount}));
 return {height,hash:'block-'+height,run:'scan',seq:1,exactParent:false,events};
}
for(const [name,from] of [['empty sender',''],['unrelated sender','bystander']] as const){
 test(name+' cannot establish a receipt',()=>{
  const p=view([block(1,'20',from)],id).parties.find(p=>p.account==='miner')!;
  assert.deepEqual([p.received,p.net],[null,null]);
 });
}
test('an unmatched later settlement makes the full receipt and net unknown',()=>{
 const p=view([block(1,'20','escrow'),block(2,'30')],id).parties.find(p=>p.account==='miner')!;
 assert.deepEqual([p.received,p.net],[null,null]);
});
