import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { agentVoucher, readAgentVoucher, type AgentVoucherInput } from "../src/agent-voucher.js";
import { TESTNET_GENESIS } from "../src/network-profile.js";
import { checkPayment } from "../src/payment-check.js";
import { units } from "../src/units.js";

interface Case {
  name: string;
  input: AgentVoucherInput;
  expect: { buyerMatches?: boolean | "UNKNOWN"; spent?: string; claimed?: string; voucher?: string; recipientProved?: boolean; independenceProved?: boolean };
}
const cases = JSON.parse(readFileSync(new URL("./agent-voucher-cases.json", import.meta.url), "utf8")) as Case[];
describe("agent voucher evidence", () => {
  for (const entry of cases) {
    it(entry.name, () => {
      const actual = agentVoucher(entry.input);
      const { row, buyerMatches, recipientProved, independenceProved } = actual;
      expect({ ...row, buyerMatches, recipientProved, independenceProved }).toMatchObject(entry.expect);
    });
  }
  const example = cases[0]!.input;
  it("does not add the same receipt twice", () => {
    expect(agentVoucher({ ...example, secondReceipt: example.receipt }).row.spent).toBe("0.5 reported");
  });
  it("conflicting duplicate receipt amount is unknown", () => {
    const receipt = example.receipt as { v: string; flopSettlement: object };
    const secondReceipt = { ...receipt, flopSettlement: { ...receipt.flopSettlement, minerPaid: "500000000000000001" } };
    expect(agentVoucher({ ...example, secondReceipt }).row.spent).toBe("UNKNOWN");
  });
  it("a missing or unfinished grant is unknown", () => {
    expect(agentVoucher({ ...example }).row.claimed).toBe("UNKNOWN");
    expect(agentVoucher({ ...example, grant: { tx_hash: "0x" + "47".repeat(32), finalized: false, amount: 1 } }).row.claimed).toBe("UNKNOWN");
    expect(agentVoucher({ ...example, grant: { finalized: true, amount: 1 } }).row.claimed).toBe("UNKNOWN");
  });
  it("accepts the numeric recorded faucet amount only from its original token", () => {
    const tx="0x"+"47".repeat(32);
    const dir=mkdtempSync(join(tmpdir(),"grant-integer-"));
    try {
      const grantPath=join(dir,"grant.json");
      writeFileSync(grantPath,'{"tx_hash":"'+tx+'","finalized":true,"amount":1}');
      expect(readAgentVoucher({label:"example",selectedAccount:example.selectedAccount,grantPath,typedGrantAmount:"2"}).claimed).toBe("1 recorded");
      expect(agentVoucher({...example,grant:{tx_hash:tx,finalized:true,amount:1},typedGrantAmount:"2"}).row.claimed).toBe("UNKNOWN");
    } finally { rmSync(dir,{recursive:true,force:true}); }
  });
  it("a receipt amount that is not raw digits is unknown", () => {
    const receipt = example.receipt as { v: string; flopSettlement: object };
    const invalid = { ...receipt, flopSettlement: { ...receipt.flopSettlement, minerPaid: "0.5" } };
    expect(agentVoucher({ ...example, receipt: invalid }).row.spent).toBe("UNKNOWN");
  });
  it("distinct receipt channels are not added", () => {
    const receipt = example.receipt as { v: string; flopSettlement: object };
    const secondReceipt = { ...receipt, flopSettlement: { ...receipt.flopSettlement, channelId: "0x" + "45".repeat(32) } };
    expect(agentVoucher({ ...example, secondReceipt }).row.spent).toBe("UNKNOWN");
  });
  it("a present invalid amount does not use a typed fallback", () => {
    expect(agentVoucher({ ...example, grant: { tx_hash: "0x" + "47".repeat(32), finalized: true, amount: null }, typedGrantAmount: "2" }).row.claimed).toBe("UNKNOWN");
  });
  it("does not print account, paths or a miner list", () => {
    const row = agentVoucher(example).row;
    expect(Object.keys(row)).toEqual(["label", "claimed", "spent", "voucher", "miners"]);
    expect(JSON.stringify(row)).not.toContain(example.selectedAccount);
    expect(row.miners).toBe("https://testnet.flopscan.io/");
    expect(() => agentVoucher({ ...example, label: example.selectedAccount })).toThrow("invalid label");
    expect(() => agentVoucher({ ...example, label: "a/b" })).toThrow("invalid label");
  });
  it("reads actual saved payment evidence; an unverified receipt stays reported", () => {
    const recordingPath = fileURLToPath(new URL("../fixtures/payment-396572-with-channel/", import.meta.url));
    const channel = "0x8ac17ccf172a18e70cf47e93b5885acfb48f21233b9fbbcef8f39b623ea414d9";
    const payment = checkPayment(recordingPath, channel);
    expect(payment.height).toBe(396572);
    expect(payment.buyer).not.toBeNull();
    expect(payment.minerPaidRaw).not.toBeNull();
    const dir = mkdtempSync(join(tmpdir(), "agent-voucher-"));
    try {
      const receiptPath = join(dir, "receipt.json");
      const receipt = { v: "justweight-receipt/1", flopSettlement: { agent: payment.buyer, channelId: channel, genesis: TESTNET_GENESIS, minerPaid: payment.minerPaidRaw, settledBlock: 396572 } };
      writeFileSync(receiptPath, JSON.stringify(receipt));
      const input = { label: "saved example", selectedAccount: payment.buyer!, receiptPath };
      const amount = units(BigInt(payment.minerPaidRaw!));
      expect(readAgentVoucher(input)).toMatchObject({ spent: amount + " reported", voucher: "UNKNOWN" });
      expect(readAgentVoucher({ ...input, recordingPath })).toMatchObject({ spent: amount + " settled", voucher: "earns none" });
      receipt.flopSettlement.genesis = "0x" + "00".repeat(32);
      writeFileSync(receiptPath, JSON.stringify(receipt));
      expect(readAgentVoucher({ ...input, recordingPath })).toMatchObject({ spent: amount + " reported", voucher: "UNKNOWN" });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

it("preserves the exact decimal token in the recorded grant without a floating conversion", () => {
  const dir = mkdtempSync(join(tmpdir(), "grant-token-"));
  try {
    const path=join(dir,"grant.json");
    const tx="0x"+"47".repeat(32);
    const raw="1.00000000000000001";
    writeFileSync(path,'{"tx_hash":"'+tx+'","finalized":true,"amount":'+raw+'}');
    expect(readAgentVoucher({label:"example",selectedAccount:cases[0]!.input.selectedAccount,grantPath:path}).claimed).toBe(raw+" recorded");
  } finally { rmSync(dir,{recursive:true,force:true}); }
});
