// The tempo rail on the schema version 2 job reconciliation: the evidence adapter and the tempo fold.
// One evidence file of recorded payment receipts in, one job-reconciliation/2 document out; one
// job-reconciliation/2 text in, one report out. No network, no clock, no signature check.
// A receipt is the server's own statement and no settlement is independently finalized, so no tempo
// row is ever finished true or paid: the best row is finished UNKNOWN with checkReason finality, and
// the charge table charges every tempo row "0". Replay is checked inside one file only, never across files.
// Opaque text in a receipt (challenge id, subscription id, external id, timestamp) is never copied out,
// and a JSON number is never read as an amount: every read leaves numbers unread.

import { own } from "./own.js";
import { readStrictJson } from "./strict-json.js";
import { JOB_ID, isRecord, keysAre } from "./job-shape.js";
import { JOB_SCHEMA_V2, LIMITS, reconcileV2, uintOf } from "./job-v2.js";
import type { JobRowV2, ReconcileResultV2 } from "./job-v2.js";

export const TEMPO_EVIDENCE = "tempo-evidence/1";

const MAX_RECORDS = 64;
/** This adapter's own refusal limit for one receipt, not a rule of the payment protocol. */
const MAX_RECEIPT_CHARS = 8192;
const HEX32 = /^0x[0-9a-fA-F]{64}$/;
const HEX32_LOWER = /^0x[0-9a-f]{64}$/;
/** HEX32 with either spelling of the prefix, for the cross job scan. */
const HEX32_ANY = /^0[xX][0-9a-fA-F]{64}$/;
/** Every 0x and 64 hex inside a longer text, with no hex after it. The lookahead keeps overlapping ones. */
const HEX32_INSIDE = /0[xX](?=([0-9a-fA-F]{64})(?![0-9a-fA-F]))/g;

export type TempoProblem = "decode" | "shape" | "identity" | "amount" | "refund-claim" | "cross-job-binding";

export interface TempoConfig {
  /** A canonical decimal of at least 1. There is no default chain. */
  readonly chainId: string;
  /** The exclusive limit for session amounts: 2 to the 128 for v1, 2 to the 96 for v2 or when absent. */
  readonly sessionLimit: bigint;
}

export type TempoAdaptResult =
  | { readonly ok: true; readonly document: { readonly v: typeof JOB_SCHEMA_V2; readonly jobs: readonly unknown[] } }
  | { readonly ok: false; readonly problem: "file" | "config" };

function has(value: Record<string, unknown>, name: string): boolean {
  return Object.prototype.hasOwnProperty.call(value, name);
}

function str(value: unknown): value is string {
  return typeof value === "string";
}

function hex32(value: unknown): string | null {
  return str(value) && HEX32.test(value) ? value.toLowerCase() : null;
}

function saysRefund(value: unknown): boolean {
  return str(value) && value.toLowerCase().includes("refund");
}

// ---------------------------------------------------------------------------------------------
// Configuration

/** The operator configuration, or null when any entry is missing, extra or malformed. */
export function readTempoConfig(raw: unknown): TempoConfig | null {
  if (!keysAre(raw, ["chainId"], ["sessionProtocol"])) return null;
  const chainId = own(raw, "chainId");
  const chain = uintOf(chainId, LIMITS.uint256);
  if (chain === null || chain < 1n) return null;
  const protocol = has(raw, "sessionProtocol") ? own(raw, "sessionProtocol") : "v2";
  if (protocol !== "v1" && protocol !== "v2") return null;
  return { chainId: chainId as string, sessionLimit: protocol === "v1" ? LIMITS.tempoV1 : LIMITS.tempoV2 };
}

// ---------------------------------------------------------------------------------------------
// One receipt

/** The receipt's JSON object, or null, which reads as the marker decode. */
function decodeReceipt(receipt: string, maxBytes: number): Record<string, unknown> | null {
  if (receipt.length > MAX_RECEIPT_CHARS) return null;
  const bytes = Buffer.from(receipt, "base64url");
  // Buffer skips what is not base64url, so only text that encodes back to itself is one receipt:
  // no padding, no other alphabet, no space, no dangling character and no unused bits set.
  if (bytes.toString("base64url") !== receipt) return null;
  const read = readStrictJson(bytes, maxBytes, "unread");
  return read.ok && isRecord(read.value) ? read.value : null;
}

const INTENTS: readonly unknown[] = ["charge", "session", "subscription"];
const CREDENTIAL_TYPES: readonly unknown[] = ["transaction", "hash"];

const CHARGE = ["method", "reference", "status", "timestamp"];
const SUBSCRIPTION = [...CHARGE, "subscriptionId"];
const SESSION = [...CHARGE, "intent", "challengeId", "channelId", "acceptedCumulative", "spent"];

/** True when the receipt has exactly the keys, types and fixed values of the record's intent. */
function shaped(receipt: Record<string, unknown>, intent: unknown, proof: boolean): boolean {
  const required = intent === "session" ? SESSION : intent === "subscription" ? SUBSCRIPTION : CHARGE;
  const optional = intent === "session" ? ["txHash", "units"] : ["externalId"];
  if (!keysAre(receipt, required, optional)) return false;
  for (const [name, value] of Object.entries(receipt)) {
    if (name === "units" ? typeof value !== "number" : !str(value)) return false;
  }
  if (own(receipt, "method") !== "tempo" || own(receipt, "status") !== "success") return false;
  if (intent === "session" && own(receipt, "intent") !== "session") return false;
  if (own(receipt, "challengeId") === "" || own(receipt, "subscriptionId") === "") return false;
  return !(proof && own(receipt, "reference") === "");
}

/** The record's event, or its problem. Guards run in this order and the first failure wins. */
function guard(record: Record<string, unknown>, receipt: Record<string, unknown> | null, config: TempoConfig): Record<string, unknown> | TempoProblem {
  const intent = own(record, "intent");
  if (saysRefund(intent)) return "refund-claim";
  if (!keysAre(record, ["job", "intent", "receipt"], ["credentialType"])) return "shape";
  if (!INTENTS.includes(intent) || !str(own(record, "receipt"))) return "shape";
  const credentialType = own(record, "credentialType");
  const proof = credentialType === "proof";
  if (intent !== "charge") {
    if (has(record, "credentialType")) return "shape";
  } else if (!proof && !CREDENTIAL_TYPES.includes(credentialType)) return "identity";
  if (receipt === null) return "decode";
  if (saysRefund(own(receipt, "status")) || Object.keys(receipt).some(saysRefund)) return "refund-claim";
  if (!shaped(receipt, intent, proof)) return "shape";
  // A subscription id is opaque and its form is not stated, so no subscription has an identity.
  if (intent === "subscription") return "identity";
  // A proof's reference is the challenge id: opaque, no payment, never carried.
  if (proof) return { kind: "proof" };
  const reference = hex32(own(receipt, "reference"));
  if (reference === null) return "identity";
  if (intent === "charge") return { kind: "charge", id: idOf(config, "charge", reference), credentialType };
  const txHash = has(receipt, "txHash") ? hex32(own(receipt, "txHash")) : null;
  if (hex32(own(receipt, "channelId")) !== reference || (has(receipt, "txHash") && txHash === null)) return "identity";
  const acceptedCumulative = own(receipt, "acceptedCumulative");
  const spent = own(receipt, "spent");
  if (uintOf(acceptedCumulative, config.sessionLimit) === null || uintOf(spent, config.sessionLimit) === null) return "amount";
  return { kind: "session", id: idOf(config, "session", reference), acceptedCumulative, spent, txHash };
}

function idOf(config: TempoConfig, kind: "charge" | "session", hex: string): string {
  return "tempo:" + config.chainId + ":" + kind + ":" + hex;
}

// ---------------------------------------------------------------------------------------------
// The cross job scans

/** The jobs that share a candidate with another job. Each claim is one candidate and one job. */
function sharing<Job>(claims: Iterable<readonly [string, Job]>): Set<Job> {
  const jobsOf = new Map<string, Set<Job>>();
  for (const [candidate, job] of claims) jobsOf.set(candidate, (jobsOf.get(candidate) ?? new Set<Job>()).add(job));
  const shared = new Set<Job>();
  for (const jobs of jobsOf.values()) {
    if (jobs.size > 1) for (const job of jobs) shared.add(job);
  }
  return shared;
}

/** Every value a decoded receipt could name a payment, channel or challenge by, in any intent. */
function receiptCandidates(receipt: Record<string, unknown>): string[] {
  const out: string[] = [];
  for (const name of ["reference", "channelId", "txHash"]) {
    const value = own(receipt, name);
    if (!str(value)) continue;
    // One key space for transactions and channels. Any other reference is compared as it is.
    if (HEX32_ANY.test(value)) out.push(value.toLowerCase());
    else if (name === "reference" && value !== "") out.push("opaque:" + value);
  }
  return out;
}

/** Every 32 byte value inside the id and txHash of an event, well formed or not. */
function eventCandidates(event: unknown): string[] {
  if (!isRecord(event)) return [];
  const out: string[] = [];
  for (const value of [own(event, "id"), own(event, "txHash")]) {
    if (str(value)) for (const match of value.matchAll(HEX32_INSIDE)) out.push(String(match[1]).toLowerCase());
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// The adapter: one evidence file in, one job-reconciliation/2 document out

/**
 * Reads the evidence text and the configuration. A file fault refuses before the configuration is read.
 * maxBytes is the caller's byte bound, the same one it read the file with.
 */
export function adaptTempoEvidence(text: string | Uint8Array, rawConfig: unknown, maxBytes: number): TempoAdaptResult {
  const read = readStrictJson(text, maxBytes, "unread");
  if (!read.ok) return { ok: false, problem: "file" };
  const file = read.value;
  if (!keysAre(file, ["v", "records"]) || own(file, "v") !== TEMPO_EVIDENCE) return { ok: false, problem: "file" };
  const listed = own(file, "records");
  if (!Array.isArray(listed) || listed.length > MAX_RECORDS) return { ok: false, problem: "file" };
  const records: { readonly job: string; readonly record: Record<string, unknown>; readonly receipt: Record<string, unknown> | null }[] = [];
  const spelling = new Map<string, string>();
  for (const record of listed) {
    if (!isRecord(record)) return { ok: false, problem: "file" };
    const job = own(record, "job");
    if (!str(job) || !JOB_ID.test(job)) return { ok: false, problem: "file" };
    const lower = job.toLowerCase();
    if ((spelling.get(lower) ?? job) !== job) return { ok: false, problem: "file" };
    spelling.set(lower, job);
    const receipt = own(record, "receipt");
    records.push({ job, record, receipt: str(receipt) ? decodeReceipt(receipt, maxBytes) : null });
  }
  const config = readTempoConfig(rawConfig);
  if (config === null) return { ok: false, problem: "config" };
  // The scan reads every receipt that decodes, so a record that fails a later guard still binds.
  const shared = sharing(records.flatMap(({ job, receipt }) =>
    receipt === null ? [] : receiptCandidates(receipt).map((candidate) => [candidate, job] as const)));
  const events = new Map<string, unknown[]>();
  for (const [index, { job, record, receipt }] of records.entries()) {
    const guarded = guard(record, receipt, config);
    // A record that fails its own guard keeps that guard's marker, so binding is named last.
    const event = str(guarded) ? guarded : shared.has(job) ? "cross-job-binding" : guarded;
    const list = events.get(job) ?? [];
    list.push(str(event) ? { kind: "marker", record: String(index), problem: event } : event);
    events.set(job, list);
  }
  const jobs = [...events].map(([id, list]) => ({ id, rail: "tempo", origin: "observed", events: list }));
  return { ok: true, document: { v: JOB_SCHEMA_V2, jobs } };
}

// ---------------------------------------------------------------------------------------------
// The fold, on job-reconciliation/2 text only

/**
 * What an event adds to the fold, or null when it adds no payment fact. A marker and an event that
 * fails any check hold the job the same way, so a marker's own fields are not told apart here.
 */
function readableEvent(raw: unknown, config: TempoConfig): { readonly kind: string; readonly id: string | null } | null {
  if (!isRecord(raw)) return null;
  const kind = own(raw, "kind");
  if (kind === "proof") return keysAre(raw, ["kind"]) ? { kind, id: null } : null;
  if (kind !== "charge" && kind !== "session") return null;
  const id = own(raw, "id");
  const prefix = idOf(config, kind, "");
  if (!str(id) || !id.startsWith(prefix) || !HEX32_LOWER.test(id.slice(prefix.length))) return null;
  if (kind === "charge") {
    return keysAre(raw, ["kind", "id", "credentialType"]) && CREDENTIAL_TYPES.includes(own(raw, "credentialType")) ? { kind, id } : null;
  }
  if (!keysAre(raw, ["kind", "id", "acceptedCumulative", "spent", "txHash"])) return null;
  if (uintOf(own(raw, "acceptedCumulative"), config.sessionLimit) === null || uintOf(own(raw, "spent"), config.sessionLimit) === null) return null;
  const txHash = own(raw, "txHash");
  return txHash === null || (str(txHash) && HEX32_LOWER.test(txHash)) ? { kind, id } : null;
}

type Change = Partial<Omit<JobRowV2, "id" | "rail">>;

// What each verdict changes on the unreadable row that reconcileV2 gives a tempo job with events.
const UNREADABLE: Change = {};
const RECONCILE: Change = { hold: "reconcile", checkReason: "reconcile" };
const PROOF_NO_PAYMENT: Change = { hold: null, checkReason: "proof-no-payment" };
const FINALITY: Change = { finished: "UNKNOWN", paidTo: "UNKNOWN", paidRaw: "UNKNOWN", terminal: "UNKNOWN", hold: null, checkReason: "finality" };

/** The verdict of one observed job with events and no value shared with another job. It only adds. */
function foldJob(events: readonly unknown[], config: TempoConfig): Change {
  const kinds = new Set<string>();
  const ids = new Set<string>();
  let unreadable = false;
  for (const raw of events) {
    const event = readableEvent(raw, config);
    if (event === null) {
      unreadable = true;
      continue;
    }
    kinds.add(event.kind);
    if (event.id !== null) ids.add(event.id);
  }
  if (kinds.size > 1 || ids.size > 1) return RECONCILE;
  if (unreadable) return UNREADABLE;
  return kinds.has("proof") ? PROOF_NO_PAYMENT : FINALITY;
}

/** True when the document lists a job whose rail is not tempo, or a job that is not an object. */
function otherRail(value: unknown): boolean {
  const jobs = isRecord(value) ? own(value, "jobs") : undefined;
  return Array.isArray(jobs) && jobs.some((job) => !isRecord(job) || own(job, "rail") !== "tempo");
}

/**
 * The report for job-reconciliation/2 text. The text is read by the strict reader, so a repeated
 * name anywhere refuses the whole document (problem schema). The tempo fold reads tempo jobs only:
 * a job with any other rail refuses the whole document (problem schema) before any job is read.
 * reconcileV2 then checks the envelope and every job and gives the asserted, missing and unreadable
 * rows; the fold changes only the row of an observed job with events.
 * maxBytes is the caller's byte bound, the same one it read the file with.
 */
export function reconcileTempoText(text: string | Uint8Array, rawConfig: unknown, maxBytes: number): ReconcileResultV2 {
  const config = readTempoConfig(rawConfig);
  if (config === null) return { ok: false, problem: "config" };
  const read = readStrictJson(text, maxBytes, "unread");
  if (!read.ok || otherRail(read.value)) return { ok: false, problem: "schema" };
  const base = reconcileV2(read.value);
  if (!base.ok) return base;
  const jobs = own(read.value as Record<string, unknown>, "jobs") as Record<string, unknown>[];
  const eventsOf = jobs.map((job) => own(job, "events") as unknown[]);
  // An asserted job's events bind the others too, though its own row stays asserted.
  const shared = sharing(eventsOf.flatMap((events, job) => events.flatMap(eventCandidates).map((candidate) => [candidate, job] as const)));
  const rows = base.report.jobs.map((row, job): JobRowV2 =>
    row.checkReason === "unreadable" && !shared.has(job) ? { ...row, ...foldJob(eventsOf.at(job) ?? [], config) } : row);
  return { ok: true, report: { ...base.report, jobs: rows } };
}
