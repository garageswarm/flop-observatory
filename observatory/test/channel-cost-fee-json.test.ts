// Step 4 of the way 13 fix: a fee whose actual_fee is not a canonical integer
// printed "paid UNKNOWN" but stayed in the JSON as transactions[].fees[].amount, spelled as recorded. The README's rule
// is that the JSON and the text say the same: such a fee's amount is null in the JSON, with its reason, and the text
// prints UNKNOWN with that same reason. The raw spelling is never presented as an amount. The helpers mirror
// test/channel-cost-reasons.test.ts.
import { test } from "vitest";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import type { CostEvent } from "../src/channel-cost/index.js";
import { view, render } from "../src/channel-cost/index.js";

const [id] = JSON.parse(readFileSync(new URL("../fixtures/issue-1987-ids.json", import.meta.url), "utf8")) as [string];
const event = (pallet: string, name: string, fields: Record<string, unknown>, index = 1): CostEvent => ({ pallet, event: name, fields, index, phase: { variant: "ApplyExtrinsic", fields: 2 } });
const opened = event("ComputeChannel", "ChannelOpened", { channel_id: id, miner: "miner", agent: "buyer" });
const fee = (actual: string, index = 1) => event("TransactionPayment", "TransactionFeePaid", { who: "buyer", actual_fee: actual, tip: "0" }, index);
const block = (events: CostEvent[]) => ({ escrowAccount: "escrow", height: 1, hash: "block", events, run: "scan", seq: 1, exactParent: false });
const REASON = "amount is not a canonical integer";
const NOT_CANONICAL = ["020", "+20", " 20 ", "0x14", "-20", "20n"];

test("a fee whose actual_fee is not a canonical integer has no amount in the JSON: null, with its reason", () => {
  for (const actual of NOT_CANONICAL) {
    const r = view([block([opened, fee(actual)])], id);
    assert.deepEqual(r.transactions[0]!.fees, [{ payer: "buyer", amount: null, tip: "0", eventIndex: 1, reason: REASON }], JSON.stringify(actual));
    // No field of the JSON holds the rejected spelling as an amount.
    const json = JSON.stringify(r);
    assert.ok(!json.includes(`"amount":${JSON.stringify(actual)}`), `${JSON.stringify(actual)}: ${json}`);
  }
});

test("the text prints UNKNOWN with the reason the JSON carries, and a canonical fee is unchanged in both", () => {
  for (const actual of NOT_CANONICAL) {
    const r = view([block([opened, fee(actual)])], id);
    const f = r.transactions[0]!.fees[0]!;
    assert.ok(render(r).includes(`  buyer paid UNKNOWN (${f.reason}) · scan/tape.jsonl seq 1`), render(r));
  }
  const sound = view([block([opened, fee("20")])], id);
  assert.deepEqual(sound.transactions[0]!.fees, [{ payer: "buyer", amount: "20", tip: "0", eventIndex: 1 }]);
  assert.ok(!("reason" in sound.transactions[0]!.fees[0]!));
  assert.ok(render(sound).includes("  buyer paid 20 · scan/tape.jsonl seq 1"));
});

test("in one phase with a sound fee and a rejected one, the JSON and the text agree fee by fee", () => {
  const r = view([block([opened, fee("7", 1), fee("020", 3)])], id);
  assert.deepEqual(r.transactions[0]!.fees.map((f) => [f.amount, f.reason ?? null]), [["7", null], [null, REASON]]);
  assert.ok(render(r).includes(`  buyer paid 7, buyer paid UNKNOWN (${REASON}) · scan/tape.jsonl seq 1`), render(r));
  // The text read back from the JSON is the same text.
  assert.equal(render(JSON.parse(JSON.stringify(r))), render(r));
});
