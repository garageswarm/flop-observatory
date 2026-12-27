// From saved payment file to verdict envelope: every row of the verdict table, and every refusal
// before a line exists. The expected envelopes are written out in helpers/verdict-inputs.ts.
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { chargeJobs } from "../src/job-charge.js";
import { canonicalJson } from "../src/store.js";
import { TRACK2_RULES, TRACK2_RULES_SHA256, pairConfig, readVerdictInput, verdictLines, type LoadedText } from "../src/verdict-envelopes.js";
import {
  DISCLOSURE, EMPTY_INPUTS, HOSTILE_WORD, LIFECYCLES, TEMPO_CONFIG, TWO_128, UNREACHABLE_ROWS, VERDICT_CASES, VERDICT_REFUSALS, X402_CONFIG,
  bare, canonicalText, caseNamed, chargeRecord, envelopeOf, flopDocument, flopJob, sessionRecord, settlement, tempoDocument, tempoEvidence, textOf, view,
  x402Document, x402Evidence, type Json, type VerdictCase,
} from "./helpers/verdict-inputs.js";

const sha256 = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");

type Outcome = { readonly at: "input" | "pair" | "lines"; readonly refusal: unknown } | { readonly at: null; readonly lines: readonly string[] };

/** A text as the command loads it. */
const loaded = (text: string, maxBytes = 4_194_304): LoadedText => ({ text, maxBytes });

/** The three calls as the command makes them: the first refusal, or the lines. */
function outcome(text: string, config: string | null): Outcome {
  const read = readVerdictInput(loaded(text));
  if (!read.ok) return { at: "input", refusal: read };
  const unpaired = pairConfig(read.input, config !== null);
  if (unpaired !== null) return { at: "pair", refusal: unpaired };
  const out = config === null ? verdictLines(read.input) : verdictLines(read.input, loaded(config, 65_536));
  return out.ok ? { at: null, lines: out.lines } : { at: "lines", refusal: out };
}

function linesOf(text: string, config: string | null, name = text.slice(0, 80)): readonly string[] {
  const out = outcome(text, config);
  if (out.at !== null) throw new Error(`${name}: refused, ${JSON.stringify(out)}`);
  return out.lines;
}

const configText = (one: VerdictCase): string | null => (one.config === null ? null : textOf(one.config));

/** Compares the case's own line with the whole expected envelope, first as a value and then byte for byte. */
function expectLine(one: VerdictCase, text = textOf(one.input), config = configText(one)): void {
  const lines = linesOf(text, config, one.name);
  expect(lines, one.name).toHaveLength(one.lines);
  const want = envelopeOf(one, text, config);
  expect(JSON.parse(lines[one.line] ?? "null"), one.name).toStrictEqual(want);
  expect(lines[one.line], one.name).toBe(canonicalText(want));
}

// ---------------------------------------------------------------------------------------------
// The verdict table, written out

const TABLE_KEYS = ["row", "rail", "finished", "paidTo", "paidRaw", "terminal", "hold", "checkReason", "needsChecking", "states", "charged", "chargeBasis", "verdict", "verdictBasis"] as const;
const S = "ComputeChannel.Settled", R = "ComputeChannel.TimedOutRefunded", U = "UNKNOWN", TWICE = "COULD_PAY_TWICE";
const CLOSED = ["Closed"], SEEN = ["Closed", "Open"], ANY = ["Closed", "Open", null], NONE = [null];
const TABLE = [
  [1, "flop", true, "miner", ">=1", S, null, null, false, CLOSED, "paidRaw", "settled-final", TWICE, "settled_trusted"],
  [2, "flop", true, "miner", "0", S, null, null, false, CLOSED, "0", "settled-zero", U, "settled_zero_trusted"],
  [3, "flop", true, "buyer", ">=0", R, null, null, false, CLOSED, "0", "refunded", U, "refunded_trusted"],
  [4, "flop", false, null, null, null, null, "open-view", true, SEEN, "0", "not-finished", TWICE, "open"],
  [5, "flop", false, null, null, null, "reconcile", "reconcile", true, ANY, "0", "not-finished", TWICE, "hold"],
  [6, "flop", false, null, null, null, "expired-open", "expired-open", true, ANY, "0", "not-finished", TWICE, "hold"],
  [7, "flop", false, null, null, null, "closed-no-receipt", "closed-no-receipt", true, ANY, "0", "not-finished", TWICE, "hold"],
  [8, "flop", false, null, null, null, "unreadable", "unreadable", true, ANY, "0", "not-finished", TWICE, "hold"],
  [9, "flop", false, null, null, null, null, "asserted", true, NONE, "0", "not-finished", U, "asserted"],
  [10, "flop", false, null, null, null, null, "missing", true, NONE, "0", "not-finished", U, "missing"],
  [11, "flop", U, U, U, U, null, "finality", true, NONE, "0", "unknown", TWICE, "untrusted_finality"],
  [12, "x402", false, null, null, null, null, "settlement_pending", true, NONE, "0", "not-finished", TWICE, "pending_authorization"],
  [13, "x402", false, null, null, null, "reconcile", "reconcile", true, NONE, "0", "not-finished", TWICE, "hold"],
  [14, "x402", false, null, null, null, "unreadable", "unreadable", true, NONE, "0", "not-finished", TWICE, "hold"],
  [15, "x402", false, null, null, null, null, "asserted", true, NONE, "0", "not-finished", U, "asserted"],
  [16, "x402", false, null, null, null, null, "missing", true, NONE, "0", "not-finished", U, "missing"],
  [17, "x402", U, U, U, U, null, "finality", true, NONE, "0", "unknown", TWICE, "unverified_claim"],
  [18, "tempo", false, null, null, null, null, "proof-no-payment", true, NONE, "0", "not-finished", U, "proof_no_payment"],
  [19, "tempo", false, null, null, null, "reconcile", "reconcile", true, NONE, "0", "not-finished", TWICE, "hold"],
  [20, "tempo", false, null, null, null, "unreadable", "unreadable", true, NONE, "0", "not-finished", TWICE, "hold"],
  [21, "tempo", false, null, null, null, null, "asserted", true, NONE, "0", "not-finished", U, "asserted"],
  [22, "tempo", false, null, null, null, null, "missing", true, NONE, "0", "not-finished", U, "missing"],
  [23, "tempo", U, U, U, U, null, "finality", true, NONE, "0", "unknown", TWICE, "unverified_claim"],
].map((cells) => Object.fromEntries(TABLE_KEYS.map((key, at) => [key, cells[at]])) as Record<(typeof TABLE_KEYS)[number], unknown>);
const ENVELOPE_KEYS = {
  charge: ["basis", "charged", "schema"],
  job: ["checkReason", "finished", "hold", "id", "needsChecking", "paidRaw", "paidTo", "rail", "state", "terminal"],
  source: ["configSha256", "finality", "independentVerifier", "inputSchema", "inputSha256", "origin", "reportSchema", "reportSha256", "rules"],
  top: ["charge", "disclosure", "job", "newPaidRequest", "offline", "rail", "retry", "source", "v", "verdict", "verdictBasis"],
};
const RULES_SHA256 = "6326325b91a9db69c4d2ef76fd8a9bd775b0dcdb2157d454206b0675b8b44505";

/** True when the job has the row's seven fixed fields, one of its states and a paid amount it allows. */
function fits(row: (typeof TABLE)[number], job: Json): boolean {
  for (const key of ["rail", "finished", "paidTo", "terminal", "hold", "checkReason", "needsChecking"] as const) {
    if (row[key] !== job[key]) return false;
  }
  if (!(row.states as unknown[]).includes(job.state)) return false;
  if (row.paidRaw !== ">=1" && row.paidRaw !== ">=0") return row.paidRaw === job.paidRaw;
  return typeof job.paidRaw === "string" && /^(0|[1-9][0-9]*)$/.test(job.paidRaw) && (row.paidRaw === ">=0" || job.paidRaw !== "0");
}

describe("the verdict table", () => {
  it("has one pinned hash over the disclosure, the envelope's keys and the 23 rows", () => {
    const rules = { disclosure: DISCLOSURE, envelopeKeys: ENVELOPE_KEYS, table: TABLE };
    expect(sha256(canonicalJson(rules))).toBe(RULES_SHA256);
    expect(TRACK2_RULES).toStrictEqual(rules);
    expect(TRACK2_RULES_SHA256).toBe(RULES_SHA256);
    const [line = ""] = linesOf(textOf(flopDocument(1, [flopJob([])])), null);
    const envelope = JSON.parse(line) as Json;
    expect(Object.keys(envelope)).toEqual(ENVELOPE_KEYS.top);
    for (const part of ["charge", "job", "source"] as const) expect(Object.keys(envelope[part] as Json), part).toEqual(ENVELOPE_KEYS[part]);
  });

  it("has no two rows that fit one job, and a row for exactly the jobs the charge table takes", () => {
    const values = {
      rail: ["flop", "x402", "tempo"], finished: [true, false, U], paidTo: ["miner", "buyer", null, U], paidRaw: [null, "0", "1", U], terminal: [S, R, null, U],
      hold: [null, "reconcile", "expired-open", "closed-no-receipt", "unreadable"], checkReason: [null, ...new Set(TABLE.map((row) => row.checkReason).filter((reason) => reason !== null))],
      needsChecking: [true, false], state: ["Closed", "Open", null],
    };
    let jobs: Json[] = [{ id: "job1" }];
    for (const [key, each] of Object.entries(values)) jobs = jobs.flatMap((job) => each.map((value) => ({ ...job, [key]: value })));
    const fitted = new Map<unknown, number>();
    for (const job of jobs) {
      const rows = TABLE.filter((row) => fits(row, job));
      const charged = chargeJobs({ ok: true, report: { v: "job-reconciliation/2", offline: true, retry: "not_inferred", newPaidRequest: false, jobs: [job] } });
      if (rows.length !== (charged.problem === null ? 1 : 0)) throw new Error(`${rows.length} rows fit ${JSON.stringify(job)}, charge ${String(charged.problem)}`);
      const [row] = rows;
      if (row === undefined) continue;
      fitted.set(row.row, (fitted.get(row.row) ?? 0) + 1);
      const want = { id: "job1", charged: row.charged === "paidRaw" ? job.paidRaw : row.charged, basis: row.chargeBasis };
      if (canonicalText(charged.charges) !== canonicalText([want])) throw new Error(`row ${String(row.row)} is charged ${JSON.stringify(charged.charges)}`);
    }
    // The third row takes a refund of 0 and of 1. Each other row fits one job for each of its states.
    expect(fitted.size).toBe(23);
    for (const row of TABLE) expect(fitted.get(row.row), `row ${String(row.row)}`).toBe(row.row === 3 ? 2 : (row.states as unknown[]).length);
  });

  it("is covered by the saved files, but for five states that no file can give", () => {
    const pairOf = (row: unknown, state: unknown): string => `${String(row)} ${String(state)}`;
    const all = TABLE.flatMap((row) => (row.states as unknown[]).map((state) => pairOf(row.row, state)));
    const byHand = UNREACHABLE_ROWS.map((one) => pairOf(one.row, one.job.state));
    expect(byHand).toEqual(["4 Closed", "5 null", "6 null", "7 Open", "7 null"]);
    expect(new Set(VERDICT_CASES.map((one) => pairOf(one.row, one.job.state)))).toEqual(new Set(all.filter((pair) => !byHand.includes(pair))));
    for (const one of [...VERDICT_CASES, ...UNREACHABLE_ROWS]) {
      expect(TABLE.filter((row) => fits(row, { ...one.job })).map((row) => [row.row, row.verdict, row.verdictBasis, row.chargeBasis]), one.name)
        .toEqual([[one.row, one.verdict, one.verdictBasis, one.charge.basis]]);
    }
    expect(new Set(VERDICT_CASES.map((one) => one.verdictBasis)).size).toBe(11);
  });
});

describe("a saved file with jobs", () => {
  it.each(["flop", "x402", "tempo"])("gives the whole expected envelope for each %s job, in file order", (rail) => {
    const cases = VERDICT_CASES.filter((one) => one.job.rail === rail);
    expect(cases).not.toHaveLength(0);
    for (const one of cases) expectLine(one);
  });

  it("hashes the texts as they were read, and the report whatever the spacing of the texts", () => {
    for (const name of ["flop /1: settled for 50 in one closed view, no finality", "x402 evidence: a settle alone", "tempo /2: a proof alone"]) {
      const one = caseNamed(name);
      const spaced = JSON.stringify(one.input, null, 2) + "\n";
      const config = one.config === null ? null : JSON.stringify(one.config, null, 1) + " \n";
      expectLine(one, spaced, config);
      const [before, after] = [linesOf(textOf(one.input), configText(one)), linesOf(spaced, config)].map((lines) => (JSON.parse(lines[0] ?? "null") as { source: Json }).source);
      expect(after?.inputSha256, name).not.toBe(before?.inputSha256);
      expect(after?.reportSha256, name).toBe(before?.reportSha256);
    }
    const wide = x402Evidence([settlement({}, { extra: { name: "\u00e9 \u4e16 \u{1f600}" } })]);
    const claim = caseNamed("x402 evidence: a settle alone");
    expect(textOf(wide)).toContain("\u00e9");
    expectLine({ ...claim, input: wide });
  });

  it("changes a job's verdict only as its later file says", () => {
    const at = (one: VerdictCase): unknown => {
      const envelope = JSON.parse(linesOf(textOf(one.input), configText(one), one.name)[one.line] ?? "null") as Json;
      return `${String(envelope.verdict)} ${String(envelope.verdictBasis)}`;
    };
    const eventsOf = ({ input }: VerdictCase): unknown[] => ("records" in input ? input.records : (input.jobs as Json[])[0]?.events) as unknown[];
    const seen = LIFECYCLES.map(([before, after]) => {
      const earlier = eventsOf(before);
      expect(eventsOf(after).slice(0, earlier.length), after.name).toEqual(earlier);
      expect(eventsOf(after).length, after.name).toBeGreaterThan(earlier.length);
      expect([after.job.id, after.source, after.config]).toEqual([before.job.id, before.source, before.config]);
      return `${before.job.rail}: ${String(at(before))}, then ${String(at(after))}`;
    });
    expect(new Set(seen)).toEqual(new Set([
      "flop: COULD_PAY_TWICE open, then COULD_PAY_TWICE untrusted_finality",
      "flop: COULD_PAY_TWICE open, then COULD_PAY_TWICE settled_trusted",
      "flop: COULD_PAY_TWICE open, then UNKNOWN settled_zero_trusted",
      "flop: COULD_PAY_TWICE open, then UNKNOWN refunded_trusted",
      "flop: COULD_PAY_TWICE open, then COULD_PAY_TWICE hold",
      "x402: COULD_PAY_TWICE pending_authorization, then COULD_PAY_TWICE unverified_claim",
    ]));
  });

  it("charges the exact settled amount below 2 to the 128, and holds a job with any other amount", () => {
    const amountOf = (amount: unknown): unknown[] => {
      const input = flopDocument(2, [flopJob([view("20", "Closed", ["Settled"], amount)], { finality: "fixture_trusted" })]);
      const { job, charge, verdictBasis } = JSON.parse(linesOf(textOf(input), null)[0] ?? "null") as { job: Json; charge: Json; verdictBasis: unknown };
      return [job.paidRaw, charge.charged, verdictBasis];
    };
    expect(amountOf("0")).toEqual(["0", "0", "settled_zero_trusted"]);
    for (const amount of ["1", "9007199254740993", "10000000000000000000000", (TWO_128 - 1n).toString()]) expect(amountOf(amount), amount).toEqual([amount, amount, "settled_trusted"]);
    for (const amount of [TWO_128.toString(), "01", "1e5", "-1", "", bare("0"), bare("-0"), bare("1"), bare("50"), bare("1e5")]) {
      expect(amountOf(amount), JSON.stringify(amount)).toEqual([null, "0", "hold"]);
    }
  });

  it("takes the chain of a tempo evidence file from the configuration alone, and holds a tempo document of another chain", () => {
    const verdictOn = (input: Json, chainId: string): unknown => {
      const { job, verdictBasis } = JSON.parse(linesOf(textOf(input), textOf({ chainId }))[0] ?? "null") as { job: Json; verdictBasis: unknown };
      return [job.checkReason, verdictBasis];
    };
    const claim = caseNamed("tempo /2: a charge alone");
    const { chainId } = TEMPO_CONFIG as { chainId: string };
    expect(verdictOn(claim.input, chainId)).toEqual(["finality", "unverified_claim"]);
    expect(verdictOn(claim.input, chainId + "1")).toEqual(["unreadable", "hold"]);
    for (const chain of [chainId, chainId + "1"]) expect(verdictOn(tempoEvidence([chargeRecord()]), chain)).toEqual(["finality", "unverified_claim"]);
  });

  it("holds a flop or tempo job over a number no double holds, and refuses the x402 file", () => {
    for (const digits of ["1e999", "9".repeat(400)]) {
      const number = bare(digits);
      const reasons = (input: Json, config: Json | null): unknown => {
        const out = outcome(textOf(input), config === null ? null : textOf(config));
        return out.at === null ? out.lines.map((line) => (JSON.parse(line) as { job: Json }).job.checkReason) : out;
      };
      expect(textOf({ number })).toBe(`{"number":${digits}}`);
      for (const version of [1, 2] as const) {
        expect(reasons(flopDocument(version, [flopJob([view(number, "Open")])]), null)).toEqual(["unreadable"]);
        expect(reasons(flopDocument(version, [flopJob([], { finality: number })]), null)).toEqual(["missing"]);
      }
      expect(reasons(tempoEvidence([chargeRecord({}, number)]), TEMPO_CONFIG)).toEqual(["unreadable"]);
      expect(reasons(tempoEvidence([sessionRecord({ spent: number })]), TEMPO_CONFIG)).toEqual(["unreadable"]);
      // The tempo reader asks only whether units is a number.
      expect(reasons(tempoEvidence([sessionRecord({ units: number })]), TEMPO_CONFIG)).toEqual(["finality"]);
      expect(reasons(tempoDocument([flopJob([number])]), TEMPO_CONFIG)).toEqual(["unreadable"]);
      expect(reasons(x402Evidence([settlement({}, { extra: number })]), X402_CONFIG)).toEqual({ at: "lines", refusal: { ok: false, code: 4, reason: "track2: file" } });
      expect(reasons(x402Document([flopJob([number])]), X402_CONFIG)).toEqual({ at: "lines", refusal: { ok: false, code: 4, reason: "track2: schema" } });
    }
  });

  it("carries no free text of a payment into a line", () => {
    const hostile = VERDICT_CASES.filter((one) => /hostile/i.test(one.name));
    for (const field of ["extra", "extensions", "errorReason", "errorMessage", "resource", "challengeId", "subscriptionId", "externalId", "timestamp"]) {
      expect(hostile.some((one) => one.name.includes(field)), field).toBe(true);
    }
    for (const one of hostile) {
      const text = textOf(one.input);
      const receipts = "records" in one.input ? (one.input.records as Json[]).flatMap((record) => (typeof record.receipt === "string" ? [record.receipt] : [])) : [];
      expect(text + receipts.map((receipt) => Buffer.from(receipt, "base64url").toString("utf8")).join(""), one.name).toContain(HOSTILE_WORD);
      const line = linesOf(text, configText(one), one.name).join("");
      expect(line, one.name).toMatch(/^[\x20-\x7e]+$/);
      expect(line, one.name).not.toContain(HOSTILE_WORD);
      for (const receipt of receipts) expect(line, one.name).not.toContain(receipt);
    }
  });

  it("takes 64 jobs, events and records, and nesting of 64", () => {
    const many = <T>(make: (at: number) => T): T[] => Array.from({ length: 64 }, (_, at) => make(at));
    const ids = many((at) => "j" + (63 - at));
    const jobIds = (input: Json, config: Json | null): unknown[] =>
      linesOf(textOf(input), config === null ? null : textOf(config)).map((line) => (JSON.parse(line) as { job: Json }).job.id);
    for (const [file, config] of [
      [(jobs: Json[]) => flopDocument(1, jobs), null], [(jobs: Json[]) => flopDocument(2, jobs), null], [x402Document, X402_CONFIG], [tempoDocument, TEMPO_CONFIG],
    ] as const) {
      expect(jobIds(file(ids.map((id) => flopJob([], { id }))), config)).toEqual(ids);
      expect(jobIds(file([flopJob(many(() => ({})))]), config)).toEqual(["job1"]);
    }
    for (const [file, config, record] of [[x402Evidence, X402_CONFIG, settlement()], [tempoEvidence, TEMPO_CONFIG, chargeRecord()]] as const) {
      expect(jobIds(file(ids.map((job) => ({ ...record, job }))), config)).toEqual(ids);
      expect(jobIds(file(many(() => record)), config)).toEqual(["job1"]);
    }
    let deep: unknown = "x";
    for (let level = 0; level < 60; level += 1) deep = [deep];
    expect(jobIds(flopDocument(1, [flopJob([deep])]), null)).toEqual(["job1"]);
  });
});

describe("a saved file without a line", () => {
  it("is refused when it or its configuration is over the bound it was read with, or its configuration is left out", () => {
    const claim = caseNamed("x402 evidence: a settle alone");
    const [text, config] = [textOf(claim.input), textOf(X402_CONFIG)];
    expect(readVerdictInput(loaded(text, text.length - 1))).toEqual({ ok: false, code: 4, reason: "track2: file" });
    const read = readVerdictInput(loaded(text, text.length));
    if (!read.ok) throw new Error(read.reason);
    expect(verdictLines(read.input, loaded(config, config.length)).ok).toBe(true);
    expect(verdictLines(read.input, loaded(config, config.length - 1))).toEqual({ ok: false, code: 4, reason: "track2: config" });
    for (const input of [x402Evidence([]), x402Document([flopJob([])]), tempoEvidence([]), tempoDocument([flopJob([])])]) {
      const unpaired = readVerdictInput(loaded(textOf(input)));
      expect(unpaired.ok && verdictLines(unpaired.input)).toEqual({ ok: false, code: 2, reason: "track2: usage" });
    }
  });

  it("gives no line for no jobs and no records", () => {
    for (const { name, text, config } of EMPTY_INPUTS) expect(outcome(text, config), name).toEqual({ at: null, lines: [] });
  });

  it("is refused as a whole with a fixed reason and nothing of the file in it", () => {
    for (const { name, text, config, at, code, reason } of VERDICT_REFUSALS) expect(outcome(text, config), name).toStrictEqual({ at, refusal: { ok: false, code, reason } });
    expect(new Set(VERDICT_REFUSALS.map(({ at, code, reason }) => `${at} ${code} ${reason}`))).toEqual(new Set([
      "input 4 track2: file", "input 4 track2: schema", "pair 2 track2: usage", "lines 4 track2: config", "lines 4 track2: file", "lines 4 track2: schema", "lines 4 track2: charge",
    ]));
  });
});
