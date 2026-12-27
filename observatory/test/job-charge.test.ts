import { describe, expect, it } from "vitest";
import { chargeJobs } from "../src/job-charge.js";
import { reconcileV2 } from "../src/job-v2.js";

const TWO_128 = (1n << 128n).toString();
const HOLDS = ["reconcile", "closed-no-receipt", "unreadable", "expired-open"];
const CHANNEL = "0x" + "11".repeat(32);

type Row = Record<string, unknown>;

function row(rail: string, fields: Row): Row {
  return {
    id: "job1",
    rail,
    finished: false,
    paidTo: null,
    paidRaw: null,
    terminal: null,
    hold: null,
    checkReason: null,
    needsChecking: true,
    state: null,
    ...fields,
  };
}

function report(jobs: readonly Row[]) {
  return { ok: true, report: { v: "job-reconciliation/2", offline: true, retry: "not_inferred", newPaidRequest: false, jobs } };
}

const FINAL = { finished: true, hold: null, checkReason: null, needsChecking: false, state: "Closed" };
const UNKNOWN = { finished: "UNKNOWN", paidTo: "UNKNOWN", paidRaw: "UNKNOWN", terminal: "UNKNOWN", checkReason: "finality" };

// Every row each rail can emit, with its charge.
function validRows(): [Row, string, string][] {
  const out: [Row, string, string][] = [];
  for (const amount of ["1", "50", (1n << 128n) - 1n + ""]) {
    out.push([row("flop", { ...FINAL, paidTo: "miner", paidRaw: amount, terminal: "ComputeChannel.Settled" }), amount, "settled-final"]);
  }
  out.push([row("flop", { ...FINAL, paidTo: "miner", paidRaw: "0", terminal: "ComputeChannel.Settled" }), "0", "settled-zero"]);
  for (const amount of ["0", "1", "50"]) {
    out.push([row("flop", { ...FINAL, paidTo: "buyer", paidRaw: amount, terminal: "ComputeChannel.TimedOutRefunded" }), "0", "refunded"]);
  }
  for (const hold of HOLDS) {
    for (const state of ["Open", "Closed", null]) out.push([row("flop", { hold, checkReason: hold, state }), "0", "not-finished"]);
  }
  for (const state of ["Open", "Closed"]) out.push([row("flop", { checkReason: "open-view", state }), "0", "not-finished"]);
  for (const rail of ["flop", "x402", "tempo"]) {
    out.push([row(rail, { checkReason: "asserted" }), "0", "not-finished"]);
    out.push([row(rail, { checkReason: "missing" }), "0", "not-finished"]);
    out.push([row(rail, UNKNOWN), "0", "unknown"]);
  }
  for (const rail of ["x402", "tempo"]) {
    out.push([row(rail, { hold: "reconcile", checkReason: "reconcile" }), "0", "not-finished"]);
    out.push([row(rail, { hold: "unreadable", checkReason: "unreadable" }), "0", "not-finished"]);
  }
  out.push([row("x402", { checkReason: "settlement_pending" }), "0", "not-finished"]);
  out.push([row("tempo", { checkReason: "proof-no-payment" }), "0", "not-finished"]);
  return out;
}

const COLUMN_VALUES: Record<string, unknown[]> = {
  finished: [true, false, "UNKNOWN", null, "true"],
  paidTo: ["miner", "buyer", "UNKNOWN", null],
  paidRaw: ["1", "0", "50", "UNKNOWN", null, "01", TWO_128, 50],
  terminal: ["ComputeChannel.Settled", "ComputeChannel.TimedOutRefunded", "UNKNOWN", null, "Settled"],
  hold: [...HOLDS, null, "finality"],
  checkReason: [...HOLDS, null, "open-view", "asserted", "missing", "finality", "settlement_pending", "proof-no-payment"],
  needsChecking: [true, false, null],
  state: ["Open", "Closed", null, "open"],
};

function key(value: Row): string {
  return JSON.stringify(Object.keys(value).sort().map((name) => [name, value[name]]));
}

describe("charge vectors for a final settle paidRaw", () => {
  const MAX = ((1n << 128n) - 1n).toString();
  const vectors: readonly [unknown, string | null][] = [
    ["1", "1"],
    [MAX, MAX],
    [(1n << 128n).toString(), null],
    ["1" + "0".repeat(39), null],
    ["9".repeat(100000), null],
    ["01", null],
    ["", null],
    [" 1", null],
    ["+1", null],
    [1, null],
  ];

  it("charges exactly a canonical amount below 2 to the 128 and refuses every other", () => {
    for (const [paidRaw, charged] of vectors) {
      const document = chargeJobs(report([row("flop", { ...FINAL, paidTo: "miner", paidRaw, terminal: "ComputeChannel.Settled" })]));
      if (charged === null) {
        expect(document.problem, String(paidRaw).slice(0, 12)).toBe("row-value");
        expect(document.total).toBe("0");
      } else {
        expect(document.problem).toBeNull();
        expect(document.charges).toEqual([{ id: "job1", charged, basis: "settled-final" }]);
        expect(document.total).toBe(charged);
      }
    }
  });

  it("checks the digit length before any integer conversion", () => {
    const original = globalThis.BigInt;
    let longCalls = 0;
    globalThis.BigInt = ((value: unknown) => {
      if (typeof value === "string" && value.length > MAX.length) longCalls += 1;
      return original(value as string);
    }) as BigIntConstructor;
    try {
      for (const [paidRaw] of vectors) {
        chargeJobs(report([row("flop", { ...FINAL, paidTo: "miner", paidRaw, terminal: "ComputeChannel.Settled" })]));
      }
    } finally {
      globalThis.BigInt = original;
    }
    expect(longCalls).toBe(0);
  });
});

describe("charge for a version 2 report", () => {
  it("charges each emittable row by its table line", () => {
    for (const [value, charged, basis] of validRows()) {
      const document = chargeJobs(report([value]));
      expect(document.problem, key(value)).toBeNull();
      expect(document.charges).toEqual([{ id: "job1", charged, basis }]);
      expect(document.total).toBe(charged);
    }
  });

  it("refuses the whole document for any row with one field changed to a value outside the table", () => {
    const valid = new Set(validRows().map(([value]) => key(value)));
    let refusedCount = 0;
    for (const [value] of validRows()) {
      for (const [column, values] of Object.entries(COLUMN_VALUES)) {
        for (const replacement of values) {
          const changed = { ...value, [column]: replacement };
          if (valid.has(key(changed))) continue;
          const document = chargeJobs(report([changed]));
          expect(document.problem, key(changed)).toBe("row-value");
          expect(document.charges).toEqual([]);
          expect(document.total).toBe("0");
          refusedCount += 1;
        }
      }
      for (const rail of ["flop", "x402", "tempo"]) {
        const moved = { ...value, rail };
        if (!valid.has(key(moved))) expect(chargeJobs(report([moved])).problem).toBe("row-value");
      }
    }
    expect(refusedCount).toBeGreaterThan(1000);
  });

  it("refuses x402 finished true, an x402 refund and any x402 or tempo paidRaw", () => {
    const settled = { ...FINAL, paidTo: "miner", paidRaw: "50", terminal: "ComputeChannel.Settled" };
    const refund = { ...FINAL, paidTo: "buyer", paidRaw: "50", terminal: "ComputeChannel.TimedOutRefunded" };
    for (const rail of ["x402", "tempo"]) {
      expect(chargeJobs(report([row(rail, settled)])).problem).toBe("row-value");
      expect(chargeJobs(report([row(rail, refund)])).problem).toBe("row-value");
      expect(chargeJobs(report([row(rail, { checkReason: "missing", paidRaw: "1" })])).problem).toBe("row-value");
    }
    expect(chargeJobs(report([row("x402", { checkReason: "proof-no-payment" })])).problem).toBe("row-value");
    expect(chargeJobs(report([row("tempo", { checkReason: "settlement_pending" })])).problem).toBe("row-value");
    expect(chargeJobs(report([row("x402", { hold: "expired-open", checkReason: "expired-open" })])).problem).toBe("row-value");
    expect(chargeJobs(report([row("tempo", { checkReason: "open-view", state: "Open" })])).problem).toBe("row-value");
  });

  it("refuses a flop paidRaw at or above 2 to the 128, or not canonical", () => {
    for (const paidRaw of [TWO_128, "01", "", "-1", 50]) {
      const value = row("flop", { ...FINAL, paidTo: "miner", paidRaw, terminal: "ComputeChannel.Settled" });
      expect(chargeJobs(report([value])).problem, String(paidRaw)).toBe("row-value");
    }
  });

  it("sums the total exactly, above 2 to the 53", () => {
    const big = (10n ** 19n + 1n).toString();
    const settled = { ...FINAL, paidTo: "miner", paidRaw: big, terminal: "ComputeChannel.Settled" };
    const document = chargeJobs(report([row("flop", { ...settled, id: "j1" }), row("flop", { ...settled, id: "j2" }), row("flop", { id: "j3", checkReason: "missing" })]));
    expect(document.total).toBe("20000000000000000002");
    const max = ((1n << 128n) - 1n).toString();
    const many = Array.from({ length: 64 }, (_, i) => row("flop", { ...FINAL, id: "j" + i, paidTo: "miner", paidRaw: max, terminal: "ComputeChannel.Settled" }));
    expect(chargeJobs(report(many)).total).toBe((((1n << 128n) - 1n) * 64n).toString());
    expect(chargeJobs(report([])).total).toBe("0");
  });

  it("refuses the whole document for one bad row beside a good one", () => {
    const good = row("flop", { ...FINAL, id: "j1", paidTo: "miner", paidRaw: "50", terminal: "ComputeChannel.Settled" });
    const bad = row("flop", { id: "j2", finished: true });
    for (const jobs of [[good, bad], [bad, good]]) {
      expect(chargeJobs(report(jobs))).toEqual({ v: "job-charge/1", retry: "not_inferred", newPaidRequest: false, problem: "row-value", charges: [], total: "0" });
    }
  });

  it("refuses every envelope fault, a release 38 report and a bad result", () => {
    const good = report([row("flop", { checkReason: "missing" })]);
    const envelope = good.report as Record<string, unknown>;
    const faults: Record<string, unknown>[] = [
      { ...envelope, v: "job-reconciliation/1" },
      { ...envelope, offline: false },
      { ...envelope, retry: "retry" },
      { ...envelope, newPaidRequest: true },
      { ...envelope, jobs: {} },
      { ...envelope, jobs: Array.from({ length: 65 }, (_, i) => row("flop", { id: "j" + i, checkReason: "missing" })) },
      { ...envelope, extra: 1 },
    ];
    for (const name of ["v", "offline", "retry", "newPaidRequest", "jobs"]) {
      const missing = { ...envelope };
      delete missing[name];
      faults.push(missing);
    }
    for (const fault of faults) expect(chargeJobs({ ok: true, report: fault }).problem).toBe("envelope");
    for (const bad of [null, [], "x", { ok: true }, { ok: "true", report: envelope }, { ok: true, report: envelope, extra: 1 }, { ok: false }, { ok: false, problem: "schema", extra: 1 }]) {
      expect(chargeJobs(bad).problem).toBe("input");
    }
    expect(chargeJobs({ ok: false, problem: "schema" })).toEqual({ v: "job-charge/1", retry: "not_inferred", newPaidRequest: false, problem: "schema", charges: [], total: "0" });
    expect(chargeJobs({ ok: false, problem: "config" }).problem).toBe("config");
    expect(chargeJobs({ ok: false, problem: "other" }).problem).toBe("input");
  });

  it("refuses a row with a missing or extra key", () => {
    const value = row("flop", { checkReason: "missing" });
    for (const name of Object.keys(value)) {
      const missing = { ...value };
      delete missing[name];
      expect(chargeJobs(report([missing])).problem, name).toBe("row-shape");
    }
    expect(chargeJobs(report([{ ...value, extra: 1 }])).problem).toBe("row-shape");
    expect(chargeJobs(report([null as never])).problem).toBe("row-shape");
  });

  it("refuses a hostile id, a duplicate id, a case variant pair and mixed rails", () => {
    const value = row("flop", { checkReason: "missing" });
    expect(chargeJobs(report([{ ...value, id: "j1<script>" }])).problem).toBe("job-id");
    expect(chargeJobs(report([{ ...value, id: 1 }])).problem).toBe("job-id");
    expect(chargeJobs(report([value, value])).problem).toBe("job-id");
    expect(chargeJobs(report([{ ...value, id: "Job1" }, { ...value, id: "jOB1" }])).problem).toBe("job-id");
    expect(chargeJobs(report([{ ...value, id: "j1" }, { ...value, id: "j2", rail: "x402" }])).problem).toBe("rail");
    expect(chargeJobs(report([{ ...value, rail: "FLOP" }])).problem).toBe("rail");
  });

  it("copies only the id from a row and never says retry", () => {
    for (const [value] of validRows()) {
      const document = chargeJobs(report([value]));
      expect(Object.keys(document)).toEqual(["v", "retry", "newPaidRequest", "problem", "charges", "total"]);
      expect(document).toMatchObject({ v: "job-charge/1", retry: "not_inferred", newPaidRequest: false });
      for (const charge of document.charges) expect(Object.keys(charge)).toEqual(["id", "charged", "basis"]);
    }
  });

  it("charges reconcileV2 output end to end: a final flop settle its paidRaw, and nothing for any x402 or tempo job", () => {
    const view = (now: string, state: string, receipts: unknown[]) => ({ now, channel: { id: CHANNEL, state, expiry: "100", escrow: "50" }, receipts });
    const settle = [view("10", "Closed", [{ name: "Settled", channelId: CHANNEL, amount: "50" }])];
    const flop = reconcileV2({ v: "job-reconciliation/2", jobs: [{ id: "j1", rail: "flop", origin: "observed", events: settle, finality: "fixture_trusted" }] });
    expect(chargeJobs(flop).charges).toEqual([{ id: "j1", charged: "50", basis: "settled-final" }]);
    const unknown = reconcileV2({ v: "job-reconciliation/2", jobs: [{ id: "j1", rail: "flop", origin: "observed", events: settle }] });
    expect(chargeJobs(unknown).charges).toEqual([{ id: "j1", charged: "0", basis: "unknown" }]);
    for (const rail of ["x402", "tempo"]) {
      const result = reconcileV2({ v: "job-reconciliation/2", jobs: [{ id: "j1", rail, origin: "observed", events: settle }, { id: "j2", rail, origin: "asserted", events: [] }, { id: "j3", rail, origin: "observed", events: [] }] });
      const document = chargeJobs(result);
      expect(document.problem).toBeNull();
      expect(document.charges.map((charge) => charge.charged)).toEqual(["0", "0", "0"]);
      expect(document.total).toBe("0");
    }
    expect(chargeJobs(reconcileV2({ v: "job-reconciliation/2", jobs: [{ id: "j1", rail: "x402", origin: "observed", events: [], finality: "fixture_trusted" }] }))).toMatchObject({ problem: "schema", total: "0" });
  });
});
