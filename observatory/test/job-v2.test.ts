import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import { reconcileDocument } from "../src/job-reconcile.js";
import { verdictOf } from "../src/job-facts.js";
import {
  LIMITS,
  assetBoundOf,
  effectiveLimit,
  readAssetBounds,
  reconcileV2,
  uintOf,
  type JobRowV2,
} from "../src/job-v2.js";

const CHANNEL = "0x" + "11".repeat(32);
const OTHER = "0x" + "22".repeat(32);
const TWO_32 = (1n << 32n).toString();
const TWO_128 = (1n << 128n).toString();
const TWO_256 = (1n << 256n).toString();
const ASSET_KEY = "eip155:1:0x" + "22".repeat(20);

function event(now: string, state: "Open" | "Closed", receipts: readonly [string, string][] = [], escrow = "50", id = CHANNEL) {
  return {
    now,
    channel: { id, state, expiry: "100", escrow },
    receipts: receipts.map(([name, amount]) => ({ name, channelId: id, amount })),
  };
}

function job(rail: unknown, events: readonly unknown[] = [event("10", "Open")], extra: Record<string, unknown> = {}) {
  return { id: "job1", rail, origin: "observed", events, ...extra };
}

function doc(jobs: readonly unknown[]) {
  return { v: "job-reconciliation/2", jobs };
}

function rows(result: ReturnType<typeof reconcileV2>): readonly JobRowV2[] {
  if (!result.ok) throw new Error("refused: " + result.problem);
  return result.report.jobs;
}

describe("exact unsigned integers", () => {
  it("refuses every value that is not a canonical ASCII decimal string", () => {
    const refused: unknown[] = [
      0, 1, 1.5, true, null, undefined, {}, [], "", "-1", "+1", " 1", "1 ", "1.0", "1e3", "0x1", "01", "00", "1_000",
      "١", "１", "1\n",
    ];
    for (const value of refused) expect(uintOf(value, LIMITS.uint256), JSON.stringify(value) ?? "undefined").toBeNull();
  });

  it("reads the largest value below each limit and refuses the limit and above", () => {
    const limits = [LIMITS.flopHeight, LIMITS.flopAmount, LIMITS.uint256, LIMITS.tempoV1, LIMITS.tempoV2, 10n, 1n];
    for (const limit of limits) {
      expect(uintOf((limit - 1n).toString(), limit)).toBe(limit - 1n);
      expect(uintOf(limit.toString(), limit)).toBeNull();
      expect(uintOf((limit + 1n).toString(), limit)).toBeNull();
    }
    expect(uintOf("0", 1n)).toBe(0n);
    expect(uintOf("4294967295", LIMITS.flopHeight)).toBe(4294967295n);
    expect(uintOf((1n << 53n).toString(), LIMITS.uint256)).toBe(1n << 53n);
    expect(uintOf(((1n << 53n) + 1n).toString(), LIMITS.uint256)).toBe((1n << 53n) + 1n);
  });

  it("refuses a limit below 1", () => {
    expect(() => uintOf("0", 0n)).toThrow(RangeError);
  });

  describe("checks the length before any conversion", () => {
    const original = globalThis.BigInt;
    afterEach(() => {
      globalThis.BigInt = original;
    });

    it("never converts a string longer than the limit allows", () => {
      let longCalls = 0;
      const counting = ((value: unknown) => {
        if (typeof value === "string" && value.length > 100) longCalls += 1;
        return original(value as string);
      }) as BigIntConstructor;
      globalThis.BigInt = counting;
      const long = "1" + "0".repeat(99999);
      expect(uintOf(long, LIMITS.uint256)).toBeNull();
      expect(uintOf("1" + "0".repeat(78), LIMITS.uint256)).toBeNull();
      expect(longCalls).toBe(0);
    });
  });

  it("applies each rail limit to its own fields only", () => {
    expect(uintOf(TWO_128, LIMITS.flopAmount)).toBeNull();
    expect(uintOf(TWO_128, LIMITS.uint256)).toBe(1n << 128n);
    expect(uintOf(TWO_32, LIMITS.flopHeight)).toBeNull();
    expect(uintOf(((1n << 96n) - 1n).toString(), LIMITS.tempoV2)).toBe((1n << 96n) - 1n);
    expect(uintOf((1n << 96n).toString(), LIMITS.tempoV2)).toBeNull();
    expect(uintOf((1n << 96n).toString(), LIMITS.tempoV1)).toBe(1n << 96n);
    expect(LIMITS.flopAmount).toBe(1n << 128n);
    expect(LIMITS.flopHeight).toBe(4294967296n);
    expect(LIMITS.uint256).toBe(1n << 256n);
  });
});

describe("asset bounds", () => {
  it("reads a bound from 1 up to and including 2 to the 256", () => {
    expect(assetBoundOf("1")).toBe(1n);
    expect(assetBoundOf("1000")).toBe(1000n);
    expect(assetBoundOf(TWO_256)).toBe(1n << 256n);
  });

  it("refuses every malformed bound, never falling back to uint256", () => {
    const bad: unknown[] = ["0", "010", "-1", ((1n << 256n) + 1n).toString(), 1000, null, "", {}, "1.0"];
    for (const value of bad) expect(assetBoundOf(value), String(value)).toBeNull();
    for (const value of bad) expect(readAssetBounds({ [ASSET_KEY]: value }), String(value)).toBeNull();
  });

  it("is exclusive: a value at the bound is refused and one below it is read", () => {
    const limit = effectiveLimit(LIMITS.uint256, 1000n);
    expect(uintOf("999", limit)).toBe(999n);
    expect(uintOf("1000", limit)).toBeNull();
    expect(effectiveLimit(LIMITS.uint256, null)).toBe(LIMITS.uint256);
    expect(effectiveLimit(1000n, LIMITS.uint256)).toBe(1000n);
  });

  it("refuses a malformed key", () => {
    for (const key of ["eip155:1:0x" + "AB".repeat(20), "eip155:01:0x" + "22".repeat(20), "solana:1:0x" + "22".repeat(20), "eip155:1:0x22"]) {
      expect(readAssetBounds({ [key]: "1000" }), key).toBeNull();
    }
    expect(readAssetBounds({ ["eip155:" + TWO_256 + ":0x" + "22".repeat(20)]: "1000" })).toBeNull();
    expect(readAssetBounds({ ["eip155:0:0x" + "22".repeat(20)]: "1000" })).toBeNull();
    expect(readAssetBounds([])).toBeNull();
    expect(readAssetBounds(null)).toBeNull();
    expect(readAssetBounds(undefined)?.size).toBe(0);
    expect(readAssetBounds({ [ASSET_KEY]: "1000" })?.get(ASSET_KEY)).toBe(1000n);
  });

  it("refuses the whole run on an invalid configuration, with no rows", () => {
    const good = doc([job("flop")]);
    expect(reconcileV2(good, { assetBounds: { [ASSET_KEY]: "0" } })).toEqual({ ok: false, problem: "config" });
    expect(reconcileV2(good, { assetBounds: { [ASSET_KEY]: 1000 } })).toEqual({ ok: false, problem: "config" });
    expect(reconcileV2(good, { assetBounds: [] })).toEqual({ ok: false, problem: "config" });
    expect(reconcileV2(good, { assetBounds: { ["eip155:0:0x" + "22".repeat(20)]: "1000" } })).toEqual({ ok: false, problem: "config" });
    expect(reconcileV2(good, { other: 1 } as never)).toEqual({ ok: false, problem: "config" });
    expect(reconcileV2(good, null as never)).toEqual({ ok: false, problem: "config" });
    expect(reconcileV2(good, { assetBounds: { [ASSET_KEY]: "1000" } }).ok).toBe(true);
    expect(reconcileV2(good, {}).ok).toBe(true);
  });
});

describe("the version 2 input document", () => {
  it("refuses every envelope fault", () => {
    const bad: unknown[] = [
      null, [], "x", { jobs: [] }, { v: "job-reconciliation/2" }, { v: "job-reconciliation/2", jobs: [], extra: 1 },
      { v: "job-reconciliation/1", jobs: [] }, { v: "job-reconciliation/3", jobs: [] }, { v: "job-reconciliation/2", jobs: {} },
      doc(Array.from({ length: 65 }, (_, i) => job("flop", [event("10", "Open")], { id: "job" + i }))),
    ];
    for (const value of bad) expect(reconcileV2(value)).toEqual({ ok: false, problem: "schema" });
    expect(rows(reconcileV2(doc(Array.from({ length: 64 }, (_, i) => job("flop", [event("10", "Open")], { id: "job" + i })))))).toHaveLength(64);
    expect(rows(reconcileV2(doc([])))).toEqual([]);
  });

  it("refuses a bad rail value", () => {
    for (const rail of ["FLOP", "Flop", "x402 ", "X402", "Tempo", "", 1, null, true]) {
      expect(reconcileV2(doc([job(rail)])), String(rail)).toEqual({ ok: false, problem: "schema" });
    }
    const noRail: Record<string, unknown> = job("flop");
    delete noRail.rail;
    expect(reconcileV2(doc([noRail]))).toEqual({ ok: false, problem: "schema" });
  });

  it("refuses a job with a missing key, an extra key or a bad value", () => {
    for (const rail of ["flop", "x402", "tempo"]) {
      for (const key of ["id", "rail", "origin", "events"]) {
        const missing: Record<string, unknown> = job(rail);
        delete missing[key];
        expect(reconcileV2(doc([missing])), rail + " " + key).toEqual({ ok: false, problem: "schema" });
      }
      expect(reconcileV2(doc([job(rail, [], { extra: 1 })]))).toEqual({ ok: false, problem: "schema" });
      expect(reconcileV2(doc([job(rail, [], { origin: "seen" })]))).toEqual({ ok: false, problem: "schema" });
      expect(reconcileV2(doc([job(rail, {} as never)]))).toEqual({ ok: false, problem: "schema" });
      expect(reconcileV2(doc([job(rail, [], { id: "j1<script>" })]))).toEqual({ ok: false, problem: "schema" });
      expect(reconcileV2(doc([job(rail, [], { id: 1 })]))).toEqual({ ok: false, problem: "schema" });
      expect(reconcileV2(doc([null]))).toEqual({ ok: false, problem: "schema" });
    }
  });

  it("refuses 65 events on every rail and reads 64", () => {
    for (const rail of ["flop", "x402", "tempo"]) {
      const many = Array.from({ length: 65 }, () => event("10", "Open"));
      expect(reconcileV2(doc([job(rail, many)])), rail).toEqual({ ok: false, problem: "schema" });
      expect(rows(reconcileV2(doc([job(rail, many.slice(1))])))).toHaveLength(1);
    }
  });

  it("refuses an exact duplicate id and a case variant pair", () => {
    expect(reconcileV2(doc([job("flop", [], { id: "job1" }), job("flop", [], { id: "job1" })]))).toEqual({ ok: false, problem: "schema" });
    expect(reconcileV2(doc([job("x402", [], { id: "Job1" }), job("x402", [], { id: "jOB1" })]))).toEqual({ ok: false, problem: "schema" });
    expect(rows(reconcileV2(doc([job("flop", [], { id: "job1" }), job("flop", [], { id: "job2" })])))).toHaveLength(2);
  });

  it("refuses a mixed rail document", () => {
    for (const [a, b] of [["flop", "x402"], ["x402", "tempo"], ["tempo", "flop"]]) {
      expect(reconcileV2(doc([job(a, [], { id: "j1" }), job(b, [], { id: "j2" })]))).toEqual({ ok: false, problem: "schema" });
    }
  });

  it("allows finality only on flop", () => {
    for (const finality of ["fixture_trusted", "RPC_REPORTED", null, ""]) {
      expect(reconcileV2(doc([job("x402", [], { finality })]))).toEqual({ ok: false, problem: "schema" });
      expect(reconcileV2(doc([job("tempo", [], { finality })]))).toEqual({ ok: false, problem: "schema" });
      expect(reconcileV2(doc([job("flop", [], { finality })])).ok).toBe(true);
    }
  });

  it("is refused by the release 38 reader, and refuses a release 38 document", () => {
    expect(reconcileDocument(doc([job("flop")]))).toEqual({ ok: false, problem: "schema" });
    expect(reconcileDocument({ v: "job-reconciliation/2", jobs: [{ id: "job1", origin: "observed", events: [] }] })).toEqual({ ok: false, problem: "schema" });
    expect(reconcileV2({ v: "job-reconciliation/1", jobs: [{ id: "job1", origin: "observed", events: [] }] })).toEqual({ ok: false, problem: "schema" });
  });
});

describe("rows", () => {
  const KEYS = ["id", "rail", "finished", "paidTo", "paidRaw", "terminal", "hold", "checkReason", "needsChecking", "state"];

  it("writes the output envelope exactly", () => {
    const result = reconcileV2(doc([job("x402", [])]));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(Object.keys(result.report)).toEqual(["v", "offline", "retry", "newPaidRequest", "jobs"]);
    expect(result.report).toMatchObject({ v: "job-reconciliation/2", offline: true, retry: "not_inferred", newPaidRequest: false });
  });

  it("gives x402 and tempo jobs only the asserted, missing and unreadable rows, asserted and missing first", () => {
    for (const rail of ["x402", "tempo"] as const) {
      const asserted = rows(reconcileV2(doc([job(rail, [{ any: 1 }], { origin: "asserted" })])))[0];
      const missing = rows(reconcileV2(doc([job(rail, [])])))[0];
      const unread = rows(reconcileV2(doc([job(rail, [event("10", "Closed", [["Settled", "50"]])])])))[0];
      const base = { id: "job1", rail, finished: false, paidTo: null, paidRaw: null, terminal: null, needsChecking: true, state: null };
      expect(asserted).toEqual({ ...base, hold: null, checkReason: "asserted" });
      expect(missing).toEqual({ ...base, hold: null, checkReason: "missing" });
      expect(unread).toEqual({ ...base, hold: "unreadable", checkReason: "unreadable" });
      for (const row of [asserted, missing, unread]) expect(Object.keys(row ?? {})).toEqual(KEYS);
      const asEmpty = rows(reconcileV2(doc([job(rail, [], { origin: "asserted" })])))[0];
      expect(asEmpty?.checkReason).toBe("asserted");
    }
  });

  it("never gives an x402 or tempo row a payment, a terminal or finished true", () => {
    const shapes: unknown[][] = [[], [event("10", "Closed", [["Settled", "50"]])], [event("101", "Closed", [["TimedOutRefunded", "50"]])], [{}], [null]];
    for (const rail of ["x402", "tempo"]) {
      for (const origin of ["observed", "asserted"]) {
        for (const events of shapes) {
          const row = rows(reconcileV2(doc([job(rail, events, { origin })])))[0];
          expect(row?.finished).toBe(false);
          expect(row?.paidTo).toBeNull();
          expect(row?.paidRaw).toBeNull();
          expect(row?.terminal).toBeNull();
        }
      }
    }
  });
});

describe("flop parity with the release 38 verdict", () => {
  const KINDS: Record<string, (h: string) => unknown> = {
    o: (h) => event(h, "Open"),
    c: (h) => event(h, "Closed"),
    os: (h) => event(h, "Open", [["Settled", "50"]]),
    cs: (h) => event(h, "Closed", [["Settled", "50"]]),
    cr: (h) => event(h, "Closed", [["TimedOutRefunded", "50"]]),
    cm: (h) => event(h, "Closed", [["Settled", "49"]]),
    oe: (h) => event(h, "Open", [], "49"),
    oi: (h) => event(h, "Open", [], "50", OTHER),
    big: (h) => event(h, "Open", [], TWO_128),
    tall: () => event(TWO_32, "Open"),
    bad: () => ({ now: "10" }),
  };
  const HEIGHTS = ["10", "11", "100", "101"];

  function* sequences(): Generator<unknown[]> {
    const letters = Object.keys(KINDS);
    yield [];
    for (const a of letters) for (const h of HEIGHTS) yield [KINDS[a]!(h)];
    for (const a of letters) for (const b of letters) for (const h of HEIGHTS) for (const g of HEIGHTS) yield [KINDS[a]!(h), KINDS[b]!(g)];
  }

  it("gives every flop job the release 38 row plus its rail", () => {
    let count = 0;
    for (const events of sequences()) {
      for (const origin of ["observed", "asserted"] as const) {
        for (const finality of [undefined, "fixture_trusted", "RPC_REPORTED"]) {
          const extra: Record<string, unknown> = { origin };
          if (finality !== undefined) extra.finality = finality;
          const r38 = reconcileDocument({ v: "job-reconciliation/1", jobs: [{ id: "job1", origin, events, ...(finality === undefined ? {} : { finality }) }] });
          const v2 = reconcileV2(doc([job("flop", events, extra)]));
          expect(r38.ok && v2.ok).toBe(true);
          if (!r38.ok || !v2.ok) return;
          expect(v2.report.jobs[0]).toEqual({ ...r38.report.jobs[0], rail: "flop" });
          const verdict = verdictOf(origin, events, finality);
          expect(v2.report.jobs[0]?.finished).toBe(verdict[0]);
          count += 1;
        }
      }
    }
    expect(count).toBe(6 * (1 + 11 * 4 + 11 * 11 * 16));
  });

  it("reads a settled flop job only with fixture_trusted finality", () => {
    const events = [event("10", "Closed", [["Settled", "50"]])];
    expect(rows(reconcileV2(doc([job("flop", events, { finality: "fixture_trusted" })])))[0]).toMatchObject({ finished: true, paidTo: "miner", paidRaw: "50" });
    expect(rows(reconcileV2(doc([job("flop", events)])))[0]).toMatchObject({ finished: "UNKNOWN", checkReason: "finality" });
  });
});

describe("zero floats in the version 2 source", () => {
  function code(path: string): string {
    const text = readFileSync(new URL(path, import.meta.url), "utf8");
    return text
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/\/\/.*$/gm, "")
      .replace(/"(?:[^"\\]|\\.)*"/g, '""')
      .replace(/\/(?:[^/\\\n]|\\.)+\/[a-z]*/g, "/r/");
  }

  for (const path of ["../src/job-v2.ts", "../src/job-charge.ts"]) {
    it(path + " calls no Number, parseInt, parseFloat, Math or toFixed, and has no unary plus", () => {
      const text = code(path);
      expect(text).not.toMatch(/\bNumber\b|\bparseInt\b|\bparseFloat\b|\bMath\b|\btoFixed\b/);
      expect(text).not.toMatch(/(?:^|[=(,:?!&|{[;]|return)\s*\+(?![+=])/m);
    });
  }

  it("the scan finds a unary plus and a Number call", () => {
    expect("const a = +b;").toMatch(/(?:^|[=(,:?!&|{[;]|return)\s*\+(?![+=])/m);
    expect("return +b;").toMatch(/(?:^|[=(,:?!&|{[;]|return)\s*\+(?![+=])/m);
    expect("total += 1n; a + b").not.toMatch(/(?:^|[=(,:?!&|{[;]|return)\s*\+(?![+=])/m);
  });
});
