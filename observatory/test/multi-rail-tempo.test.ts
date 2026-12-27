import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { runTempoJobs } from "../scripts/tempo-jobs.mjs";
import { runX402Jobs } from "../scripts/x402-jobs.mjs";
import { chargeJobs, type ChargeDocumentV2 } from "../src/job-charge.js";
import { JOB_ID } from "../src/job-shape.js";
import { reconcileV2, type JobRowV2 } from "../src/job-v2.js";

// The tempo rail beside the flop and x402 rails, from their input files to their charges, in one
// process. A flop job comes in as a job-reconciliation/2 document. x402 and tempo jobs come in as
// evidence files or documents, through their commands. Every report goes to the one charge table.
// Every address and hash here is made up.

const CHANNEL = "0x" + "11".repeat(32);
const NET = "eip155:8453";
const ASSET = "0x" + "a1".repeat(20);
const PAY = "0x" + "b2".repeat(20);
const PAYER = "0x" + "c3".repeat(20);

const dir = mkdtempSync(join(tmpdir(), "multi-rail-tempo-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

let files = 0;
function write(value: unknown): string {
  const path = join(dir, "file" + String(files++) + ".json");
  writeFileSync(path, JSON.stringify(value));
  return path;
}

const hex32 = (n: number): string => "0x" + n.toString(16).padStart(64, "0");

type Rail = "flop" | "x402" | "tempo";

interface Job {
  readonly id: unknown;
  readonly rail: Rail;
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

const answer = (outcome: Outcome) => (outcome.ok ? "read" : outcome.problem);
const document = (jobs: readonly unknown[]) => ({ v: "job-reconciliation/2", jobs });
const listed = (id: unknown, rail: Rail, events: readonly unknown[] = []): Job => ({ id, rail, origin: "observed", events });

// ---------------------------------------------------------------------------------------------
// The flop rail

function view(now: number, state: "Open" | "Closed", receipt?: "Settled") {
  return {
    now: String(now),
    channel: { id: CHANNEL, state, expiry: "100", escrow: "50" },
    receipts: receipt === undefined ? [] : [{ name: receipt, channelId: CHANNEL, amount: "50" }],
  };
}

const SETTLED = [view(20, "Closed", "Settled")];

function flopJob(id: unknown, events: readonly unknown[] = SETTLED): Job {
  return { ...listed(id, "flop", events), finality: "fixture_trusted" };
}

const flop = (jobs: readonly Job[]): Outcome => reconcileV2(JSON.parse(JSON.stringify(document(jobs)))) as Outcome;

// ---------------------------------------------------------------------------------------------
// The x402 and tempo rails, through their commands

type Command = typeof runX402Jobs;

/** One rail's command over one input file: the report it prints, or the problem it names. */
function command(run: Command, name: string, config: string, input: "--evidence" | "--document", value: unknown): Outcome {
  let stdout = "";
  let stderr = "";
  const status = run(
    ["--config", config, input, write(value)],
    { write: (chunk: string) => { stdout += chunk; } },
    { write: (chunk: string) => { stderr += chunk; } },
  );
  if (status === 0) return { ok: true, report: JSON.parse(stdout) };
  expect(stdout).toBe("");
  return { ok: false, problem: stderr.trim().split(name + ": ").at(-1) ?? "" };
}

const x402Config = write({ network: NET, asset: ASSET, payTo: PAY });
const tempoConfig = write({ chainId: "1" });

const x402Input = (input: "--evidence" | "--document", value: unknown) => command(runX402Jobs, "x402-jobs", x402Config, input, value);
const tempoInput = (input: "--evidence" | "--document", value: unknown) => command(runTempoJobs, "tempo-jobs", tempoConfig, input, value);
const x402 = (records: readonly unknown[]) => x402Input("--evidence", { v: "x402-evidence/1", records });
const tempo = (records: readonly unknown[]) => tempoInput("--evidence", { v: "tempo-evidence/1", records });

/** One recorded x402 record. seed picks the nonce and the transaction. */
function x402Record(id: unknown, seed: number, kind: "authorization" | "settle" = "settle", transaction = seed, amount = "1000") {
  const paymentPayload = {
    x402Version: 2,
    accepted: { scheme: "exact", network: NET, asset: ASSET, amount, payTo: PAY, maxTimeoutSeconds: 60, extra: {} },
    payload: { authorization: { from: PAYER, to: PAY, value: amount, validAfter: "0", validBefore: "1760000000", nonce: hex32(seed) } },
  };
  if (kind === "authorization") return { job: id, kind, paymentPayload };
  return { job: id, kind, paymentPayload, settleResponse: { success: true, transaction: hex32(transaction), network: NET } };
}

/** One recorded tempo receipt: a charge by a transaction, or a proof, which pays nothing. */
function tempoRecord(id: unknown, seed: number, credentialType: "transaction" | "proof" = "transaction") {
  const receipt = {
    method: "tempo", reference: credentialType === "proof" ? "challenge-" + String(seed) : hex32(seed),
    status: "success", timestamp: "2026-01-01T00:00:00Z",
  };
  return { job: id, intent: "charge", credentialType, receipt: Buffer.from(JSON.stringify(receipt)).toString("base64url") };
}

// ---------------------------------------------------------------------------------------------

const rowsOf = (outcome: Outcome) => report(outcome).report.jobs.map((r) => [r.id, r.rail, r.finished, r.checkReason]);
const chargesOf = (charge: ChargeDocumentV2) => charge.charges.map((c) => [c.id, c.charged, c.basis]);
const nothingCharged = (problem: string) => ({ problem, charges: [], total: "0" });

/** A report holding the given rows in the envelope of the first report, as a careless merge would build it. */
function merged(first: Report, rows: readonly unknown[]) {
  return { ok: true, report: { ...first.report, jobs: rows } };
}

/** A tempo record for job j3 whose receipt the reader cannot decode. */
const UNREAD = { job: "j3", intent: "charge", credentialType: "transaction", receipt: "not a receipt" };

// The three rails use the same ids for different cases, so a row read by id alone would show.
const RUNS: Record<Rail, () => Outcome> = {
  flop: () => flop([flopJob("j1"), flopJob("j2", [view(10, "Open")]), flopJob("j3", []), flopJob("j4")]),
  x402: () => x402([
    x402Record("j1", 1), x402Record("j2", 2, "authorization"), x402Record("j3", 3, "settle", 3, "0"),
    x402Record("j4", 4, "settle", 4), x402Record("j4", 4, "settle", 5),
  ]),
  tempo: () => tempo([tempoRecord("j1", 1), tempoRecord("j2", 2, "proof"), UNREAD, tempoRecord("j4", 4), tempoRecord("j4", 5)]),
};
const ORDERS: readonly (readonly Rail[])[] = [
  ["flop", "x402", "tempo"], ["flop", "tempo", "x402"], ["x402", "flop", "tempo"],
  ["x402", "tempo", "flop"], ["tempo", "flop", "x402"], ["tempo", "x402", "flop"],
];

describe("the three rails from input to charge", () => {
  it("charges a final flop settle and nothing else, whatever the other rails say for the same ids", () => {
    const tempoReport = report(RUNS.tempo());
    expect(rowsOf(tempoReport)).toEqual([
      ["j1", "tempo", "UNKNOWN", "finality"],
      ["j2", "tempo", false, "proof-no-payment"],
      ["j3", "tempo", false, "unreadable"],
      ["j4", "tempo", false, "reconcile"],
    ]);
    const tempoCharge = chargeJobs(tempoReport);
    expect(chargesOf(tempoCharge)).toEqual([["j1", "0", "unknown"], ["j2", "0", "not-finished"], ["j3", "0", "not-finished"], ["j4", "0", "not-finished"]]);
    expect(tempoCharge).toMatchObject({ problem: null, total: "0" });
    expect(chargeJobs(RUNS.x402())).toMatchObject({ problem: null, total: "0" });
    const flopCharge = chargeJobs(RUNS.flop());
    expect(chargesOf(flopCharge)).toEqual([["j1", "50", "settled-final"], ["j2", "0", "not-finished"], ["j3", "0", "not-finished"], ["j4", "50", "settled-final"]]);
    expect(flopCharge.total).toBe("100");
  });

  it("gives each rail the same report in whatever order the rails run", () => {
    const alone = { flop: RUNS.flop(), x402: RUNS.x402(), tempo: RUNS.tempo() };
    for (const order of ORDERS) {
      for (const rail of order) expect(RUNS[rail](), order.join(" then ")).toEqual(alone[rail]);
    }
  });

  it("writes one report shape for all three rails", () => {
    const [a, b, c] = (["flop", "x402", "tempo"] as const).map((rail) => report(RUNS[rail]()).report);
    for (const other of [b!, c!]) {
      expect(Object.keys(other)).toEqual(Object.keys(a!));
      expect([other.v, other.offline, other.retry, other.newPaidRequest]).toEqual([a!.v, a!.offline, a!.retry, a!.newPaidRequest]);
      for (const row of other.jobs) expect(Object.keys(row)).toEqual(Object.keys(a!.jobs[0]!));
    }
  });
});

describe("the tempo rail stays apart from the other rails", () => {
  const paid = report(flop([flopJob("f1")]));
  const pending = report(x402([x402Record("x1", 1, "authorization")]));
  const proved = report(tempo([tempoRecord("t1", 1, "proof")]));

  it("refuses a document holding a tempo job and a job of another rail in every reader, in either order", () => {
    for (const other of [flopJob("other"), listed("other", "x402")]) {
      for (const jobs of [[listed("t1", "tempo"), other], [other, listed("t1", "tempo")]]) {
        expect(answer(reconcileV2(document(jobs)) as Outcome)).toBe("schema");
        expect(answer(x402Input("--document", document(jobs)))).toBe("schema");
        expect(answer(tempoInput("--document", document(jobs)))).toBe("schema");
      }
    }
  });

  it("charges nothing for tempo rows put into one report with rows of another rail", () => {
    for (const other of [paid, pending]) {
      const rows = [...other.report.jobs, ...proved.report.jobs];
      expect(chargeJobs(merged(other, rows))).toMatchObject(nothingCharged("rail"));
      expect(chargeJobs(merged(proved, [...rows].reverse()))).toMatchObject(nothingCharged("rail"));
    }
  });

  it("charges nothing for a row relabelled to a rail that cannot produce it", () => {
    const relabelled = (from: Report, rail: Rail) => merged(from, from.report.jobs.map((r) => ({ ...r, rail })));
    for (const [from, rail] of [[paid, "tempo"], [pending, "tempo"], [proved, "flop"], [proved, "x402"]] as const) {
      expect(chargeJobs(relabelled(from, rail)), rail).toMatchObject(nothingCharged("row-value"));
    }
  });

  it("holds a job carrying events of another rail, with or without its own events beside them", () => {
    const charge = { kind: "charge", id: "tempo:1:charge:" + hex32(1), credentialType: "transaction" };
    const session = { kind: "session", id: "tempo:1:session:" + hex32(2), acceptedCumulative: "10", spent: "5", txHash: null };
    const x402Settle = {
      kind: "settle", pendingId: "x402:" + NET + ":" + PAYER + ":" + hex32(3), settledId: "x402:" + NET + ":" + hex32(3), amount: "1000",
      validAfter: "0", deadline: "1760000000", to: PAY, asset: ASSET, resourceSha256: null, settledAmount: "1000",
    };
    const foreign: [Rail, unknown[], unknown[], (job: Job) => Outcome][] = [
      ["flop", [charge, session, { kind: "proof" }], SETTLED, (job) => flop([{ ...job, finality: "fixture_trusted" }])],
      ["x402", [charge, session, { kind: "proof" }], [x402Settle], (job) => x402Input("--document", document([job]))],
      ["tempo", [...SETTLED, x402Settle], [charge], (job) => tempoInput("--document", document([job]))],
    ];
    for (const [rail, others, own, read] of foreign) {
      for (const other of others) {
        for (const events of [[other], [other, ...own], [...own, other]]) {
          const outcome = report(read(listed("j1", rail, events)));
          const label = rail + " " + JSON.stringify(events);
          expect(outcome.report.jobs, label).toMatchObject([{ finished: false, paidTo: null, paidRaw: null, hold: "unreadable" }]);
          expect(chargeJobs(outcome), label).toMatchObject({ problem: null, total: "0" });
        }
      }
    }
  });

  it("refuses flop finality on a tempo job, and never finishes a tempo job through the rail free reader", () => {
    const claimed = { ...listed("t1", "tempo", SETTLED), finality: "fixture_trusted" };
    expect(answer(tempoInput("--document", document([claimed])))).toBe("schema");
    expect(answer(reconcileV2(document([claimed])) as Outcome)).toBe("schema");
    const outcome = report(reconcileV2(document([listed("t1", "tempo", SETTLED)])) as Outcome);
    expect(outcome.report.jobs).toMatchObject([{ finished: false, paidRaw: null, checkReason: "unreadable" }]);
    expect(chargeJobs(outcome).total).toBe("0");
  });
});

describe("one job id grammar on all three rails", () => {
  const ids: readonly unknown[] = [
    "a", "job.1_a:b-c", "a".repeat(64), "a".repeat(65), "", ".a", "-a", "a b", "a/b", "a<b", "a\n", "é", "１", "__proto__", "constructor", 1, null,
  ];

  it("has each reader refuse the ids the grammar refuses, and read the rest", () => {
    const paid = report(flop([flopJob("j1")]));
    for (const id of ids) {
      const valid = typeof id === "string" && JOB_ID.test(id);
      const label = JSON.stringify(id);
      expect(answer(tempo([tempoRecord(id, 1)])), "tempo evidence " + label).toBe(valid ? "read" : "file");
      expect(answer(tempoInput("--document", document([listed(id, "tempo")]))), "tempo document " + label).toBe(valid ? "read" : "schema");
      expect(answer(x402([x402Record(id, 1)])), "x402 evidence " + label).toBe(valid ? "read" : "file");
      expect(answer(flop([flopJob(id)])), "flop " + label).toBe(valid ? "read" : "schema");
      const row = { ...paid.report.jobs.at(0), id };
      expect(chargeJobs(merged(paid, [row])).problem, "charge " + label).toBe(valid ? null : "job-id");
    }
  });

  it("refuses two ids that differ only by case in a tempo file and a tempo document", () => {
    expect(answer(tempo([tempoRecord("Job1", 1), tempoRecord("job1", 2)]))).toBe("file");
    expect(answer(tempoInput("--document", document([listed("Job1", "tempo"), listed("job1", "tempo")])))).toBe("schema");
  });
});
