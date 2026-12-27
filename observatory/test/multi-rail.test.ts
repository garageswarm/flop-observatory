import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { runX402Jobs } from "../scripts/x402-jobs.mjs";
import { chargeJobs, type ChargeDocumentV2 } from "../src/job-charge.js";
import { reconcileDocument } from "../src/job-reconcile.js";
import { JOB_ID } from "../src/job-shape.js";
import { reconcileV2, type JobRowV2 } from "../src/job-v2.js";

// Both built rails, from their input files to their charges, in one process. A flop job comes in as a
// job-reconciliation/2 document. An x402 job comes in as an evidence file or a document, through the
// x402 command. Both reports go to the one charge table. Every address and hash here is made up.

const CHANNEL = "0x" + "11".repeat(32);
const NET = "eip155:8453";
const ASSET = "0x" + "a1".repeat(20);
const PAY = "0x" + "b2".repeat(20);
const PAYER = "0x" + "c3".repeat(20);

const dir = mkdtempSync(join(tmpdir(), "multi-rail-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

let files = 0;
function write(value: unknown): string {
  const path = join(dir, "file" + String(files++) + ".json");
  writeFileSync(path, JSON.stringify(value));
  return path;
}

const hex32 = (n: number): string => "0x" + n.toString(16).padStart(64, "0");

interface Job {
  readonly id: unknown;
  readonly rail: string;
  readonly origin: "observed" | "asserted";
  readonly events: readonly unknown[];
  readonly finality?: "fixture_trusted";
}

type Report = { readonly ok: true; readonly report: { readonly jobs: readonly JobRowV2[] } & Record<string, unknown> };
type Outcome = Report | { readonly ok: false; readonly problem: string };

function report(outcome: Outcome): Report {
  if (!outcome.ok) throw new Error("refused: " + outcome.problem);
  return outcome;
}

const document = (jobs: readonly unknown[]) => ({ v: "job-reconciliation/2", jobs });

// ---------------------------------------------------------------------------------------------
// The flop rail

function view(now: number, state: "Open" | "Closed", receipt?: "Settled" | "TimedOutRefunded") {
  return {
    now: String(now),
    channel: { id: CHANNEL, state, expiry: "100", escrow: "50" },
    receipts: receipt === undefined ? [] : [{ name: receipt, channelId: CHANNEL, amount: "50" }],
  };
}

const SETTLED = [view(20, "Closed", "Settled")];
const REFUNDED = [view(10, "Open"), view(101, "Closed", "TimedOutRefunded")];

function flopJob(id: unknown, events: readonly unknown[] = SETTLED, trusted = true): Job {
  const job: Job = { id, rail: "flop", origin: "observed", events };
  return trusted ? { ...job, finality: "fixture_trusted" } : job;
}

function flop(jobs: readonly Job[]): Outcome {
  return reconcileV2(JSON.parse(JSON.stringify(document(jobs)))) as Outcome;
}

// ---------------------------------------------------------------------------------------------
// The x402 rail

const config = write({ network: NET, asset: ASSET, payTo: PAY });

/** One recorded x402 record. seed picks the nonce and the transaction. */
function record(id: unknown, seed: number, kind: "authorization" | "settle" = "settle", transaction = seed, amount = "1000") {
  const paymentPayload = {
    x402Version: 2,
    accepted: { scheme: "exact", network: NET, asset: ASSET, amount, payTo: PAY, maxTimeoutSeconds: 60, extra: {} },
    payload: { authorization: { from: PAYER, to: PAY, value: amount, validAfter: "0", validBefore: "1760000000", nonce: hex32(seed) } },
  };
  if (kind === "authorization") return { job: id, kind, paymentPayload };
  return { job: id, kind, paymentPayload, settleResponse: { success: true, transaction: hex32(transaction), network: NET } };
}

/** The x402 command over one input file: the report it prints, or the problem it names. */
function x402(input: "--evidence" | "--document", value: unknown): Outcome {
  let stdout = "";
  let stderr = "";
  const status = runX402Jobs(
    ["--config", config, input, write(value)],
    { write: (chunk: string) => { stdout += chunk; } },
    { write: (chunk: string) => { stderr += chunk; } },
  );
  if (status === 0) return { ok: true, report: JSON.parse(stdout) };
  expect(stdout).toBe("");
  return { ok: false, problem: stderr.trim().split("x402-jobs: ").at(-1) ?? "" };
}

const evidence = (records: readonly unknown[]): Outcome => x402("--evidence", { v: "x402-evidence/1", records });
const direct = (jobs: readonly unknown[]): Outcome => x402("--document", document(jobs));
const listed = (id: unknown): Job => ({ id, rail: "x402", origin: "observed", events: [] });

// ---------------------------------------------------------------------------------------------

const rowsOf = (outcome: Outcome) => report(outcome).report.jobs.map((r) => [r.id, r.rail, r.finished, r.checkReason]);
const chargesOf = (charge: ChargeDocumentV2) => charge.charges.map((c) => [c.id, c.charged, c.basis]);
const nothingCharged = (problem: string) => ({ problem, charges: [], total: "0" });

/** A report holding the given rows in the envelope of the first report, as a careless merge would build it. */
function merged(first: Report, rows: readonly unknown[]) {
  return { ok: true, report: { ...first.report, jobs: rows } };
}

// The two rails use the same ids for different cases, so a row read by id alone would show.
const FLOP_JOBS: readonly Job[] = [
  flopJob("j1"),
  flopJob("j2", REFUNDED),
  flopJob("j3", [view(10, "Open")]),
  flopJob("j4", SETTLED, false),
  flopJob("j5", [view(20, "Closed", "Settled"), view(30, "Open")]),
  { id: "j6", rail: "flop", origin: "asserted", events: SETTLED },
  flopJob("j7", []),
];

const X402_RECORDS = [
  record("j1", 1),
  record("j2", 2, "authorization"),
  record("j3", 3, "settle", 3, "0"),
  record("j4", 4, "settle", 4),
  record("j4", 4, "settle", 5),
];

describe("the two rails from input to charge", () => {
  it("charges a final flop settle and nothing else, whatever the x402 jobs of the same ids say", () => {
    const flopReport = report(flop(FLOP_JOBS));
    const x402Report = report(evidence(X402_RECORDS));
    expect(rowsOf(x402Report)).toEqual([
      ["j1", "x402", "UNKNOWN", "finality"],
      ["j2", "x402", false, "settlement_pending"],
      ["j3", "x402", false, "unreadable"],
      ["j4", "x402", false, "reconcile"],
    ]);
    const flopCharge = chargeJobs(flopReport);
    expect(chargesOf(flopCharge)).toEqual([
      ["j1", "50", "settled-final"],
      ["j2", "0", "refunded"],
      ["j3", "0", "not-finished"],
      ["j4", "0", "unknown"],
      ["j5", "0", "not-finished"],
      ["j6", "0", "not-finished"],
      ["j7", "0", "not-finished"],
    ]);
    expect(flopCharge.total).toBe("50");
    const x402Charge = chargeJobs(x402Report);
    expect(chargesOf(x402Charge)).toEqual([
      ["j1", "0", "unknown"],
      ["j2", "0", "not-finished"],
      ["j3", "0", "not-finished"],
      ["j4", "0", "not-finished"],
    ]);
    expect(x402Charge).toMatchObject({ problem: null, total: "0" });
  });

  it("gives each rail the same report whether or not the other rail ran first", () => {
    const flopFirst = [flop(FLOP_JOBS), evidence(X402_RECORDS)];
    const x402First = [evidence(X402_RECORDS), flop(FLOP_JOBS)];
    expect(x402First.at(1)).toEqual(flopFirst.at(0));
    expect(x402First.at(0)).toEqual(flopFirst.at(1));
  });

  it("writes one report shape for both rails", () => {
    const a = report(flop([flopJob("j1")])).report;
    const b = report(evidence([record("j1", 1)])).report;
    expect(Object.keys(b)).toEqual(Object.keys(a));
    expect(b.jobs.map((r) => Object.keys(r))).toEqual(a.jobs.map((r) => Object.keys(r)));
    expect([b.v, b.offline, b.retry, b.newPaidRequest]).toEqual([a.v, a.offline, a.retry, a.newPaidRequest]);
  });

  it("keeps the release 38 verdict for the flop jobs that share ids with x402 jobs", () => {
    evidence(X402_RECORDS);
    const old = reconcileDocument({ v: "job-reconciliation/1", jobs: FLOP_JOBS.map(({ rail: _rail, ...job }) => job) });
    if (!old.ok) throw new Error(old.problem);
    expect(report(flop(FLOP_JOBS)).report.jobs).toEqual(old.report.jobs.map((row) => ({ ...row, rail: "flop" })));
  });
});

describe("one rail per document and per charge", () => {
  const flopReport = report(flop([flopJob("f1")]));
  const x402Report = report(evidence([record("x1", 1)]));
  const rows = [...flopReport.report.jobs, ...x402Report.report.jobs];

  it("refuses a document holding a job of each rail in every reader, in either order", () => {
    for (const jobs of [[flopJob("f1"), listed("x1")], [listed("x1"), flopJob("f1")]]) {
      expect(reconcileV2(document(jobs))).toEqual({ ok: false, problem: "schema" });
      expect(direct(jobs)).toEqual({ ok: false, problem: "schema" });
    }
  });

  it("charges nothing for rows of both rails put into one report", () => {
    expect(chargeJobs(merged(flopReport, rows))).toMatchObject(nothingCharged("rail"));
    expect(chargeJobs(merged(x402Report, [...rows].reverse()))).toMatchObject(nothingCharged("rail"));
  });

  it("charges nothing for a paid flop row relabelled x402, or a pending x402 row relabelled flop", () => {
    const paid = flopReport.report.jobs.map((r) => ({ ...r, rail: "x402" }));
    expect(chargeJobs(merged(flopReport, paid))).toMatchObject(nothingCharged("row-value"));
    const pending = report(evidence([record("x2", 2, "authorization")])).report.jobs.map((r) => ({ ...r, rail: "flop" }));
    expect(chargeJobs(merged(x402Report, pending))).toMatchObject(nothingCharged("row-value"));
  });

  it("charges nothing when a rail refuses its input", () => {
    const refusals = [flop([flopJob("a"), flopJob("A")]), evidence([record("a", 1), record("A", 2)])];
    expect(refusals).toEqual([{ ok: false, problem: "schema" }, { ok: false, problem: "file" }]);
    expect(chargeJobs(refusals.at(0))).toMatchObject(nothingCharged("schema"));
    expect(chargeJobs(refusals.at(1))).toMatchObject(nothingCharged("input"));
  });
});

describe("events of one rail under a job of the other", () => {
  const pendingId = "x402:" + NET + ":" + PAYER + ":" + hex32(1);
  const x402Settle = {
    kind: "settle", pendingId, settledId: "x402:" + NET + ":" + hex32(1), amount: "1000", validAfter: "0",
    deadline: "1760000000", to: PAY, asset: ASSET, resourceSha256: null, settledAmount: "1000",
  };

  it("holds a flop job carrying a settled x402 event, with or without a real flop settle beside it", () => {
    for (const events of [[x402Settle], [x402Settle, ...SETTLED], [...SETTLED, x402Settle]]) {
      const outcome = report(flop([flopJob("j1", events)]));
      expect(outcome.report.jobs).toMatchObject([{ finished: false, paidTo: null, paidRaw: null, hold: "unreadable" }]);
      expect(chargeJobs(outcome)).toMatchObject({ problem: null, total: "0" });
    }
  });

  it("holds an x402 job carrying a settled flop view, with or without a real x402 settle beside it", () => {
    for (const events of [SETTLED, [x402Settle, ...SETTLED], [...SETTLED, x402Settle]]) {
      const outcome = report(direct([{ id: "j1", rail: "x402", origin: "observed", events }]));
      expect(outcome.report.jobs).toMatchObject([{ finished: false, paidTo: null, paidRaw: null, hold: "unreadable" }]);
      expect(chargeJobs(outcome)).toMatchObject({ problem: null, total: "0" });
    }
  });

  it("refuses flop finality on an x402 job", () => {
    const job = { ...listed("j1"), events: [x402Settle], finality: "fixture_trusted" };
    expect(direct([job])).toEqual({ ok: false, problem: "schema" });
    expect(reconcileV2(document([job]))).toEqual({ ok: false, problem: "schema" });
  });

  it("never finishes an x402 job through the rail free reader", () => {
    const outcome = report(reconcileV2(document([{ id: "j1", rail: "x402", origin: "observed", events: SETTLED }])) as Outcome);
    expect(outcome.report.jobs).toMatchObject([{ finished: false, paidRaw: null, checkReason: "unreadable" }]);
    expect(chargeJobs(outcome).total).toBe("0");
  });
});

describe("one job id grammar on both rails", () => {
  const ids: readonly unknown[] = [
    "a", "Z9", "job.1_a:b-c", "a".repeat(63), "a".repeat(64), "a".repeat(65), "", ".a", "-a", ":a", "_a",
    "a b", "a/b", "a<b", "a\n", "é", "a".repeat(63) + "é", "１", "__proto__", "constructor", 1, null,
  ];

  it("has each rail and the charge table accept and refuse the same ids", () => {
    const paid = report(flop([flopJob("j1")]));
    for (const id of ids) {
      const valid = typeof id === "string" && JOB_ID.test(id);
      const label = JSON.stringify(id);
      // Each reader refuses a bad id itself: the evidence reader as a file fault, before any fold.
      const answer = (outcome: Outcome) => (outcome.ok ? "read" : outcome.problem);
      expect(answer(flop([flopJob(id)])), "flop " + label).toBe(valid ? "read" : "schema");
      expect(answer(evidence([record(id, 1)])), "evidence " + label).toBe(valid ? "read" : "file");
      expect(answer(direct([listed(id)])), "document " + label).toBe(valid ? "read" : "schema");
      const row = { ...paid.report.jobs.at(0), id };
      expect(chargeJobs(merged(paid, [row])).problem, "charge " + label).toBe(valid ? null : "job-id");
    }
  });

  it("carries an accepted id unchanged from input to charge on both rails", () => {
    for (const id of ["a".repeat(64), "job.1_a:b-c", "constructor"]) {
      expect(chargesOf(chargeJobs(flop([flopJob(id)])))).toEqual([[id, "50", "settled-final"]]);
      expect(chargesOf(chargeJobs(evidence([record(id, 1)])))).toEqual([[id, "0", "unknown"]]);
    }
  });

  it("refuses two ids that differ only by case on each rail and in the charge table", () => {
    expect(flop([flopJob("Job1"), flopJob("job1")])).toEqual({ ok: false, problem: "schema" });
    expect(evidence([record("Job1", 1), record("job1", 2)])).toEqual({ ok: false, problem: "file" });
    expect(direct([listed("Job1"), listed("job1")])).toEqual({ ok: false, problem: "schema" });
    const paid = report(flop([flopJob("Job1")]));
    const rows = paid.report.jobs.flatMap((r) => [r, { ...r, id: "job1" }]);
    expect(chargeJobs(merged(paid, rows))).toMatchObject(nothingCharged("job-id"));
  });
});
