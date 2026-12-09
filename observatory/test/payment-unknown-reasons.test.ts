// The payment checker's shape: a value without proof prints UNKNOWN with the reason. On the receipt each UNKNOWN is
// followed by a reason in brackets, never by a bare field name. The channel is read from payment-check.test.ts.
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, expect, it } from "vitest";
import { checkPayment, renderPayment } from "../src/payment-check.js";
import { sample } from "./helpers/payment-sample.js";
const source = readFileSync(new URL("./payment-check.test.ts", import.meta.url), "utf8");
const channel = /^const id = "(0x[0-9a-f]{64})";$/m.exec(source)![1]!;
const unseen = "0x" + "0".repeat(64);
const dirs = (["complete", "child", "null-header"] as const).map((k) => sample(k));
const extraDirs: string[] = [];
afterAll(() => {
  for (const d of [...dirs, ...extraDirs]) rmSync(d, { recursive: true, force: true });
});
const line = (text: string, start: string) => text.split("\n").find((l) => l.startsWith(start));

it("an unseen channel's reported miner amount says why it is UNKNOWN", () => {
  for (const format of ["text", "human"] as const) expect(line(renderPayment(checkPayment(dirs[0]!, unseen), format), "Reported miner amount "))
    .toBe("Reported miner amount UNKNOWN (No ComputeChannel.Settled event for this channel was found in this recorded block; the payment may have settled here through an event this check does not read, in another block, or not at all.)");
});

// The next two values are UNKNOWN only in recordings that none of the samples is: no finalized head answer, and a fee
// event without its payer. So the receipt is rendered from a real result with that one value set to null.
it("a missing finalized head says why it is UNKNOWN", () => {
  const p = checkPayment(dirs[0]!, channel);
  expect(p.reportedFinalizedHead).not.toBeNull();
  expect(line(renderPayment({ ...p, reportedFinalizedHead: null }), "Reported finalized head "))
    .toBe("Reported finalized head UNKNOWN (no chain_getFinalizedHead answer in the recording)");
});

it("a transaction fee without its payer says why the payer is UNKNOWN", () => {
  const p = checkPayment(dirs[0]!, channel);
  const fee = p.fees.find((f) => f.kind === "transaction")!;
  for (const payer of [null, undefined]) {
    const fees = p.fees.map((f) => (f === fee ? { ...f, payer } : f));
    expect(line(renderPayment({ ...p, fees }), "Transaction fee payer "))
      .toBe("Transaction fee payer UNKNOWN (event " + fee.event + " has no TransactionPayment.TransactionFeePaid.who)");
  }
});

it("a value that is present prints as before, with its source", () => {
  const p = checkPayment(dirs[0]!, channel), text = renderPayment(p);
  const fee = p.fees.find((f) => f.kind === "transaction")!;
  expect([typeof p.reportedMinerRaw, typeof p.reportedFinalizedHead, typeof fee.payer]).toEqual(["string", "string", "string"]);
  expect(line(text, "Reported miner amount ")).toBe("Reported miner amount " + p.reportedMinerRaw + " (ComputeChannel.Settled.miner_paid)");
  expect(line(text, "Reported finalized head ")).toBe("Reported finalized head " + p.reportedFinalizedHead + " (chain_getFinalizedHead)");
  expect(line(text, "Transaction fee payer ")).toBe("Transaction fee payer " + fee.payer + " (event " + fee.event + ", TransactionPayment.TransactionFeePaid.who)");
});

// The receipt is rendered from values whose type allows undefined as well as null (a recorded answer is unknown typed), and
// main printed UNKNOWN for both. So every value that can print UNKNOWN is rendered as null and as undefined, from a
// receipt where it is present: the two receipts must be the same, its line must turn UNKNOWN, and no line may print
// undefined. "Each value" is every value renderPayment prints through ??, == null, or strict null check, read from its
// own source, so a value added there and not here fails this test.
const UNKNOWN_VALUES = [
  "escrowAccount",
  "reportedMinerRaw",
  "reportedRefundRaw",
  "reportedFinalizedHead",
  "buyer",
  "miner",
  "escrowRaw",
  "minerPaidRaw",
  "refundRaw",
  "measuredCompute",
  "cooperative",
  "grossSettlementRaw",
  "scoring",
  "issuances",
  "expectedMinerRaw",
  "matchesExpected",
  "atOrUnderFinalizedHead",
] as const;

it("names every value renderPayment can print as UNKNOWN", () => {
  const src = readFileSync(new URL("../src/payment-check.ts", import.meta.url), "utf8");
  const body = src.slice(src.indexOf("export function renderPayment"), src.indexOf("\n}\n", src.indexOf("export function renderPayment")));
  const named = new Set([...body.matchAll(/\bp\.([A-Za-z]+)\s*(?:\?\?|==\s*null|===\s*null)/g)].map((m) => m[1]!));
  for (const m of body.matchAll(/detail\("[^"]+",\s*p\.([A-Za-z]+),/g)) named.add(m[1]!);
  for (const m of body.matchAll(/\bf\.([A-Za-z]+)\s*(?:\?\?|==\s*null|===\s*null)/g)) named.add("fees." + m[1]!);
  for (const m of body.matchAll(/\bitem\.([A-Za-z]+)\s*(?:\?\?|==\s*null|===\s*null)/g)) named.add("issuances." + m[1]!);
  for (const m of body.matchAll(/\bclaim\.([A-Za-z]+)\s*(?:\?\?|==\s*null|===\s*null)/g)) named.add("receipt.claims." + m[1]!);
  for (const m of body.matchAll(/\bp\.channelAfter\.(recordPresent)\s*===/g)) named.add("channelAfter." + m[1]!);
  expect([...named].sort()).toEqual([
    ...UNKNOWN_VALUES,
    "channelAfter.recordPresent",
    "fees.payer",
    "fees.payerRole",
    "fees.payerRoleEvidence",
    "issuances.beneficiaryRole",
    "receipt.claims.receiptValue",
  ].sort());
});

it("an undefined value prints the same UNKNOWN line, with its reason, as a null one", () => {
  const bundle = new URL("../fixtures/payment-456258-with-channel", import.meta.url).pathname;
  const finalitySrc = readFileSync(new URL("./payment-finality.test.ts", import.meta.url), "utf8");
  const ch456 = /^const CH456258 = "(0x[0-9a-f]{64})";$/m.exec(finalitySrc)![1]!;
  const anchorDir = readdirSync(join(bundle, "runs")).find((n) => n.startsWith("anchor"))!;
  const genesis = (JSON.parse(readFileSync(join(bundle, "runs", anchorDir, "tape.jsonl"), "utf8").split("\n")[1]!) as { answer: { result: string } }).answer.result;
  const baseGot = checkPayment(bundle, ch456, "2.975");
  const rDir = mkdtempSync(join(tmpdir(), "obs-unk-rcpt-"));
  extraDirs.push(rDir);
  const receiptFile = join(rDir, "receipt.json");
  writeFileSync(
    receiptFile,
    JSON.stringify({
      v: "justweight-receipt/1",
      id: "unk-check",
      ts: "2026-12-02T00:00:00Z",
      mode: "live",
      status: "completed",
      flopSettlement: {
        genesis,
        channelId: ch456,
        settledBlock: null,
        settledBlockHash: null,
        eventIndex: null,
        agent: baseGot.buyer,
        miner: baseGot.miner,
        modelHash: null,
        aggregateGn: baseGot.measuredCompute,
        minerPaid: baseGot.reportedMinerRaw,
        burned: "0",
        escrow: baseGot.escrowRaw,
        settleTx: null,
        cooperative: true,
        complete: false,
        completeWith: "step",
      },
      prev: null,
      hash: null,
    }),
  );
  const got = checkPayment(bundle, ch456, "2.975", receiptFile);
  // A value the sample does not have (such as a refund on a settled channel) is given a stand in, so every value starts present.
  const p = { ...got, ...Object.fromEntries(UNKNOWN_VALUES.map((k) => [k, got[k] ?? "present"])), ancestryDetail: null } as typeof got;
  const count = (t: string) => t.split("UNKNOWN").length - 1;
  for (const k of UNKNOWN_VALUES) {
    expect(p[k] == null, k).toBe(false);
    const asNull = renderPayment({ ...p, [k]: null }), asUndefined = renderPayment({ ...p, [k]: undefined as never });
    expect(asUndefined, k).toBe(asNull);
    expect(asUndefined, k).not.toContain("undefined");
    expect(count(asNull), k).toBeGreaterThan(count(renderPayment(p)));
  }

  const feeIdx = p.fees.findIndex((f) => f.kind === "transaction");
  expect(p.fees[feeIdx]!.payer).not.toBeNull();
  expect(p.fees[feeIdx]!.payerRole).not.toBeNull();
  for (const fk of ["payer", "payerRole", "payerRoleEvidence"] as const) {
    const fees = (val: unknown) => p.fees.map((f, i) => (i === feeIdx ? { ...f, [fk]: val as never } : f));
    const fNull = renderPayment({ ...p, fees: fees(null) }), fUndef = renderPayment({ ...p, fees: fees(undefined) });
    expect(fUndef, fk).toBe(fNull);
    expect(fUndef, fk).not.toContain("undefined");
    if (fk !== "payerRoleEvidence") expect(count(fNull), fk).toBeGreaterThan(count(renderPayment(p)));
  }

  expect(p.issuances!.length).toBeGreaterThan(0);
  expect(p.issuances![0]!.beneficiaryRole).not.toBeNull();
  const issuances = (val: unknown) => p.issuances!.map((item, i) => (i === 0 ? { ...item, beneficiaryRole: val as never } : item));
  const iNull = renderPayment({ ...p, issuances: issuances(null) }), iUndef = renderPayment({ ...p, issuances: issuances(undefined) });
  expect(iUndef).toBe(iNull);
  expect(iUndef).not.toContain("undefined");
  expect(count(iNull)).toBeGreaterThan(count(renderPayment(p)));

  expect(p.channelAfter?.recordPresent).toBe(true);
  const chAfter = (val: unknown) => ({ ...p.channelAfter!, recordPresent: val as never });
  const cNull = renderPayment({ ...p, channelAfter: chAfter(null) }), cUndef = renderPayment({ ...p, channelAfter: chAfter(undefined) });
  expect(cUndef).toBe(cNull);
  expect(cUndef).not.toContain("undefined");
  expect(line(cNull, "Channel after block: ")).toMatch(/^Channel after block: UNKNOWN \(/);

  const trWith = (val: unknown) => ({ ...p.transcriptCommitment!, present: val as never });
  const trNull = renderPayment({ ...p, transcriptCommitment: trWith(null) }), trUndef = renderPayment({ ...p, transcriptCommitment: trWith(undefined) });
  expect(trUndef).toBe(trNull);
  expect(trUndef).not.toContain("undefined");
  expect(line(trNull, "Transcript commitment ")).toMatch(/^Transcript commitment UNKNOWN \(/);

  const claimIdx = p.receipt!.claims.findIndex((c) => c.receiptValue !== null);
  expect(claimIdx).toBeGreaterThan(-1);
  const rcptWithVal = (val: unknown) => ({
    ...p.receipt!,
    claims: p.receipt!.claims.map((c, i) => (i === claimIdx ? { ...c, receiptValue: val as never } : c)),
  });
  const rNull = renderPayment({ ...p, receipt: rcptWithVal(null) }), rUndef = renderPayment({ ...p, receipt: rcptWithVal(undefined) });
  expect(rUndef).toBe(rNull);
  expect(rUndef).not.toContain("undefined");
  expect(count(rNull)).toBeGreaterThan(count(renderPayment(p)));

  const vNull = renderPayment({ ...p, voucher: null as never });
  const vUndef = renderPayment({ ...p, voucher: undefined as never });
  expect(vUndef).toBe(vNull);
  expect(vUndef).not.toContain("undefined");
  expect(line(vNull, "Voucher evidence ")).toMatch(/^Voucher evidence UNKNOWN \(/);

  const vCampNull = renderPayment({ ...p, voucher: { ...p.voucher, hasVoucherStorageReads: true, campaign: { ...p.voucher.campaign, state: null } } });
  const vCampUndef = renderPayment({ ...p, voucher: { ...p.voucher, hasVoucherStorageReads: true, campaign: { ...p.voucher.campaign, state: undefined as never } } });
  expect(vCampUndef).toBe(vCampNull);
  expect(line(vCampNull, "Voucher campaign ")).toMatch(/^Voucher campaign UNKNOWN \(/);

  const vPauseNull = renderPayment({ ...p, voucher: { ...p.voucher, hasVoucherStorageReads: true, pauseState: { ...p.voucher.pauseState, anyPaused: null } } });
  const vPauseUndef = renderPayment({ ...p, voucher: { ...p.voucher, hasVoucherStorageReads: true, pauseState: { ...p.voucher.pauseState, anyPaused: undefined as never } } });
  expect(vPauseUndef).toBe(vPauseNull);
  expect(line(vPauseNull, "Voucher pause ")).toMatch(/^Voucher pause UNKNOWN \(/);

  const vBuyerNull = renderPayment({ ...p, voucher: { ...p.voucher, hasVoucherStorageReads: true, buyerIssuance: null as never } });
  const vBuyerUndef = renderPayment({ ...p, voucher: { ...p.voucher, hasVoucherStorageReads: true, buyerIssuance: undefined as never } });
  expect(vBuyerUndef).toBe(vBuyerNull);
  expect(line(vBuyerNull, "Voucher buyer issuance ")).toMatch(/^Voucher buyer issuance UNKNOWN \(/);

  const vMinerNull = renderPayment({ ...p, voucher: { ...p.voucher, hasVoucherStorageReads: true, minerIssuance: null as never } });
  const vMinerUndef = renderPayment({ ...p, voucher: { ...p.voucher, hasVoucherStorageReads: true, minerIssuance: undefined as never } });
  expect(vMinerUndef).toBe(vMinerNull);
  expect(line(vMinerNull, "Voucher miner issuance ")).toMatch(/^Voucher miner issuance UNKNOWN \(/);

  expect(line(renderPayment({ ...p, atOrUnderFinalizedHead: undefined as never, ancestryDetail: null }), "Ancestry to reported finalized head "))
    .toBe("Ancestry to reported finalized head UNKNOWN (missing recorded ancestry)");
});

it("every UNKNOWN on every sample receipt carries a reason, not a bare field name", () => {
  const bare = /^(event \d+, )?[A-Za-z]+(\.[A-Za-z_]+)+$|^chain_[A-Za-z]+$/;
  let seen = 0;
  for (const dir of dirs) for (const ch of [channel, unseen]) {
    const p = checkPayment(dir, ch);
    const fees = p.fees.map((f) => ({ ...f, payer: null }));
    for (const r of [p, { ...p, reportedFinalizedHead: null, fees }])
      for (const l of renderPayment(r).split("\n").filter((t) => t.includes("UNKNOWN"))) {
        seen++;
        const why = /UNKNOWN \((.+)\)$/.exec(l)?.[1];
        expect(why, l).toBeDefined();
        expect(bare.test(why!), l).toBe(false);
      }
  }
  expect(seen).toBeGreaterThan(0);
});
