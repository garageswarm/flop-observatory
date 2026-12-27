// Whether a purchase may be tried again, on records given by hand: the state of one attempt, the answer
// over all of them, and the records made from an inventory and its envelopes.
import { describe, expect, it } from "vitest";
import {
  type AttemptRecord, type CheckedEnvelope, type InventoryAttempt, RETRY_WARNING, TRACK2B_RULES, TRACK2B_RULES_SHA256,
  attemptRecords, classifyAttempt, decide, refused, retryLine,
} from "../src/retry-decision.js";
import { TRACK2_RULES } from "../src/verdict-envelopes.js";
import { DISCLOSURE, FLAGS, RAILS, ROWS, STATES, type Stored, answerOf, canonicalText, listed, recordOf, sha256, stored, unread } from "./helpers/retry-inputs.js";

/** Every pair of a verdict and its basis that an envelope can have, with the state of its attempt. */
const PAIRS: readonly (readonly [verdict: string, verdictBasis: string, state: string])[] = [
  ["UNKNOWN", "refunded_trusted", "CLEAR"],
  ["UNKNOWN", "settled_zero_trusted", "CLEAR"],
  ["COULD_PAY_TWICE", "settled_trusted", "PAID"],
  ["COULD_PAY_TWICE", "open", "LIVE"],
  ["COULD_PAY_TWICE", "pending_authorization", "LIVE"],
  ["COULD_PAY_TWICE", "hold", "UNKNOWN"],
  ["COULD_PAY_TWICE", "untrusted_finality", "UNKNOWN"],
  ["COULD_PAY_TWICE", "unverified_claim", "UNKNOWN"],
  ["UNKNOWN", "asserted", "UNKNOWN"],
  ["UNKNOWN", "missing", "UNKNOWN"],
  ["UNKNOWN", "proof_no_payment", "UNKNOWN"],
];

describe("the state of one attempt", () => {
  it("is fixed for the eleven pairs an envelope can have, and there is none for the other eleven", () => {
    let none = 0;
    for (const verdict of ["UNKNOWN", "COULD_PAY_TWICE"]) {
      for (const [, verdictBasis] of PAIRS) {
        const found = PAIRS.find(([v, basis]) => v === verdict && basis === verdictBasis);
        expect(classifyAttempt(verdict, verdictBasis), `${verdict} ${verdictBasis}`).toBe(found === undefined ? null : found[2]);
        if (found === undefined) none += 1;
      }
    }
    expect([PAIRS.length, none]).toEqual([11, 11]);
  });

  it("is none for any other word or value on either side", () => {
    const others: unknown[] = ["CLEAR", "OTHER", "", "unknown", "Open", "OPEN", " open", "open ", "toString", "__proto__", null, undefined, 0, 1, true, false, {}, [], ["open"], new String("open"), Symbol("open")];
    for (const [verdict, verdictBasis] of PAIRS) {
      // The word in an object is another value, though it compares as equal when the kind is not asked.
      for (const other of [...others, new String(verdict), [verdict], new String(verdictBasis), [verdictBasis]]) {
        expect(classifyAttempt(other, verdictBasis)).toBeNull();
        expect(classifyAttempt(verdict, other)).toBeNull();
      }
    }
    for (const a of others) for (const b of others) expect(classifyAttempt(a, b)).toBeNull();
  });

  it("is known for each of the 23 rows of the verdict table, and is clear on two of them, both flop", () => {
    const states = TRACK2_RULES.table.map(({ row, rail, verdict, verdictBasis }) => ({ row, rail, state: classifyAttempt(verdict, verdictBasis) }));
    expect(states.map(({ row }) => row)).toEqual(ROWS);
    expect(states.map(({ state }) => state)).toEqual(ROWS.map((row) => stored(row).state));
    expect(states.filter(({ state }) => state === "CLEAR").map(({ row, rail }) => [row, rail])).toEqual([[2, "flop"], [3, "flop"]]);
    expect(states.filter(({ state }) => state === "PAID" || state === "LIVE").map(({ row }) => row)).toEqual([1, 4, 12]);
  });
});

describe("the rules in force", () => {
  it("have one pinned hash over the pairs, the disclosure, the blocks, the reasons and the keys of a line", () => {
    const written = {
      classifyTable: PAIRS.map(([verdict, verdictBasis, state]) => ({ verdict, verdictBasis, state })),
      disclosure: DISCLOSURE,
      inventoryBlocks: ["reserved_while_could_pay_twice", "inventory_unsealed", "empty_inventory", "attempts_share_job", "already_reserved"],
      outcomeOrder: [
        "eligible_for_owner_review", "reserved_while_could_pay_twice", "prior_attempt_paid", "prior_attempt_live", "already_reserved",
        "inventory_unsealed", "empty_inventory", "attempts_share_job", "prior_attempt_unknown",
      ].map((reason) => `track2b.${reason}`),
      outputKeys: {
        attempt: ["attemptId", "checkReason", "envelopeDigest", "jobId", "rail", "state", "verdict", "verdictBasis"],
        top: [
          "attemptCount", "attempts", "autoRetry", "blockingAttempts", "couldPayTwice", "decision", "disclosure", "inventoryBlocks", "inventorySha256",
          "invocationId", "offline", "outcome", "reasonCode", "reserved", "rules", "sealed", "v",
        ],
      },
    };
    expect(TRACK2B_RULES).toEqual(written);
    expect(TRACK2B_RULES_SHA256).toBe("386c6baa04a9a2ee6b5f6a72ac767f32f5b474044c83be5550f4d66f3becb338");
    expect(sha256(canonicalText(TRACK2B_RULES))).toBe(TRACK2B_RULES_SHA256);
  });

  it("have five refusals, each with its exit code", () => {
    expect((["usage", "loader", "file", "schema", "internal"] as const).map(refused)).toEqual([
      { ok: false, code: 2, reason: "track2b: usage" }, { ok: false, code: 4, reason: "track2b: loader" }, { ok: false, code: 4, reason: "track2b: file" },
      { ok: false, code: 4, reason: "track2b: schema" }, { ok: false, code: 1, reason: "track2b: internal" },
    ]);
  });

  it("warn that nothing given is checked", () => {
    expect(RETRY_WARNING).toBe("warning: read-only retry check; host inventory and fixture_trusted are not verified");
  });
});

/** A record in this state. Its place gives it an id of its own, and a job id unless one is given. */
const record = (state: string, at: number, over: Partial<AttemptRecord> = {}): AttemptRecord => ({
  attemptId: `a${at}`, rail: "flop", envelopeDigest: sha256(String(at)), jobId: `task${at}`, state, verdict: "UNKNOWN", verdictBasis: "missing", checkReason: `why${at}`, ...over,
});
/** Every list of this many states. */
function lists(length: number): string[][] {
  return length === 0 ? [[]] : lists(length - 1).flatMap((rest) => STATES.map((state) => [...rest, state]));
}

/** Faults of the answers, so that one comparison covers many calls. */
function wrong(calls: Iterable<readonly [sealed: boolean, reserved: boolean, attempts: readonly AttemptRecord[]]>): { readonly tried: number; readonly faults: string[] } {
  const faults: string[] = [];
  let tried = 0;
  for (const [sealed, reserved, attempts] of calls) {
    tried += 1;
    const got = canonicalText(decide({ sealed, reserved, attempts }));
    if (got !== canonicalText(answerOf(sealed, reserved, attempts))) faults.push(`${sealed} ${reserved} ${JSON.stringify(attempts.map(({ rail, jobId, state }) => [rail, jobId, state]))}: ${got.slice(0, 300)}`);
    if (faults.length === 5) break;
  }
  return { tried, faults };
}

describe("the answer over all attempts", () => {
  it("is the expected one for every list of up to six states, sealed or not and reserved or not", () => {
    function* calls(): Generator<readonly [boolean, boolean, AttemptRecord[]]> {
      for (let length = 0; length <= 6; length += 1) {
        for (const states of lists(length)) for (const [sealed, reserved] of FLAGS) yield [sealed, reserved, states.map((state, at) => record(state, at))];
      }
    }
    expect(wrong(calls())).toEqual({ tried: 21_844, faults: [] });
  });

  it("is the expected one when any two of up to five attempts name one job, in either letter case", () => {
    function* calls(): Generator<readonly [boolean, boolean, AttemptRecord[]]> {
      for (let length = 2; length <= 5; length += 1) {
        for (const states of lists(length)) {
          for (let i = 0; i < length; i += 1) for (let j = i + 1; j < length; j += 1) {
            for (const second of ["Job", "job"]) for (const [sealed, reserved] of FLAGS) {
              yield [sealed, reserved, states.map((state, at) => record(state, at, at === i ? { jobId: "Job" } : at === j ? { jobId: second } : {}))];
            }
          }
        }
      }
    }
    expect(wrong(calls())).toEqual({ tried: 8 * (16 + 3 * 64 + 6 * 256 + 10 * 1024), faults: [] });
  });

  it("still finds one job named by two attempts when others in the list have no job id or are of another rail", () => {
    /** What can stand beside the two: an attempt with no envelope, a clear one with no id, the same id on another rail, and an own id. */
    const beside: readonly ((at: number) => AttemptRecord)[] = [
      (at) => record("UNKNOWN", at, { envelopeDigest: null, jobId: null, verdict: null, verdictBasis: null, checkReason: "no_envelope" }),
      (at) => record("CLEAR", at, { jobId: null }),
      (at) => record("CLEAR", at, { rail: "tempo", jobId: "Job" }),
      (at) => record("CLEAR", at),
    ];
    const fillings = (length: number): number[][] => (length === 0 ? [[]] : fillings(length - 1).flatMap((rest) => beside.map((_, kind) => [...rest, kind])));
    function* calls(): Generator<readonly [boolean, boolean, AttemptRecord[]]> {
      for (let length = 3; length <= 5; length += 1) {
        for (let i = 0; i < length; i += 1) for (let j = i + 1; j < length; j += 1) for (const filling of fillings(length - 2)) {
          for (const state of STATES) for (const second of ["job", "other"]) for (const [sealed, reserved] of FLAGS) {
            const rest = [...filling];
            yield [sealed, reserved, Array.from({ length }, (_, at) => (at === i ? record(state, at, { jobId: "Job" }) : at === j ? record(state, at, { jobId: second }) : beside[rest.shift()!]!(at)))];
          }
        }
      }
    }
    expect(wrong(calls())).toEqual({ tried: 32 * (3 * 4 + 6 * 16 + 10 * 64), faults: [] });
    // The two answers written out. With an unread attempt the purchase holds anyway, and the block is still named.
    const [first, last] = [record("CLEAR", 0, { jobId: "Job" }), record("CLEAR", 2, { jobId: "job" })];
    const [none, clear] = [beside[0]!(1), beside[1]!(1)];
    for (const [middle, couldPayTwice, blockingAttempts] of [[none, true, [none]], [clear, false, []]] as const) {
      for (const attempts of [[first, middle, last], [middle, first, last], [first, last, middle]]) {
        expect(decide({ sealed: true, reserved: false, attempts })).toEqual({
          decision: "HOLD", couldPayTwice, autoRetry: false, inventoryBlocks: ["attempts_share_job"], blockingAttempts, outcome: "UNVERIFIABLE", reasonCode: "track2b.attempts_share_job",
        });
      }
    }
  });

  it("asks the owner for one or more clear attempts of a sealed list with no reservation, and for nothing else", () => {
    const clear = [record("CLEAR", 0), record("CLEAR", 1)];
    const eligible = { decision: "ELIGIBLE_FOR_OWNER_REVIEW", couldPayTwice: false, autoRetry: false, inventoryBlocks: [], blockingAttempts: [], outcome: "VERIFIED", reasonCode: "track2b.eligible_for_owner_review" };
    expect(decide({ sealed: true, reserved: false, attempts: clear })).toEqual(eligible);
    expect(decide({ sealed: true, reserved: false, attempts: clear.slice(1) })).toEqual(eligible);
    // Three holds say that no attempt could still pay: nothing listed, one job listed twice, and a reservation.
    const held = (reserved: boolean, attempts: AttemptRecord[]): unknown[] => {
      const { decision, couldPayTwice, inventoryBlocks, outcome, reasonCode } = decide({ sealed: true, reserved, attempts });
      return [decision, couldPayTwice, inventoryBlocks, outcome, reasonCode];
    };
    expect(held(false, [])).toEqual(["HOLD", false, ["empty_inventory"], "UNVERIFIABLE", "track2b.empty_inventory"]);
    expect(held(false, [clear[0]!, { ...clear[1]!, jobId: "TASK0" }])).toEqual(["HOLD", false, ["attempts_share_job"], "UNVERIFIABLE", "track2b.attempts_share_job"]);
    expect(held(true, clear)).toEqual(["HOLD", false, ["already_reserved"], "REFUTED", "track2b.already_reserved"]);
  });

  it("holds a purchase whose tempo attempt is clear and whose x402 attempt is not, in either order", () => {
    const tempo = record("CLEAR", 0, { rail: "tempo" });
    for (const [state, outcome, reasonCode] of [["LIVE", "REFUTED", "track2b.prior_attempt_live"], ["UNKNOWN", "UNVERIFIABLE", "track2b.prior_attempt_unknown"]] as const) {
      const x402 = record(state, 1, { rail: "x402" });
      for (const attempts of [[tempo, x402], [x402, tempo]]) {
        expect(decide({ sealed: true, reserved: false, attempts })).toEqual({ decision: "HOLD", couldPayTwice: true, autoRetry: false, inventoryBlocks: [], blockingAttempts: [x402], outcome, reasonCode });
      }
    }
  });

  it("takes two ids of one rail as one job when only the case of ASCII letters differs, and no other two", () => {
    const shared = (a: Partial<AttemptRecord>, b: Partial<AttemptRecord>): boolean => {
      const answers = [[a, b], [b, a]].map((pair) => decide({ sealed: true, reserved: false, attempts: pair.map((over, at) => record("CLEAR", at, over)) }).inventoryBlocks.includes("attempts_share_job"));
      expect(answers[0]).toBe(answers[1]);
      return answers[0]!;
    };
    const spellings = ["job", "joB", "jOb", "jOB", "Job", "JoB", "JOb", "JOB"];
    for (const jobId of spellings) for (const other of spellings) for (const rail of RAILS) for (const next of RAILS) expect(shared({ rail, jobId }, { rail: next, jobId: other })).toBe(rail === next);
    // Each letter at each place of the longest id, and each character an id can have beside every other.
    for (let at = 0; at < 64; at += 1) for (const letter of "abcdefghijklmnopqrstuvwxyz") {
      const id = (c: string): string => "0".repeat(at) + c + "0".repeat(63 - at);
      expect(shared({ jobId: id(letter) }, { jobId: id(letter.toUpperCase()) })).toBe(true);
      expect(shared({ jobId: id(letter) }, { jobId: id("1") })).toBe(false);
    }
    const characters = Array.from("ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789._:-");
    for (const a of characters) for (const b of characters) expect(shared({ jobId: `x${a}` }, { jobId: `x${b}` }), a + b).toBe(a.toLowerCase() === b.toLowerCase());
    for (const other of ["job1", "jo", "ob", "jobs", "xjob", "bjo"]) expect(shared({ jobId: "job" }, { jobId: other })).toBe(false);
    // An attempt with no envelope has no job id, and shares none.
    expect(shared({ jobId: null }, { jobId: null })).toBe(false);
    expect(shared({ jobId: null }, { jobId: "null" })).toBe(false);
    // A rail and an id that run together read as another pair.
    expect(shared({ rail: "flop", jobId: "x\",\"y" }, { rail: "flop\",\"x", jobId: "y" })).toBe(false);
    expect(shared({ rail: "flop", jobId: "xjob" }, { rail: "flopx", jobId: "job" })).toBe(false);
  });

  it("blocks on any word that is not CLEAR, and names it unknown", () => {
    for (const state of ["", "clear", "Clear", "CLEAR ", "paid", "live", "OTHER", "constructor", "__proto__", "null"]) {
      const other = record(state, 1);
      expect(decide({ sealed: true, reserved: false, attempts: [record("CLEAR", 0), other] })).toEqual({
        decision: "HOLD", couldPayTwice: true, autoRetry: false, inventoryBlocks: [], blockingAttempts: [other], outcome: "UNVERIFIABLE", reasonCode: "track2b.prior_attempt_unknown",
      });
    }
  });

  it("finds one attempt that is not clear at any place of a long list, and lists every one in order", () => {
    for (const length of [9, 16, 32, 64]) {
      const clear = Array.from({ length }, (_, at) => record("CLEAR", at));
      function* calls(): Generator<readonly [boolean, boolean, AttemptRecord[]]> {
        for (const [sealed, reserved] of FLAGS) {
          yield [sealed, reserved, clear];
          for (const state of STATES) yield [sealed, reserved, clear.map((one) => ({ ...one, state }))];
          for (let at = 0; at < length; at += 1) for (const state of ["PAID", "LIVE", "UNKNOWN", "OTHER"]) yield [sealed, reserved, clear.map((one, n) => (n === at ? { ...one, state } : one))];
          for (let at = 0; at < length; at += 1) yield [sealed, reserved, clear.map((one, n) => (n === at ? { ...one, jobId: `TASK${(at + 1) % length}` } : one))];
        }
      }
      expect(wrong(calls())).toEqual({ tried: 4 * (5 + 5 * length), faults: [] });
    }
    const many = Array.from({ length: 20_000 }, (_, at) => record("CLEAR", at));
    expect(decide({ sealed: true, reserved: false, attempts: many }).decision).toBe("ELIGIBLE_FOR_OWNER_REVIEW");
    expect(decide({ sealed: true, reserved: false, attempts: [...many, record("CLEAR", 0)] }).inventoryBlocks).toEqual(["attempts_share_job"]);
  });

  it("changes nothing it is given, and gives the same answer twice", () => {
    const attempts = Object.freeze([record("PAID", 0), record("CLEAR", 1), record("LIVE", 2)].map((one) => Object.freeze(one)));
    const given = Object.freeze({ sealed: false, reserved: true, attempts });
    const first = decide(given);
    expect(decide(given)).toEqual(first);
    expect(first.blockingAttempts).toEqual([attempts[0], attempts[2]]);
    expect(first.inventoryBlocks).toEqual(["reserved_while_could_pay_twice", "inventory_unsealed", "already_reserved"]);
  });
});

describe("the records of an inventory and its envelopes", () => {
  const checked = ({ digest, envelope }: Stored): CheckedEnvelope => ({ digest, envelope: envelope as unknown as CheckedEnvelope["envelope"] });
  const records = (attempts: readonly unknown[], given: readonly Stored[]): unknown => attemptRecords(attempts as readonly InventoryAttempt[], given.map(checked));

  it("have eight fields each, in the order of the inventory, whatever the order of the envelopes", () => {
    const envelopes = ROWS.map((row) => stored(row, `job-${row}`));
    const attempts = [...envelopes.map((one) => listed(`a${one.row}`, one)), unread("none", "tempo"), unread("none-2")];
    const wanted = { ok: true, records: attempts.map((one) => recordOf(one, envelopes)) };
    expect(records(attempts, envelopes)).toEqual(wanted);
    expect(records(attempts, [...envelopes].reverse())).toEqual(wanted);
    for (const one of wanted.records) expect(Object.keys(one).sort()).toEqual(TRACK2B_RULES.outputKeys.attempt);
  });

  it("are refused for an envelope that is missing, left over, given twice or of another rail", () => {
    const [a, b] = [stored(2, "x"), stored(3, "y")];
    const schema = { ok: false, code: 4, reason: "track2b: schema" };
    expect(records([listed("1", a), listed("2", b)], [b, a])).toMatchObject({ ok: true });
    for (const [attempts, given] of [
      [[listed("1", a)], []], [[listed("1", a)], [b]], [[listed("1", a), listed("2", b)], [a]], [[listed("1", a), listed("2", b)], [b]],
      [[], [a]], [[unread("1")], [a]], [[listed("1", a)], [a, b]], [[listed("1", a)], [b, a]],
      [[listed("1", a)], [a, a]], [[listed("1", a), listed("2", b)], [a, b, a]],
      [[listed("1", a), { ...listed("2", a) }], [a]],
      [[{ ...listed("1", a), rail: "x402" }], [a]], [[listed("1", a), { ...listed("2", b), rail: "tempo" }], [a, b]],
    ] as const) expect(records(attempts, given)).toEqual(schema);
  });

  it("are an internal fault for a verdict that is not in the table, once every envelope has its attempt", () => {
    const good = stored(2, "x");
    const odd = (over: object): Stored => ({ ...good, digest: "0".repeat(64), envelope: { ...good.envelope, ...over } });
    const internal = { ok: false, code: 1, reason: "track2b: internal" };
    for (const over of [{ verdict: "COULD_PAY_TWICE" }, { verdictBasis: "open" }, { verdictBasis: "CLEAR" }, { verdict: null, verdictBasis: null }, { verdict: undefined }]) {
      const one = odd(over);
      expect(records([listed("1", one)], [one])).toEqual(internal);
      expect(records([listed("0", good), listed("1", one), unread("2")], [one, good])).toEqual(internal);
      const inventory = { v: "gs-retry-inventory/1", invocationId: "order-7", sealed: true, reserved: false, sha256: sha256("inventory") } as const;
      expect(retryLine({ ...inventory, attempts: [listed("1", one) as InventoryAttempt] }, [checked(one)])).toEqual(internal);
      expect(retryLine({ ...inventory, attempts: [listed("0", good) as InventoryAttempt] }, [checked(good)])).toMatchObject({ ok: true });
      // A fault of the binding is named first, before or after it in the list.
      expect(records([listed("1", one), { ...listed("0", good), rail: "x402" }], [one, good])).toEqual({ ok: false, code: 4, reason: "track2b: schema" });
      expect(records([listed("1", one)], [one, good])).toEqual({ ok: false, code: 4, reason: "track2b: schema" });
    }
  });
});
