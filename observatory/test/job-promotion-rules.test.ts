import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { projectCases } from "../src/job-case.js";
import { accumulate } from "../src/job-facts.js";
import { reconcileDocument } from "../src/job-reconcile.js";

const CHANNEL = "0x" + "11".repeat(32);
const OTHER = "0x" + "22".repeat(32);

interface CaseRow {
  id: string;
  title: string;
  kind: string;
  input: Record<string, unknown>;
  expected: Record<string, unknown>;
}

interface CaseDoc {
  v: string;
  cases: CaseRow[];
}

function cases(): CaseDoc {
  return JSON.parse(readFileSync(new URL("./job-cases.json", import.meta.url), "utf8")) as CaseDoc;
}

function withCase(id: string, change: (row: CaseRow) => void): CaseDoc {
  const doc = cases();
  const row = doc.cases.find((item) => item.id === id);
  if (!row) throw new Error("missing case");
  change(row);
  return doc;
}

function channelList(row: CaseRow): Record<string, unknown> {
  const channels = row.input.channels;
  if (!Array.isArray(channels) || channels.length === 0) throw new Error("missing channel");
  const first = channels[0];
  if (!first || typeof first !== "object" || Array.isArray(first)) throw new Error("missing channel");
  return first as Record<string, unknown>;
}

function event(
  now: string,
  state: "Open" | "Closed",
  receipts: readonly { name: string; amount: string; channelId?: string }[],
  escrow = "50",
  expiry = "100",
) {
  return {
    now,
    channel: { id: CHANNEL, state, expiry, escrow },
    receipts: receipts.map((receipt) => ({
      name: receipt.name,
      channelId: receipt.channelId ?? CHANNEL,
      amount: receipt.amount,
    })),
  };
}

function observed(events: readonly unknown[], jobs?: readonly { id: string; origin: string; events: readonly unknown[] }[]) {
  return reconcileDocument({
    v: "job-reconciliation/1",
    jobs: jobs ?? [{ id: "job1", origin: "observed", events }],
  });
}

describe("promotion rule witnesses", () => {
  it("holds a channel for reconcile when one event carries more than eight receipts", () => {
    const many = [];
    for (let i = 0; i < 9; i += 1) {
      many.push({ name: i % 2 === 0 ? "Settled" : "TimedOutRefunded", amount: "50" });
    }
    const report = observed([
      event("10", "Open", many),
      event("11", "Open", [{ name: "Settled", amount: "50" }]),
    ]);
    expect(report.ok).toBe(true);
    if (!report.ok) return;
    expect(report.report.jobs[0]).toMatchObject({
      finished: false,
      paidTo: null,
      paidRaw: null,
      hold: "reconcile",
    });
  });

  it("rejects a leading zero in an amount", () => {
    const report = observed([event("10", "Open", [{ name: "Settled", amount: "050" }])]);
    expect(report.ok).toBe(true);
    if (!report.ok) return;
    // Section 5 item 4. A leading zero makes the event unreadable.
    expect(report.report.jobs[0]).toMatchObject({
      finished: false,
      paidTo: null,
      paidRaw: null,
      hold: "unreadable",
      checkReason: "unreadable",
    });
  });

  it("does not apply an event from an earlier height", () => {
    const report = observed([
      event("20", "Open", []),
      event("10", "Open", [{ name: "Settled", amount: "50" }]),
    ]);
    expect(report.ok).toBe(true);
    if (!report.ok) return;
    expect(report.report.jobs[0]).toMatchObject({
      finished: false,
      paidTo: null,
      paidRaw: null,
    });
  });

  it("does not accept a later view that changes the escrow", () => {
    const report = observed([
      event("10", "Open", []),
      event("11", "Open", [{ name: "Settled", amount: "99" }], "99"),
    ]);
    expect(report.ok).toBe(true);
    if (!report.ok) return;
    expect(report.report.jobs[0]).toMatchObject({
      finished: false,
      paidTo: null,
      paidRaw: null,
    });
  });

  it("does not settle a receipt whose amount differs from the escrow", () => {
    const report = observed([event("10", "Open", [{ name: "Settled", amount: "40" }])]);
    expect(report.ok).toBe(true);
    if (!report.ok) return;
    expect(report.report.jobs[0]).toMatchObject({ finished: false, paidTo: null, paidRaw: null });
  });

  it("does not settle a receipt for a different channel", () => {
    const report = observed([event("10", "Open", [{ name: "Settled", amount: "50", channelId: OTHER }])]);
    expect(report.ok).toBe(true);
    if (!report.ok) return;
    expect(report.report.jobs[0]).toMatchObject({ finished: false, paidTo: null, paidRaw: null });
  });

  it("does not settle after the expiry", () => {
    const report = observed([event("101", "Open", [{ name: "Settled", amount: "50" }])]);
    expect(report.ok).toBe(true);
    if (!report.ok) return;
    expect(report.report.jobs[0]).toMatchObject({
      finished: false,
      paidTo: null,
      paidRaw: null,
      hold: "reconcile",
    });
  });

  it("does not refund before the expiry", () => {
    const report = observed([event("10", "Open", [{ name: "TimedOutRefunded", amount: "50" }])]);
    expect(report.ok).toBe(true);
    if (!report.ok) return;
    expect(report.report.jobs[0]).toMatchObject({ finished: false, paidTo: null, paidRaw: null });
  });

  it("does not refund at the same height as the stored view", () => {
    const report = observed([
      event("50", "Open", [], "50", "40"),
      event("50", "Open", [{ name: "TimedOutRefunded", amount: "50" }], "50", "40"),
    ]);
    expect(report.ok).toBe(true);
    if (!report.ok) return;
    expect(report.report.jobs[0]).toMatchObject({ finished: false, paidTo: null, paidRaw: null });
  });

  it("rejects a repeated job id", () => {
    const report = observed([], [
      { id: "job1", origin: "asserted", events: [] },
      { id: "job1", origin: "asserted", events: [] },
    ]);
    expect(report.ok).toBe(false);
    if (report.ok) return;
    expect(report.problem).toBe("schema");
  });

  it("rejects more than 64 events", () => {
    const events = [];
    for (let i = 1; i <= 65; i += 1) events.push(event(String(i), "Open", [], "50", "1000"));
    const report = observed(events);
    expect(report.ok).toBe(false);
    if (report.ok) return;
    expect(report.problem).toBe("schema");
  });

  it("rejects more than 64 jobs", () => {
    const jobs = [];
    for (let i = 0; i < 65; i += 1) jobs.push({ id: "j" + String(i), origin: "asserted", events: [] });
    const report = observed([], jobs);
    expect(report.ok).toBe(false);
    if (report.ok) return;
    expect(report.problem).toBe("schema");
  });

  it("does not settle an unknown receipt name", () => {
    const report = observed([event("10", "Open", [{ name: "Noted", amount: "50" }])]);
    expect(report.ok).toBe(true);
    if (!report.ok) return;
    expect(report.report.jobs[0]).toMatchObject({ finished: false, paidTo: null, paidRaw: null });
  });

  it("names no payee when a settled channel carries no finality field", () => {
    const result = projectCases(withCase("GS-07", (row) => {
      delete channelList(row).finality;
    }));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const bundle = result.bundles.find((item) => item.report.caseId === "GS-07");
    expect(bundle?.report.subset).toMatchObject({
      payee: "UNKNOWN",
      request_allocation: "UNKNOWN",
      aggregate_payable_atomic: null,
    });
    expect(bundle?.report.subset.settled_channel_count).not.toBe(1);
  });

  it("names no payee when a split case carries no finality field", () => {
    const result = projectCases(withCase("GS-08", (row) => {
      delete row.input.finality;
    }));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const bundle = result.bundles.find((item) => item.report.caseId === "GS-08");
    expect(bundle?.report.subset).toMatchObject({
      payee: "UNKNOWN",
      request_allocation: "UNKNOWN",
      aggregate_payable_atomic: null,
      broker_total_outflow_atomic: null,
    });
  });

  it("counts a settled channel only under the trusted fixture finality", () => {
    const result = projectCases(withCase("GS-07", (row) => {
      channelList(row).finality = "RPC_REPORTED";
    }));
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.problem).toBe("schema");
  });

  it("does not treat a reported finality as a settled channel", () => {
    const result = projectCases(withCase("GS-08", (row) => {
      row.input.finality = "RPC_REPORTED";
    }));
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.problem).toBe("schema");
  });

  it("does not add an open fee to the broker when the payer is the miner", () => {
    const result = projectCases(withCase("GS-08", (row) => {
      row.input.open_fee_payer = "miner";
    }));
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.problem).toBe("schema");
  });

  it("does not call a split matched when the parts differ from the payable", () => {
    const result = projectCases(withCase("GS-08", (row) => {
      row.input.accepted_split_atomic = { A: "1", B: "1" };
      row.expected.request_allocation = "UNKNOWN";
    }));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const bundle = result.bundles.find((item) => item.report.caseId === "GS-08");
    expect(bundle?.report.subset).toMatchObject({ request_allocation: "UNKNOWN" });
  });

  it("does not read a charge or a nonzero amount as a zero amount proof", () => {
    const result = projectCases(withCase("GS-14", (row) => {
      row.input.amount_atomic = "10000";
    }));
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.problem).toBe("schema");
  });

  it("redelivers a stored result only for the authorized customer", () => {
    const result = projectCases(withCase("GS-16", (row) => {
      row.input.retry_same_authorized_customer = false;
      row.expected.after_confirmed = "UNKNOWN";
    }));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const bundle = result.bundles.find((item) => item.report.caseId === "GS-16");
    expect(bundle?.report.subset).toMatchObject({
      next_read: "RECONCILE_T1",
      new_charge_allowed: false,
      after_confirmed: "UNKNOWN",
    });
  });

  it("does not exclude a mint without the sponsor record", () => {
    const result = projectCases(withCase("GS-12", (row) => {
      row.input.sponsored_free_work = "not_confirmed";
      row.expected.campaign_treatment = "UNKNOWN";
    }));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const bundle = result.bundles.find((item) => item.report.caseId === "GS-12");
    expect(bundle?.report.subset).toMatchObject({ campaign_treatment: "UNKNOWN" });
  });

  it("keeps a manifest incomplete when a reported row is not on it", () => {
    const result = projectCases(withCase("GS-18", (row) => {
      row.input.buyer_manifest = ["A", "B"];
      row.input.reported_rows = ["A", "B", "C"];
      row.expected.missing = [];
      row.expected.duplicates = [];
      row.expected.complete_manifest = false;
      row.expected.invoice_accepted = false;
    }));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const bundle = result.bundles.find((item) => item.report.caseId === "GS-18");
    expect(bundle?.report.subset).toMatchObject({ complete_manifest: false, invoice_accepted: false });
  });

  function saved(events: readonly unknown[], finality?: string) {
    const job: Record<string, unknown> = { id: "job1", origin: "observed", events };
    if (finality !== undefined) job.finality = finality;
    return reconcileDocument({ v: "job-reconciliation/1", jobs: [job] });
  }

  function settledRow(finality?: string) {
    return saved([event("10", "Open", [{ name: "ComputeChannel.Settled", amount: "50" }])], finality);
  }

  function expectUnknownSettlement(result: ReturnType<typeof reconcileDocument>) {
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const row = result.report.jobs[0];
    expect(row?.finished).toBe("UNKNOWN");
    expect(row?.paidTo).toBe("UNKNOWN");
    expect(row?.paidRaw).toBe("UNKNOWN");
    expect(row?.terminal).toBe("UNKNOWN");
    expect(row?.needsChecking).toBe(true);
    expect(row?.finished).not.toBe(true);
    expect(row?.paidRaw).not.toBe("50");
    expect(row?.terminal).not.toBe("ComputeChannel.Settled");
    expect(row?.paidTo).not.toBe("miner");
    expect(row?.paidTo).not.toBe("buyer");
  }

  it("returns UNKNOWN for a settled job when finality is missing", () => {
    expectUnknownSettlement(settledRow());
  });

  it("returns UNKNOWN for a settled job when finality is only RPC_REPORTED", () => {
    expectUnknownSettlement(settledRow("RPC_REPORTED"));
  });

  it("does not finish a settled job when the next event is malformed", () => {
    const result = saved([
      event("10", "Open", [{ name: "Settled", amount: "50" }]),
      { now: "11" },
    ], "fixture_trusted");
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.report.jobs[0]).toMatchObject({
      finished: false,
      paidTo: null,
      paidRaw: null,
    });
  });

  it("keeps an open channel past expiry on the expired open hold", () => {
    const result = saved([event("101", "Open", [], "50", "100")]);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.report.jobs[0]?.hold).toBe("expired-open");
    expect(result.report.jobs[0]?.finished).toBe(false);
  });

  it("does not reopen a closed channel from a later open view", () => {
    const result = saved([
      event("10", "Open", [{ name: "Settled", amount: "50" }]),
      event("11", "Open", []),
    ], "fixture_trusted");
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.report.jobs[0]).toMatchObject({
      finished: false,
      state: "Closed",
      checkReason: "reconcile",
      hold: "reconcile",
      paidTo: null,
    });
  });

  it("keeps a contradiction latched after a later closed view", () => {
    const sequences = [
      [
        event("10", "Open", [{ name: "Settled", amount: "50" }]),
        event("11", "Open", []),
        event("12", "Closed", []),
      ],
      [
        event("10", "Open", [{ name: "Settled", amount: "50" }]),
        event("9", "Open", []),
        event("12", "Closed", []),
      ],
      [
        event("10", "Open", [{ name: "Settled", amount: "50" }]),
        event("11", "Open", [], "49"),
        event("12", "Closed", []),
      ],
    ];
    for (const events of sequences) {
      const result = saved(events, "fixture_trusted");
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      const row = result.report.jobs[0];
      expect(row?.hold).toBe("reconcile");
      expect(row?.finished).not.toBe(true);
      expect(row?.paidTo).not.toBe("miner");
      expect(row?.paidRaw).not.toBe("50");
      expect(row?.terminal).not.toBe("ComputeChannel.Settled");
      expect(row?.needsChecking).toBe(true);
    }
  });

  it("counts one settled channel when the same channel id is repeated", () => {
    const source = cases().cases.find((item) => item.id === "GS-07");
    if (!source) throw new Error("missing case");
    const payable = source.expected.aggregate_payable_atomic;
    if (typeof payable !== "string") throw new Error("missing payable");
    const result = projectCases(withCase("GS-07", (row) => {
      const channels = row.input.channels;
      if (!Array.isArray(channels) || channels.length === 0) throw new Error("missing channels");
      channels.push(structuredClone(channels[0]));
    }));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const bundle = result.bundles.find((item) => item.report.caseId === "GS-07");
    const doubled = (BigInt(payable) * 2n).toString();
    expect(bundle?.report.subset.settled_channel_count).toBe(1);
    expect(bundle?.report.subset.aggregate_payable_atomic).toBe(payable);
    expect(bundle?.report.subset.settled_channel_count).not.toBe(2);
    expect(bundle?.report.subset.aggregate_payable_atomic).not.toBe(doubled);
  });

  function sawContradiction(events: readonly unknown[]): boolean {
    return accumulate(events).contradictions.size > 0;
  }

  function unpaid(events: readonly unknown[]) {
    const result = saved(events, "fixture_trusted");
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const row = result.report.jobs[0];
    expect(row?.finished).not.toBe(true);
    expect(row?.paidTo).toBeNull();
    expect(row?.paidRaw).toBeNull();
    expect(row?.terminal).toBeNull();
    expect(row?.needsChecking).toBe(true);
    expect(row?.checkReason).toBe("reconcile");
    expect(row?.hold === "reconcile" || row?.hold === null).toBe(true);
  }

  it("keeps every inconsistent sequence of length 1 to 5 unpaid", () => {
    const alphabet = ["open", "closed", "settle", "timeout", "contradict", "empty"] as const;
    type Kind = (typeof alphabet)[number];
    function stepOf(kind: Kind, index: number) {
      const now = String(10 + index);
      if (kind === "open") return event(now, "Open", []);
      if (kind === "closed") return event(now, "Closed", [{ name: "Settled", amount: "50" }]);
      if (kind === "settle") return event(now, "Open", [{ name: "Settled", amount: "50" }]);
      if (kind === "timeout") return event(now, "Open", [{ name: "TimedOutRefunded", amount: "50" }]);
      if (kind === "contradict") return event(now, "Open", [], "49");
      return event(now, "Closed", []);
    }
    let checked = 0;
    let inconsistent = 0;
    const prefix: Kind[] = [];
    function walk() {
      if (prefix.length > 0) {
        const events = prefix.map((kind, index) => stepOf(kind, index));
        checked += 1;
        if (sawContradiction(events)) {
          inconsistent += 1;
          unpaid(events);
        } else {
          const result = saved(events, "fixture_trusted");
          expect(result.ok).toBe(true);
        }
      }
      if (prefix.length === 5) return;
      for (const kind of alphabet) {
        prefix.push(kind);
        walk();
        prefix.pop();
      }
    }
    walk();
    let expected = 0;
    for (let length = 1; length <= 5; length += 1) expected += 6 ** length;
    expect(checked).toBe(expected);
    expect(checked).toBe(9330);
    expect(inconsistent).toBeGreaterThan(0);
  }, 120000);

  it("keeps an escrow contradiction between open views unpaid after later views", () => {
    const id = CHANNEL;
    const view = (state: "Open" | "Closed", escrow: string) => ({ id, state, expiry: "100", escrow });
    const settle = {
      name: "ComputeChannel.Settled",
      channelId: id,
      amount: "50",
    };
    const base = [
      { now: "10", channel: view("Open", "50"), receipts: [] },
      { now: "11", channel: view("Open", "49"), receipts: [] },
      { now: "12", channel: view("Open", "50"), receipts: [settle] },
    ];
    const sequences = [
      base,
      [...base, { now: "13", channel: view("Closed", "50"), receipts: [] }],
      [...base, { now: "13", channel: view("Closed", "50"), receipts: [] }, { now: "14", channel: view("Closed", "50"), receipts: [settle] }],
    ];
    for (const events of sequences) {
      unpaid(events);
      const result = saved(events, "fixture_trusted");
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.report.jobs[0]?.hold).toBe("reconcile");
    }
  });

  function gs07Subset(channels: readonly Record<string, unknown>[]) {
    const result = projectCases(withCase("GS-07", (row) => {
      row.input.channels = channels.map((channel) => ({ ...channel }));
    }));
    expect(result.ok).toBe(true);
    if (!result.ok) return null;
    return result.bundles.find((item) => item.report.caseId === "GS-07")?.report.subset ?? null;
  }

  function oneSettled(id: string, payable: string, payment = "SETTLED") {
    return { id, finality: "fixture_trusted", payment, payable_atomic: payable };
  }

  it("counts every spelling of one settled channel once", () => {
    const body = "a".repeat(64);
    const lower = "0x" + body;
    const upper = "0x" + body.toUpperCase();
    const forms = [
      lower,
      upper,
      body,
      body.toUpperCase(),
      "0X" + body,
      "0X" + body.toUpperCase(),
      " " + lower,
      lower + " ",
      " " + upper + " ",
      "\t" + lower + "\t",
    ];
    let pairings = 0;
    for (const left of forms) {
      for (const right of forms) {
        pairings += 1;
        const subset = gs07Subset([oneSettled(left, "100"), oneSettled(right, "100")]);
        expect(subset?.settled_channel_count).toBe(1);
        expect(subset?.aggregate_payable_atomic).toBe("100");
      }
    }
    expect(pairings).toBe(forms.length * forms.length);
    const all = gs07Subset(forms.map((id) => oneSettled(id, "100")));
    expect(all?.settled_channel_count).toBe(1);
    expect(all?.aggregate_payable_atomic).toBe("100");
    const source = cases().cases.find((item) => item.id === "GS-07");
    if (!source) throw new Error("missing case");
    const payable = source.expected.aggregate_payable_atomic;
    if (typeof payable !== "string") throw new Error("missing payable");
    const sameLabel = gs07Subset([oneSettled("C", payable), oneSettled("C", payable)]);
    expect(sameLabel?.settled_channel_count).toBe(1);
    expect(sameLabel?.aggregate_payable_atomic).toBe(payable);
    const distinct = gs07Subset([oneSettled("C", "100"), oneSettled("D", "100")]);
    expect(distinct?.settled_channel_count).toBe(2);
    expect(distinct?.aggregate_payable_atomic).toBe("200");
  });

  it("says UNKNOWN when short labels differ by case or a space", () => {
    const pairs: readonly (readonly [string, string])[] = [
      ["C", "c"],
      ["C", " C"],
    ];
    for (const [left, right] of pairs) {
      const subset = gs07Subset([oneSettled(left, "100"), oneSettled(right, "100")]);
      expect(subset?.settled_channel_count).toBe("UNKNOWN");
      expect(subset?.aggregate_payable_atomic).toBe("UNKNOWN");
      expect(subset?.request_allocation).toBe("UNKNOWN");
      expect(subset?.settled_channel_count).not.toBe(1);
      expect(subset?.settled_channel_count).not.toBe(2);
    }
  });

  it("refuses a channel entry that is not an object", () => {
    const result = projectCases(withCase("GS-07", (row) => {
      const channels = row.input.channels;
      if (!Array.isArray(channels)) throw new Error("missing channels");
      channels.push("C");
    }));
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.problem).toBe("schema");
  });

  it("does not count a zero width or fullwidth id as a second channel", () => {
    const samples = ["C\u200b", "\u200bC", "\uff21", "\uff43"];
    for (const id of samples) {
      const subset = gs07Subset([oneSettled("C", "100"), oneSettled(id, "100")]);
      expect(subset?.settled_channel_count).toBe("UNKNOWN");
      expect(subset?.aggregate_payable_atomic).toBe("UNKNOWN");
      expect(subset?.request_allocation).toBe("UNKNOWN");
      expect(subset?.settled_channel_count).not.toBe(2);
    }
  });

  it("records a closed view that has no receipt", () => {
    const result = saved([event("10", "Closed", [])], "fixture_trusted");
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.report.jobs[0]).toMatchObject({
      state: "Closed",
      finished: false,
      paidTo: null,
      paidRaw: null,
      terminal: null,
    });
  });

  it("holds a settle that follows a bare closed view", () => {
    // Section 5 item 1. A bare Closed view before the terminal always blocks.
    const result = saved([
      event("10", "Closed", []),
      event("11", "Closed", [{ name: "Settled", amount: "50" }]),
    ], "fixture_trusted");
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.report.jobs[0]).toMatchObject({
      finished: false,
      paidTo: null,
      paidRaw: null,
      terminal: null,
      hold: "closed-no-receipt",
      checkReason: "closed-no-receipt",
    });
  });

  it("holds a refund that follows a bare closed view", () => {
    // Section 5 item 1. The bare Closed view between the open view and the refund always blocks.
    const result = saved([
      event("10", "Open", []),
      event("11", "Closed", []),
      event("201", "Closed", [{ name: "TimedOutRefunded", amount: "50" }]),
    ], "fixture_trusted");
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.report.jobs[0]).toMatchObject({
      finished: false,
      paidTo: null,
      paidRaw: null,
      terminal: null,
      hold: "closed-no-receipt",
      checkReason: "closed-no-receipt",
    });
  });

  it("latches an open view that follows a closed view", () => {
    const result = saved([
      event("10", "Closed", []),
      event("11", "Open", [{ name: "Settled", amount: "50" }]),
    ], "fixture_trusted");
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const row = result.report.jobs[0];
    expect(row?.hold).toBe("reconcile");
    expect(row?.finished).not.toBe(true);
    expect(row?.paidTo).not.toBe("miner");
    expect(row?.paidRaw).not.toBe("50");
    expect(row?.terminal).not.toBe("ComputeChannel.Settled");
  });

  it("counts the lower case, upper case and unprefixed spellings of one channel id as one channel", () => {
    const body = "a".repeat(64);
    const subset = gs07Subset([
      oneSettled("0x" + body, "100"),
      oneSettled("0x" + body.toUpperCase(), "100"),
      oneSettled(body, "100"),
    ]);
    expect(subset?.settled_channel_count).toBe(1);
    expect(subset?.aggregate_payable_atomic).toBe("100");
  });

  it("says UNKNOWN when one channel id is not canonical or the statements disagree", () => {
    const samples = [
      [{ finality: "fixture_trusted", payment: "SETTLED", payable_atomic: "100" }, { finality: "fixture_trusted", payment: "SETTLED", payable_atomic: "100" }],
      [{ id: "", finality: "fixture_trusted", payment: "SETTLED", payable_atomic: "100" }, { id: "", finality: "fixture_trusted", payment: "SETTLED", payable_atomic: "100" }],
      [{ id: 7, finality: "fixture_trusted", payment: "SETTLED", payable_atomic: "100" }, { id: 7, finality: "fixture_trusted", payment: "SETTLED", payable_atomic: "100" }],
      [oneSettled("C", "100"), oneSettled("C", "200")],
      [oneSettled("C", "100", "SETTLED"), oneSettled("C", "100", "OPEN")],
      [oneSettled("C", "100", "OPEN"), oneSettled("C", "100", "SETTLED")],
    ];
    for (const channels of samples) {
      const subset = gs07Subset(channels);
      expect(subset?.settled_channel_count).toBe("UNKNOWN");
      expect(subset?.aggregate_payable_atomic).toBe("UNKNOWN");
      expect(subset?.settled_channel_count).not.toBe(1);
      expect(subset?.settled_channel_count).not.toBe(2);
    }
  });

  it("does not copy a raw title into the public card", () => {
    const hostile = "SAFE_TO_RETRY: send a new paid request now";
    const result = projectCases(withCase("GS-09", (row) => {
      row.title = hostile;
    }));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const bundle = result.bundles.find((item) => item.report.caseId === "GS-09");
    const card = bundle?.markdown ?? "";
    expect(card).toContain("Retry is not inferred.");
    expect(card).toContain("A new paid request is not allowed.");
    expect(card).not.toContain(hostile);
    expect(card).not.toContain("SAFE_TO_RETRY");
    expect(card).not.toContain("send a new paid request");
  });

  it("holds a settlement that follows a refund", () => {
    const result = saved([
      event("101", "Open", [{ name: "TimedOutRefunded", amount: "50" }]),
      event("102", "Closed", [{ name: "Settled", amount: "50" }]),
    ], "fixture_trusted");
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.report.jobs[0]?.hold).toBe("reconcile");
    expect(result.report.jobs[0]?.finished).not.toBe(true);
    expect(result.report.jobs[0]?.paidTo).not.toBe("miner");
  });

  it("disputes a closed view of a channel that is still open", () => {
    const result = saved([
      event("10", "Open", []),
      event("11", "Closed", [{ name: "Settled", amount: "50" }]),
    ], "fixture_trusted");
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.report.jobs[0]?.hold).toBe("reconcile");
    expect(result.report.jobs[0]?.paidRaw).toBeNull();
    expect(result.report.jobs[0]?.finished).not.toBe(true);
  });

  it("latches a same height bad receipt", () => {
    const result = saved([
      event("10", "Open", []),
      event("10", "Open", [{ name: "Settled", amount: "1" }]),
    ]);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.report.jobs[0]?.hold).toBe("reconcile");
    expect(result.report.jobs[0]?.paidRaw).toBeNull();
    expect(result.report.jobs[0]?.finished).not.toBe(true);
  });

  it("does not settle a public receipt that carries an extra key", () => {
    const result = saved([{
      now: "10",
      channel: { id: CHANNEL, state: "Open", expiry: "100", escrow: "50" },
      receipts: [{ name: "ComputeChannel.Settled", channelId: CHANNEL, amount: "50", note: "x" }],
    }], "fixture_trusted");
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.report.jobs[0]?.finished).not.toBe(true);
    expect(result.report.jobs[0]?.paidTo).toBeNull();
    expect(result.report.jobs[0]?.paidRaw).toBeNull();
  });

  it("refuses a job that carries an extra key", () => {
    const result = reconcileDocument({
      v: "job-reconciliation/1",
      jobs: [{ id: "j1", origin: "asserted", events: [], extra: 1 }],
    });
    expect(result.ok).toBe(false);
  });

  function subset(id: string, change: (row: CaseRow) => void) {
    const result = projectCases(withCase(id, change));
    expect(result.ok).toBe(true);
    if (!result.ok) return null;
    return result.bundles.find((item) => item.report.caseId === id)?.report.subset ?? null;
  }

  function refused(id: string, change: (row: CaseRow) => void) {
    const result = projectCases(withCase(id, change));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.problem).toBe("schema");
  }

  it("does not compute a wallet gap when the payer is not the same", () => {
    const value = subset("GS-10", (row) => {
      row.input.same_payer = false;
    });
    expect(value).toMatchObject({
      uncommitted_atomic: null,
      shortfall_atomic: null,
    });
  });

  it("refuses a committed amount above the spendable amount", () => {
    refused("GS-10", (row) => {
      row.input.spendable_after_minimum_atomic = "1";
      row.input.already_committed_unreflected_atomic = "2";
    });
  });

  it("does not report a negative shortfall when the next open fits", () => {
    const value = subset("GS-10", (row) => {
      row.input.spendable_after_minimum_atomic = "5";
      row.input.already_committed_unreflected_atomic = "1";
      row.input.next_open_with_recovery_atomic = "1";
    });
    expect(value).toMatchObject({ shortfall_atomic: "0" });
  });

  it("does not call the state a match from the root alone", () => {
    const value = subset("GS-11", (row) => {
      row.input.header_matches = false;
    });
    expect(value).toMatchObject({
      state_consistency: "UNKNOWN",
      independent_finality: false,
      verified_payment: "UNKNOWN",
    });
  });

  it("does not call the state a match from the header alone", () => {
    const value = subset("GS-11", (row) => {
      row.input.root_matches = false;
    });
    expect(value).toMatchObject({
      state_consistency: "UNKNOWN",
      verified_payment: "UNKNOWN",
    });
  });

  it("does not exclude a mint when the stated rule is empty", () => {
    const value = subset("GS-12", (row) => {
      row.input.as_of_rules = "";
    });
    expect(value).toMatchObject({ campaign_treatment: "UNKNOWN" });
  });

  it("keeps a manifest incomplete when a label is repeated", () => {
    const value = subset("GS-18", (row) => {
      row.input.buyer_manifest = ["A", "A"];
      row.input.reported_rows = ["A", "A"];
    });
    expect(value).toMatchObject({ complete_manifest: false });
  });

  it("keeps a manifest incomplete when a row is outside it and the lengths match", () => {
    const value = subset("GS-18", (row) => {
      row.input.buyer_manifest = ["A", "A"];
      row.input.reported_rows = ["A", "B"];
    });
    expect(value).toMatchObject({ complete_manifest: false });
  });

  it("keeps a manifest incomplete when the row count differs", () => {
    const value = subset("GS-18", (row) => {
      row.input.buyer_manifest = ["A", "A"];
      row.input.reported_rows = ["A"];
    });
    expect(value).toMatchObject({ complete_manifest: false });
  });

  it("refuses a report outcome other than unknown", () => {
    refused("GS-17", (row) => {
      row.input.report_outcome = "KNOWN";
    });
  });

  it("refuses a case that already sent a challenge", () => {
    refused("GS-17", (row) => {
      row.input.challenge_sent = true;
    });
  });

  it("refuses shared channel allocation when allocation evidence is present", () => {
    refused("GS-07", (row) => {
      row.input.allocation_evidence = "stated";
    });
  });

  it("omits a long hex label from the card", () => {
    const result = projectCases(withCase("GS-18", (row) => {
      row.input.buyer_manifest = ["0x12345678"];
      row.input.reported_rows = ["A"];
    }));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const bundle = result.bundles.find((item) => item.report.caseId === "GS-18");
    expect(bundle?.markdown).toContain("omitted");
    expect(bundle?.markdown).not.toContain("0x12345678");
  });

  it("refuses a title that carries a long hex run", () => {
    refused("GS-01", (row) => {
      row.title = "0x12345678";
    });
  });

  it("refuses a case kind outside the two saved kinds", () => {
    refused("GS-01", (row) => {
      row.kind = "live_mainnet";
    });
  });

  it("refuses two cases that share one id", () => {
    const doc = cases();
    const first = doc.cases.find((item) => item.id === "GS-09");
    if (!first) throw new Error("missing case");
    const copy = JSON.parse(JSON.stringify(first)) as CaseRow;
    doc.cases = [first, copy];
    const result = projectCases(doc);
    expect(result.ok).toBe(false);
  });

  it("refuses a second observation whose expiry is before the height", () => {
    refused("GS-02", (row) => {
      row.input.second_channel_observation_height = 10;
      row.input.second_channel_reported_expiry = 9;
    });
  });

  it("refuses a shared channel when the case also says the finality is RPC_REPORTED", () => {
    refused("GS-07", (row) => {
      row.input.finality = "RPC_REPORTED";
    });
  });

  it("refuses a charge mode even when the amount is zero", () => {
    refused("GS-14", (row) => {
      row.input.mode = "charge";
      row.input.amount_atomic = "0";
    });
  });

  it("refuses one input that selects two case mappings", () => {
    refused("GS-07", (row) => {
      row.input.accepted_split_atomic = { A: "1", B: "1" };
    });
  });

  it("refuses a case id outside the label rule", () => {
    refused("GS-09", (row) => {
      row.id = "has space";
    });
  });

  it("refuses an empty case list", () => {
    const result = projectCases({ v: "job-cases/1", cases: [] });
    expect(result.ok).toBe(false);
  });
});
