// One verdict envelope per job of a saved payment file: could a retry of this job pay twice?
// One file of one rail in, and one evidence-envelope/2 value per job out. The merged rail readers give
// the job rows, the merged charge table gives the charge, and the table below gives the verdict.
// It reads no file, clock or environment and writes nothing: scripts/verdict-envelopes.mjs does.
// A verdict is a warning about the evidence as read, never advice. UNKNOWN is not a lower risk.

import { createHash } from "node:crypto";
import { CHARGE_SCHEMA, chargeJobs } from "./job-charge.js";
import { JOB_SCHEMA, reconcileDocument } from "./job-reconcile.js";
import type { JobReport } from "./job-reconcile.js";
import { JOB_ID, isRecord, sameKeys } from "./job-shape.js";
import { JOB_SCHEMA_V2, LIMITS, reconcileV2, uintOf } from "./job-v2.js";
import type { JobReportV2, JobRowV2, Rail } from "./job-v2.js";
import { own } from "./own.js";
import { EXIT } from "./run-command.js";
import { canonicalJson } from "./store.js";
import { readStrictJson } from "./strict-json.js";
import { TEMPO_EVIDENCE, adaptTempoEvidence, readTempoConfig, reconcileTempoText } from "./tempo.js";
import { X402_EVIDENCE, adaptX402Evidence, readX402Config, reconcileX402Text } from "./x402.js";

// ---------------------------------------------------------------------------------------------
// The rules in force

const SETTLED = "ComputeChannel.Settled";
const REFUNDED = "ComputeChannel.TimedOutRefunded";
const TWICE = "COULD_PAY_TWICE";
const UNKNOWN = "UNKNOWN";
const CLOSED = ["Closed"];
const SEEN = ["Closed", "Open"];
const ANY = ["Closed", "Open", null];
const NONE = [null];

type Cell = string | null;

/** One row: the job facts it fits, then its charge and its verdict. */
function rule(
  row: number, rail: Rail, finished: boolean | "UNKNOWN", paidTo: Cell, paidRaw: Cell, terminal: Cell, hold: Cell, checkReason: Cell,
  needsChecking: boolean, states: readonly Cell[], charged: "paidRaw" | "0", chargeBasis: string, verdict: string, verdictBasis: string,
) {
  return { row, rail, finished, paidTo, paidRaw, terminal, hold, checkReason, needsChecking, states, charged, chargeBasis, verdict, verdictBasis };
}

/** What every envelope says, which keys it has, and the one table that gives a job row its verdict. */
export const TRACK2_RULES = {
  disclosure:
    "Offline single-file verdict only. Replay across separate files is not checked. " +
    "Origin and finality repeat the input file (unrecognized FLOP finality values normalize to UNKNOWN) and are not checked. " +
    "Independent verifier is none on x402 and Tempo; fixture_trusted on FLOP is an input assumption, not consensus finality. " +
    "Charged 0 is a decision not to charge, not a payment fact. " +
    "UNKNOWN is not a lower risk than COULD_PAY_TWICE and never means safe to retry.",
  envelopeKeys: {
    charge: ["basis", "charged", "schema"],
    job: ["checkReason", "finished", "hold", "id", "needsChecking", "paidRaw", "paidTo", "rail", "state", "terminal"],
    source: ["configSha256", "finality", "independentVerifier", "inputSchema", "inputSha256", "origin", "reportSchema", "reportSha256", "rules"],
    top: ["charge", "disclosure", "job", "newPaidRequest", "offline", "rail", "retry", "source", "v", "verdict", "verdictBasis"],
  },
  table: [
    rule(1, "flop", true, "miner", ">=1", SETTLED, null, null, false, CLOSED, "paidRaw", "settled-final", TWICE, "settled_trusted"),
    rule(2, "flop", true, "miner", "0", SETTLED, null, null, false, CLOSED, "0", "settled-zero", UNKNOWN, "settled_zero_trusted"),
    rule(3, "flop", true, "buyer", ">=0", REFUNDED, null, null, false, CLOSED, "0", "refunded", UNKNOWN, "refunded_trusted"),
    rule(4, "flop", false, null, null, null, null, "open-view", true, SEEN, "0", "not-finished", TWICE, "open"),
    rule(5, "flop", false, null, null, null, "reconcile", "reconcile", true, ANY, "0", "not-finished", TWICE, "hold"),
    rule(6, "flop", false, null, null, null, "expired-open", "expired-open", true, ANY, "0", "not-finished", TWICE, "hold"),
    rule(7, "flop", false, null, null, null, "closed-no-receipt", "closed-no-receipt", true, ANY, "0", "not-finished", TWICE, "hold"),
    rule(8, "flop", false, null, null, null, "unreadable", "unreadable", true, ANY, "0", "not-finished", TWICE, "hold"),
    rule(9, "flop", false, null, null, null, null, "asserted", true, NONE, "0", "not-finished", UNKNOWN, "asserted"),
    rule(10, "flop", false, null, null, null, null, "missing", true, NONE, "0", "not-finished", UNKNOWN, "missing"),
    rule(11, "flop", UNKNOWN, UNKNOWN, UNKNOWN, UNKNOWN, null, "finality", true, NONE, "0", "unknown", TWICE, "untrusted_finality"),
    rule(12, "x402", false, null, null, null, null, "settlement_pending", true, NONE, "0", "not-finished", TWICE, "pending_authorization"),
    rule(13, "x402", false, null, null, null, "reconcile", "reconcile", true, NONE, "0", "not-finished", TWICE, "hold"),
    rule(14, "x402", false, null, null, null, "unreadable", "unreadable", true, NONE, "0", "not-finished", TWICE, "hold"),
    rule(15, "x402", false, null, null, null, null, "asserted", true, NONE, "0", "not-finished", UNKNOWN, "asserted"),
    rule(16, "x402", false, null, null, null, null, "missing", true, NONE, "0", "not-finished", UNKNOWN, "missing"),
    rule(17, "x402", UNKNOWN, UNKNOWN, UNKNOWN, UNKNOWN, null, "finality", true, NONE, "0", "unknown", TWICE, "unverified_claim"),
    rule(18, "tempo", false, null, null, null, null, "proof-no-payment", true, NONE, "0", "not-finished", UNKNOWN, "proof_no_payment"),
    rule(19, "tempo", false, null, null, null, "reconcile", "reconcile", true, NONE, "0", "not-finished", TWICE, "hold"),
    rule(20, "tempo", false, null, null, null, "unreadable", "unreadable", true, NONE, "0", "not-finished", TWICE, "hold"),
    rule(21, "tempo", false, null, null, null, null, "asserted", true, NONE, "0", "not-finished", UNKNOWN, "asserted"),
    rule(22, "tempo", false, null, null, null, null, "missing", true, NONE, "0", "not-finished", UNKNOWN, "missing"),
    rule(23, "tempo", UNKNOWN, UNKNOWN, UNKNOWN, UNKNOWN, null, "finality", true, NONE, "0", "unknown", TWICE, "unverified_claim"),
  ],
} as const;

/** The hash of the canonical JSON of TRACK2_RULES. Rules that change also need a new name in source.rules. */
export const TRACK2_RULES_SHA256 = "6326325b91a9db69c4d2ef76fd8a9bd775b0dcdb2157d454206b0675b8b44505";

// ---------------------------------------------------------------------------------------------
// Refusals

export type VerdictProblem = "usage" | "loader" | "file" | "schema" | "config" | "charge" | "internal";

export interface VerdictRefusal {
  readonly ok: false;
  readonly code: 1 | 2 | 4;
  readonly reason: string;
}

/** A refusal: one of these fixed reasons with its exit code, and no text of the caller. */
export function refused(problem: VerdictProblem): VerdictRefusal {
  const code = problem === "usage" ? EXIT.usage : problem === "internal" ? EXIT.crashed : EXIT.refused;
  return { ok: false, code, reason: `track2: ${problem}` };
}

// ---------------------------------------------------------------------------------------------
// One envelope

type Fields<Part extends keyof typeof TRACK2_RULES.envelopeKeys> = Readonly<Record<(typeof TRACK2_RULES.envelopeKeys)[Part][number], unknown>>;

export interface VerdictEnvelope extends Fields<"top"> {
  readonly source: Fields<"source">;
  readonly job: Fields<"job">;
  readonly charge: Fields<"charge">;
}

/** The source fields that the input decides. The rest are fixed, or follow from these. */
type Source = Pick<Fields<"source">, "inputSchema" | "inputSha256" | "configSha256" | "reportSha256" | "origin" | "finality">;

function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/** Whether a paid amount is what the table's cell says: no amount, UNKNOWN, any amount, 0, or 1 and more. */
function amountFits(cell: Cell, paidRaw: unknown): boolean {
  if (cell === null || cell === UNKNOWN) return paidRaw === cell;
  const amount = uintOf(paidRaw, LIMITS.flopAmount);
  if (amount === null) return false;
  return cell === ">=0" || (amount === 0n) === (cell === "0");
}

/**
 * The envelope of one job row, or null when the table has no row for it. The charge is the charge
 * table's own answer. For a stored envelope there is none, and the found row's charge is read instead.
 */
function envelopeOf(source: Source, job: Fields<"job">, charge?: { readonly charged: string; readonly basis: string }): VerdictEnvelope | null {
  const found = TRACK2_RULES.table.find((row) =>
    row.rail === job.rail && row.finished === job.finished && row.paidTo === job.paidTo && amountFits(row.paidRaw, job.paidRaw) &&
    row.terminal === job.terminal && row.hold === job.hold && row.checkReason === job.checkReason && row.needsChecking === job.needsChecking &&
    row.states.some((state) => state === job.state));
  if (found === undefined) return null;
  const { charged, basis } = charge ?? { charged: found.charged === "paidRaw" ? job.paidRaw : found.charged, basis: found.chargeBasis };
  return {
    v: "evidence-envelope/2",
    offline: true,
    retry: "not_inferred",
    newPaidRequest: false,
    verdict: found.verdict,
    verdictBasis: found.verdictBasis,
    rail: found.rail,
    source: {
      ...source,
      reportSchema: source.inputSchema === JOB_SCHEMA ? JOB_SCHEMA : JOB_SCHEMA_V2,
      rules: "track2-rules/1",
      independentVerifier: "none",
    },
    job,
    charge: { schema: CHARGE_SCHEMA, charged, basis },
    disclosure: TRACK2_RULES.disclosure,
  };
}

// ---------------------------------------------------------------------------------------------
// From a saved file to its lines

/** The text of a file, with the byte bound it was read with. The strict reader gets the same bound. */
export interface LoadedText {
  readonly text: string;
  readonly maxBytes: number;
}

/** The four saved files. Each has a version and one list. Only a version 2 document names its rail in its jobs. */
const INPUTS = [
  { schema: JOB_SCHEMA, list: "jobs", rail: "flop" },
  { schema: JOB_SCHEMA_V2, list: "jobs", rail: null },
  { schema: X402_EVIDENCE, list: "records", rail: "x402" },
  { schema: TEMPO_EVIDENCE, list: "records", rail: "tempo" },
] as const;

const RAILS: readonly Rail[] = ["flop", "x402", "tempo"];

/** A saved file whose top level is one of the four, with its one rail. What its list holds is not read yet. */
export interface VerdictInput {
  readonly file: LoadedText;
  readonly document: Record<string, unknown>;
  readonly schema: (typeof INPUTS)[number]["schema"];
  readonly rail: Rail;
}

/** The one rail that every job names. A document with no jobs reads as flop: no configuration and no lines. */
function sharedRail(jobs: readonly unknown[]): Rail | undefined {
  return RAILS.find((rail) => jobs.every((job) => isRecord(job) && own(job, "rail") === rail));
}

/** Reads the text and its top level. A number of any size is left to the rail that reads it. */
export function readVerdictInput(file: LoadedText): { readonly ok: true; readonly input: VerdictInput } | VerdictRefusal {
  const read = readStrictJson(file.text, file.maxBytes, "unread");
  if (!read.ok) return refused("file");
  const document = read.value;
  const kind = isRecord(document) ? INPUTS.find(({ schema }) => schema === own(document, "v")) : undefined;
  if (kind === undefined || !sameKeys(document, ["v", kind.list])) return refused("schema");
  const listed = own(document, kind.list);
  if (!Array.isArray(listed)) return refused("schema");
  const rail = kind.rail ?? sharedRail(listed);
  return rail === undefined ? refused("schema") : { ok: true, input: { file, document, schema: kind.schema, rail } };
}

/** An x402 or tempo file needs a configuration, and a flop file takes none. */
export function pairConfig(input: VerdictInput, given: boolean): VerdictRefusal | null {
  return given === (input.rail !== "flop") ? null : refused("usage");
}

const X402 = { readConfig: readX402Config, adapt: adaptX402Evidence, reconcile: reconcileX402Text };
const TEMPO = { readConfig: readTempoConfig, adapt: adaptTempoEvidence, reconcile: reconcileTempoText };

interface Folded {
  readonly ok: true;
  readonly report: JobReport | JobReportV2;
  /** The document that was folded: one job for each row, in the same order. */
  readonly document: object;
  readonly configSha256: string | null;
}

/** The merged readers' own report on the file, in their order: configuration, records, jobs. */
function fold({ file, document, schema, rail }: VerdictInput, config: LoadedText | undefined): Folded | VerdictRefusal {
  if (rail === "flop") {
    const result = schema === JOB_SCHEMA ? reconcileDocument(document) : reconcileV2(document);
    return result.ok ? { ok: true, report: result.report, document, configSha256: null } : refused("schema");
  }
  if (config === undefined) return refused("usage");
  const { readConfig, adapt, reconcile } = rail === "x402" ? X402 : TEMPO;
  const read = readStrictJson(config.text, config.maxBytes);
  if (!read.ok || readConfig(read.value) === null) return refused("config");
  let folded: { readonly document: object; readonly text: string } = { document, text: file.text };
  if (schema !== JOB_SCHEMA_V2) {
    const adapted = adapt(file.text, read.value, file.maxBytes);
    if (!adapted.ok) return refused(adapted.problem);
    folded = { document: adapted.document, text: JSON.stringify(adapted.document) };
  }
  const result = reconcile(folded.text, read.value, file.maxBytes);
  return result.ok ? { ok: true, report: result.report, document: folded.document, configSha256: sha256(config.text) } : refused("schema");
}

/** The finality a job states: none, one of the two words the flop reader knows, or UNKNOWN for anything else. */
function finalityOf(job: object): string | null {
  const stated = own(job, "finality");
  if (stated === undefined || stated === null) return null;
  return stated === "RPC_REPORTED" || stated === "fixture_trusted" ? stated : UNKNOWN;
}

/**
 * One line of canonical JSON for each job, in the order of the file, or the refusal of the whole file.
 * The caller asks pairConfig first, and loads the configuration only when it is needed.
 */
export function verdictLines(input: VerdictInput, config?: LoadedText): { readonly ok: true; readonly lines: string[] } | VerdictRefusal {
  const folded = fold(input, config);
  if (!folded.ok) return folded;
  const { report } = folded;
  const files = {
    inputSchema: input.schema,
    inputSha256: sha256(input.file.text),
    configSha256: folded.configSha256,
    reportSha256: sha256(canonicalJson(report)),
  };
  const rows: JobRowV2[] = report.jobs.map((row) => ({ ...row, rail: input.rail }));
  // A report the charge table refuses has no charges, so its first job ends the run.
  const { charges } = chargeJobs({ ok: true, report: { ...report, v: JOB_SCHEMA_V2, jobs: rows } });
  const jobs = own(folded.document, "jobs") as readonly object[];
  const lines: string[] = [];
  for (const [at, row] of rows.entries()) {
    const job = jobs.at(at) as object;
    const charge = charges.at(at);
    const envelope = charge === undefined ? null : envelopeOf({ ...files, origin: own(job, "origin"), finality: finalityOf(job) }, row, charge);
    if (envelope === null) return refused("charge");
    lines.push(canonicalJson(envelope));
  }
  return { ok: true, lines };
}

// ---------------------------------------------------------------------------------------------
// One stored envelope

/** 64 lower case hex digits that are not all zeros. */
const HEX64 = /^(?!0{64})[0-9a-f]{64}$/;

/** A digest that a file with any bytes can have. */
function isDigest(value: unknown): value is string {
  return typeof value === "string" && HEX64.test(value) && value !== sha256("");
}

/** The finality a stored row can have. Only trusted finality ends a flop job, and it never leaves the end unknown. */
function finalityFits(finality: unknown, { rail, finished }: Fields<"job">): boolean {
  if (rail !== "flop") return finality === null;
  if (finality === "fixture_trusted") return finished !== UNKNOWN;
  return finished !== true && (finality === null || finality === "RPC_REPORTED" || finality === UNKNOWN);
}

/** Whether a file of this schema can give this row. No job of an evidence file is asserted or without events. */
function schemaFits(schema: unknown, { rail, checkReason }: Fields<"job">): boolean {
  const kind = INPUTS.find((each) => each.schema === schema);
  if (kind === undefined || (kind.rail !== null && kind.rail !== rail)) return false;
  return kind.list === "jobs" || (checkReason !== "asserted" && checkReason !== "missing");
}

/** The envelope that these source and job fields must have, or null when no file gives them together. */
function expectedEnvelope(value: unknown): VerdictEnvelope | null {
  if (!isRecord(value)) return null;
  const stored = own(value, "source");
  const job = own(value, "job");
  if (!isRecord(stored) || !sameKeys(job, TRACK2_RULES.envelopeKeys.job)) return null;
  const row = job as Fields<"job">;
  const source = {
    inputSchema: own(stored, "inputSchema"),
    inputSha256: own(stored, "inputSha256"),
    configSha256: own(stored, "configSha256"),
    reportSha256: own(stored, "reportSha256"),
    origin: own(stored, "origin"),
    finality: own(stored, "finality"),
  };
  if (typeof row.id !== "string" || !JOB_ID.test(row.id)) return null;
  if (!isDigest(source.inputSha256) || !isDigest(source.reportSha256) || source.inputSha256 === source.reportSha256) return null;
  if (row.rail === "flop" ? source.configSha256 !== null : !isDigest(source.configSha256)) return null;
  if (source.origin !== (row.checkReason === "asserted" ? "asserted" : "observed")) return null;
  if (!schemaFits(source.inputSchema, row) || !finalityFits(source.finality, row)) return null;
  return envelopeOf(source, row);
}

export type StoredVerdict =
  | { readonly ok: true; readonly digest: string; readonly envelope: VerdictEnvelope }
  | { readonly ok: false; readonly problem: "file" | "schema" | "digest_mismatch" };

/**
 * Checks the text of one stored envelope, less one last line feed. Every field that the job row and
 * the input do not decide is written again from the rules above, and the whole must be the stored text.
 */
export function checkVerdictEnvelope(file: LoadedText, expectedDigest?: unknown): StoredVerdict {
  const read = readStrictJson(file.text, file.maxBytes, "unread");
  if (!read.ok) return { ok: false, problem: "file" };
  const line = file.text.endsWith("\n") ? file.text.slice(0, -1) : file.text;
  const digest = sha256(line);
  if (expectedDigest !== undefined && expectedDigest !== digest) return { ok: false, problem: "digest_mismatch" };
  const envelope = expectedEnvelope(read.value);
  if (envelope === null || canonicalJson(envelope) !== line) return { ok: false, problem: "schema" };
  return { ok: true, digest, envelope };
}
