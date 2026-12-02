// Four ways the way 13 fix left the cost view crediting a wrong amount or hiding a right reason.
// Each test feeds the way's input and holds the README's rule: an unproved value is UNKNOWN, with why,
// never a number. The helpers mirror test/channel-cost-boundaries.test.ts.
import { test } from "vitest";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import type { CostEvent } from "../src/channel-cost/index.js";
import { view, render } from "../src/channel-cost/index.js";

const [id, other] = JSON.parse(readFileSync(new URL("../fixtures/issue-1987-ids.json", import.meta.url), "utf8")) as [string, string];
const event = (pallet: string, name: string, fields: Record<string, unknown>, i = 2): CostEvent => ({ pallet, event: name, fields, index: 1, phase: { variant: "ApplyExtrinsic", fields: i } });
const opened = event("ComputeChannel", "ChannelOpened", { channel_id: id, miner: "miner", agent: "buyer" });
const fee = (actual: string, i = 2) => event("TransactionPayment", "TransactionFeePaid", { who: "buyer", actual_fee: actual, tip: "0" }, i);
const settled = (paid: string, extra: Record<string, unknown> = {}) => event("ComputeChannel", "Settled", { channel_id: id, miner: "miner", miner_paid: paid, ...extra });
const refunded = (amount: string) => event("ComputeChannel", "TimedOutRefunded", { channel_id: id, agent: "buyer", refunded: amount });
const pay = (to: string, amount: string) => event("Balances", "Transfer", { from: "escrow", to, amount });
const block = (events: CostEvent[]) => ({ escrowAccount: "escrow", height: 1, hash: "block", events, run: "scan", seq: 1, exactParent: false });
const party = (r: ReturnType<typeof view>, account: string) => r.parties.find((p) => p.account === account)!;
const NOT_CANONICAL = ["020", "+20", " 20 ", "0x14", "-20", "20n"];

test("ways 5 and 11: a fee whose actual_fee is not a canonical integer is summed nowhere: fees seen and net UNKNOWN, with why", () => {
  const sound = view([block([opened, settled("20"), pay("miner", "20"), fee("20")])], id);
  assert.equal(party(sound, "buyer").feesSeen, "20");
  for (const actual of NOT_CANONICAL) {
    const r = view([block([opened, settled("20"), pay("miner", "20"), fee(actual)])], id);
    for (const p of r.parties) {
      assert.equal(p.feesSeen, null, `${JSON.stringify(actual)}: ${p.account}`);
      assert.equal(p.net, null, `${JSON.stringify(actual)}: ${p.account}`);
    }
    assert.match(r.feeReason ?? "", /fee amount is not a canonical integer/);
    const text = render(r);
    assert.ok(text.includes("  buyer paid UNKNOWN (amount is not a canonical integer) · scan/tape.jsonl seq 1"), text);
    assert.ok(!text.includes(`paid ${actual}`), text);
  }
});

test("ways 5 and 11: a fee in a phase without a unique channel whose actual_fee is not a canonical integer leaves its total UNKNOWN, never a sum", () => {
  const mixed = (actual: string) => [opened, event("ComputeChannel", "ChannelOpened", { channel_id: other, miner: "m2", agent: "b2" }), fee(actual)];
  assert.deepEqual(view([block(mixed("12"))], id).unattributed, { count: 1, amount: "12" });
  for (const actual of NOT_CANONICAL) {
    const r = view([block(mixed(actual))], id);
    assert.deepEqual(r.unattributed, { count: 1, amount: null }, JSON.stringify(actual));
    assert.ok(render(r).includes("Fees without a unique channel: 1 totaling UNKNOWN (a fee amount is not a canonical integer)"), JSON.stringify(actual));
  }
});

test("way 10: a claim that names no account of its role, with none of that role seen, is not dropped: it prints on its own line, received UNKNOWN with why", () => {
  // No miner is named anywhere, so a Settled has no account to belong to. The buyer's refund keeps its own proof.
  const bare = event("ComputeChannel", "ChannelOpened", { channel_id: id, agent: "buyer" });
  const noMiner = (paid: string) => event("ComputeChannel", "Settled", { channel_id: id, miner_paid: paid });
  for (const [paid, reason, amount] of [["20", "no miner account is named in these blocks", "20"], ["020", "no miner account is named in these blocks, amount is not a canonical integer", null]] as const) {
    const r = view([block([bare, noMiner(paid), refunded("12"), pay("buyer", "12"), fee("5")])], id);
    assert.equal(party(r, "buyer").received, "12", paid);
    assert.deepEqual(r.unplaced, [{ height: 1, phase: 2, eventIndex: 1, event: "Settled", role: "miner", amount, reason }], paid);
    assert.ok(render(r).includes(`miner account UNKNOWN · received UNKNOWN (${reason}) · Settled ${amount ?? "amount UNKNOWN"} at 1 #2 event 1`), paid);
  }
  const refundOnly = view([block([event("ComputeChannel", "ChannelOpened", { channel_id: id, miner: "miner" }), refunded("12"), fee("5")].map((e) => (e.event === "TimedOutRefunded" ? { ...e, fields: { channel_id: id, refunded: "12" } } : e)))], id);
  assert.equal(refundOnly.unplaced[0]?.reason, "no agent account is named in these blocks");
  assert.deepEqual(view([block([opened, settled("20"), pay("miner", "20"), fee("5")])], id).unplaced, []);
});

test("way 15: every reason an account's receipt is UNKNOWN is kept, not only the last", () => {
  const r = view([block([opened, refunded("+12"), refunded("30"), fee("5")])], id);
  assert.equal(party(r, "buyer").received, null);
  assert.equal(party(r, "buyer").receiptReason, "amount is not a canonical integer, missing unique escrow transfer");
  const reversed = view([block([opened, refunded("30"), refunded("+12"), fee("5")])], id);
  assert.equal(party(reversed, "buyer").receiptReason, "amount is not a canonical integer, missing unique escrow transfer");
});
