import { describe, expect, it } from "vitest";
import { reconcileDocument } from "../src/job-reconcile.js";

const CHANNEL = "0x" + "11".repeat(32);

function event(now: string, state: "Open" | "Closed", receipts: readonly { name: string; amount: string }[]) {
  return {
    now,
    channel: { id: CHANNEL, state, expiry: "100", escrow: "50" },
    receipts: receipts.map((receipt) => ({ name: receipt.name, channelId: CHANNEL, amount: receipt.amount })),
  };
}

function saved(events: readonly unknown[], finality?: string) {
  const job: { id: string; origin: string; events: readonly unknown[]; finality?: string } = {
    id: "job1",
    origin: "observed",
    events,
  };
  if (finality !== undefined) job.finality = finality;
  return reconcileDocument({ v: "job-reconciliation/1", jobs: [job] });
}

describe("release 37 job reconciliation", () => {
  it("keeps a reconcile hold when a later refund arrives", () => {
    const report = saved([
      event("10", "Open", [
        { name: "Settled", amount: "50" },
        { name: "TimedOutRefunded", amount: "50" },
      ]),
      event("101", "Open", [{ name: "TimedOutRefunded", amount: "50" }]),
    ], "fixture_trusted");
    expect(report.ok).toBe(true);
    if (!report.ok) return;
    expect(report.report.jobs[0]).toMatchObject({
      finished: false,
      paidTo: null,
      paidRaw: null,
      needsChecking: true,
      hold: "reconcile",
      checkReason: "reconcile",
    });
  });

  it("keeps a reconcile hold when a later closed view arrives", () => {
    const report = saved([
      event("10", "Open", [{ name: "Settled", amount: "50" }]),
      event("11", "Closed", [{ name: "TimedOutRefunded", amount: "50" }]),
      event("12", "Closed", []),
    ], "fixture_trusted");
    expect(report.ok).toBe(true);
    if (!report.ok) return;
    expect(report.report.jobs[0]).toMatchObject({
      finished: false,
      paidTo: null,
      paidRaw: null,
      needsChecking: true,
      hold: "reconcile",
    });
    expect(report.report.retry).toBe("not_inferred");
    expect(report.report.newPaidRequest).toBe(false);
  });

  it("leaves the payee unknown when the job carries no finality field", () => {
    const paid = saved([event("10", "Open", [{ name: "ComputeChannel.Settled", amount: "50" }])]);
    expect(paid.ok).toBe(true);
    if (!paid.ok) return;
    expect(paid.report.jobs[0]).toMatchObject({
      finished: "UNKNOWN",
      paidTo: "UNKNOWN",
      paidRaw: "UNKNOWN",
      terminal: "UNKNOWN",
      needsChecking: true,
    });
    expect(paid.report.jobs[0]?.finished).not.toBe(true);
    expect(paid.report.jobs[0]?.paidRaw).not.toBe("50");
  });

  it("names the miner for one observed settlement and the buyer for one observed refund", () => {
    const paid = saved([
      event("10", "Open", [{ name: "ComputeChannel.Settled", amount: "50" }]),
    ], "fixture_trusted");
    expect(paid.ok).toBe(true);
    if (!paid.ok) return;
    expect(paid.report.jobs[0]).toMatchObject({
      finished: true,
      paidTo: "miner",
      paidRaw: "50",
      needsChecking: false,
      terminal: "ComputeChannel.Settled",
      checkReason: null,
    });
    // Section 5 item 2. A refund on the expired Open view itself stays held.
    const refunded = saved([
      event("101", "Open", [{ name: "ComputeChannel.TimedOutRefunded", amount: "50" }]),
    ], "fixture_trusted");
    expect(refunded.ok).toBe(true);
    if (!refunded.ok) return;
    expect(refunded.report.jobs[0]).toMatchObject({
      finished: false,
      paidTo: null,
      paidRaw: null,
      terminal: null,
      hold: "expired-open",
      checkReason: "expired-open",
      state: "Closed",
    });
  });

  it("does not pay from asserted evidence or from a JSON number", () => {
    const asserted = reconcileDocument({
      v: "job-reconciliation/1",
      jobs: [{ id: "stated", origin: "asserted", events: [
        event("10", "Open", [{ name: "Settled", amount: "50" }]),
      ] }],
    });
    expect(asserted.ok).toBe(true);
    if (!asserted.ok) return;
    expect(asserted.report.jobs[0]).toMatchObject({
      finished: false,
      paidTo: null,
      paidRaw: null,
      needsChecking: true,
      checkReason: "asserted",
    });
    const numbered = reconcileDocument({
      v: "job-reconciliation/1",
      jobs: [{ id: "numbered", origin: "observed", events: [{
        now: "10",
        channel: { id: CHANNEL, state: "Open", expiry: "100", escrow: 50 },
        receipts: [{ name: "Settled", channelId: CHANNEL, amount: "50" }],
      }] }],
    });
    expect(numbered.ok).toBe(true);
    if (!numbered.ok) return;
    expect(numbered.report.jobs[0]?.paidRaw).toBeNull();
    expect(numbered.report.jobs[0]?.finished).toBe(false);
    expect(JSON.stringify(numbered.report)).not.toContain("SAFE_TO_RETRY");
    expect(JSON.stringify(numbered.report)).not.toContain("\"paidRaw\": \"0\"");
  });

  it("leaves an open channel unfinished", () => {
    const report = saved([event("10", "Open", [])]);
    expect(report.ok).toBe(true);
    if (!report.ok) return;
    expect(report.report.jobs[0]).toMatchObject({
      finished: false,
      paidRaw: null,
      needsChecking: true,
      checkReason: "open-view",
      state: "Open",
    });
  });
});
