import { it,expect } from "vitest";
import { checkPayment } from "../src/payment-check.js";
import { rmSync } from "node:fs";
import { sample,recording } from "./helpers/payment-sample.js";
for(const [name,reason] of [["foreign",/testnet recording/],["missing",/parent metadata/],["other-head",/finalized head/]] as const){
 it("refuses "+name+" as a testnet payment",()=>{
  const dir=name==="missing"?recording:sample(name);
  try{
   expect(()=>checkPayment(dir,"0x"+"00".repeat(32),"0")).toThrow(reason);
  }finally{if(dir!==recording)rmSync(dir,{recursive:true,force:true})}
 });
}
