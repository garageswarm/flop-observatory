// The version 3 envelope: from a version 3 job file to its lines, back through the check of a stored
// line, and on to the retry decision, alone and beside version 2 lines. Expected values are written out.
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { readInventory, retryLine, type CheckedEnvelope } from "../src/retry-decision.js";
import { TRACK2_RULES, TRACK2_RULES_V2, TRACK2_RULES_V2_SHA256, checkVerdictEnvelope, pairConfig, readVerdictInput, verdictLines } from "../src/verdict-envelopes.js";
import { CHANNEL, OTHER, REFUND, ZEROS, documentOf, job, refunded, seen, settled, settlement, type Json } from "./helpers/job-v3-events.js";
import { DISCLOSURE, VERDICT_CASES, canonicalText, textOf } from "./helpers/verdict-inputs.js";

const sha256 = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");
const loaded = (text: string) => ({ text, maxBytes: 4_194_304 });

function linesOf(text: string): readonly string[] {
  const read = readVerdictInput(loaded(text));
  if (!read.ok) throw new Error(read.reason);
  expect(pairConfig(read.input, false)).toBeNull();
  const out = verdictLines(read.input);
  if (!out.ok) throw new Error(out.reason);
  return out.lines;
}
const lineOf = (events: unknown, over: Json = {}): string => linesOf(JSON.stringify(documentOf(job(events, over))))[0]!;

const SETTLED = "ComputeChannel.Settled", U = "UNKNOWN", TWICE = "COULD_PAY_TWICE";
const HELD = { finished: false, paidTo: null, paidRaw: null, grossSettledRaw: null, feesRaw: null, terminal: null, hold: null, checkReason: null, needsChecking: true, state: null };
const DONE = { ...HELD, finished: true, needsChecking: false, state: "Closed" };
const FEES_ALONE = settlement(["0", "1", "0", "0"], "1"), NOTHING = settlement(["0", "0", "0", "0"], "0");

interface Kind {
  readonly name: string;
  /** source.channelId of the line. */
  readonly channelId: string;
  readonly job: Json;
  readonly row: Json;
  readonly charge: readonly [string, string];
  readonly verdict: readonly [string, string];
  readonly attempt: "PAID" | "LIVE" | "CLEAR" | "UNKNOWN";
}
const kind = (name: string, channelId: string, saved: Json, row: Json, charge: Kind["charge"], verdict: Kind["verdict"], attempt: Kind["attempt"]): Kind => ({ name, channelId, job: saved, row, charge, verdict, attempt });

const KINDS: readonly Kind[] = [
  kind("asserted", U, job(settlement(), { origin: "asserted" }), { ...HELD, checkReason: "asserted" }, ["0", "not-finished"], [U, "asserted"], U),
  kind("missing", U, job([]), { ...HELD, checkReason: "missing" }, ["0", "not-finished"], [U, "missing"], U),
  kind("a conflict", CHANNEL, job([seen(101, "Closed", [settled()])]), { ...HELD, hold: "reconcile", checkReason: "reconcile", state: "Closed" }, ["0", "not-finished"], [TWICE, "hold"], U),
  kind("closed with no receipt", CHANNEL, job([seen(10, "Closed")]), { ...HELD, hold: "closed-no-receipt", checkReason: "closed-no-receipt", state: "Closed" }, ["0", "not-finished"], [TWICE, "hold"], U),
  kind("unreadable", U, job([null]), { ...HELD, hold: "unreadable", checkReason: "unreadable" }, ["0", "not-finished"], [TWICE, "hold"], U),
  kind("expired", CHANNEL, job([seen(101, "Open")]), { ...HELD, hold: "expired-open", checkReason: "expired-open", state: "Open" }, ["0", "not-finished"], [TWICE, "hold"], U),
  kind("open", CHANNEL, job([seen(10, "Open")]), { ...HELD, checkReason: "open-view", state: "Open" }, ["0", "not-finished"], [TWICE, "open"], "LIVE"),
  kind("untrusted", CHANNEL, job(settlement(), { finality: "RPC_REPORTED" }), { ...HELD, finished: U, paidTo: U, paidRaw: U, grossSettledRaw: U, feesRaw: U, terminal: U, checkReason: "finality" }, ["0", "unknown"], [TWICE, "untrusted_finality"], U),
  kind("settled", CHANNEL, job(settlement()), { ...DONE, paidTo: "miner", paidRaw: "40", grossSettledRaw: "50", feesRaw: { validator: "7", audit: "2", burned: "1" }, terminal: SETTLED }, ["50", "settled-final"], [TWICE, "settled_trusted"], "PAID"),
  kind("fees alone", CHANNEL, job(FEES_ALONE), { ...HELD, paidRaw: "0", grossSettledRaw: "1", feesRaw: { validator: "1", audit: "0", burned: "0" }, terminal: SETTLED, hold: "zero-miner-paid", checkReason: "zero-miner-paid", state: "Closed" }, ["1", "zero-miner-paid"], [TWICE, "hold"], U),
  kind("settled for nothing", CHANNEL, job(NOTHING), { ...DONE, paidTo: "miner", paidRaw: "0", grossSettledRaw: "0", feesRaw: { validator: "0", audit: "0", burned: "0" }, terminal: SETTLED }, ["0", "settled-zero"], [U, "settled_zero_trusted"], "CLEAR"),
  kind("refunded", CHANNEL, job(REFUND), { ...DONE, paidTo: "buyer", paidRaw: "50", terminal: "ComputeChannel.TimedOutRefunded" }, ["0", "refunded"], [U, "refunded_trusted"], "CLEAR"),
];

/** The whole line of a kind, for the text of its file and the rows of its report. */
function expectedLine(one: Kind, text: string, rows: readonly Json[], id: string): string {
  const report = { v: "job-reconciliation/3", offline: true, retry: "not_inferred", newPaidRequest: false, jobs: rows };
  return canonicalText({
    v: "evidence-envelope/3", offline: true, retry: "not_inferred", newPaidRequest: false, rail: "flop", verdict: one.verdict[0], verdictBasis: one.verdict[1],
    source: {
      inputSchema: "job-reconciliation/3", reportSchema: "job-reconciliation/3", rules: "track2-rules/2", inputSha256: sha256(text), configSha256: null,
      reportSha256: sha256(canonicalText(report)), origin: one.job.origin, finality: one.job.finality, channelId: one.channelId, independentVerifier: "none",
    },
    job: { id, rail: "flop", ...one.row },
    charge: { schema: "job-charge/1", charged: one.charge[0], basis: one.charge[1] },
    disclosure: DISCLOSURE,
  });
}

/** The decision over these lines, in this order. */
function decisionOf(lines: readonly string[]): Json {
  const attempts = lines.map((line, at) => ({ attemptId: `A${at}`, rail: "flop", envelopeDigest: sha256(line) }));
  const read = readInventory(loaded(JSON.stringify({ v: "gs-retry-inventory/1", invocationId: "order-1", sealed: true, reserved: false, attempts })));
  if (!read.ok) throw new Error(read.reason);
  const given = lines.map((line): CheckedEnvelope => {
    const checked = checkVerdictEnvelope(loaded(line));
    if (!checked.ok) throw new Error(checked.problem);
    return checked;
  });
  const out = retryLine(read.inventory, given);
  if (!out.ok) throw new Error(out.reason);
  return JSON.parse(out.line) as Json;
}

describe("the lines of a version 3 file", () => {
  it.each(KINDS.map((one) => [one.name, one] as const))("%s", (_name, one) => {
    const text = JSON.stringify(documentOf(one.job));
    const want = expectedLine(one, text, [{ id: "job-1", ...one.row }], "job-1");
    expect(linesOf(text)).toEqual([want]);
    expect(checkVerdictEnvelope(loaded(want), sha256(want))).toEqual({ ok: true, digest: sha256(want), envelope: JSON.parse(want) });
    const decided = decisionOf([want]);
    expect(decided.attempts).toMatchObject([{ jobId: "job-1", rail: "flop", state: one.attempt, verdict: one.verdict[0], verdictBasis: one.verdict[1], checkReason: one.row.checkReason }]);
    expect(decided).toMatchObject({ decision: one.attempt === "CLEAR" ? "ELIGIBLE_FOR_OWNER_REVIEW" : "HOLD", couldPayTwice: one.attempt !== "CLEAR", autoRetry: false });
  });

  it("are one for each job in the file's order, over one hash of the text as read and one of the whole report", () => {
    const text = JSON.stringify(documentOf(...KINDS.map((one, at) => ({ ...one.job, id: `j${at}` })))) + "\n";
    const rows = KINDS.map((one, at) => ({ id: `j${at}`, ...one.row }));
    expect(linesOf(text)).toEqual(KINDS.map((one, at) => expectedLine(one, text, rows, `j${at}`)));
    expect(linesOf(JSON.stringify(documentOf()))).toEqual([]);
  });

  it("say of finality only the two known words, null for none and UNKNOWN for anything else", () => {
    const stated = (over: Json): unknown => (JSON.parse(lineOf(settlement(), over)) as { source: Json }).source.finality;
    expect([undefined, null, "RPC_REPORTED", "fixture_trusted", "x", "", 1, true, {}, ["fixture_trusted"]].map((finality) => stated({ finality })))
      .toEqual([null, null, "RPC_REPORTED", "fixture_trusted", U, U, U, U, U, U]);
  });

  it("need no configuration and take none, also with no jobs; a wrong job refuses the file", () => {
    for (const jobs of [[], [job(settlement())]]) {
      const read = readVerdictInput(loaded(JSON.stringify(documentOf(...jobs))));
      if (!read.ok) throw new Error(read.reason);
      expect(pairConfig(read.input, true)).toEqual({ ok: false, code: 2, reason: "track2: usage" });
    }
    const read = readVerdictInput(loaded(JSON.stringify(documentOf(job(settlement()), job([], { id: "b", origin: "x" })))));
    if (!read.ok) throw new Error(read.reason);
    expect(verdictLines(read.input)).toEqual({ ok: false, code: 4, reason: "track2: schema" });
    expect(readVerdictInput(loaded(JSON.stringify({ ...documentOf(), rail: "flop" })))).toEqual({ ok: false, code: 4, reason: "track2: schema" });
  });
});

/** The line with these changes, printed as a canonical line again. undefined takes the key out. */
const edited = (line: string, changes: Record<string, unknown>): string => {
  const value = JSON.parse(line) as Json;
  for (const [path, to] of Object.entries(changes)) {
    const keys = path.split(".");
    const last = keys.pop()!;
    const at = keys.reduce<Json>((each, key) => each[key] as Json, value);
    if (to === undefined) delete at[last];
    else at[last] = to;
  }
  return canonicalText(value);
};

describe("the channel a version 3 line names", () => {
  const stated = (events: unknown, over: Json = {}): readonly unknown[] => {
    const line = lineOf(events, over);
    expect(checkVerdictEnvelope(loaded(line))).toMatchObject({ ok: true });
    const { job: row, source } = JSON.parse(line) as { job: Json; source: Json };
    return [row.checkReason, source.channelId];
  };
  const open = seen(10, "Open"), other = { channelId: OTHER }, zeros = { channelId: ZEROS };
  const good = settled(), far = settled(undefined, other);

  it("is the one name in every event and receipt, also in a conflict about something else", () => {
    for (const id of [CHANNEL, OTHER, "0x" + "0".repeat(63) + "1", "0x" + "0123456789abcdef".repeat(4)]) {
      expect(stated([seen(10, "Open", [], { id }), seen(20, "Closed", [settled(undefined, { channelId: id })], { id })])).toEqual([null, id]);
    }
    expect(stated([seen(20, "Closed", [good, good])])).toEqual(["reconcile", CHANNEL]);
    expect(stated([seen(20, "Closed"), seen(30, "Open")])).toEqual(["reconcile", CHANNEL]);
    expect(stated([open, seen(20, "Closed", [], { escrow: "51" })])).toEqual(["reconcile", CHANNEL]);
  });

  it("is UNKNOWN when a view or any receipt names a second channel, and never the first of the two", () => {
    for (const events of [
      [seen(20, "Closed", [far])], [seen(20, "Closed", [good, far])], [seen(20, "Closed", [far, good])], [seen(20, "Closed", [far, far])],
      [open, seen(101, "Closed", [refunded("50", other)])], [open, seen(20, "Open", [], { id: OTHER })], [seen(10, "Open", [], { id: OTHER }), open],
      [open, open, seen(30, "Closed", [], { id: OTHER })], [seen(20, "Closed", [good]), seen(30, "Closed", [far], { id: OTHER })],
    ]) expect(stated(events), JSON.stringify(events)).toEqual(["reconcile", U]);
  });

  it("is UNKNOWN beside an unreadable event, before or after the good ones and whatever names the row", () => {
    const holds: readonly (readonly [readonly unknown[], string])[] = [
      [[seen(20, "Closed", [good, good])], "reconcile"], [[seen(20, "Closed")], "closed-no-receipt"], [[seen(101, "Open")], "unreadable"],
      [[open], "unreadable"], [settlement(), "unreadable"], [REFUND, "unreadable"],
    ];
    for (const [events, reason] of holds) {
      for (const bad of [null, seen(10, "Open", [], { id: "0x01" }), seen(10, "Open", [], { escrow: "050" })]) {
        for (const mixed of [[bad, ...events], [...events, bad]]) expect(stated(mixed), JSON.stringify(mixed)).toEqual([reason, U]);
      }
    }
  });

  it("is UNKNOWN for an id of all zeros or in capitals, in the view, in the receipt or in both", () => {
    const capitals = "0x" + "AB".repeat(32), mixed = "0x" + "aB".repeat(32);
    for (const id of [ZEROS, capitals, mixed]) {
      const named = { channelId: id };
      for (const events of [[seen(10, "Open", [], { id })], [open, seen(20, "Closed", [settled(undefined, named)])], [open, seen(101, "Closed", [refunded("50", named)])],
        [open, seen(20, "Closed", [settled(undefined, named)], { id })], [seen(20, "Closed", [good, settled(undefined, named)])]]) {
        expect(stated(events), JSON.stringify(events)).toEqual(["unreadable", U]);
      }
    }
    expect(stated([seen(20, "Closed", [settled(undefined, zeros)]), seen(30, "Closed")])).toEqual(["closed-no-receipt", U]);
  });

  it("is UNKNOWN for a claim, however good its events are, and for no events", () => {
    for (const events of [settlement(), REFUND, [open], [seen(20, "Closed")]]) expect(stated(events, { origin: "asserted" })).toEqual(["asserted", U]);
    expect(stated([])).toEqual(["missing", U]);
  });

  it("is each job's own, in the order of the file", () => {
    const lines = linesOf(JSON.stringify(documentOf(job([open], { id: "a" }), job([seen(10, "Open", [], { id: OTHER })], { id: "b" }), job([], { id: "c" }), job(settlement(), { id: "d" }))));
    expect(lines.map((line) => (JSON.parse(line) as { source: Json }).source.channelId)).toEqual([CHANNEL, OTHER, U, CHANNEL]);
  });

  it("is a key of no version 2 line, and a version 2 line that has it is refused", () => {
    expect(new Set(VERDICT_CASES.map(({ inputSchema }) => inputSchema)).size).toBe(4);
    for (const one of VERDICT_CASES) {
      const read = readVerdictInput(loaded(textOf(one.input)));
      if (!read.ok) throw new Error(read.reason);
      const out = verdictLines(read.input, one.config === null ? undefined : loaded(textOf(one.config)));
      if (!out.ok) throw new Error(out.reason);
      for (const line of out.lines) {
        expect(Object.keys((JSON.parse(line) as { source: Json }).source).sort()).toEqual(TRACK2_RULES.envelopeKeys.source);
        expect(checkVerdictEnvelope(loaded(line))).toMatchObject({ ok: true });
        for (const channelId of [CHANNEL, U, null]) expect(checkVerdictEnvelope(loaded(edited(line, { "source.channelId": channelId })))).toEqual({ ok: false, problem: "schema" });
      }
    }
  });

  it("does not change the retry decision, which compares the payment system and the job id only", () => {
    const back = (id: string, channel = CHANNEL): string =>
      lineOf([seen(10, "Open", [], { id: channel }), seen(101, "Closed", [refunded("50", { channelId: channel })], { id: channel })], { id });
    expect(decisionOf([back("a"), back("b")])).toMatchObject({ decision: "ELIGIBLE_FOR_OWNER_REVIEW", inventoryBlocks: [] });
    expect(decisionOf([back("a"), back("b", OTHER)])).toMatchObject({ decision: "ELIGIBLE_FOR_OWNER_REVIEW", inventoryBlocks: [] });
    expect(decisionOf([back("same"), back("Same", OTHER)])).toMatchObject({ decision: "HOLD", inventoryBlocks: ["attempts_share_job"] });
    expect(decisionOf([lineOf([], { id: "a" }), lineOf([], { id: "b" })])).toMatchObject({ decision: "HOLD", reasonCode: "track2b.prior_attempt_unknown", inventoryBlocks: [] });
  });
});

describe("a stored version 3 line", () => {
  const refuses = (line: string, label: string): void => expect(checkVerdictEnvelope(loaded(line), sha256(line)), label).toEqual({ ok: false, problem: "schema" });
  const linesByKind = (): Record<string, string> => Object.fromEntries(KINDS.map((one) => [one.name, lineOf(one.job.events, one.job)]));

  it("is refused for any one field that its job and its source do not give, on every kind of row", () => {
    const D = "d".repeat(64);
    const changes: Record<string, readonly unknown[]> = {
      v: ["evidence-envelope/2", "evidence-envelope/4"], offline: [false], retry: ["ok"], newPaidRequest: [true], rail: ["x402", null], extra: [0], disclosure: ["", undefined],
      verdict: [U, TWICE], verdictBasis: ["settled_trusted", "hold", "open", "settled_zero_trusted", "refunded_trusted", "asserted", "missing", "untrusted_finality"],
      "source.rules": ["track2-rules/1"], "source.inputSchema": ["job-reconciliation/1", "job-reconciliation/2", "job-reconciliation/4"], "source.reportSchema": ["job-reconciliation/1", "job-reconciliation/2"],
      "source.configSha256": [D, undefined], "source.independentVerifier": ["yes"], "source.inputSha256": ["0".repeat(64), "D".repeat(64), sha256(""), null], "source.reportSha256": ["d".repeat(63), null],
      "source.origin": ["observed", "asserted", null], "source.finality": ["x", 1, undefined], "source.extra": [0],
      "charge.schema": ["job-charge/2"], "charge.charged": ["0", "1", "40", "50", 0], "charge.basis": ["settled-final", "zero-miner-paid", "settled-zero", "refunded", "not-finished", "unknown"], "charge.extra": [0],
      "job.rail": ["x402", "tempo", undefined], "job.id": ["", "-a", null], "job.extra": [0], "job.finished": [true, false, U], "job.paidTo": ["miner", "buyer", U, null], "job.paidRaw": ["41", "0", "050", 50, U, null],
      "job.grossSettledRaw": ["51", "1", "0", U, null, undefined], "job.feesRaw": [{ validator: "8", audit: "2", burned: "1" }, { validator: "0", audit: "0", burned: "0" }, { validator: "1", audit: "0" }, "0", U, null, undefined],
      "job.terminal": [SETTLED, "ComputeChannel.TimedOutRefunded", "Settled", U, null], "job.hold": ["reconcile", "zero-miner-paid", null], "job.checkReason": ["reconcile", "zero-miner-paid", "open-view", null], "job.needsChecking": [true, false], "job.state": ["Open", "Closed", null],
    };
    for (const [name, line] of Object.entries(linesByKind())) {
      for (const [path, values] of Object.entries(changes)) {
        for (const to of values) {
          const changed = edited(line, { [path]: to });
          // A refund of any amount, and the other state of a row that has two, are lines of another file.
          const other = changed === line || (name === "refunded" && path === "job.paidRaw" && (to === "41" || to === "0")) ||
            (path === "job.state" && ((name === "unreadable") || (["a conflict", "expired"].includes(name) && to !== null)));
          if (!other) refuses(changed, `${name}: ${path} ${JSON.stringify(to)}`);
        }
      }
      refuses(line + " ", `${name}: a space at its end`);
      refuses(edited(line, { "source.reportSha256": (JSON.parse(line) as { source: Json }).source.inputSha256 }), `${name}: one digest twice`);
      expect(checkVerdictEnvelope(loaded(line + "\n"))).toMatchObject({ ok: true });
    }
  });

  it("names a channel or says UNKNOWN as its row allows, and nothing else on any row", () => {
    const never = ["asserted", "missing", "unreadable"], either = ["a conflict", "closed with no receipt"];
    const wrong = [undefined, null, "", ZEROS, "unknown", CHANNEL.slice(2), CHANNEL.slice(0, -1), CHANNEL + "1", CHANNEL + "\n", "0x" + "AB".repeat(32), "0X" + "11".repeat(32), 1, true, [CHANNEL], { id: CHANNEL }];
    for (const [name, line] of Object.entries(linesByKind())) {
      for (const channelId of wrong) refuses(edited(line, { "source.channelId": channelId }), `${name}: ${JSON.stringify(channelId)}`);
      for (const [channelId, allowed] of [[CHANNEL, !never.includes(name)], [OTHER, !never.includes(name)], [U, never.includes(name) || either.includes(name)]] as const) {
        const changed = edited(line, { "source.channelId": channelId });
        if (allowed) expect(checkVerdictEnvelope(loaded(changed)), `${name}: ${channelId}`).toEqual({ ok: true, digest: sha256(changed), envelope: JSON.parse(changed) });
        else refuses(changed, `${name}: ${channelId}`);
      }
    }
  });

  it("shows an end only with trusted finality, and an unknown end only without it", () => {
    const lines = linesByKind();
    const stated = [null, "RPC_REPORTED", U];
    for (const name of ["settled", "fees alone", "settled for nothing", "refunded"]) for (const finality of stated) refuses(edited(lines[name]!, { "source.finality": finality }), `${name} ${finality}`);
    refuses(edited(lines.untrusted!, { "source.finality": "fixture_trusted" }), "untrusted");
    for (const name of ["asserted", "missing", "a conflict", "closed with no receipt", "unreadable", "expired", "open"]) {
      for (const finality of [...stated, "fixture_trusted"]) expect(checkVerdictEnvelope(loaded(edited(lines[name]!, { "source.finality": finality })))).toMatchObject({ ok: true });
    }
  });

  it("is never clear when money left the escrow, however its parts are rewritten", () => {
    const lines = linesByKind();
    const clear = { finished: true, paidTo: "miner", hold: null, checkReason: null, needsChecking: false };
    const relabel = { verdict: U, verdictBasis: "settled_zero_trusted", charge: { schema: "job-charge/1", charged: "0", basis: "settled-zero" } };
    refuses(edited(lines["fees alone"]!, relabel), "fees alone, relabelled");
    refuses(edited(lines["fees alone"]!, { ...relabel, ...Object.fromEntries(Object.entries(clear).map(([key, to]) => [`job.${key}`, to])) }), "fees alone, as a settlement of nothing");
    refuses(edited(lines["settled for nothing"]!, { "job.feesRaw.validator": "1", "job.grossSettledRaw": "1" }), "a fee added");
    refuses(edited(lines["settled for nothing"]!, { "job.feesRaw.burned": "1" }), "a burn added");
  });
});

describe("version 2 and version 3 lines in one inventory", () => {
  const first = (id: string, state: "paid" | "back"): string => linesOf(JSON.stringify({
    v: "job-reconciliation/1",
    jobs: [job(state === "paid" ? [seen(10, "Closed", [{ name: SETTLED, channelId: CHANNEL, amount: "50" }])] : [seen(10, "Open"), seen(101, "Closed", [{ name: "ComputeChannel.TimedOutRefunded", channelId: CHANNEL, amount: "50" }])], { id })],
  }))[0]!;

  it("hold for one that paid, in either order, and are clear only when both are", () => {
    const paid = first("old", "paid"), back = first("old", "back"), clear = lineOf(REFUND, { id: "new" }), spent = lineOf(settlement(), { id: "new" });
    expect([paid, clear].map((line) => (JSON.parse(line) as Json).v)).toEqual(["evidence-envelope/2", "evidence-envelope/3"]);
    for (const [lines, states] of [[[paid, clear], ["PAID", "CLEAR"]], [[clear, paid], ["CLEAR", "PAID"]], [[back, spent], ["CLEAR", "PAID"]]] as const) {
      const decided = decisionOf(lines);
      expect(decided).toMatchObject({ decision: "HOLD", attemptCount: "2", couldPayTwice: true, outcome: "REFUTED", reasonCode: "track2b.prior_attempt_paid", inventoryBlocks: [] });
      expect((decided.attempts as Json[]).map(({ state }) => state)).toEqual(states);
      expect(decided.blockingAttempts).toEqual((decided.attempts as Json[]).filter(({ state }) => state === "PAID"));
    }
    expect(decisionOf([back, clear])).toMatchObject({ decision: "ELIGIBLE_FOR_OWNER_REVIEW", couldPayTwice: false });
    expect(decisionOf([first("same", "back"), lineOf(REFUND, { id: "Same" })])).toMatchObject({ decision: "HOLD", inventoryBlocks: ["attempts_share_job"] });
  });

  it("are each read by the rules of their own version", () => {
    const swap = (line: string, from: string, to: string): string => line.replaceAll(from, to);
    const old = first("old", "paid"), fresh = lineOf(settlement());
    for (const line of [swap(old, "evidence-envelope/2", "evidence-envelope/3"), swap(old, "job-reconciliation/1", "job-reconciliation/3"), swap(old, "track2-rules/1", "track2-rules/2"),
      swap(fresh, "evidence-envelope/3", "evidence-envelope/2"), swap(fresh, "job-reconciliation/3", "job-reconciliation/1"), swap(fresh, "track2-rules/2", "track2-rules/1")]) {
      expect(checkVerdictEnvelope(loaded(line))).toEqual({ ok: false, problem: "schema" });
    }
  });
});

describe("the rules of version 3", () => {
  it("are named by the hash of their canonical text, with the disclosure of version 1 word for word", () => {
    expect(sha256(canonicalText(TRACK2_RULES_V2))).toBe(TRACK2_RULES_V2_SHA256);
    expect(TRACK2_RULES_V2.disclosure).toBe(TRACK2_RULES.disclosure);
    expect(TRACK2_RULES_V2.envelopeKeys).toEqual({
      ...TRACK2_RULES.envelopeKeys,
      job: ["checkReason", "feesRaw", "finished", "grossSettledRaw", "hold", "id", "needsChecking", "paidRaw", "paidTo", "rail", "state", "terminal"],
      source: ["channelId", "configSha256", "finality", "independentVerifier", "inputSchema", "inputSha256", "origin", "reportSchema", "reportSha256", "rules"],
    });
  });

  it("give each kind of row its charge and its verdict", () => {
    const table = TRACK2_RULES_V2.table.map((rule) => [rule.row, rule.checkReason, rule.charged, rule.chargeBasis, rule.verdict, rule.verdictBasis]);
    expect(table).toEqual([
      ["T0", "asserted", "0", "not-finished", U, "asserted"], ["T1", "missing", "0", "not-finished", U, "missing"], ["T2", "reconcile", "0", "not-finished", TWICE, "hold"],
      ["T3", "closed-no-receipt", "0", "not-finished", TWICE, "hold"], ["T3", "unreadable", "0", "not-finished", TWICE, "hold"], ["T3", "expired-open", "0", "not-finished", TWICE, "hold"],
      ["T4", "open-view", "0", "not-finished", TWICE, "open"], ["T5", "finality", "0", "unknown", TWICE, "untrusted_finality"], ["T6a", null, "grossSettledRaw", "settled-final", TWICE, "settled_trusted"],
      ["T6b", "zero-miner-paid", "grossSettledRaw", "zero-miner-paid", TWICE, "hold"], ["T6c", null, "0", "settled-zero", U, "settled_zero_trusted"], ["T7", null, "0", "refunded", U, "refunded_trusted"],
    ]);
  });
});
