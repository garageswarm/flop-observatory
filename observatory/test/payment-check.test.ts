import {sample} from "./helpers/payment-sample.js";
import {afterAll} from "vitest";
import {rmSync} from "node:fs";
import { expect, it } from "vitest";
import { checkPayment, compareFinalizedHeight } from "../src/payment-check.js";
const dir = sample();
afterAll(()=>rmSync(dir,{recursive:true,force:true}));
const id = "0x8ac17ccf172a18e70cf47e93b5885acfb48f21233b9fbbcef8f39b623ea414d9";
it("reports three fee entries once, miner payout and missing finalized height", () => {
  const p = checkPayment(dir, id, "2.975");
  expect(p.status).toBe("settled");
  expect(p.reportedMinerRaw).toBe("2975000000000000000");
  expect(p.matchesExpected).toBeNull();
  expect(p.fees.map(f => [f.kind, f.raw])).toEqual([
    ["validator", "490000000000000000"], ["audit earmark", "35000000000000000"],
    ["transaction", "12218492955000000"],
  ]);
  expect(p.atOrUnderFinalizedHead).toBeNull();
  expect(p.height).toBe(396572);
});
it("distinguishes a mismatch of one base unit", () => {
  expect(checkPayment(dir, id, "2.975000000000000001").matchesExpected).toBeNull();
});
it("keeps a channel missing from the tape unknown", () => {
  const p = checkPayment(dir, "0x" + "0".repeat(64), "0");
  expect([p.status,p.matchesExpected,p.minerPaidRaw]).toEqual(["not seen",null,null]);
  expect(p.fees).toEqual([]);
});
it("refuses imprecise or signed amounts", () => {
  for (const amount of ["-1","1e2","0.0000000000000000001"])
    expect(() => checkPayment(dir,id,amount)).toThrow(/amount/);
});

it("compares only the recorded head height or an identical head hash", () => {
  const other = "0x" + "f".repeat(64);
  expect(compareFinalizedHeight(id,10,other,{number:"0x09"})).toBe(false);
  expect(compareFinalizedHeight(id,10,other,{number:"0x0a"})).toBe(false);
  expect(compareFinalizedHeight(id,10,id,undefined)).toBe(true);
  expect(compareFinalizedHeight(id,10,other,null)).toBeNull();
});
