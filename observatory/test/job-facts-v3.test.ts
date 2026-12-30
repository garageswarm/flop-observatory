// The version 3 accumulator, rule by rule: which contradictions and holds each list of events gives,
// always as the whole list, and the row that follows.
import { describe, expect, it } from "vitest";
import { accumulateV3, cellsOf, type AccumulatedV3 } from "../src/job-facts-v3.js";
import { CHANNEL, MAX, OTHER, REFUND, ZEROS, refunded, seen, settled, settlement, type Json, type Parts } from "./helpers/job-v3-events.js";

const names = (events: readonly unknown[]): string[] => [...accumulateV3(events).contradictions].sort();
const holds = (events: readonly unknown[]): string[] => [...accumulateV3(events).holds].sort();
const cells = (events: readonly unknown[]) => cellsOf("observed", events, "fixture_trusted");
const S = [settled()], R = [refunded()];

const NOTHING = { finished: false, paidTo: null, paidRaw: null, grossSettledRaw: null, feesRaw: null, terminal: null, needsChecking: true };
const held = (hold: string, state: string | null) => ({ ...NOTHING, hold, checkReason: hold, state });

describe("contradictions", () => {
  it.each<[string, Json[], string[]]>([
    ["a height below the highest one", [seen(11, "Open"), seen(10, "Open")], ["height-regress"]],
    ["a height below the highest one but not below the last", [seen(30, "Open"), seen(10, "Open"), seen(20, "Open")], ["height-regress"]],
    ["one height twice", [seen(10, "Open"), seen(10, "Open")], []],
    ["another channel", [seen(10, "Open"), seen(11, "Open", [], { id: OTHER })], ["identity-change"]],
    ["another expiry", [seen(10, "Open"), seen(11, "Open", [], { expiry: "99" })], ["identity-change"]],
    ["another escrow", [seen(10, "Open"), seen(11, "Open", [], { escrow: "51" })], ["identity-change"]],
    ["open and closed at one height", [seen(10, "Open"), seen(10, "Closed")], ["same-height-open-closed"]],
    ["open after closed", [seen(10, "Closed"), seen(11, "Open")], ["open-after-closed"]],
    ["open after a receipt", [seen(10, "Open", S), seen(11, "Open")], ["open-after-terminal"]],
    ["open beside a receipt at one height", [seen(10, "Open", S), seen(10, "Open")], ["open-after-terminal"]],
    ["a receipt beside an earlier open view at one height", [seen(10, "Open"), seen(10, "Open", S)], ["open-after-terminal"]],
    ["a receipt on a lone open view", [seen(10, "Open", S)], []],
    ["two receipts in one event", [seen(10, "Closed", [settled(), settled()])], ["receipt-count"]],
    ["a receipt for another channel", [seen(10, "Closed", [settled(undefined, { channelId: OTHER })])], ["receipt-mismatch"]],
    ["a refund for another channel", [seen(10, "Open"), seen(101, "Closed", [refunded("50", { channelId: OTHER })])], ["receipt-mismatch"]],
    ["a refund below the escrow", [seen(10, "Open"), seen(101, "Closed", [refunded("49")])], ["receipt-mismatch"]],
    ["a refund at expiry", [seen(10, "Open"), seen(100, "Closed", R)], ["early-refund"]],
    ["a refund one block after expiry", [seen(10, "Open"), seen(101, "Closed", R)], []],
    ["a settlement at expiry", [seen(10, "Open"), seen(100, "Closed", S)], []],
    ["a settlement after expiry", [seen(10, "Open"), seen(101, "Closed", S)], ["settle-after-expiry"]],
    ["a lone closed settlement after expiry", [seen(101, "Closed", S)], ["settle-after-expiry"]],
    ["an open settlement after expiry", [seen(101, "Open", S)], ["settle-after-expiry"]],
    ["a settlement on a closed view after an open one", [seen(10, "Open"), seen(20, "Closed", S)], []],
    ["the same settlement again", [seen(10, "Closed", S), seen(20, "Closed", S)], []],
    ["a refund after a settlement", [seen(10, "Open"), seen(20, "Closed", S), seen(101, "Closed", R)], ["terminal-conflict"]],
    ["a settlement after a refund", [seen(10, "Open"), seen(101, "Closed", R), seen(102, "Closed", S)], ["settle-after-expiry", "terminal-conflict"]],
    ["a refund with no open view", [seen(101, "Closed", R)], ["refund-without-open"]],
    ["a refund whose open view is at its own height", [seen(101, "Open"), seen(101, "Closed", R)], ["open-after-terminal", "refund-without-open", "same-height-open-closed"]],
    ["a refund on an open view", [seen(101, "Open", R)], []],
    ["a refund twice", [seen(10, "Open"), seen(101, "Closed", R), seen(102, "Closed", R)], ["refund-repeated"]],
  ])("%s", (_name, events, want) => {
    expect(names(events)).toEqual(want);
    if (want.length > 0) expect(cells(events)).toMatchObject({ ...NOTHING, hold: "reconcile", checkReason: "reconcile" });
  });

  it("adds up all four parts of a settlement, exactly", () => {
    const parts = (at: number, value: string): Parts => ["40", "7", "2", "1"].map((part, i) => (i === at ? value : part)) as unknown as Parts;
    for (const [at, near] of [["39", "41"], ["6", "8"], ["1", "3"], ["0", "2"]].entries()) {
      for (const value of near) expect(names([seen(10, "Closed", [settled(parts(at, value))])]), `${at} ${value}`).toEqual(["receipt-mismatch"]);
    }
    const large = (BigInt(MAX) - 3n).toString();
    expect(names([seen(10, "Closed", [settled([large, "1", "1", "1"])], { escrow: MAX })])).toEqual([]);
    expect(names([seen(10, "Closed", [settled([large, "1", "1", "2"])], { escrow: MAX })])).toEqual(["receipt-mismatch"]);
  });

  it("tells two settlements apart by every one of their fields, and two refunds by theirs", () => {
    for (const parts of [["39", "8", "2", "1"], ["39", "7", "3", "1"], ["39", "7", "2", "2"], ["40", "6", "3", "1"], ["40", "6", "2", "2"], ["40", "7", "1", "2"]] as const) {
      expect(names([seen(10, "Closed", S), seen(20, "Closed", [settled(parts)])]), parts.join()).toEqual(["terminal-conflict"]);
    }
    // One field alone cannot differ without the escrow.
    for (const parts of [["41", "7", "2", "1"], ["40", "8", "2", "1"], ["40", "7", "3", "1"], ["40", "7", "2", "2"]] as const) {
      expect(names([seen(10, "Closed", S), seen(20, "Closed", [settled(parts)], { escrow: "51" })]), parts.join()).toEqual(["identity-change", "terminal-conflict"]);
    }
    const other = [settled(undefined, { channelId: OTHER })];
    expect(names([seen(10, "Closed", S), seen(20, "Closed", other, { id: OTHER })])).toEqual(["identity-change", "terminal-conflict"]);
    const more = seen(102, "Closed", [refunded("51")], { escrow: "51" });
    expect(names([...REFUND, more])).toEqual(["identity-change", "refund-repeated", "terminal-conflict"]);
  });

  it("records no receipt that does not fit, and holds none of the later rules against it", () => {
    const misfits: [string, Json[]][] = [
      ["receipt-count", [settled(), refunded()]], ["receipt-count", [refunded(), refunded()]],
      ["receipt-mismatch", [settled(["39", "7", "2", "1"])]], ["receipt-mismatch", [settled(undefined, { channelId: OTHER })]],
      ["receipt-mismatch", [refunded("49")]], ["receipt-mismatch", [refunded("50", { channelId: OTHER })]],
    ];
    for (const [rule, receipts] of misfits) {
      const late = accumulateV3([seen(101, "Open", receipts)]);
      expect([...late.contradictions]).toEqual([rule]);
      expect(late.facts.map(({ terminal }) => terminal)).toEqual([null]);
      // At one height with an open view, and followed by a closed view with nothing to rest on.
      const all = accumulateV3([seen(20, "Open"), seen(20, "Closed", receipts), seen(21, "Closed")]);
      expect([...all.contradictions].sort()).toEqual([rule, "same-height-open-closed"].sort());
      expect([...all.holds]).toEqual(["closed-no-receipt"]);
    }
  });
});

describe("holds", () => {
  it.each<[string, unknown[], string[]]>([
    ["a closed view with no receipt", [seen(10, "Closed")], ["closed-no-receipt"]],
    ["a closed view after a receipt", [seen(10, "Closed", S), seen(11, "Closed")], []],
    ["a closed view at the height of a receipt", [seen(10, "Closed", S), seen(10, "Closed")], ["closed-no-receipt"]],
    ["a receipt after a closed view without one", [seen(10, "Closed"), seen(11, "Closed", S)], ["closed-no-receipt"]],
    ["an open view at expiry", [seen(100, "Open")], []],
    ["an open view after expiry", [seen(101, "Open")], ["expired-open"]],
    ["a closed view after expiry", [seen(10, "Closed", S), seen(101, "Closed")], []],
    ["an unreadable event", [null, ...settlement()], ["unreadable"]],
  ])("%s", (_name, events, want) => {
    expect(names(events)).toEqual([]);
    expect(holds(events)).toEqual(want);
    if (want.length > 0) expect(cells(events)).toMatchObject(held(want[0]!, cells(events).state));
  });

  it("names the first of closed-no-receipt, unreadable and expired-open", () => {
    const open = seen(101, "Open"), closed = seen(102, "Closed");
    expect(cells([null, open, closed])).toEqual(held("closed-no-receipt", "Closed"));
    expect(cells([open, null])).toEqual(held("unreadable", "Open"));
    expect(cells([open])).toEqual(held("expired-open", "Open"));
    expect(cells([null])).toEqual(held("unreadable", null));
  });

  it("lifts expired-open only for a refund above every expired open view", () => {
    const refundAt = (h: number) => seen(h, "Closed", R);
    expect(cells([seen(101, "Open"), refundAt(102)])).toMatchObject({ finished: true, paidTo: "buyer", hold: null });
    expect(cells([seen(101, "Open"), seen(102, "Open"), refundAt(103)])).toMatchObject({ finished: true });
    expect(holds([seen(101, "Open"), refundAt(102)])).toEqual(["expired-open"]);
    for (const events of [[seen(101, "Open", R)], [seen(10, "Open"), seen(101, "Open", R)]]) expect(cells(events)).toEqual(held("expired-open", "Closed"));
    // It lifts nothing else.
    expect(cells([null, seen(101, "Open"), refundAt(102)])).toEqual(held("unreadable", "Closed"));
    // A settlement never lifts it: the contradiction comes first.
    expect(cells([seen(101, "Open"), seen(102, "Closed", S)])).toEqual(held("reconcile", "Closed"));
  });
});

describe("one pass", () => {
  it("only ever adds: every shorter list keeps its facts, contradictions and holds", () => {
    const events = [seen(101, "Open"), null, seen(10, "Closed"), seen(102, "Closed", R), seen(102, "Closed", [settled(), settled()]), seen(103, "Open", S), ...settlement()];
    const steps: AccumulatedV3[] = events.map((_, at) => accumulateV3(events.slice(0, at + 1)));
    const last = steps.at(-1)!;
    for (const step of steps) {
      expect(last.facts.slice(0, step.facts.length)).toEqual(step.facts);
      for (const name of step.contradictions) expect(last.contradictions).toContain(name);
      for (const name of step.holds) expect(last.holds).toContain(name);
    }
    expect(last.facts).toHaveLength(events.length - 1);
  });

  it("does not let an unreadable event set the channel or the height", () => {
    const bad = seen(99, "Open", [], { id: OTHER, extra: 1 });
    expect(names([bad, ...settlement()])).toEqual([]);
  });
});

describe("rows", () => {
  const SETTLED = "ComputeChannel.Settled";
  const fees = (validator: string, audit: string, burned: string) => ({ validator, audit, burned });

  it("shows the miner's own part of a settlement as paid, and the whole as the gross", () => {
    expect(cells(settlement())).toEqual({
      finished: true, paidTo: "miner", paidRaw: "40", grossSettledRaw: "50", feesRaw: fees("7", "2", "1"), terminal: SETTLED,
      hold: null, checkReason: null, needsChecking: false, state: "Closed",
    });
    expect(cells(settlement(["1", "0", "0", "0"], "1"))).toMatchObject({ finished: true, paidRaw: "1", grossSettledRaw: "1", feesRaw: fees("0", "0", "0") });
  });

  it("finishes nothing when fees or a burn took all of a settlement", () => {
    for (const parts of [["0", "1", "0", "0"], ["0", "0", "1", "0"], ["0", "0", "0", "1"]] as const) {
      expect(cells(settlement(parts, "1"))).toEqual({
        finished: false, paidTo: null, paidRaw: "0", grossSettledRaw: "1", feesRaw: fees(parts[1], parts[2], parts[3]), terminal: SETTLED,
        hold: "zero-miner-paid", checkReason: "zero-miner-paid", needsChecking: true, state: "Closed",
      });
    }
  });

  it("finishes a settlement of nothing at all", () => {
    expect(cells(settlement(["0", "0", "0", "0"], "0"))).toEqual({
      finished: true, paidTo: "miner", paidRaw: "0", grossSettledRaw: "0", feesRaw: fees("0", "0", "0"), terminal: SETTLED,
      hold: null, checkReason: null, needsChecking: false, state: "Closed",
    });
  });

  it("shows a refund with no gross and no fees", () => {
    expect(cells(REFUND)).toEqual({
      finished: true, paidTo: "buyer", paidRaw: "50", grossSettledRaw: null, feesRaw: null, terminal: "ComputeChannel.TimedOutRefunded",
      hold: null, checkReason: null, needsChecking: false, state: "Closed",
    });
  });

  it("says closed for a receipt on an open view", () => {
    expect(cells([seen(10, "Open", S)])).toMatchObject({ finished: true, state: "Closed" });
    expect(cells([seen(11, "Open", S), seen(10, "Open")])).toEqual(held("reconcile", "Closed"));
    expect(cells([seen(11, "Open"), seen(10, "Open")])).toEqual(held("reconcile", "Open"));
  });

  it("ends nothing without the exact word fixture_trusted, whatever else finality holds", () => {
    const U = "UNKNOWN";
    const unknown = { finished: U, paidTo: U, paidRaw: U, grossSettledRaw: U, feesRaw: U, terminal: U, hold: null, checkReason: "finality", needsChecking: true, state: null };
    for (const events of [settlement(), settlement(["0", "1", "0", "0"], "1"), settlement(["0", "0", "0", "0"], "0"), REFUND]) {
      for (const finality of [undefined, null, "RPC_REPORTED", "Fixture_trusted", "fixture_trusted ", "", true, 1, 0, [], {}, ["fixture_trusted"]]) {
        expect(cellsOf("observed", events, finality)).toEqual(unknown);
      }
    }
  });

  it("reads the first row that fits: a claim, nothing, a contradiction, a hold and an open view all come before finality", () => {
    for (const finality of ["fixture_trusted", "RPC_REPORTED", undefined]) {
      const row = (events: readonly unknown[], origin: "observed" | "asserted" = "observed") => cellsOf(origin, events, finality);
      expect(row([], "asserted")).toEqual({ ...NOTHING, hold: null, checkReason: "asserted", state: null });
      expect(row(settlement(), "asserted")).toEqual({ ...NOTHING, hold: null, checkReason: "asserted", state: null });
      expect(row([])).toEqual({ ...NOTHING, hold: null, checkReason: "missing", state: null });
      expect(row([null, seen(101, "Closed", S)])).toEqual(held("reconcile", "Closed"));
      expect(row([null, ...settlement()])).toEqual(held("unreadable", "Closed"));
      expect(row([seen(100, "Open")])).toEqual({ ...NOTHING, hold: null, checkReason: "open-view", state: "Open" });
    }
  });
});

describe("what an event must look like", () => {
  const good = settlement();
  /** The settlement with one change to its last event. */
  const changed = (change: (event: Json, channel: Json, receipt: Json) => void): unknown[] => {
    const [first, last] = structuredClone(good) as [Json, Json];
    change(last, last.channel as Json, (last.receipts as Json[])[0]!);
    return [first, last];
  };
  const refundWith = (over: Json): unknown[] => [seen(10, "Open"), seen(101, "Closed", [refunded("50", over)])];
  const unreadable = (events: readonly unknown[], label: string): void => expect(cells(events), label).toEqual(held("unreadable", "Open"));

  it("takes every number as a canonical decimal string inside its limit", () => {
    const wrong = [10, "", "00", "01", "+1", "-1", "1.0", "1e1", " 1", "1 ", "1\n", "0x1", "\u0661", null, true, ["1"], {}, "1n"];
    for (const value of [...wrong, "4294967296"]) {
      unreadable(changed((event) => { event.now = value; }), `now ${JSON.stringify(value)}`);
      unreadable(changed((_event, channel) => { channel.expiry = value; }), `expiry ${JSON.stringify(value)}`);
    }
    for (const value of [...wrong, (1n << 128n).toString()]) {
      unreadable(changed((_event, channel) => { channel.escrow = value; }), `escrow ${JSON.stringify(value)}`);
      for (const key of ["minerPaid", "validatorFee", "auditFee", "burned"]) {
        unreadable(changed((_event, _channel, receipt) => { receipt[key] = value; }), `${key} ${JSON.stringify(value)}`);
      }
      unreadable(refundWith({ refunded: value }), `refunded ${JSON.stringify(value)}`);
    }
    const limit = "4294967295";
    expect(cells([seen(Number(limit), "Closed", S, { expiry: limit })])).toMatchObject({ finished: true });
  });

  it("takes only these keys, all of them", () => {
    const parts: [string, (event: Json, channel: Json, receipt: Json) => Json, string[]][] = [
      ["event", (event) => event, ["now", "channel", "receipts"]],
      ["channel", (_event, channel) => channel, ["id", "state", "expiry", "escrow"]],
      ["receipt", (_event, _channel, receipt) => receipt, ["name", "channelId", "minerPaid", "validatorFee", "auditFee", "burned"]],
    ];
    for (const [label, pick, keys] of parts) {
      for (const key of keys) {
        unreadable(changed((...all) => { delete pick(...all)[key]; }), `${label} without ${key}`);
        unreadable(changed((...all) => { pick(...all)[key] = null; }), `${label} with null ${key}`);
      }
      unreadable(changed((...all) => { pick(...all).extra = "0"; }), `${label} with a further key`);
    }
    unreadable(changed((_event, _channel, receipt) => { receipt.buyerRefund = "0"; }), "a buyer refund in a settlement");
    for (const key of ["amount", "minerPaid"]) unreadable(refundWith({ [key]: "50" }), `a refund with ${key}`);
    for (const event of [null, [], "x", 1, {}]) unreadable([seen(10, "Open"), event], `event ${JSON.stringify(event)}`);
    for (const receipts of [{}, "", { length: 0 }, [null], [[]], ["x"], [settled(), {}]]) {
      unreadable(changed((event) => { event.receipts = receipts; }), `receipts ${JSON.stringify(receipts)}`);
    }
  });

  it("takes a channel id only as 0x and 64 lower case hex digits that are not all zeros, and a well formed other id as a mismatch", () => {
    for (const id of [null, 1, "", "0x01", CHANNEL.slice(0, -1), CHANNEL + "1", CHANNEL.slice(2), "0x" + "AB".repeat(32), "0X" + "11".repeat(32), CHANNEL + "\n", " " + CHANNEL, ZEROS]) {
      unreadable(changed((_event, channel) => { channel.id = id; }), `id ${JSON.stringify(id)}`);
      unreadable(changed((_event, _channel, receipt) => { receipt.channelId = id; }), `channelId ${JSON.stringify(id)}`);
      unreadable(refundWith({ channelId: id }), `refund channelId ${JSON.stringify(id)}`);
    }
    expect(names(changed((_event, _channel, receipt) => { receipt.channelId = OTHER; }))).toEqual(["receipt-mismatch"]);
    // One digit that is not 0, at either end, is enough.
    for (const id of ["0x" + "0".repeat(63) + "1", "0x1" + "0".repeat(63)]) {
      expect(cells([seen(10, "Open", [], { id }), seen(20, "Closed", [settled(undefined, { channelId: id })], { id })])).toMatchObject({ finished: true });
    }
  });

  it("takes the two states and the two full receipt names only, each with its own keys", () => {
    for (const state of ["open", "Settling", "PendingAck", "", null]) unreadable(changed((_event, channel) => { channel.state = state; }), `state ${state}`);
    for (const name of ["Settled", "ComputeChannel.settled", "ComputeChannel.TimedOutRefunded", "ComputeChannel.DegradedRefunded", "", null]) {
      unreadable(changed((_event, _channel, receipt) => { receipt.name = name; }), `settled ${name}`);
    }
    for (const name of ["TimedOutRefunded", "ComputeChannel.Settled", "ComputeChannel.DegradedRefunded", null]) unreadable(refundWith({ name }), `refund ${name}`);
  });

  it("never reads a version 1 receipt, alone or beside a good one", () => {
    for (const name of ["ComputeChannel.Settled", "ComputeChannel.TimedOutRefunded", "Settled"]) {
      const first = { name, channelId: CHANNEL, amount: "50" };
      for (const receipts of [[first], [first, settled()], [settled(), first]]) unreadable(changed((event) => { event.receipts = receipts; }), name);
      expect(cells([seen(5, "Closed", [first]), seen(20, "Closed", S)])).toEqual(held("unreadable", "Closed"));
      expect(cells([seen(20, "Closed", S), seen(21, "Closed", [first])])).toEqual(held("unreadable", "Closed"));
    }
  });
});
