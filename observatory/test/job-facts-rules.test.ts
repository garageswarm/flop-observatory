import { describe, expect, it } from "vitest";
import { accumulate, verdictOf, type ContradictionName, type Verdict } from "../src/job-facts.js";

const CH = "0x" + "1".repeat(64);
const CH2 = "0x" + "2".repeat(64);

function ev(
  h: number,
  state: "Open" | "Closed",
  receipts: readonly { kind: "S" | "R"; amount?: string; channelId?: string }[] = [],
  escrow = "50",
  expiry = "100",
  id = CH,
) {
  return {
    now: String(h),
    channel: { id, state, expiry, escrow },
    receipts: receipts.map((receipt) => ({
      name: receipt.kind === "S" ? "ComputeChannel.Settled" : "ComputeChannel.TimedOutRefunded",
      channelId: receipt.channelId ?? id,
      amount: receipt.amount ?? escrow,
    })),
  };
}

function names(events: readonly unknown[]): ReadonlySet<ContradictionName> {
  return accumulate(events).contradictions;
}

function row(events: readonly unknown[], finality: unknown = "fixture_trusted", origin: "observed" | "asserted" = "observed"): Verdict {
  return verdictOf(origin, events, finality);
}

describe("fact rules", () => {
  it("flags a height below the top", () => {
    expect(names([ev(20, "Open"), ev(10, "Open")]).has("height-regress")).toBe(true);
  });

  it("flags an id, expiry or escrow change", () => {
    expect(names([ev(10, "Open"), ev(11, "Open", [], "49")]).has("identity-change")).toBe(true);
    expect(names([ev(10, "Open"), ev(11, "Open", [], "50", "200")]).has("identity-change")).toBe(true);
    expect(names([ev(10, "Open"), ev(11, "Open", [], "50", "100", CH2)]).has("identity-change")).toBe(true);
  });

  it("flags both states at one height", () => {
    expect(names([ev(10, "Open"), ev(10, "Closed")]).has("same-height-open-closed")).toBe(true);
  });

  it("flags an open view after a closed view", () => {
    expect(names([ev(10, "Closed"), ev(11, "Open")]).has("open-after-closed")).toBe(true);
  });

  it("flags an open view after a terminal", () => {
    expect(names([ev(10, "Open", [{ kind: "S" }]), ev(11, "Open")]).has("open-after-terminal")).toBe(true);
    expect(names([ev(10, "Open"), ev(10, "Open", [{ kind: "S" }])]).has("open-after-terminal")).toBe(true);
  });

  it("flags more than one receipt", () => {
    expect(names([ev(10, "Closed", [{ kind: "S" }, { kind: "S" }])]).has("receipt-count")).toBe(true);
  });

  it("flags a receipt whose channel or amount differs", () => {
    expect(names([ev(10, "Open", [{ kind: "S", amount: "49" }])]).has("receipt-mismatch")).toBe(true);
    expect(names([ev(10, "Closed", [{ kind: "S", channelId: CH2 }])]).has("receipt-mismatch")).toBe(true);
  });

  it("flags a refund at or below expiry", () => {
    expect(names([ev(10, "Open"), ev(11, "Closed", [{ kind: "R" }])]).has("early-refund")).toBe(true);
  });

  it("flags a settle on an open view above expiry", () => {
    expect(names([ev(101, "Open", [{ kind: "S" }])]).has("settle-on-expired-open")).toBe(true);
  });

  it("flags a settle on a closed view after an open view with no terminal", () => {
    expect(names([ev(10, "Open"), ev(11, "Closed", [{ kind: "S" }])]).has("settle-after-open")).toBe(true);
  });

  it("flags a terminal that differs from one already recorded", () => {
    expect(names([
      ev(10, "Open", [{ kind: "S" }]),
      ev(102, "Closed", [{ kind: "R" }]),
    ]).has("terminal-conflict")).toBe(true);
  });

  it("flags a refund on a closed view with no earlier open view", () => {
    expect(names([ev(102, "Closed", [{ kind: "R" }])]).has("refund-without-open")).toBe(true);
  });

  it("flags a second refund", () => {
    expect(names([
      ev(10, "Open"),
      ev(102, "Closed", [{ kind: "R" }]),
      ev(103, "Closed", [{ kind: "R" }]),
    ]).has("refund-repeated")).toBe(true);
  });

  it("keeps a closed view with no receipt", () => {
    expect(accumulate([ev(10, "Closed")]).holds.has("closed-no-receipt")).toBe(true);
    expect(row([ev(10, "Closed")])).toEqual([false, null, null, null, "closed-no-receipt", "closed-no-receipt", true, "Closed"]);
  });

  it("keeps an unreadable event", () => {
    const bad = ev(10, "Closed", [{ kind: "S" }]);
    bad.now = "010";
    expect(accumulate([bad]).holds.has("unreadable")).toBe(true);
    expect(row([bad])).toEqual([false, null, null, null, "unreadable", "unreadable", true, null]);
  });

  it("keeps an open view above expiry", () => {
    expect(accumulate([ev(101, "Open")]).holds.has("expired-open")).toBe(true);
    expect(row([ev(101, "Open")])).toEqual([false, null, null, null, "expired-open", "expired-open", true, "Open"]);
  });

  it("lifts an expired open view only when every terminal is strictly above it", () => {
    expect(row([ev(101, "Open"), ev(102, "Closed", [{ kind: "R" }])])).toEqual([
      true, "buyer", "50", "ComputeChannel.TimedOutRefunded", null, null, false, "Closed",
    ]);
    expect(row([ev(101, "Open"), ev(102, "Closed", [{ kind: "R" }])], "RPC_REPORTED")).toEqual([
      "UNKNOWN", "UNKNOWN", "UNKNOWN", "UNKNOWN", null, "finality", true, null,
    ]);
    expect(row([ev(101, "Open", [{ kind: "R" }])])).toEqual([
      false, null, null, null, "expired-open", "expired-open", true, "Closed",
    ]);
    expect(row([ev(101, "Open"), ev(102, "Closed"), ev(103, "Closed", [{ kind: "R" }])])).toEqual([
      false, null, null, null, "closed-no-receipt", "closed-no-receipt", true, "Closed",
    ]);
    expect(row([ev(101, "Open"), ev(102, "Closed", [{ kind: "S" }])])[4]).toBe("reconcile");
  });

  it("returns the asserted row before it reads events", () => {
    expect(row([ev(10, "Closed", [{ kind: "S" }])], "fixture_trusted", "asserted")).toEqual([
      false, null, null, null, null, "asserted", true, null,
    ]);
  });

  it("returns the missing row when a job has no events", () => {
    expect(row([])).toEqual([false, null, null, null, null, "missing", true, null]);
  });

  it("returns the reconcile row when any contradiction is recorded", () => {
    expect(row([ev(20, "Open"), ev(10, "Open")])).toEqual([
      false, null, null, null, "reconcile", "reconcile", true, "Open",
    ]);
  });

  it("returns the open view row when no terminal was recorded", () => {
    expect(row([ev(10, "Open")])).toEqual([false, null, null, null, null, "open-view", true, "Open"]);
  });

  it("returns unknown when finality is not the trusted fixture", () => {
    const events = [ev(10, "Open", [{ kind: "S" }])];
    const unknown: Verdict = ["UNKNOWN", "UNKNOWN", "UNKNOWN", "UNKNOWN", null, "finality", true, null];
    expect(verdictOf("observed", events, undefined)).toEqual(unknown);
    expect(row(events, null)).toEqual(unknown);
    expect(row(events, "RPC_REPORTED")).toEqual(unknown);
  });

  it("pays the miner for one trusted settle", () => {
    expect(row([ev(10, "Open", [{ kind: "S" }])])).toEqual([
      true, "miner", "50", "ComputeChannel.Settled", null, null, false, "Closed",
    ]);
  });

  it("pays the buyer for one trusted refund above an expired open view", () => {
    expect(row([ev(101, "Open"), ev(102, "Closed", [{ kind: "R" }])])).toEqual([
      true, "buyer", "50", "ComputeChannel.TimedOutRefunded", null, null, false, "Closed",
    ]);
  });
});
