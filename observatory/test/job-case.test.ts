import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { projectCases, REPLAY_BUDGET_SECONDS } from "../src/job-case.js";

const cases = JSON.parse(readFileSync(new URL("./job-cases.json", import.meta.url), "utf8")) as {
  v: string;
  cases: {
    id: string;
    title: string;
    kind: string;
    input: Record<string, unknown>;
    expected: Record<string, unknown>;
  }[];
};

function projected() {
  return projectCases(cases);
}

describe("stated job cases", () => {
  it("emits versioned JSON, a redacted card, and a 90 second replay for all 18", () => {
    const started = Date.now();
    const result = projected();
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.bundles).toHaveLength(18);
    const dir = mkdtempSync(join(tmpdir(), "job-cases-"));
    try {
      for (const bundle of result.bundles) {
        const id = bundle.report.caseId;
        writeFileSync(join(dir, id + ".json"), JSON.stringify(bundle.report));
        writeFileSync(join(dir, id + ".md"), bundle.markdown);
        writeFileSync(join(dir, id + ".replay.json"), JSON.stringify(bundle.replay));
        const replayStarted = Date.now();
        const again = projected();
        expect(Date.now() - replayStarted).toBeLessThan(REPLAY_BUDGET_SECONDS * 1000);
        expect(again.ok).toBe(true);
        expect(bundle.report.v).toBe("job-case/1");
        expect(bundle.report.offline).toBe(true);
        expect(bundle.report.retry).toBe("not_inferred");
        expect(bundle.report.newPaidRequest).toBe(false);
        expect(bundle.report.basis).toBe("stated");
        expect(bundle.report.job).toEqual({
          finished: false,
          paidTo: null,
          paidRaw: null,
          needsChecking: true,
          checkReason: "asserted",
        });
        expect(bundle.report.savedEvidence.channel.origin).toBe("asserted");
        expect(bundle.report.savedEvidence.receipts).toEqual([]);
        expect(bundle.replay.v).toBe("job-replay/1");
        expect(bundle.replay.budgetSeconds).toBe(90);
        expect(bundle.replay.networkCalls).toBe(0);
        expect(bundle.replay.offline).toBe(true);
        expect(bundle.replay.newPaidRequest).toBe(false);
        expect(bundle.markdown).toContain("Retry is not inferred.");
        expect(bundle.markdown).toContain("A new paid request is not allowed.");
        expect(bundle.markdown).not.toContain("SAFE_TO_RETRY");
        expect(bundle.markdown).not.toContain("DO_NOT_RETRY");
        expect(bundle.markdown).not.toMatch(/0x[0-9a-fA-F]{8,}/);
        const card = readFileSync(join(dir, id + ".md"), "utf8");
        const saved = JSON.parse(readFileSync(join(dir, id + ".json"), "utf8")) as { subset: unknown };
        const fixture = JSON.parse(readFileSync(join(dir, id + ".replay.json"), "utf8")) as {
          budgetSeconds: number;
          networkCalls: number;
        };
        expect(card).toBe(bundle.markdown);
        expect(saved.subset).toEqual(bundle.report.subset);
        expect(fixture.budgetSeconds).toBe(90);
        expect(fixture.networkCalls).toBe(0);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    expect(Date.now() - started).toBeLessThan(REPLAY_BUDGET_SECONDS * 1000);
  });

  it("matches each stated subset and does not treat a report as a payout", () => {
    const result = projected();
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    for (const item of cases.cases) {
      const bundle = result.bundles.find((row) => row.report.caseId === item.id);
      expect(bundle?.report.subset).toEqual(item.expected);
    }
    const text = JSON.stringify(result.bundles);
    expect(text).not.toContain("SAFE_TO_RETRY");
    expect(text).not.toContain("DO_NOT_RETRY");
  });

  it("does not infer a payment, a retry, or a new charge from a stronger stated flag", () => {
    const copy = structuredClone(cases);
    const first = copy.cases.find((item) => item.id === "GS-01");
    const charge = copy.cases.find((item) => item.id === "GS-13");
    const claim = copy.cases.find((item) => item.id === "GS-11");
    const retry = copy.cases.find((item) => item.id === "GS-16");
    expect(first && charge && claim && retry).toBeTruthy();
    if (!first || !charge || !claim || !retry) return;
    first.input.independently_verified = true;
    first.input.reported_paid_count = 99;
    charge.input.payment_challenge_present = true;
    charge.expected.mpp_challenge = true;
    claim.input.claimed_result = "SETTLED";
    retry.input.retry_same_authorized_customer = true;
    const result = projectCases(copy);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const byId = new Map(result.bundles.map((bundle) => [bundle.report.caseId, bundle.report.subset]));
    expect(byId.get("GS-01")).toMatchObject({
      job_payment: "UNKNOWN",
      infer_single_job: false,
      assume_miner_paid: false,
    });
    expect(byId.get("GS-13")).toMatchObject({ mpp_challenge: true, new_charge_allowed: false });
    expect(byId.get("GS-11")).toMatchObject({ verified_payment: "UNKNOWN", independent_finality: false });
    expect(byId.get("GS-16")).toMatchObject({ new_charge_allowed: false, next_read: "RECONCILE_T1" });
    for (const bundle of result.bundles) expect(bundle.report.newPaidRequest).toBe(false);
  });

  it("maps one case and a new id from the same fields", () => {
    const source = cases.cases.find((item) => item.id === "GS-03");
    expect(source).toBeTruthy();
    if (!source) return;
    const result = projectCases({
      v: cases.v,
      cases: [{ id: "NEW-1", title: source.title, kind: source.kind, input: source.input }],
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.bundles).toHaveLength(1);
    expect(result.bundles[0]?.report.caseId).toBe("NEW-1");
    expect(result.bundles[0]?.report.subset).toEqual(source.expected);
    expect(result.bundles[0]?.report.newPaidRequest).toBe(false);
  });
});
