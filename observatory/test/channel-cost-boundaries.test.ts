// The twelve unproved ways and the five dismissals whose test was lost.
// Ways 6, 9, 13, 15, 17 and 18 made to hold their way.
// And way 13's same spelling half.
// Each test feeds the way's input to today's view and holds it to a written rule: the README's Channel cost section
// and "UNKNOWN is never 0". A failure is a real defect on today's tree. A pass dismisses the way as a code defect.
// The helpers mirror test/channel-cost.test.ts, with transfers from the block's escrow account as the view reads them.
import { test } from "vitest";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { renderWallet } from "../src/channel-cost/wallet.js";
import type { CostEvent } from "../src/channel-cost/index.js";
import { view, render, readBlocks } from "../src/channel-cost/index.js";
import { SYSTEM_EVENTS_KEY } from "../src/channel-cost/recordings.js";

const [id] = JSON.parse(readFileSync(new URL("../fixtures/issue-1987-ids.json", import.meta.url), "utf8")) as [string, string];
const event = (pallet: string, name: string, fields: Record<string, unknown>, i = 2): CostEvent => ({ pallet, event: name, fields, index: 1, phase: { variant: "ApplyExtrinsic", fields: i } });
const opened = event("ComputeChannel", "ChannelOpened", { channel_id: id, miner: "miner", agent: "buyer" });
const fee = event("TransactionPayment", "TransactionFeePaid", { who: "buyer", actual_fee: "12", tip: "2" });
const settled = (paid: string, extra: Record<string, unknown> = {}) => event("ComputeChannel", "Settled", { channel_id: id, miner: "miner", miner_paid: paid, ...extra });
const pay = (to: string, amount: string) => event("Balances", "Transfer", { from: "escrow", to, amount });
const block = (events: CostEvent[], more: Record<string, unknown> = {}) => ({ escrowAccount: "escrow", height: 1, hash: "block", events, run: "scan", seq: 1, exactParent: false, ...more });
const party = (r: ReturnType<typeof view>, account: string) => r.parties.find((p) => p.account === account)!;
const zeroFees = /fees seen in these \d+ recorded blocks 0 /;

test("way 4: an exact-parent count is printed as metadata reads, and the header line stays UNKNOWN (README: it does not rehash a header)", () => {
  const r = view([block([opened, fee], { exactParent: true })], id);
  assert.equal(r.coverage.exactParent, 1);
  assert.equal(r.coverage.headerRehashed, false);
  const text = render(r);
  assert.ok(text.includes("Header hash check: UNKNOWN. Exact-parent metadata reads: 1/1"), text);
  assert.ok(!/Header hash check: (?!UNKNOWN)/.test(text), text);
});

test("way 5: the order of whole blocks changes no party figure, and two hashes at one height refuse", () => {
  const one = (height: number, hash: string) => block([opened, settled("20"), pay("miner", "20"), fee], { height, hash });
  assert.deepEqual(view([one(2, "b"), one(1, "a")], id).parties, view([one(1, "a"), one(2, "b")], id).parties);
  assert.throws(() => view([one(1, "a"), one(1, "c")], id), /conflicting height/);
});

test("way 6, the view half: blocks of two spec versions add only settlements that each have their own escrow transfer. The two runtime decode is not held here: no shipped recording spans two runtimes", () => {
  const at = (height: number, hash: string, specVersion: number, transfer: boolean) => block([opened, settled("20"), ...(transfer ? [pay("miner", "20")] : []), fee], { height, hash, specVersion });
  const r = view([at(1, "a", 1014039, true), at(2, "b", 1014040, true)], id);
  assert.equal(party(r, "miner").received, "40");
  assert.deepEqual(r.transactions.map((t) => t.height), [1, 2]);
  const missing = view([at(1, "a", 1014039, true), at(2, "b", 1014040, false)], id);
  assert.equal(party(missing, "miner").received, null);
  assert.match(render(missing), /miner miner · received UNKNOWN/);
});

test("way 7: a refunded field on Settled and an audit earmark credit nothing, and leave the refund UNKNOWN, never 0", () => {
  const ear = event("ComputeChannel", "AuditFeeEarmarked", { channel_id: id, amount: "20" });
  const r = view([block([opened, ear, settled("20", { refunded: "12" }), pay("miner", "20"), pay("buyer", "12"), fee])], id);
  assert.equal(party(r, "miner").received, "20");
  assert.equal(party(r, "buyer").received, null);
  assert.equal(party(r, "buyer").net, null);
  assert.deepEqual(r.settlements.map((s) => s.event), ["AuditFeeEarmarked", "Settled"]);
  const text = render(r);
  assert.match(text, /agent buyer · received UNKNOWN/);
  assert.ok(!/received 0\b/.test(text), text);
});

test("way 8: a refund and a settle of one amount give the same parties in either order, and an unmatched refund is UNKNOWN", () => {
  const refund = event("ComputeChannel", "TimedOutRefunded", { channel_id: id, agent: "buyer", refunded: "20" });
  const orders = [[refund, settled("20")], [settled("20"), refund]].map((claims) => view([block([opened, ...claims, pay("buyer", "20"), fee])], id));
  assert.deepEqual(orders[0]!.parties, orders[1]!.parties);
  assert.equal(party(orders[0]!, "buyer").received, "20");
  assert.equal(party(orders[0]!, "miner").received, null);
  const unmatched = view([block([opened, refund, pay("miner", "12"), fee])], id);
  assert.equal(party(unmatched, "buyer").received, null);
  assert.match(render(unmatched), /agent buyer · received UNKNOWN/);
});

test("way 9: each fee line prints the payer and actual_fee and nothing else, on a hand made block and on recorded fees, and the tip is never added", () => {
  // The recorded runtime metadata says actual_fee is the fee "of which tip was added": adding the tip would count it twice.
  const tape = readFileSync(new URL("../fixtures/issue-1987-first/runs/parent-metadata-317951/tape.jsonl", import.meta.url), "utf8");
  assert.ok(tape.includes(Buffer.from("A transaction fee `actual_fee`, of which `tip` was added to the minimum inclusion fee").toString("hex")));
  const r = view([block([opened, fee])], id);
  assert.deepEqual(render(r).split("\n").filter((l) => l.includes(" paid ")), ["  buyer paid 12 · scan/tape.jsonl seq 1"]);
  assert.equal(party(r, "buyer").feesSeen, "12");
  assert.equal(r.transactions[0]!.fees[0]!.tip, "2");
  // Recorded: each fee is the decoded TransactionFeePaid's actual_fee, and its line is exactly the payer, paid, that amount and where.
  const blocks = readBlocks(new URL("../fixtures/issue-1987-first", import.meta.url).pathname);
  const [channel] = JSON.parse(readFileSync(new URL("../fixtures/issue-1987-ids.json", import.meta.url), "utf8")) as [string];
  const recorded = view(blocks, channel);
  const expected = recorded.transactions.flatMap((t) => t.fees.map((f) => {
    const e = blocks.find((b) => b.height === t.height)!.events.find((x) => x.index === f.eventIndex)!;
    assert.deepEqual([e.event, f.amount, f.tip], ["TransactionFeePaid", e.fields.actual_fee, e.fields.tip]);
    return `  ${e.fields.who} paid ${e.fields.actual_fee} · ${t.run}/tape.jsonl seq ${t.seq}`;
  }));
  assert.ok(expected.length > 0);
  assert.deepEqual(render(recorded).split("\n").filter((l) => l.includes(" paid ")), expected);
}, 60000);

test("way 10: a close credits nothing, and each later settlement counts only with its own transfer (README: a second settlement needs a separate transfer)", () => {
  const close = event("ComputeChannel", "ChannelClosed", { channel_id: id, miner: "miner" });
  const both = view([block([opened, close, settled("20"), pay("miner", "20"), settled("12"), pay("miner", "12"), fee])], id);
  assert.equal(party(both, "miner").received, "32");
  assert.deepEqual(both.settlements.map((s) => s.fields.miner_paid), ["20", "12"]);
  assert.ok(both.transactions[0]!.events.some((e) => e.name === "ChannelClosed"));
  const short = view([block([opened, close, settled("20"), pay("miner", "20"), settled("20"), fee])], id);
  assert.equal(party(short, "miner").received, null);
});

test("way 11: a mixed phase's fee is credited to no party, and the line that prints it says it has no unique channel (README)", () => {
  const bare = event("ComputeChannel", "ChannelOpened", { miner: "other", agent: "other" });
  const r = view([block([opened, bare, fee])], id);
  assert.ok(r.parties.every((p) => p.feesSeen === null && p.net === null));
  const text = render(r);
  assert.ok(text.includes("Fees without a unique channel: 1 totaling 12"), text);
  assert.ok(!zeroFees.test(text) && !/fees seen in these \d+ recorded blocks 12/.test(text), text);
  // A mixed phase that does not name this channel: its fee is still credited to no party here.
  const elsewhere = { ...block([{ ...bare, phase: { variant: "ApplyExtrinsic", fields: 4 } }, { ...fee, phase: { variant: "ApplyExtrinsic", fields: 4 } }]), height: 2, hash: "later" };
  const known = view([block([opened, fee]), elsewhere], id);
  assert.equal(party(known, "buyer").feesSeen, "12");
  assert.deepEqual(known.unattributed, { count: 1, amount: "12" });
});

test("way 12: a fee outside ApplyExtrinsic leaves the selected phase without fee evidence, so fees seen and net are UNKNOWN, never 0", () => {
  const late = { ...fee, phase: { variant: "Finalization", fields: null } };
  const r = view([block([opened, settled("20"), pay("miner", "20"), late])], id);
  assert.equal(party(r, "miner").received, "20");
  assert.equal(party(r, "miner").feesSeen, null);
  assert.equal(party(r, "miner").net, null);
  const text = render(r);
  assert.ok(!zeroFees.test(text), text);
  assert.match(text, /missing TransactionFeePaid in a selected phase/);
});

test("way 13: two spellings of one integer never match, in either direction, received prints UNKNOWN, and the settlement still prints as recorded. The same spelling on both sides is build 22's step 2", () => {
  for (const [paid, sent] of [["020", "20"], ["20", "020"]] as const) {
    const r = view([block([opened, settled(paid), pay("miner", sent), fee])], id);
    assert.equal(party(r, "miner").received, null);
    assert.equal(party(r, "miner").net, null);
    assert.match(render(r), /miner miner · received UNKNOWN/);
    assert.equal(r.settlements[0]!.fields.miner_paid, paid);
    assert.ok(render(r).includes(`"miner_paid":"${paid}"`));
  }
});

test("way 13, same spelling: a Settled and its only transfer that both carry the non canonical \"020\" credit nothing", () => {
  // Control: the canonical spelling on both sides is credited.
  assert.equal(party(view([block([opened, settled("20"), pay("miner", "20"), fee])], id), "miner").received, "20");
  // The payment check refuses a non canonical integer (src/payment-check.ts raw). The cost view must not sum one either:
  // it may refuse the view whole, or leave received and net UNKNOWN.
  let r: ReturnType<typeof view>;
  try {
    r = view([block([opened, settled("020"), pay("miner", "020"), fee])], id);
  } catch (e) {
    assert.match(String(e), /amount|integer|canonical/i);
    return;
  }
  assert.equal(party(r, "miner").received, null);
  assert.equal(party(r, "miner").net, null);
  assert.match(render(r), /miner miner · received UNKNOWN/);
});

test("way 13, the reason: a claim whose amount is not a canonical integer leaves received and net UNKNOWN and says why, for a settle and a refund", () => {
  const reason = "amount is not a canonical integer";
  const settledRun = view([block([opened, settled("020"), pay("miner", "020"), fee])], id);
  assert.deepEqual([party(settledRun, "miner").received, party(settledRun, "miner").receiptReason, party(settledRun, "miner").net], [null, reason, null]);
  assert.ok(render(settledRun).includes(`miner miner · received UNKNOWN · fees seen in these 1 recorded blocks 0 · net UNKNOWN (${reason})`), render(settledRun));
  const refund = event("ComputeChannel", "TimedOutRefunded", { channel_id: id, agent: "buyer", refunded: "+12" });
  const refundRun = view([block([opened, refund, pay("buyer", "+12"), fee])], id);
  assert.deepEqual([party(refundRun, "buyer").received, party(refundRun, "buyer").receiptReason], [null, reason]);
  // The settlement is still listed as recorded, spelling and all.
  assert.equal(settledRun.settlements[0]!.fields.miner_paid, "020");
});

test("way 14: a long fee string in a mixed phase is printed whole under the no unique channel label and credited to no party", () => {
  const max = "340282366920938463463374607431768211455";
  const bare = event("ComputeChannel", "ChannelOpened", { miner: "other", agent: "other" });
  const big = (i: number) => ({ ...event("TransactionPayment", "TransactionFeePaid", { who: "buyer", actual_fee: max, tip: "0" }), index: i });
  const r = view([block([opened, bare, big(1), big(2)])], id);
  assert.equal(r.unattributed.amount, String(2n * BigInt(max)));
  assert.ok(render(r).includes("Fees without a unique channel: 2 totaling " + String(2n * BigInt(max))));
  assert.ok(r.parties.every((p) => p.feesSeen === null && p.net === null));
  const elsewhere = { ...block([{ ...bare, phase: { variant: "ApplyExtrinsic", fields: 4 } }, { ...big(3), phase: { variant: "ApplyExtrinsic", fields: 4 } }]), height: 2, hash: "later" };
  assert.equal(party(view([block([opened, fee]), elsewhere], id), "buyer").feesSeen, "12");
});

test("way 15: two runs add only settlements with their own transfers, and each transaction line names its run", () => {
  const run = (height: number, hash: string, name: string, transfer = true) => block([opened, settled("20"), ...(transfer ? [pay("miner", "20")] : []), fee], { height, hash, run: name });
  const r = view([run(1, "a", "run-a"), run(2, "b", "run-b")], id);
  assert.equal(party(r, "miner").received, "40");
  const text = render(r);
  assert.ok(text.includes("run-a/tape.jsonl seq 1") && text.includes("run-b/tape.jsonl seq 1"), text);
  const short = view([run(1, "a", "run-a"), run(2, "b", "run-b", false)], id);
  assert.deepEqual([party(short, "miner").received, party(short, "miner").receiptReason], [null, "missing unique escrow transfer"]);
  assert.ok(render(short).includes("run-b/tape.jsonl seq 1"));
});

test("way 16: a negative net is received minus the fees seen, printed under the label that scopes it to these blocks", () => {
  const minerFee = event("TransactionPayment", "TransactionFeePaid", { who: "miner", actual_fee: "30", tip: "0" });
  const r = view([block([opened, settled("20"), pay("miner", "20"), minerFee])], id);
  assert.equal(party(r, "miner").net, "-10");
  const lines = render(r).split("\n");
  const label = lines.indexOf(r.netLabel);
  assert.ok(label >= 0 && label < lines.findIndex((l) => l.startsWith("miner miner")));
  assert.match(r.netLabel, /fees seen in these blocks/);
});

test("way 17: amounts print with the header, storage and consensus lines UNKNOWN and the one node limit (README: no rehash, no finality)", () => {
  const r = view([block([opened, settled("20"), pay("miner", "20"), fee])], id);
  const lines = render(r).split("\n");
  assert.ok(lines.some((l) => l.includes("received 20")));
  const header = lines.findIndex((l) => l.startsWith("Header hash check: UNKNOWN."));
  assert.ok(header > lines.findIndex((l) => l.includes("received 20")));
  assert.deepEqual(lines.slice(header + 1, header + 3), ["This level is UNKNOWN. UNKNOWN is never 0.", "This level is UNKNOWN. UNKNOWN is never 0."]);
  assert.deepEqual([r.evidence.storage, r.evidence.consensus], lines.slice(header + 1, header + 3));
  assert.match(lines[header + 3]!, /one RPC node/);
});

test("way 18: a block read with version-level metadata is counted out of the exact-parent reads, and on a recording the count is the parent metadata reads its lists hold", () => {
  const r = view([block([opened, settled("20"), pay("miner", "20"), fee])], id);
  assert.equal(r.coverage.exactParent, 0);
  assert.ok(render(r).includes("Exact-parent metadata reads: 0/1"));
  const dir = new URL("../fixtures/issue-1987-first/", import.meta.url);
  const calls = readdirSync(new URL("lists/", dir)).flatMap((n) => (JSON.parse(readFileSync(new URL("lists/" + n, dir), "utf8")) as { calls: { method: string; params: unknown[] }[] }).calls);
  const eventReads = calls.filter((c) => c.method === "state_getStorage" && c.params[0] === SYSTEM_EVENTS_KEY).length;
  const metadataReads = calls.filter((c) => c.method === "state_getMetadata" && typeof c.params[0] === "string").length;
  const blocks = readBlocks(dir.pathname);
  // Every block decodes: those without a parent read through the version-level metadata the pin accepted.
  assert.equal(blocks.length, eventReads);
  assert.ok(metadataReads > 0 && metadataReads < eventReads);
  assert.equal(blocks.filter((b) => b.exactParent).length, metadataReads);
  const [channel] = JSON.parse(readFileSync(new URL("../fixtures/issue-1987-ids.json", import.meta.url), "utf8")) as [string];
  const recorded = view(blocks, channel);
  assert.deepEqual([recorded.coverage.exactParent, recorded.coverage.blocks], [metadataReads, eventReads]);
  assert.ok(render(recorded).includes(`Exact-parent metadata reads: ${metadataReads}/${eventReads}`));
}, 60000);

test("way 19: amount_unit refuses the view whole, and a clean render prints raw digits with the scale UNKNOWN", () => {
  assert.throws(() => view([block([opened, settled("20", { amount_unit: "base" })])], id), /amount_unit/);
  const text = render(view([block([opened, settled("20"), pay("miner", "20"), fee])], id));
  assert.ok(text.includes("Raw units per FLOP: UNKNOWN"));
  assert.ok(text.includes("received 20 "));
});

test("way 20: signer and call are null, and no line names a signer, so nothing claims who signed", () => {
  const r = view([block([opened, settled("20"), pay("miner", "20"), fee])], id);
  assert.equal(r.transactions[0]!.signer, null);
  assert.equal(r.transactions[0]!.call, null);
  assert.ok(!/signer|signed by/i.test(render(r)));
});

const walletBlock = (height: number, name: string, actual: string, tip: string, level: string | null) => {
  const terms = {
    parent: "parent-" + height, multiplier: { raw: level, source: "mult seq 3", reason: level === null ? "no read" : null },
    deposit: { raw: "7" as string | null, source: "meta seq 1", reason: null as string | null },
    decimals: null as number | null, unitSource: null as string | null,
  };
  const fields = { channel_id: id, agent: "buyer", miner: "miner", escrow: "100", refunded: "100", miner_paid: "50" };
  const events = [event("ComputeChannel", name, fields), event("System", "ExtrinsicSuccess",
    { dispatch_info: { weight: { ref_time: "900", proof_size: "8" } } }),
    event("TransactionPayment", "TransactionFeePaid", { who: "buyer", actual_fee: actual, tip })];
  return { ...block(events), events, height, hash: "hash-" + height, walletTerms: terms, exactParent: true };
};

test("wallet compares the fee excluding tip at each recorded parent and keeps ED available", () => {
  const start = walletBlock(7, "ChannelOpened", "13", "3", "2");
  for (const closeName of ["TimedOutRefunded", "Settled"]) {
    const end = walletBlock(8, closeName, "9", "4", "5");
    const report = view([end, start], id, 122n).wallet!;
    assert.equal(report.decision, "YES");
    assert.deepEqual(report.steps.map(s => [s.event, s.feeExcludingTipRaw, s.terms?.parent, s.terms?.multiplier.raw,
      s.requiredStartingWalletRaw, s.decision]), [
      ["ChannelOpened", "10", "parent-7", "2", "117", "YES"], [closeName, "5", "parent-8", "5", "122", "YES"],
    ]);
    assert.deepEqual(report.steps[0]!.weight, { refTime: "900", proofSize: "8" });
    assert.equal(report.steps[0]!.escrowLockedRaw, "100");
    if (closeName === "TimedOutRefunded") assert.equal(report.steps[1]!.refundReportedRaw, "100");
    assert.deepEqual(view([start, end], id, 121n).wallet!.steps.map(s => s.decision), ["YES", "NO"]);
    assert.equal(view([start, end], id, 121n).wallet!.decision, "NO");
  }
});

test("a missing level or deposit stays unknown even for a large wallet", () => {
  const start = walletBlock(7, "ChannelOpened", "13", "3", "2");
  const end = walletBlock(8, "Settled", "9", "4", null);
  const partial = view([start, end], id, 999n).wallet!;
  assert.deepEqual(partial.steps.map(s => s.decision), ["YES", "UNKNOWN"]);
  assert.equal(partial.decision, "UNKNOWN");
  assert.match(partial.steps[1]!.reasons.join(" "), /multiplier/);
  start.walletTerms.deposit = { raw: null, reason: "unreviewed constant", source: "meta" };
  end.walletTerms.multiplier.raw = "5";
  const missing = view([start, end], id, 999n).wallet!;
  assert.equal(missing.steps[0]!.requiredStartingWalletRaw, null);
  assert.deepEqual(missing.steps.map(s => s.decision), ["UNKNOWN", "UNKNOWN"]);
  assert.match(missing.steps[0]!.reasons.join(" "), /unreviewed constant/);
  assert.match(missing.steps[1]!.reasons.join(" "), /prior wallet balance/);
});

test("a wallet refuses fees shared by multiple channels, bare channel events or two lifecycle steps", () => {
  for (const other of [event("ComputeChannel", "CalibrationSnapshotted", { channel_id: "other" }),
    event("ComputeChannel", "CapacityReservationRateSet", {}), event("ComputeChannel", "TimedOutRefunded", { channel_id: id, refunded: "100" })]) {
    const b = walletBlock(7, "ChannelOpened", "13", "3", "2");
    b.events.push(other);
    assert.throws(() => view([b], id, 122n), /block 7 extrinsic .*mixed channel or step/);
  }
});

test("ambiguous or incomplete observations cannot give a path verdict", () => {
  const open = walletBlock(7, "ChannelOpened", "13", "3", "2");
  assert.equal(view([open], id, 122n).wallet!.decision, "UNKNOWN");
  for (const events of [open.events.slice(0, 2), open.events.filter(e => e.pallet !== "System"),
    [...open.events, open.events[2]!]]) {
    assert.equal(view([{ ...open, events }], id, 122n).wallet!.steps[0]!.decision, "UNKNOWN");
  }
  const close = walletBlock(8, "TimedOutRefunded", "9", "4", "5");
  assert.equal(view([close], id, 999n).wallet!.decision, "UNKNOWN");
});

test("force-open expiry charges the reserve once and cannot use its own refund to pay its fee", () => {
  const ask = walletBlock(7, "ForceOpenRequested", "13", "3", "2");
  const expire = walletBlock(8, "ForceOpenExpired", "9", "4", "5");
  assert.equal(view([ask, expire], id, 122n).wallet!.decision, "YES");
  assert.equal(view([ask, expire], id, 121n).wallet!.decision, "NO");
});

test("wallet output keeps raw integers and uses only the recorded decimal precision", () => {
  const start = walletBlock(7, "ChannelOpened", "13", "3", "2");
  const show = () => renderWallet(id, view([start], id, 999n).wallet!);
  assert.doesNotMatch(show(), / FLOP/);
  start.walletTerms.decimals = 3;
  start.walletTerms.unitSource = "anchor/tape.jsonl seq 0";
  assert.match(show(), /Fee excluding tip 10 raw \(0\.01 FLOP\)/);
  assert.match(show(), /FLOP units from anchor\/tape.jsonl seq 0/);
  start.walletTerms.decimals = 0;
  assert.match(show(), /Fee excluding tip 10 raw \(10 FLOP\)/);
});
