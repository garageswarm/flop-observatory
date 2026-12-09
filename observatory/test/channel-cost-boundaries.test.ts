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
import { distinctFees, feeInventory, feeKey, projectWallet, renderProjection, replayRule, runtimeReplay, type FeeRow, type FeeProfile } from "../src/channel-cost/fee-projection.js";
import type { CostEvent } from "../src/channel-cost/index.js";
import { view, render, readBlocks } from "../src/channel-cost/index.js";
import { hasExactExtrinsicLength } from "../src/scale/block.js";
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

test("offer acceptance and its opening consume one fee and one escrow", () => {
  const channel = "0xc4272da136f0381041cde93368f905a60902efa312189963546daa656adaac4e";
  const b = walletBlock(1064074, "ChannelOpened", "12135732460000000", "0", "1");
  const escrow = "9936650694294000000";
  const names = ["ChannelFeeProfilePinned", "AssuranceClassPinned", "ChannelOpened", "CalibrationSnapshotted", "OfferAccepted"];
  const events = names.map((name, i) => ({ ...event("ComputeChannel", name, { channel_id: channel,
    ...(name === "ChannelOpened" ? { escrow } : {}) }, 38), index: 293 + i }));
  b.events = [...events, ...b.events.slice(1).map(e => ({ ...e, phase: events[0]!.phase }))];
  const wallet = view([b], channel, 10n ** 20n).wallet!;
  assert.equal(wallet.decision, "UNKNOWN");
  assert.deepEqual(wallet.steps.map(s => [s.phase, s.eventIndex, s.event, s.escrowLockedRaw, s.feeExcludingTipRaw,
    s.requiredStartingWalletRaw]), [[38, 295, "ChannelOpened", escrow, "12135732460000000",
    String(BigInt(escrow) + 12135732460000000n + 7n)]]);
});

test("only one offer in the opening phase can accompany the opening", () => {
  const b = walletBlock(7, "ChannelOpened", "13", "3", "2");
  const offer = event("ComputeChannel", "OfferAccepted", { channel_id: id });
  for (const extra of [[offer, offer], [offer, b.events[0]!], [{ ...offer, fields: {} }],
    [{ ...offer, fields: { channel_id: "other" } }], [offer, settled("1")]]) {
    assert.throws(() => view([{ ...b, events: [...b.events, ...extra] }], id, 999n), /mixed channel or step/);
  }
  const end = walletBlock(8, "Settled", "9", "4", "5");
  assert.throws(() => view([{ ...end, events: [...end.events, offer] }], id, 999n), /mixed channel or step/);
  for (const events of [[offer], [...b.events, { ...offer, phase: { variant: "ApplyExtrinsic", fields: 3 } }]]) {
    const result = view([{ ...b, events }, end], id, 999n).wallet!;
    assert.equal(result.decision, "UNKNOWN");
    assert.equal(result.steps.find(s => s.event === "OfferAccepted")?.decision, "UNKNOWN");
  }
});

test("force request and later acknowledgement retain both citations and one known escrow", () => {
  const channel = "0xcfbc68f5c0c299de730720b879bd16d6c142a15af59913c49b86e0f2492dfbd3";
  const request = walletBlock(1064133, "ForceOpenRequested", "13", "3", "2");
  const ack = walletBlock(1064137, "ChannelOpened", "9", "4", "5");
  const close = walletBlock(1064200, "Settled", "7", "1", "3");
  for (const b of [request, ack, close]) {
    b.run = "block-" + b.height;
    b.events[0]!.fields.channel_id = channel;
  }
  const wallet = view([ack, close, request], channel, 999n).wallet!;
  assert.equal(wallet.decision, "UNKNOWN");
  assert.deepEqual(wallet.steps.slice(0, 2).map(s => [s.event, s.source, s.feeExcludingTipRaw, s.escrowLockedRaw]),
    [["ForceOpenRequested", "block-1064133/tape.jsonl seq 1", "10", "100"],
     ["ChannelOpened", "block-1064137/tape.jsonl seq 1", "5", null]]);
  assert.match(wallet.steps[1]!.reasons.join(" "), /additional escrow.*unproved/);
  request.events[0]!.fields.channel_id = id;
  assert.deepEqual(view([request, ack], channel, 999n).wallet!.steps.map(s => s.event), ["ChannelOpened"]);
});

function projectionFixture() {
  const blocks = [walletBlock(7, "ChannelOpened", "19", "3", "10"), walletBlock(8, "Settled", "24", "6", "15")];
  for (const b of blocks) {
    Object.assign(b, { genesis: "test-genesis", specVersion: 1,
      metadataSource: { run: "metadata", seq: 1, at: b.walletTerms.parent },
      feeBody: { extrinsics: ["0x01", "0x02", "0x000102"], source: "body seq 1" } });
    const outcome = b.events[1]!;
    outcome.fields.dispatch_info = { weight: { ref_time: "5", proof_size: "1" },
      class: { variant: "Normal" }, pays_fee: { variant: "Yes" } };
  }
  // Base 5, length 2 per byte, weight fee 5, precision 10. At 15 the adjusted weight is floor(7.5).
  const rows = feeInventory(blocks);
  const [a, b] = rows as [FeeRow, FeeRow];
  const a2 = { ...a, block: "open-2", multiplier: "15", feeRaw: "18" };
  const b2 = { ...b, block: "close-2", multiplier: "10", feeRaw: "16" };
  const profile: FeeProfile = { genesis: "test-genesis", spec: 1, precision: 10n, source: "synthetic only",
    corpus: [a, b, a2, b2].map(feeKey), observations: [a2, b2], basis: { kind: "recorded post-dispatch rule" },
    components: x => ({ base: 5n, length: 2n * BigInt(x.encodedLength), weight: x.refTime }) };
  const all = [a, b, a2, b2];
  const target = { genesis: profile.genesis, specVersion: 1, hash: "target", parent: "target-parent", height: 20,
    terms: { ...blocks[0]!.walletTerms, parent: "target-parent", multiplier: { raw: "17", source: "target seq 2", reason: null } },
    headerSource: "header", markerSource: "marker", reason: null };
  const steps = view(blocks, id, 999n).wallet!.steps;
  return { blocks, rows, a, b, a2, b2, profile, all, target, steps };
}

test("only the weight charge scales, and every source fee must replay to the raw unit", () => {
  const { rows, a, b, a2, b2, profile, all, target, steps } = projectionFixture();
  const project = (amount: bigint, rules: FeeProfile[], input = rows) => projectWallet(amount, steps, target, input, rules);
  assert.equal(replayRule(all, profile).matched, 4);
  const yes = project(145n, [profile]);
  assert.deepEqual(yes.steps[0]!.split, { baseRaw: "5", lengthRaw: "6", unadjustedWeightRaw: "5", adjustedWeightRaw: "8", feeRaw: "19" });
  assert.equal(yes.steps[1]!.requiredStartingWalletRaw, "145");
  assert.equal(yes.decision, "YES");
  assert.equal(project(144n, [profile]).decision, "NO");
  // The target may be the child of the last source block or the parent of the first.
  const next = { ...target, height: b.height + 1, parent: b.block, terms: { ...target.terms, parent: b.block } };
  assert.equal(projectWallet(145n, steps, next, rows, [profile]).decision, "YES");
  const forkedNext = { ...next, parent: "fork", terms: { ...next.terms, parent: "fork" } };
  assert.throws(() => projectWallet(145n, steps, forkedNext, rows, [profile]), /conflicting source and target anchors/);

  assert.ok(a.parent);
  const previous = { ...target, height: a.height - 1, hash: a.parent };
  assert.equal(projectWallet(145n, steps, previous, rows, [profile]).decision, "YES");
  assert.throws(() => projectWallet(145n, steps, { ...previous, hash: "fork" }, rows, [profile]),
    /conflicting source and target anchors/);

  const changed = { ...a2, feeRaw: "19" };
  const bad = { ...profile, observations: [changed, b2] };
  const replay = replayRule([a,b,changed,b2], bad);
  assert.deepEqual([replay.matched, replay.mismatched, replay.first?.differenceRaw, replay.admitted], [3, 1, "-1", false]);
  assert.equal(project(999n, [bad]).decision, "UNKNOWN");
  assert.equal(project(999n, [{ ...profile, observations: [a2] }]).decision, "UNKNOWN");
  assert.equal(project(999n, [profile], [{ ...a, multiplier: null }, b]).decision, "UNKNOWN");
  assert.equal(project(999n, [profile], [{ ...a, length: 4 }, b]).decision, "UNKNOWN");
  assert.equal(project(999n, [profile], [{ ...a, reason: "refunded call" }, b]).decision, "UNKNOWN");
  assert.equal(projectWallet(999n, steps, { ...target, specVersion: 2 }, rows, [profile]).decision, "UNKNOWN");
  // A second integer rule agrees at levels 10 and 15 but differs at 17.
  const alternative = { ...profile, components: () => ({ base: 6n, length: 6n, weight: 4n }) };
  assert.equal(replayRule(all, alternative).admitted, true);
  assert.equal(project(999n, [profile, alternative]).decision, "UNKNOWN");
  const fitted: FeeProfile = { ...profile, basis: { kind: "bounded candidate family",
    fitBlocks: [a.block, b.block], holdoutBlocks: [a.block] } };
  assert.equal(replayRule(all, fitted).admitted, false);
  assert.equal(project(999n, []).decision, "UNKNOWN");
});

test("an extrinsic prefix must match the remaining byte count", () => {
  assert.equal(hasExactExtrinsicLength(Uint8Array.of(0x04, 1)), true);
  assert.equal(hasExactExtrinsicLength(Uint8Array.of(0x08, 1)), false);
});

test("an empty extrinsic body is refused even with a matching prefix", () => {
  assert.equal(hasExactExtrinsicLength(Uint8Array.of(0)), false);
});

test("fee inventory refuses a payment event outside an extrinsic", () => {
  const { blocks } = projectionFixture();
  blocks[0]!.events[2]!.phase = { variant: "Finalization", fields: null };
  assert.throws(() => feeInventory(blocks), /fee outside an extrinsic/);
});

test("fee inventory marks two payments in one extrinsic as ambiguous", () => {
  const { blocks } = projectionFixture();
  const events = blocks[0]!.events;
  events.push({ ...events[2]!, index: 9 });
  assert.equal(feeInventory(blocks)[0]!.reason, "ambiguous fee");
});

test("fee inventory marks a missing dispatch outcome", () => {
  const { blocks } = projectionFixture();
  blocks[0]!.events.splice(1, 1);
  assert.equal(feeInventory(blocks)[0]!.reason, "ambiguous or missing dispatch outcome");
});

test("fee inventory marks a possible refund to the payer", () => {
  const { blocks } = projectionFixture();
  blocks[0]!.events.push(event("Balances", "Deposit", { who: "buyer", amount: "1" }));
  assert.equal(feeInventory(blocks)[0]!.reason, "known or possible capped or refunded charge outside scope");
});

test("fee inventory leaves the amount unknown when the tip exceeds the fee", () => {
  const { blocks } = projectionFixture();
  blocks[0]!.events[2]!.fields.actual_fee = "2"; // The recorded tip is 3.
  assert.equal(feeInventory(blocks)[0]!.feeRaw, null);
});

test("fee inventory preserves the nonpaying dispatch flag", () => {
  const { blocks } = projectionFixture();
  const fields = blocks[0]!.events[1]!.fields;
  fields.dispatch_info = { ...(fields.dispatch_info as Record<string, unknown>), pays_fee: { variant: "No" } };
  assert.equal(feeInventory(blocks)[0]!.paysFee, false);
});

test("replay refuses conflicting evidence for the same fee", () => {
  const { a, all, profile } = projectionFixture();
  assert.throws(() => replayRule([...all, { ...a, feeRaw: "99" }], profile), /conflicting fee evidence/);
});

test("replay requires metadata from the fee row's exact parent", () => {
  const { a, b, a2, b2, profile } = projectionFixture();
  const changed = { ...a, metadata: { ...a.metadata!, at: "another-parent" } };
  assert.equal(replayRule([changed, b, a2, b2], profile).admitted, false);
});

test("replay excludes a call marked as nonpaying", () => {
  const { a, b, a2, b2, profile } = projectionFixture();
  assert.equal(replayRule([{ ...a, paysFee: false }, b, a2, b2], profile).admitted, false);
});

test("replay returns a refusal for zero precision", () => {
  const { all, profile } = projectionFixture();
  assert.equal(replayRule(all, { ...profile, precision: 0n }).admitted, false);
});

test("replay requires every named corpus row in the inventory", () => {
  const { all, profile } = projectionFixture();
  const result = replayRule(all, { ...profile, corpus: [...profile.corpus, "missing-fee"] });
  assert.equal(result.admitted, false);
  assert.equal(result.missing, 1);
});

test("replay requires two observed multiplier levels for each step kind", () => {
  const { a, b, profile } = projectionFixture();
  const rows = [a, b];
  const result = replayRule(rows, { ...profile, corpus: rows.map(feeKey), observations: [] });
  assert.equal(result.admitted, false);
});

test("replay refuses an empty corpus even when inventory rows match", () => {
  const { all, profile } = projectionFixture();
  const result = replayRule(all, { ...profile, corpus: [] });
  assert.ok(result.matched > 0);
  assert.equal(result.admitted, false);
});

function boundedFit(fitBlocks: string[], holdoutBlocks: string[]) {
  const { a, all, profile } = projectionFixture();
  function row(block: string, length: number, weight: number, level: number): FeeRow {
    return { ...a, block, length, refTime: String(weight), multiplier: String(level),
      feeRaw: String(5n + 2n * BigInt(length) + BigInt(weight) * BigInt(level) / profile.precision) };
  }
  const rows = [...all, row("first", 3, 5, 10), row("second", 4, 7, 15), row("holdout", 3, 5, 15),
    row("same-length", 3, 7, 10), row("same-weight", 4, 5, 10)];
  const rule = { ...profile, corpus: rows.map(feeKey), observations: [] };
  function admitted(fit: string[], held: string[]) {
    return replayRule(rows, { ...rule, basis: { kind: "bounded candidate family", fitBlocks: fit, holdoutBlocks: held } }).admitted;
  }
  assert.equal(admitted(["first", "second"], ["holdout"]), true);
  return admitted(fitBlocks, holdoutBlocks);
}

test("bounded replay keeps holdout blocks separate from fit blocks", () => {
  assert.equal(boundedFit(["first", "second"], ["first"]), false);
});

test("bounded replay requires at least one holdout block", () => {
  assert.equal(boundedFit(["first", "second"], []), false);
});

test("bounded replay requires different encoded lengths in the fit data", () => {
  assert.equal(boundedFit(["first", "same-length"], ["holdout"]), false);
});

test("bounded replay requires different weights in the fit data", () => {
  assert.equal(boundedFit(["first", "same-weight"], ["holdout"]), false);
});

test("bounded replay requires every fit block in the inventory", () => {
  assert.equal(boundedFit(["first", "second", "absent"], ["holdout"]), false);
});

test("projection refuses a target on another fork at the source height", () => {
  const { a, b, rows, profile, steps, target } = projectionFixture();
  const fork = { ...target, height: b.height, hash: "fork", parent: a.block, terms: { ...target.terms, parent: a.block } };
  assert.throws(() => projectWallet(145n, steps, fork, rows, [profile]), /conflicting source and target anchors/);
});

test("projection refuses different multipliers at the same exact parent", () => {
  const { a, rows, profile, steps, target } = projectionFixture();
  assert.ok(a.parent);
  const parent = a.parent;
  const changed = { ...target, parent, terms: { ...target.terms, parent } };
  assert.throws(() => projectWallet(145n, steps, changed, rows, [profile]), /conflicting exact-parent multipliers/);
});

test("projection names a disagreement between the fee inventory and the step", () => {
  const { a, b, profile, steps, target } = projectionFixture();
  const result = projectWallet(999n, steps, target, [{ ...a, feeRaw: "15" }, b], [profile]);
  assert.ok(result.steps[0]!.reasons.includes("fee inventory disagrees with observed step"));
});

test("projection names the missing target existential deposit", () => {
  const { rows, profile, steps, target } = projectionFixture();
  const changed = { ...target, terms: { ...target.terms, deposit: { raw: null, source: null, reason: "absent" } } };
  const result = projectWallet(999n, steps, changed, rows, [profile]);
  assert.ok(result.steps[0]!.reasons.includes("missing target existential deposit"));
});

test("dispatch weights must be own canonical unsigned 128-bit values", () => {
  const { blocks } = projectionFixture();
  const outcome = blocks[0]!.events[1]!;
  const info = outcome.fields.dispatch_info as { weight: Record<string, unknown> };
  const max = (1n << 128n) - 1n;
  for (const [raw, expected] of [[String(max), String(max)], ["0", "0"], ["01", null], [String(max + 1n), null]] as const) {
    info.weight = { ref_time: raw, proof_size: "1" };
    assert.equal(feeInventory(blocks)[0]!.refTime, expected);
  }
  info.weight = Object.create({ ref_time: "5", proof_size: "1" });
  assert.equal(feeInventory(blocks)[0]!.refTime, null);
});

test("a recorded body bounds the extrinsic index of the fee", () => {
  const { blocks } = projectionFixture();
  assert.equal(feeInventory(blocks)[0]!.phase, 2);
  Object.assign(blocks[0]!, { feeBody: { extrinsics: ["0x01", "0x02"], source: "body" } });
  assert.throws(() => feeInventory(blocks), /block 7: invalid ApplyExtrinsic index 2/);
});

test("two dispatch outcomes leave the fee outcome ambiguous", () => {
  const { blocks } = projectionFixture();
  const events = blocks[0]!.events;
  events.push({ ...events[1]!, index: 17, event: "ExtrinsicFailed" });
  const row = feeInventory(blocks)[0]!;
  assert.equal(row.outcomeEvent, null);
  assert.equal(row.reason, "ambiguous or missing dispatch outcome");
});

test("malformed fees and tips withhold the net amount", () => {
  const { blocks } = projectionFixture();
  const fields = blocks[0]!.events[2]!.fields;
  for (const raw of ["03", String(1n << 128n)]) {
    Object.assign(fields, { actual_fee: raw, tip: "0" });
    assert.equal(feeInventory(blocks)[0]!.feeRaw, null);
    Object.assign(fields, { actual_fee: "19", tip: raw });
    const row = feeInventory(blocks)[0]!;
    assert.deepEqual([row.tipRaw, row.feeRaw], [null, null]);
  }
});

test("session evidence registration excludes an otherwise ordinary fee", () => {
  const { blocks } = projectionFixture();
  assert.equal(feeInventory(blocks)[0]!.reason, null);
  blocks[0]!.events.push(event("ComputeChannel", "SessionEvidenceRegistered", {}));
  assert.equal(feeInventory(blocks)[0]!.reason, "known or possible capped or refunded charge outside scope");
});

test("a fee row cites its dispatch outcome body and multiplier independently", () => {
  const { blocks } = projectionFixture();
  blocks[0]!.events[1]!.index = 23;
  const row = feeInventory(blocks)[0]!;
  assert.deepEqual([row.outcomeEvent, row.bodySource, row.levelSource], [23, "body seq 1", "mult seq 3"]);
});

test("identical fee facts keep the first of two independent citations", () => {
  const { a } = projectionFixture();
  const recited = { ...a, source: "other events", bodySource: "other body", levelSource: "other level",
    metadata: { ...a.metadata!, run: "other metadata", seq: 9 } };
  assert.deepEqual(distinctFees([a, recited]), [a]);
  assert.deepEqual(distinctFees([recited, a]), [recited]);
});

test("runtime replay returns no audits without an admitted runtime profile", () => {
  const { a } = projectionFixture();
  assert.deepEqual(runtimeReplay([a], a.genesis, a.spec), []);
  assert.deepEqual(runtimeReplay([], null, null), []);
});

test("incomplete dispatch inputs and invalid multiplier precision cannot price a row", () => {
  const { a, profile } = projectionFixture();
  function check(row: FeeRow, rule: FeeProfile) {
    const result = replayRule([row], { ...rule, corpus: [feeKey(row)] });
    assert.deepEqual([result.missing, result.mismatched, result.matched], [1, 0, 0]);
  }
  check(a, { ...profile, precision: 1n << 128n });
  check({ ...a, multiplier: "010" }, profile);
  for (const change of [{ proofSize: null }, { extrinsicSha256: null }, { dispatchClass: null }])
    check({ ...a, ...change }, profile);
});

test("component bounds and the total fee bound are checked before replay comparison", () => {
  const { a, profile } = projectionFixture();
  const max = (1n << 128n) - 1n;
  for (const parts of [{ base: -1n, length: 2n, weight: 3n }, { base: 0n, length: 0n, weight: max + 1n },
    { base: max, length: 1n, weight: 0n }]) {
    const result = replayRule([a], { ...profile, corpus: [feeKey(a)], components: () => parts });
    assert.deepEqual([result.missing, result.mismatched], [1, 0]);
  }
});

test("every holdout block must occur in the observed inventory", () => {
  assert.equal(boundedFit(["first", "second"], ["holdout", "unrecorded"]), false);
});

test("a wallet step must match the fee event genesis and exact parent", () => {
  const { a, target, steps } = projectionFixture();
  const first = steps[0]!;
  for (const [row, reason] of [
    [{ ...a, event: a.event + 1 }, "missing or different source runtime"],
    [{ ...a, genesis: "other" }, "missing or different source runtime"],
    [{ ...a, parent: "other" }, "fee inventory disagrees with observed step"],
  ] as const) {
    assert.ok(projectWallet(145n, [first], target, [row]).steps[0]!.reasons.includes(reason));
  }
});

test("a rule admitted at the source can still leave the target price unproved", () => {
  const { target, rows, profile, steps } = projectionFixture();
  const high = { ...target, terms: { ...target.terms, multiplier: { ...target.terms.multiplier, raw: String((1n << 128n) - 1n) } } };
  const rule = { ...profile, precision: 1n, components: () => ({ base: 12n, length: 0n, weight: 1n }) };
  // Source fees 22 and 27 match the two observed levels; the target overflows u128.
  const observed = [...rows, ...profile.observations].map(r => ({ ...r, feeRaw: String(12n + BigInt(r.multiplier!)) }));
  const projected = projectWallet(145n, [{ ...steps[0]!, feeExcludingTipRaw: observed[0]!.feeRaw }], high, observed,
    [{ ...rule, observations: [] }]);
  assert.equal(projected.audits[0]!.admitted, true);
  assert.equal(projected.steps[0]!.split, null);
  assert.ok(projected.steps[0]!.reasons.includes("target fee components unproved"));
});

test("projection preserves observed row count replay audit and each original step's terms", () => {
  const { profile, rows, target, steps, all } = projectionFixture();
  const p = projectWallet(145n, steps, target, rows, [profile]);
  assert.equal(p.observedFeeRows, rows.length);
  assert.deepEqual(p.audits, [{ source: profile.source, ...replayRule(all, profile) }]);
  assert.deepEqual(p.steps.map(s => s.sourceTerms), steps.map(s => s.terms));
  assert.notDeepEqual(p.steps[0]!.sourceTerms, target.terms);
});

test("target text identifies the anchor the fee components and the wallet decision", () => {
  const { profile, rows, target, steps } = projectionFixture();
  const text = renderProjection(projectWallet(145n, steps, target, rows, [profile]));
  assert.ok(text.startsWith("At recorded target block 20 target, parent target-parent\nTarget multiplier raw 17 at target seq 2\n"));
  assert.ok(text.includes("Source block 7 #2 "));
  assert.ok(text.includes("Base 5, length 6, adjusted weight 8, fee excluding tip 19 raw."));
  assert.ok(text.endsWith("Wallet at target level: YES"));
  const unknown = renderProjection(projectWallet(145n, steps, target, rows, []));
  assert.ok(unknown.includes("Base UNKNOWN, length UNKNOWN, adjusted weight UNKNOWN, fee excluding tip UNKNOWN raw."));
  assert.ok(unknown.endsWith("Wallet at target level: UNKNOWN"));
});

test("allows fee profile and assurance class pins alongside a lifecycle step without an offer", () => {
  for (const [stepName, pinName] of [
    ["ForceOpenRequested", "ChannelFeeProfilePinned"],
    ["Settled", "AssuranceClassPinned"],
  ] as const) {
    const b = walletBlock(7, stepName, "13", "3", "2");
    b.events.push({ ...event("ComputeChannel", pinName, { channel_id: id }), index: 9 });
    const wallet = view([b], id, 999n).wallet!;
    assert.deepEqual(wallet.steps.map(s => s.event), [stepName]);
  }
});

test("marks non-lifecycle channel steps unknown and rejects tips above actual fees", () => {
  const nonStep = walletBlock(7, "CalibrationSnapshotted", "13", "3", "2");
  const nonStepReport = view([nonStep], id, 999n).wallet!;
  assert.ok(nonStepReport.steps[0]!.reasons.includes("channel event outside the wallet steps"));
  assert.equal(nonStepReport.steps[0]!.decision, "UNKNOWN");

  const highTip = walletBlock(7, "ChannelOpened", "10", "11", "2");
  const tipReport = view([highTip], id, 999n).wallet!;
  assert.equal(tipReport.steps[0]!.feeExcludingTipRaw, null);
  assert.ok(tipReport.steps[0]!.reasons.includes("missing or ambiguous fee excluding tip"));
  assert.equal(tipReport.steps[0]!.decision, "UNKNOWN");
});

test("reads top-up additions from added and flags missing escrow or refund amounts", () => {
  const topUp = walletBlock(8, "EscrowToppedUp", "10", "0", "2");
  topUp.events[0]!.fields = { channel_id: id, added: "40", escrow: "999" };
  assert.equal(view([topUp], id, 999n).wallet!.steps[0]!.escrowLockedRaw, "40");

  const missingEscrow = walletBlock(7, "ChannelOpened", "10", "0", "2");
  missingEscrow.events[0]!.fields = { channel_id: id, agent: "buyer", miner: "miner" };
  const openStep = view([missingEscrow], id, 999n).wallet!.steps[0]!;
  assert.equal(openStep.escrowLockedRaw, null);
  assert.ok(openStep.reasons.includes("missing escrow amount"));

  const missingAdded = walletBlock(8, "EscrowToppedUp", "10", "0", "2");
  missingAdded.events[0]!.fields = { channel_id: id, escrow: "999" };
  const badTopUp = view([missingAdded], id, 999n).wallet!.steps[0]!;
  assert.equal(badTopUp.escrowLockedRaw, null);
  assert.ok(badTopUp.reasons.includes("missing escrow amount"));

  const missingRefund = walletBlock(9, "TimedOutRefunded", "10", "0", "2");
  missingRefund.events[0]!.fields = { channel_id: id };
  const badRefund = view([missingRefund], id, 999n).wallet!.steps[0]!;
  assert.equal(badRefund.refundReportedRaw, null);
  assert.ok(badRefund.reasons.includes("missing refund amount"));
});

test("preserves the upper-bound flag and exact event citations on each wallet step", () => {
  const b = walletBlock(7, "ChannelOpened", "13", "3", "2");
  b.hash = "0xblock7";
  b.run = "run-7";
  b.seq = 4;
  b.events[0]!.index = 11;
  b.events[1]!.index = 33;
  b.events[2]!.index = 22;
  const step = view([b], id, 999n).wallet!.steps[0]!;
  assert.deepEqual(
    [step.upperBound, step.hash, step.eventIndex, step.source, step.feeEvent, step.weightEvent],
    [true, "0xblock7", 11, "run-7/tape.jsonl seq 4", 22, 33],
  );
});

test("keeps force-open acknowledgement escrow unproved and accepts top-ups while open", () => {
  const req = walletBlock(7, "ForceOpenRequested", "10", "0", "2");
  const ack = walletBlock(8, "ChannelOpened", "10", "0", "2");
  const end = walletBlock(9, "Settled", "10", "0", "2");
  const forceWallet = view([req, ack, end], id, 999n).wallet!;
  assert.equal(forceWallet.steps[1]!.escrowLockedRaw, null);
  assert.ok(forceWallet.steps[1]!.reasons.includes("additional escrow at force-open acknowledgement is unproved"));
  assert.ok(!forceWallet.steps[1]!.reasons.includes("missing or conflicting lifecycle evidence"));
  assert.ok(!forceWallet.steps[2]!.reasons.includes("missing or conflicting lifecycle evidence"));

  const open = walletBlock(7, "ChannelOpened", "10", "0", "2");
  const topUp = walletBlock(8, "EscrowToppedUp", "5", "0", "2");
  topUp.events[0]!.fields = { channel_id: id, added: "40" };
  const close = walletBlock(9, "Settled", "5", "0", "2");
  assert.equal(view([open, topUp, close], id, 167n).wallet!.decision, "YES");
  assert.equal(view([open, topUp, close], id, 166n).wallet!.decision, "NO");
  assert.deepEqual(view([open, topUp, close], id, 167n).wallet!.steps[1]!.reasons, []);
});

test("renders recorded escrow amounts and reported refunds on wallet steps", () => {
  const open = walletBlock(7, "ChannelOpened", "10", "0", "2");
  const refund = walletBlock(8, "TimedOutRefunded", "10", "0", "2");
  const rendered = renderWallet(id, view([open, refund], id, 999n).wallet!);
  assert.match(rendered, /\n  Escrow amount 100 raw\n/);
  assert.match(rendered, /\n  Reported refund 100 raw\n/);
});
