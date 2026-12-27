// Saved payment files for the three rails, each with the whole verdict envelope expected from it.
// Every id, address, hash and channel here is made up. Nothing here calls the code under test: the
// expected values are written out, and envelopeOf only adds the hashes of the texts it is given.
import { createHash } from "node:crypto";
import type { ChargeBasis } from "../../src/job-charge.js";
import type { JobRowV2 } from "../../src/job-v2.js";

export type Json = Record<string, unknown>;
export type Verdict = "COULD_PAY_TWICE" | "UNKNOWN";
export type VerdictBasis =
  | "settled_trusted" | "open" | "hold" | "pending_authorization" | "untrusted_finality" | "unverified_claim"
  | "settled_zero_trusted" | "refunded_trusted" | "asserted" | "missing" | "proof_no_payment";
export type InputSchema = "job-reconciliation/1" | "job-reconciliation/2" | "x402-evidence/1" | "tempo-evidence/1";
export type SourceFinality = null | "RPC_REPORTED" | "UNKNOWN" | "fixture_trusted";

/** What one envelope says about its job, apart from the source. */
export interface Answer {
  /** The number of the one row of the verdict table that the job fits. */
  readonly row: number;
  readonly job: JobRowV2;
  readonly charge: { readonly schema: "job-charge/1"; readonly charged: string; readonly basis: ChargeBasis };
  readonly verdict: Verdict;
  readonly verdictBasis: VerdictBasis;
}

export interface ExpectedEnvelope extends Answer {
  readonly name: string;
  readonly inputSchema: InputSchema;
  readonly source: { readonly origin: "observed" | "asserted"; readonly finality: SourceFinality };
  /** Every job of the report the input folds to, in order. The report hash is taken over these. */
  readonly reportJobs: readonly JobRowV2[];
}

/** One envelope of one input. An input with several jobs has one case for each, in file order. */
export interface VerdictCase extends ExpectedEnvelope {
  /** The input object. textOf gives its file text. */
  readonly input: Json;
  /** The operator configuration, or null where none may be given. */
  readonly config: Json | null;
  /** How many envelopes the input gives, and which of them this one is, from 0. */
  readonly lines: number;
  readonly line: number;
}

/** An input or configuration text that gives no envelope, and the call that refuses it. */
export interface VerdictRefusalCase {
  readonly name: string;
  readonly text: string;
  readonly config: string | null;
  readonly at: "input" | "pair" | "lines";
  readonly code: 2 | 4;
  readonly reason: "track2: file" | "track2: schema" | "track2: usage" | "track2: config" | "track2: charge";
}

// ---------------------------------------------------------------------------------------------
// Text

/** A JSON number spelled exactly so. No JavaScript value keeps 1e999 or -0, so textOf writes it. */
export const bare = (digits: string): string => "number:" + digits;

/** The file text of an input or a configuration. */
export const textOf = (value: unknown): string => JSON.stringify(value).replace(/"number:([-+.0-9eE]+)"/g, "$1");

const sha256 = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");

/** Compact JSON with every object's keys in ascending order of their UTF-16 code units. */
export function canonicalText(value: unknown): string {
  return JSON.stringify(value, (_key, each: unknown) =>
    each !== null && typeof each === "object" && !Array.isArray(each)
      ? Object.fromEntries(Object.entries(each).sort(([a], [b]) => (a < b ? -1 : 1)))
      : each);
}

export const DISCLOSURE =
  "Offline single-file verdict only. Replay across separate files is not checked. Origin and finality repeat the input file (unrecognized FLOP finality values normalize to UNKNOWN) and are not checked. Independent verifier is none on x402 and Tempo; fixture_trusted on FLOP is an input assumption, not consensus finality. Charged 0 is a decision not to charge, not a payment fact. UNKNOWN is not a lower risk than COULD_PAY_TWICE and never means safe to retry.";

/** The whole report the input folds to. The first schema version has no rail in its rows. */
export function reportOf(expected: ExpectedEnvelope): Json {
  const first = expected.inputSchema === "job-reconciliation/1";
  const jobs = expected.reportJobs.map((job) => (first ? Object.fromEntries(Object.entries(job).filter(([key]) => key !== "rail")) : job));
  return { v: first ? "job-reconciliation/1" : "job-reconciliation/2", offline: true, retry: "not_inferred", newPaidRequest: false, jobs };
}

/** The expected envelope for the exact texts the case was read from. */
export function envelopeOf(expected: ExpectedEnvelope, rawInputText: string, rawConfigText: string | null = null): Json {
  const report = reportOf(expected);
  return {
    v: "evidence-envelope/2",
    offline: true,
    retry: "not_inferred",
    newPaidRequest: false,
    verdict: expected.verdict,
    verdictBasis: expected.verdictBasis,
    rail: expected.job.rail,
    source: {
      inputSchema: expected.inputSchema,
      reportSchema: report.v,
      rules: "track2-rules/1",
      inputSha256: sha256(rawInputText),
      configSha256: rawConfigText === null ? null : sha256(rawConfigText),
      reportSha256: sha256(canonicalText(report)),
      origin: expected.source.origin,
      finality: expected.source.finality,
      independentVerifier: "none",
    },
    job: { ...expected.job },
    charge: { ...expected.charge },
    disclosure: DISCLOSURE,
  };
}

// ---------------------------------------------------------------------------------------------
// The answers, one function for each kind of row

type Rail = JobRowV2["rail"];
type NoId = Omit<Answer, "job"> & { readonly job: Omit<JobRowV2, "id"> };

const charge = (charged: string, basis: ChargeBasis): Answer["charge"] => ({ schema: "job-charge/1", charged, basis });

const settled = (paidRaw: string): NoId => ({
  row: 1, verdict: "COULD_PAY_TWICE", verdictBasis: "settled_trusted", charge: charge(paidRaw, "settled-final"),
  job: { rail: "flop", finished: true, paidTo: "miner", paidRaw, terminal: "ComputeChannel.Settled", hold: null, checkReason: null, needsChecking: false, state: "Closed" },
});
const SETTLED_ZERO: NoId = {
  row: 2, verdict: "UNKNOWN", verdictBasis: "settled_zero_trusted", charge: charge("0", "settled-zero"),
  job: { rail: "flop", finished: true, paidTo: "miner", paidRaw: "0", terminal: "ComputeChannel.Settled", hold: null, checkReason: null, needsChecking: false, state: "Closed" },
};
const refunded = (paidRaw: string): NoId => ({
  row: 3, verdict: "UNKNOWN", verdictBasis: "refunded_trusted", charge: charge("0", "refunded"),
  job: { rail: "flop", finished: true, paidTo: "buyer", paidRaw, terminal: "ComputeChannel.TimedOutRefunded", hold: null, checkReason: null, needsChecking: false, state: "Closed" },
});

const unfinished = (row: number, rail: Rail, checkReason: string, verdict: Verdict, verdictBasis: VerdictBasis, state: JobRowV2["state"] = null): NoId => ({
  row, verdict, verdictBasis, charge: charge("0", "not-finished"),
  job: { rail, finished: false, paidTo: null, paidRaw: null, terminal: null, hold: null, checkReason, needsChecking: true, state },
});
const held = (row: number, rail: Rail, hold: NonNullable<JobRowV2["hold"]>, state: JobRowV2["state"] = null): NoId => {
  const answer = unfinished(row, rail, hold, "COULD_PAY_TWICE", "hold", state);
  return { ...answer, job: { ...answer.job, hold } };
};
const unsure = (row: number, rail: Rail, verdictBasis: VerdictBasis): NoId => ({
  row, verdict: "COULD_PAY_TWICE", verdictBasis, charge: charge("0", "unknown"),
  job: { rail, finished: "UNKNOWN", paidTo: "UNKNOWN", paidRaw: "UNKNOWN", terminal: "UNKNOWN", hold: null, checkReason: "finality", needsChecking: true, state: null },
});

const OPEN = unfinished(4, "flop", "open-view", "COULD_PAY_TWICE", "open", "Open");
const RECONCILE_OPEN = held(5, "flop", "reconcile", "Open");
const RECONCILE_CLOSED = held(5, "flop", "reconcile", "Closed");
const EXPIRED_OPEN = held(6, "flop", "expired-open", "Open");
const EXPIRED_CLOSED = held(6, "flop", "expired-open", "Closed");
const NO_RECEIPT = held(7, "flop", "closed-no-receipt", "Closed");
const UNREADABLE_OPEN = held(8, "flop", "unreadable", "Open");
const UNREADABLE_CLOSED = held(8, "flop", "unreadable", "Closed");
const UNREADABLE = held(8, "flop", "unreadable");
const ASSERTED = unfinished(9, "flop", "asserted", "UNKNOWN", "asserted");
const MISSING = unfinished(10, "flop", "missing", "UNKNOWN", "missing");
const UNTRUSTED = unsure(11, "flop", "untrusted_finality");

const X402_PENDING = unfinished(12, "x402", "settlement_pending", "COULD_PAY_TWICE", "pending_authorization");
const X402_RECONCILE = held(13, "x402", "reconcile");
const X402_UNREADABLE = held(14, "x402", "unreadable");
const X402_ASSERTED = unfinished(15, "x402", "asserted", "UNKNOWN", "asserted");
const X402_MISSING = unfinished(16, "x402", "missing", "UNKNOWN", "missing");
const X402_CLAIM = unsure(17, "x402", "unverified_claim");

const TEMPO_PROOF = unfinished(18, "tempo", "proof-no-payment", "UNKNOWN", "proof_no_payment");
const TEMPO_RECONCILE = held(19, "tempo", "reconcile");
const TEMPO_UNREADABLE = held(20, "tempo", "unreadable");
const TEMPO_ASSERTED = unfinished(21, "tempo", "asserted", "UNKNOWN", "asserted");
const TEMPO_MISSING = unfinished(22, "tempo", "missing", "UNKNOWN", "missing");
const TEMPO_CLAIM = unsure(23, "tempo", "unverified_claim");

const JOB = "job1";
const OTHER_JOB = "Job-2:b.c_d";

interface Line {
  readonly answer: NoId;
  readonly id?: string;
  readonly origin?: "observed" | "asserted";
  readonly finality?: SourceFinality;
}

/** The cases of one input: one for each expected line. */
function casesOf(name: string, input: Json, config: Json | null, expected: readonly Line[]): VerdictCase[] {
  const jobs = expected.map(({ answer, id = JOB }): JobRowV2 => ({ id, ...answer.job }));
  return expected.map(({ answer, id = JOB, origin = "observed", finality = null }, line) => ({
    ...answer,
    name: expected.length === 1 ? name : name + ", job " + (line + 1),
    job: { id, ...answer.job },
    inputSchema: input.v as InputSchema,
    source: { origin, finality },
    reportJobs: jobs,
    input,
    config,
    lines: expected.length,
    line,
  }));
}

/** Text that must stay out of every line: a colour code, a line break, quotes and markup around one plain word. */
export const HOSTILE = "\u001b[31mHOSTILE\r\n\"}</b>\u0000\\";
/** The plain word of HOSTILE, which no JSON escape changes. */
export const HOSTILE_WORD = "HOSTILE";

export const TWO_96 = 1n << 96n;
export const TWO_128 = 1n << 128n;
export const TWO_256 = 1n << 256n;
const LARGEST = (TWO_128 - 1n).toString();
/** A number past the range of a double, by its exponent and by its length. */
const HUGE_NUMBERS = [["1e999", bare("1e999")], ["-1e999", bare("-1e999")], ["400 digits", bare("9".repeat(400))]] as const;
/** What is not one canonical decimal string below a limit, whatever the limit. */
const BAD_AMOUNTS: readonly unknown[] = [
  "01", "1e5", "", "-1", "+1", " 1", "1 ", "1.0", "0x1", "1_0", null, true, ["1"],
  bare("0"), bare("-0"), bare("1"), bare("50"), bare("1e5"), bare("0.1"),
];

// ---------------------------------------------------------------------------------------------
// FLOP

const CHANNEL = "0x" + "11".repeat(32);
const OTHER_CHANNEL = "0x" + "22".repeat(32);

/** One saved view of a channel that expires at height 100. Each receipt is for the view's own escrow. */
export function view(now: unknown, state: unknown, receipts: readonly string[] = [], escrow: unknown = "50", id = CHANNEL): Json {
  return { now, channel: { id, state, expiry: "100", escrow }, receipts: receipts.map((name) => ({ name, channelId: id, amount: escrow })) };
}
const SETTLED = ["ComputeChannel.Settled"];
const REFUNDED = ["ComputeChannel.TimedOutRefunded"];
const NOT_FOUND: Json = { now: "30", channel: null, receipts: [] };

/** A document of the first or second schema version. The first names no rail. */
export function flopDocument(version: 1 | 2, jobs: readonly Json[]): Json {
  return { v: "job-reconciliation/" + version, jobs: version === 1 ? jobs : jobs.map((job) => ({ rail: "flop", ...job })) };
}
export const flopJob = (events: readonly unknown[], over: Json = {}): Json => ({ id: JOB, origin: "observed", events, ...over });

/** One saved job, with its answer under trusted finality and under every other finality. */
interface FlopShape {
  readonly name: string;
  readonly events: readonly unknown[];
  readonly trusted: NoId;
  readonly other: NoId;
  readonly origin?: "asserted";
}
const either = (name: string, events: readonly unknown[], answer: NoId, over: { readonly origin?: "asserted" } = {}): FlopShape =>
  ({ name, events, trusted: answer, other: answer, ...over });
const ended = (name: string, events: readonly unknown[], trusted: NoId): FlopShape => ({ name, events, trusted, other: UNTRUSTED });

const OPENED = view("10", "Open");
const FLOP_SHAPES: readonly FlopShape[] = [
  ended("settled for 50 in one closed view", [view("20", "Closed", SETTLED)], settled("50")),
  ended("settled for 50 on an open view", [OPENED, view("20", "Open", SETTLED)], settled("50")),
  ended("settled for 0 on an open view", [view("10", "Open", [], "0"), view("20", "Open", SETTLED, "0")], SETTLED_ZERO),
  ended("refunded 50 after its expiry", [OPENED, view("101", "Closed", REFUNDED)], refunded("50")),
  ended("refunded 0 after its expiry", [view("10", "Open", [], "0"), view("101", "Closed", REFUNDED, "0")], refunded("0")),
  ended("refunded after an open view past its expiry", [view("101", "Open"), view("102", "Closed", REFUNDED)], refunded("50")),
  either("open before its expiry", [OPENED], OPEN),
  either("open at its expiry", [OPENED, view("100", "Open")], OPEN),
  either("open views out of order", [view("20", "Open"), view("10", "Open")], RECONCILE_OPEN),
  either("open, then closed and settled for 50", [OPENED, view("20", "Closed", SETTLED)], RECONCILE_CLOSED),
  either("open, then closed and settled for 0", [view("10", "Open", [], "0"), view("20", "Closed", SETTLED, "0")], RECONCILE_CLOSED),
  either("a refund before the expiry", [OPENED, view("50", "Closed", REFUNDED)], RECONCILE_CLOSED),
  either("a refund with no open view", [view("101", "Closed", REFUNDED)], RECONCILE_CLOSED),
  either("open past its expiry", [view("101", "Open")], EXPIRED_OPEN),
  either("a refund seen on an open view past its expiry", [view("101", "Open", REFUNDED)], EXPIRED_CLOSED),
  either("closed with no receipt", [OPENED, view("20", "Closed")], NO_RECEIPT),
  either("not found after an open view", [OPENED, NOT_FOUND], UNREADABLE_OPEN),
  either("not found after a settle", [view("20", "Closed", SETTLED), NOT_FOUND], UNREADABLE_CLOSED),
  either("not found beside a refund", [OPENED, view("101", "Closed", REFUNDED), NOT_FOUND], UNREADABLE_CLOSED),
  either("not found alone", [NOT_FOUND], UNREADABLE),
  either("a channel in the state Missing", [view("10", "Missing")], UNREADABLE),
  either("an error body in place of a view", [{ error: "not found", status: "404" }], UNREADABLE),
  either("no events", [], MISSING),
  either("asserted with a settle", [view("20", "Closed", SETTLED)], ASSERTED, { origin: "asserted" }),
  either("asserted with no events", [], ASSERTED, { origin: "asserted" }),
];

/** Each finality a file may hold, undefined for none, and how the envelope repeats it. */
const FLOP_FINALITY: readonly (readonly [string, unknown, SourceFinality])[] = [
  ["no finality", undefined, null],
  ["finality null", null, null],
  ["finality RPC_REPORTED", "RPC_REPORTED", "RPC_REPORTED"],
  ["finality fixture_trusted", "fixture_trusted", "fixture_trusted"],
  ["finality finalized", "finalized", "UNKNOWN"],
  ["finality 123", bare("123"), "UNKNOWN"],
];
/** More spellings that are neither null nor one of the two words, tried on the ended jobs only. */
const FLOP_FINALITY_ODD: readonly (readonly [string, unknown, SourceFinality])[] = [
  ["UNKNOWN"], ["Fixture_trusted"], [" fixture_trusted"], ["fixture_trusted\n"], ["FIXTURE_TRUSTED"], ["rpc_reported"], ["null"], [""],
  [HOSTILE, "hostile text"], [false, "false"], [true, "true"], [["fixture_trusted"], "a list"], [{}, "an object"], [bare("0"), "0"], [bare("1e999"), "1e999"],
].map(([value, name = JSON.stringify(value)]) => ["finality " + String(name), value, "UNKNOWN"] as const);

function flopCases(name: string, events: readonly unknown[], answer: NoId, finality: readonly [string, unknown, SourceFinality], origin: "observed" | "asserted" = "observed"): VerdictCase[] {
  const [label, value, repeated] = finality;
  const job = flopJob(events, value === undefined ? { origin } : { origin, finality: value });
  return ([1, 2] as const).flatMap((version) =>
    casesOf(`flop /${version}: ${name}, ${label}`, flopDocument(version, [job]), null, [{ answer, origin, finality: repeated }]));
}
const [NO_FINALITY, , , TRUSTED] = FLOP_FINALITY as readonly [typeof FLOP_FINALITY[number], unknown, unknown, typeof FLOP_FINALITY[number]];

const FLOP_CASES: readonly VerdictCase[] = [
  ...FLOP_SHAPES.flatMap((shape) => [...FLOP_FINALITY, ...(shape.trusted === shape.other ? [] : FLOP_FINALITY_ODD)].flatMap((finality) =>
    flopCases(shape.name, shape.events, finality[1] === "fixture_trusted" ? shape.trusted : shape.other, finality, shape.origin))),
  ...[["1", settled("1")], [LARGEST, settled(LARGEST)], ["0", SETTLED_ZERO]].flatMap(([amount, answer]) =>
    flopCases(`settled for ${String(amount)}`, [view("20", "Closed", SETTLED, amount)], answer as NoId, TRUSTED)),
  ...["1", LARGEST].flatMap((amount) =>
    flopCases(`refunded ${amount}`, [view("10", "Open", [], amount), view("101", "Closed", REFUNDED, amount)], refunded(amount), TRUSTED)),
  ...[TWO_128.toString(), (TWO_128 + 1n).toString(), "9".repeat(400), ...BAD_AMOUNTS].flatMap((amount) =>
    flopCases(`settled for ${JSON.stringify(amount).slice(0, 48)}, which is no amount`, [view("20", "Closed", SETTLED, amount)], UNREADABLE, TRUSTED)),
  ...flopCases("a receipt for another amount than the escrow", [{ ...view("20", "Closed"), receipts: [{ name: "Settled", channelId: CHANNEL, amount: "49" }] }], RECONCILE_CLOSED, TRUSTED),
  ...flopCases("a receipt for another channel", [{ ...view("20", "Closed"), receipts: [{ name: "Settled", channelId: OTHER_CHANNEL, amount: "50" }] }], RECONCILE_CLOSED, TRUSTED),
  ...HUGE_NUMBERS.flatMap(([name, number]) => [
    ...flopCases(`the height ${name}`, [view(number, "Closed", SETTLED)], UNREADABLE, TRUSTED),
    ...flopCases(`the escrow ${name}`, [view("20", "Closed", SETTLED, number)], UNREADABLE, TRUSTED),
    ...flopCases(`the event ${name}`, [number], UNREADABLE, NO_FINALITY),
    ...flopCases("no events", [], MISSING, [`finality ${name}`, number, "UNKNOWN"]),
  ]),
  ...flopCases("hostile text beside a view", [{ ...view("20", "Closed", SETTLED), extra: HOSTILE }], UNREADABLE, TRUSTED),
  ...([1, 2] as const).flatMap((version) => casesOf(
    `flop /${version}: every kind of job in one file, in file order`,
    flopDocument(version, FLOP_SHAPES.map((shape, at) => flopJob(shape.events, { id: "z" + (99 - at), origin: shape.origin ?? "observed", finality: "fixture_trusted" }))),
    null,
    FLOP_SHAPES.map((shape, at) => ({ answer: shape.trusted, id: "z" + (99 - at), origin: shape.origin ?? "observed", finality: "fixture_trusted" })),
  )),
];

// ---------------------------------------------------------------------------------------------
// x402

const NETWORK = "eip155:8453";
const ASSET = "0x" + "a1".repeat(20);
const PAY_TO = "0x" + "b2".repeat(20);
const PAYER = "0x" + "c3".repeat(20);
const NONCE = "0x" + "11".repeat(32);
const OTHER_NONCE = "0x" + "22".repeat(32);
const TRANSACTION = "0x" + "e5".repeat(32);
const OTHER_TRANSACTION = "0x" + "f6".repeat(32);
/** The exact Permit2 proxy, a fixed public contract. */
const PERMIT2_PROXY = "0x402085c248eea27d92e8b30b2c58ed07f9e20001";

export const X402_CONFIG: Json = { network: NETWORK, asset: ASSET, payTo: PAY_TO };
/** The same operator paid at another address, so no record of the files here is theirs. */
export const X402_WRONG_CONFIG: Json = { ...X402_CONFIG, payTo: "0x" + "d4".repeat(20) };

interface Payment { readonly job?: string; readonly amount?: unknown; readonly nonce?: string; readonly permit2?: boolean; readonly payload?: Json; readonly extra?: unknown }

/** A recorded authorization with no settlement. */
export function authorization({ job = JOB, amount = "1000", nonce = NONCE, permit2 = false, payload = {}, extra = {} }: Payment = {}): Json {
  const signed = permit2
    ? { signature: "0xsig", permit2Authorization: { from: PAYER, permitted: { token: ASSET, amount }, spender: PERMIT2_PROXY, nonce: "7", deadline: "1760000000", witness: { to: PAY_TO, validAfter: "0" } } }
    : { signature: "0xsig", authorization: { from: PAYER, to: PAY_TO, value: amount, validAfter: "0", validBefore: "1760000000", nonce } };
  const accepted = { scheme: "exact", network: NETWORK, asset: ASSET, amount, payTo: PAY_TO, maxTimeoutSeconds: 60, extra };
  return { job, kind: "authorization", paymentPayload: { x402Version: 2, accepted, payload: signed, ...payload } };
}
/** The same payment with the facilitator's settle response. */
export function settlement(response: Json = {}, payment: Payment = {}): Json {
  return { ...authorization(payment), kind: "settle", settleResponse: { success: true, transaction: TRANSACTION, network: NETWORK, ...response } };
}
const FAILED = settlement({ success: false, transaction: "", errorReason: "insufficient_funds" });
const without = (value: Json, name: string): Json => Object.fromEntries(Object.entries(value).filter(([key]) => key !== name));

export const x402Evidence = (records: readonly unknown[]): Json => ({ v: "x402-evidence/1", records });
export const x402Document = (jobs: readonly Json[]): Json => ({ v: "job-reconciliation/2", jobs: jobs.map((job) => ({ rail: "x402", ...job })) });

const AUTHORIZED: Json = {
  kind: "authorization", pendingId: `x402:${NETWORK}:${PAYER}:${NONCE}`, amount: "1000", validAfter: "0", deadline: "1760000000",
  to: PAY_TO, asset: ASSET, resourceSha256: null,
};
const PAID: Json = { ...AUTHORIZED, kind: "settle", settledId: `x402:${NETWORK}:${TRANSACTION}`, settledAmount: null };
const x402Marker = (problem: string): Json => ({ kind: "marker", record: "0", problem });

const x402Records = (name: string, records: readonly unknown[], answer: NoId, config: Json = X402_CONFIG): VerdictCase[] =>
  casesOf("x402 evidence: " + name, x402Evidence(records), config, [{ answer }]);
const x402Events = (name: string, events: readonly unknown[], answer: NoId, config: Json = X402_CONFIG): VerdictCase[] =>
  casesOf("x402 /2: " + name, x402Document([flopJob(events)]), config, [{ answer }]);

/** Hostile text in each field of a payment that the payer or the facilitator fills in freely. */
const X402_HOSTILE: readonly (readonly [string, Json])[] = [
  ["extra", settlement({}, { extra: { name: HOSTILE, [HOSTILE]: HOSTILE } })],
  ["extensions", settlement({}, { payload: { extensions: { [HOSTILE]: HOSTILE } } })],
  ["resource", settlement({}, { payload: { resource: { url: HOSTILE, description: HOSTILE, mimeType: HOSTILE, serviceName: HOSTILE, iconUrl: HOSTILE, tags: [HOSTILE] } } })],
  ["errorReason", settlement({ errorReason: HOSTILE })],
  ["errorMessage", settlement({ errorMessage: HOSTILE })],
  ["the response's extra", settlement({ extra: { [HOSTILE]: HOSTILE } })],
  ["the response's extensions", settlement({ extensions: { [HOSTILE]: HOSTILE }, extensionResponses: HOSTILE })],
];

const X402_CASES: readonly VerdictCase[] = [
  ...x402Records("an authorization alone", [authorization()], X402_PENDING),
  ...x402Records("a permit2 authorization alone", [authorization({ permit2: true })], X402_PENDING),
  ...x402Records("the same authorization twice", [authorization(), authorization()], X402_PENDING),
  ...x402Records("a settle alone", [settlement()], X402_CLAIM),
  ...x402Records("an authorization, then its settle", [authorization(), settlement()], X402_CLAIM),
  ...x402Records("a permit2 settle that repeats its payer and amount", [settlement({ payer: PAYER, amount: "1000" }, { permit2: true })], X402_CLAIM),
  ...["1", LARGEST, TWO_128.toString(), (TWO_256 - 1n).toString()].flatMap((amount) => x402Records(`a settle for ${amount}`, [settlement({ amount }, { amount })], X402_CLAIM)),
  ...x402Records("a settle for 0 where 7 was signed", [settlement({ amount: "0" }, { amount: "7" })], X402_RECONCILE),
  ...x402Records("one authorization with two transactions", [settlement(), settlement({ transaction: OTHER_TRANSACTION })], X402_RECONCILE),
  ...x402Records("two authorizations", [authorization(), authorization({ nonce: OTHER_NONCE })], X402_RECONCILE),
  ...x402Records("a settle with no response", [without(settlement(), "settleResponse")], X402_UNREADABLE),
  ...x402Records("a settle with a null response", [{ ...settlement(), settleResponse: null }], X402_UNREADABLE),
  ...x402Records("an authorization, then a settle with a null response", [authorization(), { ...settlement(), settleResponse: null }], X402_UNREADABLE),
  ...x402Records("a not found body in place of a response", [{ ...settlement(), settleResponse: { error: "not found", status: 404 } }], X402_UNREADABLE),
  ...x402Records("a failed settle alone", [FAILED], X402_UNREADABLE),
  ...x402Records("an authorization, then a failed settle", [authorization(), FAILED], X402_UNREADABLE),
  ...x402Records("a failed settle, then a settle of the same authorization", [FAILED, settlement()], X402_UNREADABLE),
  ...x402Records("a settle, then a failed settle of the same authorization", [settlement(), FAILED], X402_UNREADABLE),
  ...x402Records("an authorization for 0", [authorization({ amount: "0" })], X402_UNREADABLE),
  ...x402Records("a settle for 0", [settlement({ amount: "0" }, { amount: "0" })], X402_UNREADABLE),
  ...x402Records("a refund record", [{ job: JOB, kind: "refund" }], X402_UNREADABLE),
  ...x402Records("a settle for 2 to the 256", [settlement({}, { amount: TWO_256.toString() })], X402_UNREADABLE),
  ...BAD_AMOUNTS.flatMap((amount) => x402Records(`a settle for ${JSON.stringify(amount)}, which is no amount`, [settlement({}, { amount })], X402_UNREADABLE)),
  ...x402Records("a settle at the configured bound of its asset", [settlement()], X402_UNREADABLE, { ...X402_CONFIG, assetBounds: { [NETWORK + ":" + ASSET]: "1000" } }),
  ...x402Records("a settle below the configured bound of its asset", [settlement()], X402_CLAIM, { ...X402_CONFIG, assetBounds: { [NETWORK + ":" + ASSET]: "1001" } }),
  ...x402Records("a settle read with another payee configured", [settlement()], X402_UNREADABLE, X402_WRONG_CONFIG),
  ...x402Records("a settle read with another network configured", [settlement()], X402_UNREADABLE, { ...X402_CONFIG, network: "eip155:1" }),
  ...X402_HOSTILE.flatMap(([field, record]) => x402Records("hostile text in " + field, [record], X402_CLAIM)),
  ...x402Records("hostile text in the errorReason of a failed settle", [settlement({ success: false, transaction: HOSTILE, errorReason: HOSTILE })], X402_UNREADABLE),
  ...casesOf("x402 evidence: one payment in two jobs", x402Evidence([settlement(), settlement({}, { job: OTHER_JOB })]), X402_CONFIG, [
    { answer: X402_UNREADABLE }, { answer: X402_UNREADABLE, id: OTHER_JOB },
  ]),
  ...casesOf("x402 evidence: two payments, records interleaved", x402Evidence([
    authorization({ job: OTHER_JOB }), authorization({ nonce: OTHER_NONCE }), settlement({}, { job: OTHER_JOB }),
  ]), X402_CONFIG, [{ answer: X402_CLAIM, id: OTHER_JOB }, { answer: X402_PENDING }]),

  ...x402Events("an authorization alone", [AUTHORIZED], X402_PENDING),
  ...x402Events("a settle alone", [PAID], X402_CLAIM),
  ...x402Events("an authorization, then its settle", [AUTHORIZED, PAID], X402_CLAIM),
  ...x402Events("a settle that repeats its amount", [{ ...PAID, settledAmount: "1000" }], X402_CLAIM),
  ...x402Events("a settle for 0 where 7 was signed", [{ ...PAID, amount: "7", settledAmount: "0" }], X402_RECONCILE),
  ...x402Events("one authorization with changed terms", [AUTHORIZED, { ...PAID, deadline: "1760000001" }], X402_RECONCILE),
  ...x402Events("a marker of a failed settle", [x402Marker("success-false")], X402_UNREADABLE),
  ...x402Events("a marker of a failed settle, then a settle", [x402Marker("success-false"), PAID], X402_UNREADABLE),
  ...x402Events("a settle for 0", [{ ...PAID, amount: "0" }], X402_UNREADABLE),
  ...x402Events("a settle with no transaction", [without(PAID, "settledId")], X402_UNREADABLE),
  ...BAD_AMOUNTS.flatMap((amount) => x402Events(`a settle for ${JSON.stringify(amount)}, which is no amount`, [{ ...PAID, amount }], X402_UNREADABLE)),
  ...x402Events("not found", [{ channel: null }], X402_UNREADABLE),
  ...x402Events("an error body", [{ error: "not found", status: "404" }], X402_UNREADABLE),
  ...x402Events("no events", [], X402_MISSING),
  ...x402Events("a settle read with another payee configured", [PAID], X402_UNREADABLE, X402_WRONG_CONFIG),
  ...x402Events("a settle read with another network configured", [PAID], X402_UNREADABLE, { ...X402_CONFIG, network: "eip155:1" }),
  ...x402Events("hostile text beside an event", [{ ...PAID, extra: HOSTILE }], X402_UNREADABLE),
  ...casesOf("x402 /2: asserted with a settle", x402Document([flopJob([PAID], { origin: "asserted" })]), X402_CONFIG, [{ answer: X402_ASSERTED, origin: "asserted" }]),
  ...casesOf("x402 /2: an observed job, then an asserted job with the same payment", x402Document([
    flopJob([PAID]), flopJob([AUTHORIZED], { id: OTHER_JOB, origin: "asserted" }),
  ]), X402_CONFIG, [{ answer: X402_UNREADABLE }, { answer: X402_ASSERTED, id: OTHER_JOB, origin: "asserted" }]),
  ...casesOf("x402 /2: an asserted job, then an observed job with the same payment", x402Document([
    flopJob([PAID], { id: OTHER_JOB, origin: "asserted" }), flopJob([AUTHORIZED]),
  ]), X402_CONFIG, [{ answer: X402_ASSERTED, id: OTHER_JOB, origin: "asserted" }, { answer: X402_UNREADABLE }]),
];

// ---------------------------------------------------------------------------------------------
// Tempo

const REFERENCE = "0x" + "a1".repeat(32);
const OTHER_REFERENCE = "0x" + "b2".repeat(32);
const CHALLENGE = "ch_1";

export const TEMPO_CONFIG: Json = { chainId: "1" };
/** The first session protocol, which allows amounts up to 2 to the 128. */
export const TEMPO_V1_CONFIG: Json = { chainId: "1", sessionProtocol: "v1" };
/** Another chain, so no event of the documents here is on it. */
export const TEMPO_WRONG_CONFIG: Json = { chainId: "42" };

const encoded = (receipt: Json): string => Buffer.from(textOf(receipt), "utf8").toString("base64url");
const CHARGE_RECEIPT: Json = { method: "tempo", reference: REFERENCE, status: "success", timestamp: "2026-01-01T00:00:00Z" };
const SESSION_RECEIPT: Json = { ...CHARGE_RECEIPT, intent: "session", challengeId: CHALLENGE, channelId: REFERENCE, acceptedCumulative: "10", spent: "5" };

export const chargeRecord = (over: Json = {}, credentialType: unknown = "transaction", job = JOB): Json =>
  ({ job, intent: "charge", receipt: encoded({ ...CHARGE_RECEIPT, ...over }), credentialType });
/** A receipt that proves an identity and pays nothing. Its reference is the challenge it answers. */
export const proofRecord = (reference: unknown = CHALLENGE, job = JOB): Json => chargeRecord({ reference }, "proof", job);
export const sessionRecord = (over: Json = {}, job = JOB): Json => ({ job, intent: "session", receipt: encoded({ ...SESSION_RECEIPT, ...over }) });
const subscriptionRecord = (over: Json = {}): Json => ({ job: JOB, intent: "subscription", receipt: encoded({ ...CHARGE_RECEIPT, subscriptionId: "sub_1", ...over }) });

export const tempoEvidence = (records: readonly unknown[]): Json => ({ v: "tempo-evidence/1", records });
export const tempoDocument = (jobs: readonly Json[]): Json => ({ v: "job-reconciliation/2", jobs: jobs.map((job) => ({ rail: "tempo", ...job })) });

const CHARGED: Json = { kind: "charge", id: "tempo:1:charge:" + REFERENCE, credentialType: "transaction" };
const SESSION: Json = { kind: "session", id: "tempo:1:session:" + REFERENCE, acceptedCumulative: "10", spent: "5", txHash: null };
const PROOF: Json = { kind: "proof" };

const tempoRecords = (name: string, records: readonly unknown[], answer: NoId, config: Json = TEMPO_CONFIG): VerdictCase[] =>
  casesOf("tempo evidence: " + name, tempoEvidence(records), config, [{ answer }]);
const tempoEvents = (name: string, events: readonly unknown[], answer: NoId, config: Json = TEMPO_CONFIG): VerdictCase[] =>
  casesOf("tempo /2: " + name, tempoDocument([flopJob(events)]), config, [{ answer }]);

const NOTHING_SPENT: Json = { acceptedCumulative: "0", spent: "0" };
const TEMPO_PAID: readonly (readonly [string, Json, Json])[] = [
  ["a charge", chargeRecord(), CHARGED],
  ["a session", sessionRecord(), SESSION],
  ["a session that spent 0", sessionRecord(NOTHING_SPENT), { ...SESSION, ...NOTHING_SPENT }],
];

const TEMPO_CASES: readonly VerdictCase[] = [
  ...tempoRecords("a proof alone", [proofRecord()], TEMPO_PROOF),
  ...tempoRecords("a proof whose reference looks like a transaction", [proofRecord(REFERENCE)], TEMPO_PROOF),
  ...tempoRecords("two proofs in one job", [proofRecord(), proofRecord("ch_2")], TEMPO_PROOF),
  ...tempoRecords("one proof twice in one job", [proofRecord(), proofRecord()], TEMPO_PROOF),
  ...TEMPO_PAID.flatMap(([name, record]) => [
    ...tempoRecords(name + " alone", [record], TEMPO_CLAIM),
    ...tempoRecords("a proof, then " + name, [proofRecord(), record], TEMPO_RECONCILE),
    ...tempoRecords(name + ", then a proof", [record, proofRecord()], TEMPO_RECONCILE),
  ]),
  ...tempoRecords("a charge by hash", [chargeRecord({}, "hash")], TEMPO_CLAIM),
  ...tempoRecords("a session that accepted 5 and spent 0", [sessionRecord({ acceptedCumulative: "5", spent: "0" })], TEMPO_CLAIM),
  ...tempoRecords("a session of several requests", [
    sessionRecord({ acceptedCumulative: "1", spent: "1" }), sessionRecord({ challengeId: "ch_2", acceptedCumulative: "2", spent: "2" }), sessionRecord({ challengeId: "ch_3", acceptedCumulative: "9", spent: "3", txHash: OTHER_REFERENCE }),
  ], TEMPO_CLAIM),
  ...tempoRecords("two charges", [chargeRecord(), chargeRecord({ reference: OTHER_REFERENCE })], TEMPO_RECONCILE),
  ...tempoRecords("a charge and a session", [chargeRecord(), sessionRecord()], TEMPO_RECONCILE),
  ...["transaction", "hash"].flatMap((type) => tempoRecords(`a charge by ${type} whose reference is a challenge`, [chargeRecord({ reference: CHALLENGE }, type)], TEMPO_UNREADABLE)),
  ...tempoRecords("a charge with no credential type", [without(chargeRecord(), "credentialType")], TEMPO_UNREADABLE),
  ...tempoRecords("a challenge with no credential type", [without(proofRecord(), "credentialType")], TEMPO_UNREADABLE),
  ...tempoRecords("a proof with an empty reference", [proofRecord("")], TEMPO_UNREADABLE),
  ...tempoRecords("no receipt", [without(chargeRecord(), "receipt")], TEMPO_UNREADABLE),
  ...tempoRecords("a null receipt", [{ ...chargeRecord(), receipt: null }], TEMPO_UNREADABLE),
  ...tempoRecords("an empty receipt", [{ ...chargeRecord(), receipt: "" }], TEMPO_UNREADABLE),
  ...tempoRecords("a proof with a null receipt", [{ ...proofRecord(), receipt: null }], TEMPO_UNREADABLE),
  ...tempoRecords("a session with a null receipt", [{ ...sessionRecord(), receipt: null }], TEMPO_UNREADABLE),
  ...tempoRecords("a not found body in place of a receipt", [{ ...chargeRecord(), receipt: encoded({ error: "not found", status: 404 }) }], TEMPO_UNREADABLE),
  ...tempoRecords("a subscription", [subscriptionRecord()], TEMPO_UNREADABLE),
  ...[["0", TEMPO_CONFIG], ["1", TEMPO_CONFIG], [(TWO_96 - 1n).toString(), TEMPO_CONFIG], [TWO_96.toString(), TEMPO_V1_CONFIG], [LARGEST, TEMPO_V1_CONFIG]].flatMap(([amount, config]) =>
    tempoRecords(`a session for ${String(amount)}`, [sessionRecord({ acceptedCumulative: amount, spent: amount })], TEMPO_CLAIM, config as Json)),
  ...[[TWO_96.toString(), TEMPO_CONFIG], [TWO_128.toString(), TEMPO_CONFIG], [TWO_128.toString(), TEMPO_V1_CONFIG], ...BAD_AMOUNTS.map((amount) => [amount, TEMPO_V1_CONFIG])].flatMap(([amount, config]) =>
    ["acceptedCumulative", "spent"].flatMap((field) =>
      tempoRecords(`a session with ${field} ${JSON.stringify(amount)}, which is no amount, ${config === TEMPO_CONFIG ? "by default" : "in v1"}`, [sessionRecord({ [field]: amount })], TEMPO_UNREADABLE, config as Json))),
  ...HUGE_NUMBERS.flatMap(([name, number]) => [
    ...tempoRecords(`the credential type ${name}`, [chargeRecord({}, number)], TEMPO_UNREADABLE),
    ...tempoRecords(`the receipt ${name}`, [{ ...chargeRecord(), receipt: number }], TEMPO_UNREADABLE),
    ...tempoRecords(`the spent amount ${name}`, [sessionRecord({ spent: number })], TEMPO_UNREADABLE),
    ...tempoEvents(`the spent amount ${name}`, [{ ...SESSION, spent: number }], TEMPO_UNREADABLE),
    ...tempoEvents(`the event ${name}`, [number], TEMPO_UNREADABLE),
  ]),
  ...tempoRecords("hostile text in the timestamp of a charge", [chargeRecord({ timestamp: HOSTILE })], TEMPO_CLAIM),
  ...tempoRecords("hostile text in the timestamp of a session", [sessionRecord({ timestamp: HOSTILE })], TEMPO_CLAIM),
  ...tempoRecords("hostile text in the externalId", [chargeRecord({ externalId: HOSTILE })], TEMPO_CLAIM),
  ...tempoRecords("hostile text in the challengeId", [sessionRecord({ challengeId: HOSTILE })], TEMPO_CLAIM),
  ...tempoRecords("hostile text as the challenge of a proof", [proofRecord(HOSTILE)], TEMPO_PROOF),
  ...tempoRecords("hostile text in the subscriptionId", [subscriptionRecord({ subscriptionId: HOSTILE })], TEMPO_UNREADABLE),
  ...([[0, "a proof in one job, a charge in another"], [1, "a charge in one job, a proof in another"]] as const).flatMap(([paidFirst, name]) => {
    const lines: Line[] = [{ answer: TEMPO_PROOF }, { answer: TEMPO_CLAIM, id: OTHER_JOB }];
    const records = [proofRecord(), chargeRecord({}, "transaction", OTHER_JOB)];
    return casesOf("tempo evidence: " + name, tempoEvidence(paidFirst ? records.reverse() : records), TEMPO_CONFIG, paidFirst ? lines.reverse() : lines);
  }),
  ...casesOf("tempo evidence: a proof in one job, a session that spent 0 in another", tempoEvidence([proofRecord("ch_2"), sessionRecord(NOTHING_SPENT, OTHER_JOB)]), TEMPO_CONFIG, [
    { answer: TEMPO_PROOF }, { answer: TEMPO_CLAIM, id: OTHER_JOB },
  ]),
  ...casesOf("tempo evidence: one challenge proved in two jobs", tempoEvidence([proofRecord(), proofRecord(CHALLENGE, OTHER_JOB)]), TEMPO_CONFIG, [
    { answer: TEMPO_UNREADABLE }, { answer: TEMPO_UNREADABLE, id: OTHER_JOB },
  ]),
  ...casesOf("tempo evidence: one charge in two jobs", tempoEvidence([chargeRecord(), chargeRecord({}, "hash", OTHER_JOB)]), TEMPO_CONFIG, [
    { answer: TEMPO_UNREADABLE }, { answer: TEMPO_UNREADABLE, id: OTHER_JOB },
  ]),

  ...tempoEvents("a proof alone", [PROOF], TEMPO_PROOF),
  ...tempoEvents("two proofs in one job", [PROOF, PROOF], TEMPO_PROOF),
  ...TEMPO_PAID.flatMap(([name, , event]) => [
    ...tempoEvents(name + " alone", [event], TEMPO_CLAIM),
    ...tempoEvents("a proof, then " + name, [PROOF, event], TEMPO_RECONCILE),
    ...tempoEvents(name + ", then a proof", [event, PROOF], TEMPO_RECONCILE),
  ]),
  ...tempoEvents("a charge by hash", [{ ...CHARGED, credentialType: "hash" }], TEMPO_CLAIM),
  ...tempoEvents("a session that accepted 5 and spent 0", [{ ...SESSION, acceptedCumulative: "5", spent: "0" }], TEMPO_CLAIM),
  ...tempoEvents("a session of several requests", [SESSION, { ...SESSION, acceptedCumulative: "20", spent: "15", txHash: OTHER_REFERENCE }], TEMPO_CLAIM),
  ...tempoEvents("two charges", [CHARGED, { ...CHARGED, id: "tempo:1:charge:" + OTHER_REFERENCE }], TEMPO_RECONCILE),
  ...tempoEvents("a charge with no credential type", [without(CHARGED, "credentialType")], TEMPO_UNREADABLE),
  ...tempoEvents("a marker", [{ kind: "marker", record: "0", problem: "decode" }], TEMPO_UNREADABLE),
  ...tempoEvents("not found", [{ channel: null }], TEMPO_UNREADABLE),
  ...tempoEvents("an error body", [{ error: "not found", status: "404" }], TEMPO_UNREADABLE),
  ...BAD_AMOUNTS.flatMap((amount) => tempoEvents(`a session that spent ${JSON.stringify(amount)}, which is no amount`, [{ ...SESSION, spent: amount }], TEMPO_UNREADABLE)),
  ...tempoEvents("no events", [], TEMPO_MISSING),
  ...tempoEvents("a charge read with another chain configured", [CHARGED], TEMPO_UNREADABLE, TEMPO_WRONG_CONFIG),
  ...tempoEvents("a session read with another chain configured", [SESSION], TEMPO_UNREADABLE, TEMPO_WRONG_CONFIG),
  ...tempoEvents("hostile text beside an event", [{ ...CHARGED, extra: HOSTILE }], TEMPO_UNREADABLE),
  ...casesOf("tempo /2: asserted with a charge", tempoDocument([flopJob([CHARGED], { origin: "asserted" })]), TEMPO_CONFIG, [{ answer: TEMPO_ASSERTED, origin: "asserted" }]),
  ...casesOf("tempo /2: an observed job, then an asserted job with the same payment", tempoDocument([
    flopJob([CHARGED]), flopJob([CHARGED], { id: OTHER_JOB, origin: "asserted" }),
  ]), TEMPO_CONFIG, [{ answer: TEMPO_UNREADABLE }, { answer: TEMPO_ASSERTED, id: OTHER_JOB, origin: "asserted" }]),
];

/** Every input that gives an envelope, one case for each envelope. */
export const VERDICT_CASES: readonly VerdictCase[] = [...FLOP_CASES, ...X402_CASES, ...TEMPO_CASES];

/** The case of that name, for a test that needs one input of a known kind. */
export function caseNamed(name: string): VerdictCase {
  const found = VERDICT_CASES.filter((one) => one.name === name);
  if (found.length !== 1 || found[0] === undefined) throw new Error(`${found.length} cases are named ${name}`);
  return found[0];
}

// ---------------------------------------------------------------------------------------------
// One job at two times, the later file holding every event of the earlier one

const LIFECYCLE = ([1, 2] as const).flatMap((version) => [
  ["open before its expiry, no finality", "settled for 50 on an open view, no finality"],
  ["open before its expiry, finality fixture_trusted", "refunded 50 after its expiry, finality fixture_trusted"],
  ["open before its expiry, finality fixture_trusted", "settled for 50 on an open view, finality fixture_trusted"],
  ["open before its expiry, finality fixture_trusted", "open, then closed and settled for 50, finality fixture_trusted"],
  ["open before its expiry, no finality", "open, then closed and settled for 50, no finality"],
].map((pair) => pair.map((name) => `flop /${version}: ${name}`)));

const OPENED_FOR_ZERO: readonly VerdictCase[] = [NO_FINALITY, TRUSTED].flatMap((finality) => flopCases("open for 0", [view("10", "Open", [], "0")], OPEN, finality));

/** Pairs of an earlier and a later file of one job. */
export const LIFECYCLES: readonly (readonly [VerdictCase, VerdictCase])[] = [
  ...[
    ...LIFECYCLE,
    ["x402 evidence: an authorization alone", "x402 evidence: an authorization, then its settle"],
    ["x402 /2: an authorization alone", "x402 /2: an authorization, then its settle"],
  ].map(([before = "", after = ""]) => [caseNamed(before), caseNamed(after)] as const),
  ...OPENED_FOR_ZERO.flatMap((before) => {
    const trusted = before.source.finality === "fixture_trusted";
    const names = trusted ? ["settled for 0 on an open view", "open, then closed and settled for 0"] : ["open, then closed and settled for 0"];
    const prefix = before.inputSchema === "job-reconciliation/1" ? "flop /1: " : "flop /2: ";
    return names.map((name) => [before, caseNamed(prefix + name + (trusted ? ", finality fixture_trusted" : ", no finality"))] as const);
  }),
];

// ---------------------------------------------------------------------------------------------
// Rows no input can give

/**
 * The five pairs of a FLOP row and a channel state that the table allows and no saved input folds to.
 * They are written by hand, for a reader of stored envelopes only: there is no input and no report.
 */
export const UNREACHABLE_ROWS: readonly (ExpectedEnvelope & { readonly reachable: false })[] = [
  unfinished(4, "flop", "open-view", "COULD_PAY_TWICE", "open", "Closed"),
  held(5, "flop", "reconcile", null),
  held(6, "flop", "expired-open", null),
  held(7, "flop", "closed-no-receipt", "Open"),
  held(7, "flop", "closed-no-receipt", null),
].map((answer) => {
  const job: JobRowV2 = { id: JOB, ...answer.job };
  return {
    ...answer, job, reachable: false, reportJobs: [job], inputSchema: "job-reconciliation/2",
    name: `written by hand: ${String(job.checkReason)} with the state ${String(job.state)}`, source: { origin: "observed", finality: null },
  };
});

// ---------------------------------------------------------------------------------------------
// Inputs that give no envelope

/** Valid inputs with no job: no line and no refusal. */
export const EMPTY_INPUTS: readonly { readonly name: string; readonly text: string; readonly config: string | null }[] = [
  { name: "flop /1 with no jobs", text: textOf(flopDocument(1, [])), config: null },
  { name: "/2 with no jobs", text: textOf(flopDocument(2, [])), config: null },
  { name: "x402 evidence with no records", text: textOf(x402Evidence([])), config: textOf(X402_CONFIG) },
  { name: "tempo evidence with no records", text: textOf(tempoEvidence([])), config: textOf(TEMPO_CONFIG) },
];

const refusal = (at: VerdictRefusalCase["at"], reason: VerdictRefusalCase["reason"], name: string, input: unknown, config: unknown = null): VerdictRefusalCase => ({
  name, at, reason, code: reason === "track2: usage" ? 2 : 4,
  text: typeof input === "string" ? input : textOf(input),
  config: config === null || typeof config === "string" ? config : textOf(config),
});

const GOOD_FLOP = flopJob([OPENED]);
const DOCUMENTS: readonly (readonly [string, (jobs: readonly Json[]) => Json, unknown, Json])[] = [
  ["flop /1", (jobs) => flopDocument(1, jobs), null, OPENED],
  ["flop /2", (jobs) => flopDocument(2, jobs), null, OPENED],
  ["x402 /2", x402Document, X402_CONFIG, PAID],
  ["tempo /2", tempoDocument, TEMPO_CONFIG, CHARGED],
];
const EVIDENCE: readonly (readonly [string, (records: readonly unknown[]) => Json, unknown, Json])[] = [
  ["x402 evidence", x402Evidence, X402_CONFIG, settlement()],
  ["tempo evidence", tempoEvidence, TEMPO_CONFIG, chargeRecord()],
];
const LONG_ID = "a".repeat(65);
const BAD_IDS: readonly unknown[] = ["a\nb", LONG_ID, HOSTILE, "", "-a", "a b", null, bare("7")];
const nested = (levels: number): unknown => (levels === 0 ? "x" : [nested(levels - 1)]);

/** Every text here is refused by exactly the call named in at. */
export const VERDICT_REFUSALS: readonly VerdictRefusalCase[] = [
  ...[
    ["an empty text", ""], ["no JSON", "not json"], ["a cut text", textOf(flopDocument(1, [GOOD_FLOP])).slice(0, -1)],
    ["text after the document", textOf(flopDocument(1, [])) + "x"], ["NaN", '{"v":"job-reconciliation/1","jobs":[NaN]}'], ["Infinity", '{"v":"job-reconciliation/1","jobs":[Infinity]}'],
    ["a repeated key", '{"v":"job-reconciliation/1","jobs":[],"jobs":[]}'],
    ["a repeated key spelled with an escape", '{"v":"job-reconciliation/1","jobs":[],"\\u006aobs":[]}'],
    ["a repeated finality", textOf(flopDocument(1, [flopJob([], { finality: "x" })])).replace('"finality":"x"', '"finality":null,"finality":"fixture_trusted"')],
    ["a repeated key inside an event", textOf(flopDocument(2, [GOOD_FLOP])).replace('"now":"10"', '"now":"10","now":"10"')],
    ["a lone surrogate", '{"v":"job-reconciliation/1","jobs":["\\ud800"]}'],
    ["nesting of 65", textOf(flopDocument(1, [flopJob([nested(61)])]))],
  ].map(([name, text]) => refusal("input", "track2: file", String(name), text)),

  ...[
    ["a list", []], ["null", "null"], ["a string", '"job-reconciliation/1"'], ["a number", "1e999"], ["an empty object", {}],
    ["no v", { jobs: [] }], ["only v", { v: "job-reconciliation/1" }],
    ...["job-reconciliation/3", "evidence-envelope/2", "JOB-RECONCILIATION/1", " job-reconciliation/1", "job-reconciliation/1\n", "job-reconciliation/01", null, bare("1"), true, ["job-reconciliation/1"], {}]
      .map((v) => ["v " + JSON.stringify(v), { v, jobs: [] }]),
    ...["x402-evidence/2", "X402-evidence/1", "tempo-evidence/2", "tempo-evidence/1 "].map((v) => ["v " + JSON.stringify(v), { v, records: [] }]),
    ...["job-reconciliation/1", "job-reconciliation/2"].flatMap((v) => [
      [v + " with records", { v, records: [] }], [v + " with an extra key", { v, jobs: [], extra: 1 }], [v + " with a __proto__ key", `{"v":"${v}","jobs":[],"__proto__":[]}`],
      [v + " with an object of jobs", { v, jobs: {} }], [v + " with null jobs", { v, jobs: null }],
    ]),
    ...["x402-evidence/1", "tempo-evidence/1"].flatMap((v) => [
      [v + " with jobs", { v, jobs: [] }], [v + " with an extra key", { v, records: [], extra: 1 }], [v + " with an object of records", { v, records: {} }], [v + " with null records", { v, records: null }],
    ]),
    ...["FLOP", "X402", "Tempo", " flop", "", null, bare("1"), ["flop"]].map((rail) => ["the rail " + JSON.stringify(rail), { v: "job-reconciliation/2", jobs: [{ ...GOOD_FLOP, rail }] }]),
    ["a /2 job with no rail", { v: "job-reconciliation/2", jobs: [GOOD_FLOP] }],
    ...[null, [], "x", bare("1")].map((job) => ["the /2 job " + JSON.stringify(job), { v: "job-reconciliation/2", jobs: [job] }]),
    ...[["flop", "x402"], ["x402", "tempo"], ["tempo", "tempo", "flop"]].map((rails) =>
      ["the rails " + rails.join(", "), { v: "job-reconciliation/2", jobs: rails.map((rail, at) => ({ id: "j" + at, rail, origin: "observed", events: [] })) }]),
    ...[
      "flop /1: settled for 50 in one closed view, finality fixture_trusted", "flop /2: settled for 50 in one closed view, finality fixture_trusted",
      "x402 evidence: a settle alone", "tempo evidence: a charge alone",
    ].map((name) => ["the printed report of " + name, reportOf(caseNamed(name))]),
  ].map(([name, input]) => refusal("input", "track2: schema", String(name), input)),

  ...([
    ["flop /1 with a configuration", flopDocument(1, [GOOD_FLOP]), "{"],
    ["flop /2 with a configuration", flopDocument(2, [GOOD_FLOP]), X402_CONFIG],
    ["flop /1 with no jobs and a configuration", flopDocument(1, []), X402_CONFIG],
    ["/2 with no jobs and a configuration", flopDocument(2, []), TEMPO_CONFIG],
    ["x402 evidence with no configuration", x402Evidence([settlement()]), null],
    ["x402 evidence with no records and no configuration", x402Evidence([]), null],
    ["x402 evidence with a bad record and no configuration", x402Evidence([null]), null],
    ["x402 /2 with no configuration", x402Document([flopJob([PAID])]), null],
    ["tempo evidence with no configuration", tempoEvidence([chargeRecord()]), null],
    ["tempo evidence with no records and no configuration", tempoEvidence([]), null],
    ["tempo /2 with no configuration", tempoDocument([flopJob([CHARGED])]), null],
  ] as const).map(([name, input, config]) => refusal("pair", "track2: usage", name, input, config)),

  ...([
    ["x402", [x402Evidence([settlement()]), x402Document([flopJob([PAID])]), x402Evidence([null])],
      [TEMPO_CONFIG, { ...X402_CONFIG, extra: "x" }, without(X402_CONFIG, "payTo"), { ...X402_CONFIG, network: "eip155:0" }, { ...X402_CONFIG, assetBounds: { [NETWORK + ":" + ASSET]: bare("1000") } }]],
    ["tempo", [tempoEvidence([chargeRecord()]), tempoDocument([flopJob([CHARGED])]), tempoEvidence([null])],
      [X402_CONFIG, { ...TEMPO_CONFIG, extra: "x" }, {}, { chainId: "0" }, { chainId: bare("1") }, { chainId: "1", sessionProtocol: "v3" }]],
  ] as const).flatMap(([rail, inputs, configs]) => inputs.flatMap((input, at) =>
    [...configs, "", "null", "[]", "not json", '{"chainId":"1","chainId":"1"}', textOf(rail === "x402" ? X402_CONFIG : TEMPO_CONFIG) + "x"].map((config) =>
      refusal("lines", "track2: config", `${rail} ${["evidence", "/2", "evidence with a bad record"][at]} with the configuration ${typeof config === "string" ? config : textOf(config)}`, input, config)))),

  ...EVIDENCE.flatMap(([name, file, config, record]) => [
    refusal("lines", "track2: file", name + " with 65 records", file(Array.from({ length: 65 }, () => record)), config),
    refusal("lines", "track2: file", name + " with 65 jobs", file(Array.from({ length: 65 }, (_, at) => ({ ...record, job: "j" + at }))), config),
    ...[null, [], "x", bare("1")].map((bad) => refusal("lines", "track2: file", `${name} with a good record, then ${JSON.stringify(bad)}`, file([record, bad]), config)),
    refusal("lines", "track2: file", name + " with no job id", file([without(record, "job")]), config),
    refusal("lines", "track2: file", name + " with the ids Job and job", file([{ ...record, job: "Job" }, { ...record, job: "job" }]), config),
    ...BAD_IDS.map((job) => refusal("lines", "track2: file", `${name} with the job id ${JSON.stringify(job).slice(0, 40)}`, file([record, { ...record, job }]), config)),
  ]),
  // The x402 reader refuses a number past the range of a double. The other two read it as no number.
  ...HUGE_NUMBERS.flatMap(([name, number]) => [
    refusal("lines", "track2: file", "x402 evidence with the version " + name, x402Evidence([authorization({ payload: { x402Version: number } })]), X402_CONFIG),
    refusal("lines", "track2: file", "x402 evidence with a hidden " + name, x402Evidence([settlement({}, { extra: { a: [number] } })]), X402_CONFIG),
    refusal("lines", "track2: schema", "x402 /2 with the amount " + name, x402Document([flopJob([{ ...PAID, amount: number }])]), X402_CONFIG),
    refusal("lines", "track2: schema", "x402 /2 with an asserted " + name, x402Document([flopJob([number], { origin: "asserted" })]), X402_CONFIG),
  ]),

  ...DOCUMENTS.flatMap(([name, file, config, event]) => {
    const good = flopJob([event]);
    return [
      refusal("lines", "track2: schema", name + " with 65 jobs", file(Array.from({ length: 65 }, (_, at) => flopJob([], { id: "j" + at }))), config),
      refusal("lines", "track2: schema", name + " with 65 events", file([flopJob(Array.from({ length: 65 }, () => event))]), config),
      refusal("lines", "track2: schema", name + " with the same id twice", file([good, good]), config),
      ...["id", "origin", "events"].map((key) => refusal("lines", "track2: schema", `${name} with a good job, then one with no ${key}`, file([good, without({ ...good, id: "job2" }, key)]), config)),
      ...["Observed", "", null].map((origin) => refusal("lines", "track2: schema", `${name} with the origin ${JSON.stringify(origin)}`, file([{ ...good, origin }]), config)),
      refusal("lines", "track2: schema", name + " with an object of events", file([{ ...good, events: {} }]), config),
      refusal("lines", "track2: schema", name + " with an extra key in a job", file([{ ...good, extra: HOSTILE }]), config),
      ...BAD_IDS.map((id) => refusal("lines", "track2: schema", `${name} with the job id ${JSON.stringify(id).slice(0, 40)}`, file([good, { ...good, id }]), config)),
    ];
  }),
  ...DOCUMENTS.slice(2).map(([name, file, config, event]) =>
    refusal("lines", "track2: schema", name + " with a finality", file([flopJob([event], { finality: "fixture_trusted" })]), config)),
  ...DOCUMENTS.slice(1).map(([name, file, config]) =>
    refusal("lines", "track2: schema", name + " with the ids Job and job", file([flopJob([], { id: "Job" }), flopJob([], { id: "job" })]), config)),
  // The first schema version takes both ids. The charge table, which folds case, does not.
  refusal("lines", "track2: charge", "flop /1 with the ids Job and job", flopDocument(1, [flopJob([], { id: "Job" }), flopJob([], { id: "job" })])),
  refusal("lines", "track2: charge", "flop /1 with the ids Job and job after a good job", flopDocument(1, [GOOD_FLOP, flopJob([OPENED], { id: "a" }), flopJob([OPENED], { id: "A" })])),
];
