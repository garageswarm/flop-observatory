// The charge of a version 3 report: every row with its charge, every changed cell refused, and the total.
import { describe, expect, it } from "vitest";
import { chargeJobs } from "../src/job-charge.js";
import { MAX, type Json } from "./helpers/job-v3-events.js";

const SETTLED = "ComputeChannel.Settled", REFUNDED = "ComputeChannel.TimedOutRefunded", U = "UNKNOWN";
const HELD = { finished: false, paidTo: null, paidRaw: null, grossSettledRaw: null, feesRaw: null, terminal: null, hold: null, checkReason: null, needsChecking: true, state: null };
const DONE = { ...HELD, finished: true, needsChecking: false, state: "Closed" };
const fees = (validator: string, audit: string, burned: string): Json => ({ validator, audit, burned });
const hold = (name: string, state: string | null): Json => ({ ...HELD, hold: name, checkReason: name, state });

/** Every kind of row, with its charge. */
const ROWS: readonly (readonly [string, Json, string, string])[] = [
  ["asserted", { ...HELD, checkReason: "asserted" }, "0", "not-finished"],
  ["missing", { ...HELD, checkReason: "missing" }, "0", "not-finished"],
  ...["Open", "Closed"].flatMap((state) => ["reconcile", "expired-open"].map((name) => [`${name} ${state}`, hold(name, state), "0", "not-finished"] as const)),
  ["closed-no-receipt", hold("closed-no-receipt", "Closed"), "0", "not-finished"],
  ...["Open", "Closed", null].map((state) => [`unreadable ${state}`, hold("unreadable", state), "0", "not-finished"] as const),
  ["open view", { ...HELD, checkReason: "open-view", state: "Open" }, "0", "not-finished"],
  ["finality", { ...HELD, finished: U, paidTo: U, paidRaw: U, grossSettledRaw: U, feesRaw: U, terminal: U, checkReason: "finality" }, "0", "unknown"],
  ["settled", { ...DONE, paidTo: "miner", paidRaw: "40", grossSettledRaw: "50", feesRaw: fees("7", "2", "1"), terminal: SETTLED }, "50", "settled-final"],
  ["settled for the most there is", { ...DONE, paidTo: "miner", paidRaw: MAX, grossSettledRaw: MAX, feesRaw: fees("0", "0", "0"), terminal: SETTLED }, MAX, "settled-final"],
  ["fees alone", { ...hold("zero-miner-paid", "Closed"), paidRaw: "0", grossSettledRaw: "6", feesRaw: fees("1", "2", "3"), terminal: SETTLED }, "6", "zero-miner-paid"],
  ["settled for nothing", { ...DONE, paidTo: "miner", paidRaw: "0", grossSettledRaw: "0", feesRaw: fees("0", "0", "0"), terminal: SETTLED }, "0", "settled-zero"],
  ["refunded", { ...DONE, paidTo: "buyer", paidRaw: "50", terminal: REFUNDED }, "0", "refunded"],
  ["refunded nothing", { ...DONE, paidTo: "buyer", paidRaw: "0", terminal: REFUNDED }, "0", "refunded"],
];

const reportOf = (jobs: readonly unknown[], over: Json = {}): Json => ({ ok: true, report: { v: "job-reconciliation/3", offline: true, retry: "not_inferred", newPaidRequest: false, jobs, ...over } });
const charge = (problem: string | null, charges: readonly Json[] = [], total = "0"): Json => ({ v: "job-charge/1", retry: "not_inferred", newPaidRequest: false, problem, charges, total });
const GOOD: Json = { id: "good", ...ROWS.find(([name]) => name === "settled")![1] };

describe("the charge of a version 3 report", () => {
  it.each(ROWS)("%s", (_name, cells, charged, basis) => {
    expect(chargeJobs(reportOf([{ id: "a", ...cells }]))).toEqual(charge(null, [{ id: "a", charged, basis }], charged));
  });

  it("adds up every charge without a limit, fees alone included", () => {
    const jobs = ROWS.map(([, cells], at) => ({ id: `j${at}`, ...cells }));
    const want = (BigInt(MAX) + 56n).toString();
    expect(chargeJobs(reportOf(jobs))).toEqual(charge(null, ROWS.map(([, , charged, basis], at) => ({ id: `j${at}`, charged, basis })), want));
    expect(chargeJobs(reportOf([]))).toEqual(charge(null));
  });

  it("refuses the whole report for any one cell that fits no row", () => {
    const known = new Set(ROWS.map(([, cells]) => JSON.stringify(Object.entries(cells).sort())));
    const values: Record<string, readonly unknown[]> = {
      finished: [true, false, U, null, "true"],
      paidTo: ["miner", "buyer", U, null, "Miner"],
      paidRaw: ["39", "41", "1", "0", U, null, "040", 40, (1n << 128n).toString()],
      grossSettledRaw: ["49", "51", "1", "0", U, null, "050", 50, (1n << 128n).toString()],
      feesRaw: [fees("8", "2", "1"), fees("7", "3", "1"), fees("7", "2", "2"), fees("1", "0", "0"), fees("0", "0", "1"), fees("07", "2", "1"), { ...fees("7", "2", "1"), extra: "0" },
        { validator: "7", audit: "3" }, { ...fees("7", "2", "1"), burned: 1 }, { ...fees("7", "2", "1"), audit: null }, [], "0", U, null],
      terminal: [SETTLED, REFUNDED, U, null, "Settled"],
      hold: ["reconcile", "closed-no-receipt", "unreadable", "expired-open", "zero-miner-paid", null, "finality"],
      checkReason: ["reconcile", "closed-no-receipt", "unreadable", "expired-open", "zero-miner-paid", "open-view", "asserted", "missing", "finality", "settlement_pending", null],
      needsChecking: [true, false, null],
      state: ["Open", "Closed", null, "open"],
    };
    let tried = 0;
    for (const [name, cells] of ROWS) {
      for (const [key, list] of Object.entries(values)) {
        for (const value of list) {
          const changed = { ...cells, [key]: value };
          // Another good row, and a refund of any other amount, are no fault.
          if (known.has(JSON.stringify(Object.entries(changed).sort())) || (key === "paidRaw" && cells.paidTo === "buyer" && /^(?:0|[1-9][0-9]?)$/.test(String(value)) && typeof value === "string")) continue;
          tried += 1;
          expect(chargeJobs(reportOf([GOOD, { id: "a", ...changed }])), `${name}: ${key} ${JSON.stringify(value)}`).toEqual(charge("row-value"));
        }
      }
    }
    expect(tried).toBeGreaterThan(900);
  });

  it("refuses a row with another set of keys, a rail included, and a repeated or malformed id", () => {
    const { feesRaw: _fees, ...short } = GOOD;
    for (const row of [{ ...GOOD, rail: "flop" }, short, null, []]) expect(chargeJobs(reportOf([GOOD, row]))).toEqual(charge("row-shape"));
    for (const id of ["GOOD", "good", "", "-a", 1]) expect(chargeJobs(reportOf([GOOD, { ...GOOD, id }]))).toEqual(charge("job-id"));
  });

  it("refuses another envelope and passes on a refusal of the reader", () => {
    const many = Array.from({ length: 65 }, (_, at) => ({ ...GOOD, id: `j${at}` }));
    for (const over of [{ offline: false }, { retry: "ok" }, { newPaidRequest: true }, { jobs: {} }, { extra: 1 }, { v: "job-reconciliation/1" }, { v: "job-reconciliation/4" }, { jobs: many }]) {
      expect(chargeJobs(reportOf([GOOD], over))).toEqual(charge("envelope"));
    }
    // The rows of one version under the name of the other.
    expect(chargeJobs(reportOf([GOOD], { v: "job-reconciliation/2" }))).toEqual(charge("row-shape"));
    for (const problem of ["schema", "config"]) expect(chargeJobs({ ok: false, problem })).toEqual(charge(problem));
    expect(chargeJobs(null)).toEqual(charge("input"));
  });
});
