import {afterAll,expect,it} from "vitest";
import {rmSync} from "node:fs";
import {sample} from "./helpers/payment-sample.js";
import {checkPayment,renderPayment} from "../src/payment-check.js";

const dirs=[sample(),sample("child"),sample("null-header")] as const;
afterAll(()=>dirs.forEach(dir=>rmSync(dir,{recursive:true,force:true})));
const id="0x8ac17ccf172a18e70cf47e93b5885acfb48f21233b9fbbcef8f39b623ea414d9";
const read=(dir:string)=>checkPayment(dir,id,"2.975");
const p=read(dirs[0]);
const line=(prefix:string)=>renderPayment(p).split("\n").find(s=>s.startsWith(prefix));

it("recording 4 explains the missing miner",()=>expect(p.fieldEvidence.minerPaidRaw).toContain("Missing ComputeChannel.ChannelOpened.miner"));
it("recording 5 explains the missing buyer",()=>expect(p.fieldEvidence.refundRaw).toContain("Missing ComputeChannel.ChannelOpened.agent"));
it("recording 6 identifies an absent refund claim",()=>expect(p.fieldEvidence).toMatchObject({reportedRefundRaw:"No refund event for this channel in the recorded block."}));
it("recording 9 uses the reported head's direct parent link",()=>{
 const child=read(dirs[1]);expect(child.atOrUnderFinalizedHead).toBe(true);
 expect(renderPayment(child)).toContain("direct parent");
});
it("recording 11 explains a null finalized header",()=>{
 const missing=read(dirs[2]);expect(missing.atOrUnderFinalizedHead).toBeNull();
 expect(renderPayment(missing)).toContain("chain_getHeader returned null");
});
it("receipt line 5 explains the unknown reported refund",()=>expect(line("Reported refund amount")).toContain("UNKNOWN (No refund event"));
it("receipt line 7 does not name an unrecorded recipient",()=>expect(line("Miner payout (raw)")).toContain("UNKNOWN (Missing ComputeChannel.ChannelOpened.miner"));
it("receipt line 8 names the missing buyer evidence",()=>expect(line("Refund (raw)")).toContain("Missing ComputeChannel.ChannelOpened.agent"));
