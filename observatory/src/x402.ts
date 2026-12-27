// The x402 rail on the schema version 2 job reconciliation: the evidence adapter and the x402 fold.
// One evidence file of recorded x402 records in, one job-reconciliation/2 document out; one
// job-reconciliation/2 text in, one report out. No network, no clock, no signature check.
// The signature is never verified and no settlement is independently finalized, so no x402 row is
// ever finished true or paid: the best row is finished UNKNOWN with checkReason finality, and the
// charge table charges every x402 row "0". Replay is checked inside one file only, never across files.
// Hostile text in a record (extra, extensions, error text, resource values) is never copied out.

import { createHash } from "node:crypto";
import { own } from "./own.js";
import { readStrictJson } from "./strict-json.js";
import { JOB_ID, isRecord, keysAre } from "./job-shape.js";
import { JOB_SCHEMA_V2, LIMITS, effectiveLimit, readAssetBounds, reconcileV2, uintOf } from "./job-v2.js";
import type { JobRowV2, ReconcileResultV2 } from "./job-v2.js";

export const X402_EVIDENCE = "x402-evidence/1";

/** Written to standard error once on every run of the x402 command, success or refusal. */
export const REPLAY_WARNING = "warning: replay across files is not checked";

/** The x402 exact Permit2 proxy, lower case, from the pinned x402 evm package (index.js line 274). */
export const EXACT_PERMIT2_PROXY = "0x402085c248eea27d92e8b30b2c58ed07f9e20001";

const MAX_RECORDS = 64;
const NETWORK = /^eip155:([1-9][0-9]*)$/;
const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const HEX32 = /^0x[0-9a-fA-F]{64}$/;
const TRANSACTION = /^0x[0-9a-f]{64}$/;
const DIGEST = /^[0-9a-f]{64}$/;

export type X402Problem =
  | "shape" | "version" | "scheme" | "network" | "asset" | "payee" | "spender" | "amount" | "amount-zero"
  | "signed-amount" | "identity" | "deadline" | "success-false" | "transaction" | "refund-claim" | "cross-job-binding";

const PROBLEMS: readonly string[] = [
  "shape", "version", "scheme", "network", "asset", "payee", "spender", "amount", "amount-zero",
  "signed-amount", "identity", "deadline", "success-false", "transaction", "refund-claim", "cross-job-binding",
];

export interface X402Config {
  readonly network: string;
  readonly asset: string;
  readonly payTo: string;
  /** The exclusive limit for amount fields: 2 to the 256, or the configured asset's bound when lower. */
  readonly amountLimit: bigint;
  readonly assetBounds: unknown;
}

export type X402AdaptResult =
  | { readonly ok: true; readonly document: { readonly v: typeof JOB_SCHEMA_V2; readonly jobs: readonly unknown[] } }
  | { readonly ok: false; readonly problem: "file" | "config" };

function has(value: Record<string, unknown>, name: string): boolean {
  return Object.prototype.hasOwnProperty.call(value, name);
}

function str(value: unknown): value is string {
  return typeof value === "string";
}

// ---------------------------------------------------------------------------------------------
// Configuration

/** The operator configuration, or null when any entry is missing, extra or malformed. */
export function readX402Config(raw: unknown): X402Config | null {
  if (!keysAre(raw, ["network", "asset", "payTo"], ["assetBounds"])) return null;
  const network = own(raw, "network");
  const asset = own(raw, "asset");
  const payTo = own(raw, "payTo");
  if (!str(network)) return null;
  const chain = NETWORK.exec(network);
  if (chain === null || uintOf(chain.at(1), LIMITS.uint256) === null) return null;
  if (!str(asset) || !ADDRESS.test(asset) || !str(payTo) || !ADDRESS.test(payTo)) return null;
  const rawBounds = own(raw, "assetBounds");
  const bounds = readAssetBounds(rawBounds);
  if (bounds === null) return null;
  for (const key of bounds.keys()) {
    if (!key.startsWith(network + ":")) return null;
  }
  const lowerAsset = asset.toLowerCase();
  const bound = bounds.get(network + ":" + lowerAsset) ?? null;
  return {
    network,
    asset: lowerAsset,
    payTo: payTo.toLowerCase(),
    amountLimit: effectiveLimit(LIMITS.uint256, bound),
    assetBounds: rawBounds,
  };
}

// ---------------------------------------------------------------------------------------------
// Identity

export function settledIdOf(network: string, transaction: string): string {
  return "x402:" + network + ":" + transaction;
}

export function pendingIdOf(network: string, payer: string, nonce: string): string {
  return "x402:" + network + ":" + payer + ":" + nonce;
}

function isPendingId(value: unknown, network: string): value is string {
  if (!str(value)) return false;
  const prefix = "x402:" + network + ":";
  if (!value.startsWith(prefix)) return false;
  const rest = value.slice(prefix.length).split(":");
  if (rest.length !== 2) return false;
  const payer = rest.at(0) ?? "";
  const nonce = rest.at(1) ?? "";
  if (!/^0x[0-9a-f]{40}$/.test(payer)) return false;
  return /^0x[0-9a-f]{64}$/.test(nonce) || uintOf(nonce, LIMITS.uint256) !== null;
}

function isSettledId(value: unknown, network: string): value is string {
  if (!str(value)) return false;
  const prefix = "x402:" + network + ":";
  return value.startsWith(prefix) && TRANSACTION.test(value.slice(prefix.length));
}

// ---------------------------------------------------------------------------------------------
// The evidence record

const PAYMENT_PAYLOAD = ["x402Version", "accepted", "payload"];
const PAYMENT_PAYLOAD_OPTIONAL = ["resource", "extensions"];
const ACCEPTED = ["scheme", "network", "asset", "amount", "payTo", "maxTimeoutSeconds", "extra"];
const AUTHORIZATION = ["from", "to", "value", "validAfter", "validBefore", "nonce"];
const PERMIT2_AUTHORIZATION = ["from", "permitted", "spender", "nonce", "deadline", "witness"];
const SETTLE_RESPONSE = ["success", "transaction", "network"];
const SETTLE_RESPONSE_OPTIONAL = ["errorReason", "errorMessage", "payer", "amount", "extensions", "extensionResponses", "extra"];
const RESOURCE_OPTIONAL = ["description", "mimeType", "serviceName", "tags", "iconUrl"];

/** The signed part of a payload, in one form whichever scheme form it came in. */
interface Signed {
  readonly from: unknown;
  readonly to: unknown;
  readonly amount: unknown;
  readonly validAfter: unknown;
  readonly deadline: unknown;
  readonly nonce: unknown;
  /** Permit2 only. */
  readonly token: unknown;
  readonly spender: unknown;
  readonly permit2: boolean;
}

interface Parsed {
  readonly settle: boolean;
  readonly version: unknown;
  readonly accepted: Record<string, unknown>;
  readonly signed: Signed;
  readonly resourceSha256: string | null;
  readonly response: Record<string, unknown> | null;
}

function signedOf(payload: unknown): Signed | null {
  if (!isRecord(payload)) return null;
  const eip3009 = has(payload, "authorization");
  const permit2 = has(payload, "permit2Authorization");
  if (eip3009 === permit2) return null;
  if (eip3009) {
    if (!keysAre(payload, ["authorization"], ["signature"])) return null;
    const a = own(payload, "authorization");
    if (!keysAre(a, AUTHORIZATION)) return null;
    return {
      from: own(a, "from"), to: own(a, "to"), amount: own(a, "value"), validAfter: own(a, "validAfter"),
      deadline: own(a, "validBefore"), nonce: own(a, "nonce"), token: undefined, spender: undefined, permit2: false,
    };
  }
  if (!keysAre(payload, ["signature", "permit2Authorization"])) return null;
  const p = own(payload, "permit2Authorization");
  if (!keysAre(p, PERMIT2_AUTHORIZATION)) return null;
  const permitted = own(p, "permitted");
  const witness = own(p, "witness");
  if (!keysAre(permitted, ["token", "amount"]) || !keysAre(witness, ["to", "validAfter"])) return null;
  return {
    from: own(p, "from"), to: own(witness, "to"), amount: own(permitted, "amount"), validAfter: own(witness, "validAfter"),
    deadline: own(p, "deadline"), nonce: own(p, "nonce"), token: own(permitted, "token"), spender: own(p, "spender"), permit2: true,
  };
}

/** The resource digest, null when absent, or undefined when the resource is malformed. */
function resourceDigest(resource: unknown, present: boolean): string | null | undefined {
  if (!present) return null;
  if (!keysAre(resource, ["url"], RESOURCE_OPTIONAL)) return undefined;
  const pairs: [string, string | readonly string[]][] = [];
  for (const [key, value] of Object.entries(resource)) {
    if (key === "tags") {
      if (!Array.isArray(value) || !value.every(str)) return undefined;
      pairs.push([key, value]);
    } else {
      if (!str(value)) return undefined;
      pairs.push([key, value]);
    }
  }
  pairs.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  return createHash("sha256").update(JSON.stringify(pairs), "utf8").digest("hex");
}

/** The record's shape and the types every guard reads. Null is the marker shape. */
function parseRecord(record: Record<string, unknown>): Parsed | null {
  const kind = own(record, "kind");
  let settle: boolean;
  if (kind === "authorization" && keysAre(record, ["job", "kind", "paymentPayload"])) settle = false;
  else if (kind === "settle" && keysAre(record, ["job", "kind", "paymentPayload", "settleResponse"])) settle = true;
  else return null;
  const pp = own(record, "paymentPayload");
  if (!keysAre(pp, PAYMENT_PAYLOAD, PAYMENT_PAYLOAD_OPTIONAL)) return null;
  const accepted = own(pp, "accepted");
  if (!keysAre(accepted, ACCEPTED)) return null;
  const signed = signedOf(own(pp, "payload"));
  if (signed === null) return null;
  const resourceSha256 = resourceDigest(own(pp, "resource"), has(pp, "resource"));
  if (resourceSha256 === undefined) return null;
  let response: Record<string, unknown> | null = null;
  if (settle) {
    const r = own(record, "settleResponse");
    if (!keysAre(r, SETTLE_RESPONSE, SETTLE_RESPONSE_OPTIONAL)) return null;
    if (typeof own(r, "success") !== "boolean" || !str(own(r, "transaction")) || !str(own(r, "network"))) return null;
    if (has(r, "payer") && !str(own(r, "payer"))) return null;
    if (has(r, "amount") && !str(own(r, "amount"))) return null;
    response = r;
  }
  const version = own(pp, "x402Version");
  if (typeof version !== "number") return null;
  for (const field of ["scheme", "network", "asset", "amount", "payTo"]) {
    if (!str(own(accepted, field))) return null;
  }
  const fields = [signed.from, signed.to, signed.amount, signed.validAfter, signed.deadline, signed.nonce];
  if (signed.permit2) fields.push(signed.token, signed.spender);
  if (!fields.every(str)) return null;
  return { settle, version, accepted, signed, resourceSha256, response };
}

// ---------------------------------------------------------------------------------------------
// Guards, per record, first failure wins

type Guarded = { readonly event: Record<string, unknown> } | { readonly problem: X402Problem };

function guard(record: Record<string, unknown>, config: X402Config): Guarded {
  const kind = own(record, "kind");
  if (str(kind) && kind.toLowerCase() === "refund") return { problem: "refund-claim" };
  const p = parseRecord(record);
  if (p === null) return { problem: "shape" };
  const s = p.signed;
  const accepted = p.accepted;
  const network = own(accepted, "network") as string;
  const amount = own(accepted, "amount") as string;
  if (p.version !== 2) return { problem: "version" };
  if (own(accepted, "scheme") !== "exact") return { problem: "scheme" };
  if (network !== config.network) return { problem: "network" };
  if ((own(accepted, "asset") as string).toLowerCase() !== config.asset) return { problem: "asset" };
  if (s.permit2 && (s.token as string).toLowerCase() !== config.asset) return { problem: "asset" };
  if ((own(accepted, "payTo") as string).toLowerCase() !== config.payTo) return { problem: "payee" };
  if ((s.to as string).toLowerCase() !== config.payTo) return { problem: "payee" };
  if (s.permit2 && (s.spender as string).toLowerCase() !== EXACT_PERMIT2_PROXY) return { problem: "spender" };
  const value = uintOf(amount, config.amountLimit);
  if (value === null) return { problem: "amount" };
  if (value === 0n) return { problem: "amount-zero" };
  if (s.amount !== amount) return { problem: "signed-amount" };
  const from = s.from as string;
  const nonce = s.nonce as string;
  if (!ADDRESS.test(from)) return { problem: "identity" };
  if (s.permit2 ? uintOf(nonce, LIMITS.uint256) === null : !HEX32.test(nonce)) return { problem: "identity" };
  const deadline = uintOf(s.deadline, LIMITS.uint256);
  const validAfter = uintOf(s.validAfter, LIMITS.uint256);
  if (deadline === null || validAfter === null || validAfter >= deadline) return { problem: "deadline" };
  const payer = from.toLowerCase();
  const event: Record<string, unknown> = {
    kind: p.settle ? "settle" : "authorization",
    pendingId: pendingIdOf(network, payer, s.permit2 ? nonce : nonce.toLowerCase()),
    amount,
    validAfter: s.validAfter,
    deadline: s.deadline,
    to: config.payTo,
    asset: config.asset,
    resourceSha256: p.resourceSha256,
  };
  if (p.response === null) return { event };
  const r = p.response;
  if (own(r, "success") !== true) return { problem: "success-false" };
  if (own(r, "network") !== network) return { problem: "network" };
  const transaction = own(r, "transaction") as string;
  if (!TRANSACTION.test(transaction)) return { problem: "transaction" };
  if (has(r, "payer")) {
    const claimed = own(r, "payer") as string;
    if (!ADDRESS.test(claimed) || claimed.toLowerCase() !== payer) return { problem: "identity" };
  }
  let settledAmount: string | null = null;
  if (has(r, "amount")) {
    const claimed = own(r, "amount") as string;
    if (uintOf(claimed, config.amountLimit) === null) return { problem: "amount" };
    settledAmount = claimed;
  }
  return {
    event: {
      kind: "settle",
      pendingId: event.pendingId,
      settledId: settledIdOf(network, transaction),
      amount,
      validAfter: s.validAfter,
      deadline: s.deadline,
      to: config.payTo,
      asset: config.asset,
      resourceSha256: p.resourceSha256,
      settledAmount,
    },
  };
}

// ---------------------------------------------------------------------------------------------
// Phase 0: every candidate id in the raw records, before any guard

function at(value: unknown, ...path: string[]): unknown {
  let here = value;
  for (const name of path) {
    if (!isRecord(here)) return undefined;
    here = own(here, name);
  }
  return here;
}

function rawCandidates(record: Record<string, unknown>): string[] {
  const out: string[] = [];
  const network = (value: unknown): value is string => str(value) && /^eip155:[0-9]+$/i.test(value);
  const sNetwork = at(record, "settleResponse", "network");
  const transaction = at(record, "settleResponse", "transaction");
  if (network(sNetwork) && str(transaction) && HEX32.test(transaction.replace(/^0X/, "0x"))) {
    out.push(settledIdOf(sNetwork, transaction).toLowerCase());
  }
  const aNetwork = at(record, "paymentPayload", "accepted", "network");
  if (network(aNetwork)) {
    for (const form of ["authorization", "permit2Authorization"]) {
      const from = at(record, "paymentPayload", "payload", form, "from");
      const nonce = at(record, "paymentPayload", "payload", form, "nonce");
      if (!str(from) || !/^0[xX][0-9a-fA-F]{40}$/.test(from) || !str(nonce)) continue;
      if (/^0[xX][0-9a-fA-F]{64}$/.test(nonce) || /^[0-9]+$/.test(nonce)) out.push(pendingIdOf(aNetwork, from, nonce).toLowerCase());
    }
  }
  return out;
}

/** The job ids whose ids are claimed by two or more jobs. */
function claimedTwice(claims: ReadonlyMap<string, ReadonlySet<string>>): Set<string> {
  const bound = new Set<string>();
  for (const jobs of claims.values()) {
    if (jobs.size < 2) continue;
    for (const job of jobs) bound.add(job);
  }
  return bound;
}

function claim(claims: Map<string, Set<string>>, candidate: string, job: string): void {
  const jobs = claims.get(candidate) ?? new Set<string>();
  jobs.add(job);
  claims.set(candidate, jobs);
}

// ---------------------------------------------------------------------------------------------
// The adapter: one evidence file in, one job-reconciliation/2 document out

/**
 * Reads the evidence text and the configuration. A file fault refuses before the configuration is read.
 * maxBytes is the caller's byte bound, the same one it read the file with.
 */
export function adaptX402Evidence(text: string | Uint8Array, rawConfig: unknown, maxBytes: number): X402AdaptResult {
  const read = readStrictJson(text, maxBytes);
  if (!read.ok) return { ok: false, problem: "file" };
  const file = read.value;
  if (!keysAre(file, ["v", "records"]) || own(file, "v") !== X402_EVIDENCE) return { ok: false, problem: "file" };
  const records = own(file, "records");
  if (!Array.isArray(records) || records.length > MAX_RECORDS) return { ok: false, problem: "file" };
  const folded = new Map<string, string>();
  for (const record of records) {
    if (!isRecord(record)) return { ok: false, problem: "file" };
    const job = own(record, "job");
    if (!str(job) || !JOB_ID.test(job)) return { ok: false, problem: "file" };
    const lower = job.toLowerCase();
    const seen = folded.get(lower);
    if (seen !== undefined && seen !== job) return { ok: false, problem: "file" };
    folded.set(lower, job);
  }
  const config = readX402Config(rawConfig);
  if (config === null) return { ok: false, problem: "config" };
  const claims = new Map<string, Set<string>>();
  for (const record of records as Record<string, unknown>[]) {
    for (const candidate of rawCandidates(record)) claim(claims, candidate, own(record, "job") as string);
  }
  const bound = claimedTwice(claims);
  const events = new Map<string, unknown[]>();
  let index = 0;
  for (const record of records as Record<string, unknown>[]) {
    const job = own(record, "job") as string;
    const list = events.get(job) ?? [];
    events.set(job, list);
    const guarded: Guarded = bound.has(job) ? { problem: "cross-job-binding" } : guard(record, config);
    list.push("event" in guarded ? guarded.event : { kind: "marker", record: String(index), problem: guarded.problem });
    index += 1;
  }
  const jobs: unknown[] = [];
  for (const [id, list] of events) jobs.push({ id, rail: "x402", origin: "observed", events: list });
  return { ok: true, document: { v: JOB_SCHEMA_V2, jobs } };
}

// ---------------------------------------------------------------------------------------------
// The fold, on job-reconciliation/2 text only

const AUTHORIZATION_EVENT = ["kind", "pendingId", "amount", "validAfter", "deadline", "to", "asset", "resourceSha256"];
const SETTLE_EVENT = [...AUTHORIZATION_EVENT, "settledId", "settledAmount"];
const MARKER_EVENT = ["kind", "record", "problem"];

interface ReadableEvent {
  readonly settle: boolean;
  readonly pendingId: string;
  readonly settledId: string | null;
  /** The signed fields and the resource digest, joined, for authorization-change. */
  readonly signed: string;
  readonly amount: string;
  readonly settledAmount: string | null;
}

/** An event the fold may read, or null, which reads as a marker with problem shape. */
function readableEvent(raw: unknown, config: X402Config): ReadableEvent | "marker" | null {
  if (!isRecord(raw)) return null;
  const kind = own(raw, "kind");
  if (kind === "marker") {
    if (!keysAre(raw, MARKER_EVENT)) return null;
    const problem = own(raw, "problem");
    if (uintOf(own(raw, "record"), LIMITS.uint256) === null || !str(problem) || !PROBLEMS.includes(problem)) return null;
    return "marker";
  }
  const settle = kind === "settle";
  if (!settle && kind !== "authorization") return null;
  if (!keysAre(raw, settle ? SETTLE_EVENT : AUTHORIZATION_EVENT)) return null;
  const pendingId = own(raw, "pendingId");
  if (!isPendingId(pendingId, config.network)) return null;
  const settledId = settle ? own(raw, "settledId") : null;
  if (settle && !isSettledId(settledId, config.network)) return null;
  const amount = own(raw, "amount");
  const value = uintOf(amount, config.amountLimit);
  if (value === null || value < 1n) return null;
  const settledAmount = settle ? own(raw, "settledAmount") : null;
  if (settledAmount !== null && uintOf(settledAmount, config.amountLimit) === null) return null;
  const validAfter = uintOf(own(raw, "validAfter"), LIMITS.uint256);
  const deadline = uintOf(own(raw, "deadline"), LIMITS.uint256);
  if (validAfter === null || deadline === null || validAfter >= deadline) return null;
  if (own(raw, "to") !== config.payTo || own(raw, "asset") !== config.asset) return null;
  const digest = own(raw, "resourceSha256");
  if (digest !== null && !(str(digest) && DIGEST.test(digest))) return null;
  return {
    settle,
    pendingId: pendingId as string,
    settledId: settle ? (settledId as string) : null,
    signed: JSON.stringify([config.payTo, amount, config.asset, String(validAfter), String(deadline), digest]),
    amount: amount as string,
    settledAmount: settledAmount as string | null,
  };
}

type Verdict = Omit<JobRowV2, "id" | "rail">;

const ASSERTED: Verdict = { finished: false, paidTo: null, paidRaw: null, terminal: null, hold: null, checkReason: "asserted", needsChecking: true, state: null };
const MISSING: Verdict = { ...ASSERTED, checkReason: "missing" };
const RECONCILE: Verdict = { ...ASSERTED, hold: "reconcile", checkReason: "reconcile" };
const UNREADABLE: Verdict = { ...ASSERTED, hold: "unreadable", checkReason: "unreadable" };
const PENDING: Verdict = { ...ASSERTED, checkReason: "settlement_pending" };
const FINALITY: Verdict = { finished: "UNKNOWN", paidTo: "UNKNOWN", paidRaw: "UNKNOWN", terminal: "UNKNOWN", hold: null, checkReason: "finality", needsChecking: true, state: null };

/** The verdict of one observed job with events and no id shared with another job. */
function foldJob(events: readonly unknown[], config: X402Config): Verdict {
  const pending = new Set<string>();
  const settledOf = new Map<string, Set<string>>();
  const signedOf = new Map<string, string>();
  let contradiction = false;
  let marker = false;
  let settled = false;
  for (const raw of events) {
    const event = readableEvent(raw, config);
    if (event === null || event === "marker") {
      marker = true;
      continue;
    }
    pending.add(event.pendingId);
    const signed = signedOf.get(event.pendingId);
    if (signed !== undefined && signed !== event.signed) contradiction = true;
    signedOf.set(event.pendingId, event.signed);
    if (event.settledAmount !== null && event.settledAmount !== event.amount) contradiction = true;
    if (event.settle && event.settledId !== null) {
      settled = true;
      const set = settledOf.get(event.pendingId) ?? new Set<string>();
      set.add(event.settledId);
      settledOf.set(event.pendingId, set);
      if (set.size > 1) contradiction = true;
    }
  }
  if (pending.size > 1) contradiction = true;
  if (contradiction) return RECONCILE;
  if (marker) return UNREADABLE;
  if (!settled) return PENDING;
  return FINALITY;
}

/** The indexes of jobs whose events carry an id that events of another job carry. */
function boundJobs(jobs: readonly Record<string, unknown>[], network: string): Set<number> {
  const claims = new Map<string, Set<string>>();
  let index = 0;
  for (const job of jobs) {
    const events = own(job, "events");
    for (const event of Array.isArray(events) ? events : []) {
      if (!isRecord(event)) continue;
      for (const name of ["pendingId", "settledId"]) {
        if (!has(event, name)) continue;
        const value = own(event, name);
        if (!str(value)) continue;
        const lower = value.toLowerCase();
        if (isPendingId(lower, network) || isSettledId(lower, network)) claim(claims, lower, String(index));
      }
    }
    index += 1;
  }
  const out = new Set<number>();
  for (const job of claimedTwice(claims)) out.add(Number(job));
  return out;
}

/** True when the document lists a job whose rail is not x402, or a job that is not an object. */
function otherRail(value: unknown): boolean {
  const jobs = isRecord(value) ? own(value, "jobs") : undefined;
  return Array.isArray(jobs) && jobs.some((job) => !isRecord(job) || own(job, "rail") !== "x402");
}

/**
 * The report for job-reconciliation/2 text. The text is read by the strict reader, so a repeated
 * name anywhere refuses the whole document (problem schema). The x402 fold reads x402 jobs only:
 * a job with any other rail refuses the whole document (problem schema) before any job is read.
 * reconcileV2 then checks the envelope and every job, and each row comes from the x402 fold.
 * maxBytes is the caller's byte bound, the same one it read the file with.
 */
export function reconcileX402Text(text: string | Uint8Array, rawConfig: unknown, maxBytes: number): ReconcileResultV2 {
  const config = readX402Config(rawConfig);
  if (config === null) return { ok: false, problem: "config" };
  const read = readStrictJson(text, maxBytes);
  if (!read.ok) return { ok: false, problem: "schema" };
  if (otherRail(read.value)) return { ok: false, problem: "schema" };
  const options = config.assetBounds === undefined ? {} : { assetBounds: config.assetBounds };
  const base = reconcileV2(read.value, options);
  if (!base.ok) return base;
  const jobs = own(read.value as Record<string, unknown>, "jobs") as Record<string, unknown>[];
  const bound = boundJobs(jobs, config.network);
  const rows: JobRowV2[] = [];
  let index = 0;
  for (const row of base.report.jobs) {
    const job = jobs.at(index) as Record<string, unknown>;
    const events = own(job, "events") as unknown[];
    let verdict: Verdict;
    if (own(job, "origin") === "asserted") verdict = ASSERTED;
    else if (events.length === 0) verdict = MISSING;
    else if (bound.has(index)) verdict = UNREADABLE;
    else verdict = foldJob(events, config);
    rows.push({
      id: row.id, rail: row.rail, finished: verdict.finished, paidTo: verdict.paidTo, paidRaw: verdict.paidRaw,
      terminal: verdict.terminal, hold: verdict.hold, checkReason: verdict.checkReason, needsChecking: verdict.needsChecking,
      state: verdict.state,
    });
    index += 1;
  }
  return { ok: true, report: { ...base.report, jobs: rows } };
}
