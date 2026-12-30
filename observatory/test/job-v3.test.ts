// The version 3 document: what refuses a whole file, what stays one job's own trouble, the shape of
// the report, and that versions 1 and 2 keep their own readers.
import { describe, expect, it } from "vitest";
import { reconcileDocument } from "../src/job-reconcile.js";
import { reconcileV2 } from "../src/job-v2.js";
import { reconcileV3 } from "../src/job-v3.js";
import { CHANNEL, REFUND, ZEROS, documentOf, job, seen, settlement, type Json } from "./helpers/job-v3-events.js";

const REFUSED = { ok: false, problem: "schema" };
const rows = (...jobs: readonly unknown[]): readonly Json[] => {
  const result = reconcileV3(documentOf(...jobs));
  if (!result.ok) throw new Error(result.problem);
  return result.report.jobs as unknown as Json[];
};

describe("the report", () => {
  it("has one row of eleven keys for each job, in the file's order", () => {
    const result = reconcileV3(documentOf(job(settlement(), { id: "b" }), job(REFUND, { id: "a" })));
    expect(result).toEqual({
      ok: true,
      report: {
        v: "job-reconciliation/3", offline: true, retry: "not_inferred", newPaidRequest: false,
        jobs: [
          {
            id: "b", finished: true, paidTo: "miner", paidRaw: "40", grossSettledRaw: "50", feesRaw: { validator: "7", audit: "2", burned: "1" },
            terminal: "ComputeChannel.Settled", hold: null, checkReason: null, needsChecking: false, state: "Closed",
          },
          {
            id: "a", finished: true, paidTo: "buyer", paidRaw: "50", grossSettledRaw: null, feesRaw: null,
            terminal: "ComputeChannel.TimedOutRefunded", hold: null, checkReason: null, needsChecking: false, state: "Closed",
          },
        ],
      },
    });
    const keys = ["id", "finished", "paidTo", "paidRaw", "grossSettledRaw", "feesRaw", "terminal", "hold", "checkReason", "needsChecking", "state"];
    for (const events of [[], [null], settlement(), REFUND]) expect(Object.keys(rows(job(events))[0]!)).toEqual(keys);
    expect(rows()).toEqual([]);
  });

  it("believes a gross amount that is typed in as the miner's part", () => {
    expect(rows(job(settlement(["50", "0", "0", "0"])))[0]).toMatchObject({ finished: true, paidRaw: "50" });
  });

  it("holds the one job with a version 1 receipt and reads its neighbours", () => {
    const first = seen(20, "Closed", [{ name: "ComputeChannel.Settled", channelId: CHANNEL, amount: "50" }]);
    expect(rows(job(settlement(), { id: "a" }), job([first], { id: "b" }), job(REFUND, { id: "c" }))).toMatchObject([
      { id: "a", finished: true }, { id: "b", finished: false, hold: "unreadable", state: null }, { id: "c", finished: true },
    ]);
  });

  it("reads any JSON value of finality, or none", () => {
    for (const finality of [null, true, 0, "", "x", [], {}]) expect(rows(job(settlement(), { finality }))).toMatchObject([{ finished: "UNKNOWN" }]);
    const { finality: _none, ...bare } = job(settlement());
    expect(rows(bare)).toMatchObject([{ finished: "UNKNOWN" }]);
  });
});

describe("what refuses the file", () => {
  it("is any top level but v and a list of at most 64 jobs", () => {
    const jobs = Array.from({ length: 65 }, (_, at) => job([], { id: `j${at}` }));
    expect(reconcileV3(documentOf(...jobs.slice(1)))).toMatchObject({ ok: true });
    for (const raw of [
      null, [], "x", 1, {}, { jobs: [] }, { v: "job-reconciliation/3" }, { ...documentOf(), rail: "flop" }, { ...documentOf(), extra: 1 },
      ...["job-reconciliation/1", "job-reconciliation/2", "job-reconciliation/4", "job-reconciliation/3 ", null, 3].map((v) => ({ v, jobs: [] })),
      ...[null, {}, "", { length: 0 }].map((listed) => ({ v: "job-reconciliation/3", jobs: listed })), documentOf(...jobs),
    ]) {
      expect(reconcileV3(raw), JSON.stringify(raw)?.slice(0, 80)).toEqual(REFUSED);
    }
  });

  it("is one job with a missing, further or wrong key, after good ones too", () => {
    const without = (key: string): Json => Object.fromEntries(Object.entries(job([])).filter(([name]) => name !== key));
    const wrong: unknown[] = [
      null, [], "x", {}, without("id"), without("origin"), without("events"), job([], { rail: "flop" }), job([], { provenance: {} }),
      ...["Observed", "", null, true].map((origin) => job([], { origin })), ...[null, {}, "", { length: 0 }, Array(65).fill(null)].map((events) => job(events)),
      ...[null, 1, "", "-a", ".a", "a b", "a\n", "\u00e9", "a/b", "a".repeat(65)].map((id) => job([], { id })),
    ];
    for (const each of wrong) {
      expect(reconcileV3(documentOf(each)), JSON.stringify(each)?.slice(0, 80)).toEqual(REFUSED);
      expect(reconcileV3(documentOf(job([], { id: "good" }), each))).toEqual(REFUSED);
    }
    expect(rows(job(Array(64).fill(null)))).toMatchObject([{ hold: "unreadable" }]);
  });

  it("is an id that comes twice, in any letter case; a good id stays as written", () => {
    for (const [a, b] of [["Ab", "Ab"], ["Ab", "aB"]] as const) {
      expect(reconcileV3(documentOf(job([], { id: a }), job([], { id: "z" }), job([], { id: b })))).toEqual(REFUSED);
    }
    const ids = ["J.:_-Z", "z".repeat(64), "0"];
    expect(rows(...ids.map((id) => job([], { id }))).map(({ id }) => id)).toEqual(ids);
  });
});

it("leaves version 3 unknown to the readers of versions 1 and 2, and a version 3 receipt unreadable there", () => {
  expect(reconcileDocument(documentOf())).toEqual(REFUSED);
  expect(reconcileV2(documentOf())).toEqual(REFUSED);
  expect(reconcileDocument({ v: "job-reconciliation/1", jobs: [job(settlement())] })).toMatchObject({ ok: true, report: { jobs: [{ hold: "unreadable" }] } });
  expect(reconcileV2({ v: "job-reconciliation/2", jobs: [job(settlement(), { rail: "flop" })] })).toMatchObject({ ok: true, report: { jobs: [{ hold: "unreadable" }] } });
});

it("reads a channel id of all zeros as no channel, where versions 1 and 2 still read it as one", () => {
  const events = [seen(10, "Open", [], { id: ZEROS })];
  expect(reconcileV3(documentOf(job(events)))).toMatchObject({ ok: true, report: { jobs: [{ hold: "unreadable", state: null }] } });
  expect(reconcileDocument({ v: "job-reconciliation/1", jobs: [job(events)] })).toMatchObject({ ok: true, report: { jobs: [{ hold: null, checkReason: "open-view" }] } });
  expect(reconcileV2({ v: "job-reconciliation/2", jobs: [job(events, { rail: "flop" })] })).toMatchObject({ ok: true, report: { jobs: [{ hold: null, checkReason: "open-view" }] } });
});
