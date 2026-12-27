// Saved job reconciliation, schema version 2: one rail per job, exact unsigned integers.
// One file in, one report out. No network. The release 38 reader, job-reconcile.ts, and its
// accumulator, job-facts.ts, are called as they are and never changed.
// A flop job reads the release 38 verdict, unchanged, with its rail added.
// An x402 or tempo job reads asserted, missing or unreadable until its rail reader exists.
// No x402 or tempo row is finished, paid, refunded or carries an amount.
// Every integer is a canonical decimal string read into a bigint. No floating point number is used.

import { own } from "./own.js";
import { verdictOf, type RowHold, type Verdict } from "./job-facts.js";
import { JOB_ID, isRecord, sameKeys } from "./job-shape.js";

export const JOB_SCHEMA_V2 = "job-reconciliation/2";

const DECIMAL = /^(?:0|[1-9][0-9]*)$/;
const MAX_JOBS = 64;
const MAX_EVENTS = 64;

/** Each limit is exclusive: a value must be below it. */
export const LIMITS = {
  flopAmount: 1n << 128n,
  flopHeight: 1n << 32n,
  uint256: 1n << 256n,
  tempoV1: 1n << 128n,
  tempoV2: 1n << 96n,
} as const;

export type Rail = "flop" | "x402" | "tempo";
export type JobProblemV2 = "schema" | "config";

export interface JobRowV2 {
  readonly id: string;
  readonly rail: Rail;
  readonly finished: boolean | "UNKNOWN";
  readonly paidTo: "miner" | "buyer" | "UNKNOWN" | null;
  readonly paidRaw: string | null;
  readonly terminal: "ComputeChannel.Settled" | "ComputeChannel.TimedOutRefunded" | "UNKNOWN" | null;
  readonly hold: RowHold | null;
  readonly checkReason: string | null;
  readonly needsChecking: boolean;
  readonly state: "Open" | "Closed" | null;
}

export interface JobReportV2 {
  readonly v: typeof JOB_SCHEMA_V2;
  readonly offline: true;
  readonly retry: "not_inferred";
  readonly newPaidRequest: false;
  readonly jobs: readonly JobRowV2[];
}

export type ReconcileResultV2 =
  | { readonly ok: true; readonly report: JobReportV2 }
  | { readonly ok: false; readonly problem: JobProblemV2 };

export interface ReconcileOptionsV2 {
  /** One exclusive bound per x402 network and asset, keyed "eip155:<chain id>:0x<40 lower case hex>". */
  readonly assetBounds?: unknown;
}

/**
 * The value as a bigint when it is a canonical decimal string below limit, else null (UNKNOWN).
 * The length is checked before any conversion, so a very long string is refused without BigInt.
 */
export function uintOf(value: unknown, limit: bigint): bigint | null {
  if (limit < 1n) throw new RangeError("uintOf: limit must be at least 1");
  if (typeof value !== "string") return null;
  if (value.length > (limit - 1n).toString().length) return null;
  if (!DECIMAL.test(value)) return null;
  const n = BigInt(value);
  if (n >= limit) return null;
  return n;
}

/** An asset bound: a canonical decimal from 1 up to and including 2 to the 256, else null. */
export function assetBoundOf(value: unknown): bigint | null {
  const bound = uintOf(value, LIMITS.uint256 + 1n);
  if (bound === null || bound < 1n) return null;
  return bound;
}

/** The lower of the rail limit and the asset bound. Both are exclusive. */
export function effectiveLimit(railLimit: bigint, bound: bigint | null): bigint {
  if (bound === null) return railLimit;
  return bound < railLimit ? bound : railLimit;
}

const ASSET_KEY = /^eip155:([1-9][0-9]*):0x[0-9a-f]{40}$/;

/** The asset bound map, or null when any entry is malformed. No entry ever falls back to uint256. */
export function readAssetBounds(raw: unknown): ReadonlyMap<string, bigint> | null {
  const bounds = new Map<string, bigint>();
  if (raw === undefined) return bounds;
  if (!isRecord(raw)) return null;
  for (const [key, value] of Object.entries(raw)) {
    const match = ASSET_KEY.exec(key);
    if (match === null) return null;
    if (uintOf(match[1], LIMITS.uint256) === null) return null;
    const bound = assetBoundOf(value);
    if (bound === null) return null;
    bounds.set(key, bound);
  }
  return bounds;
}

function readOptions(options: unknown): boolean {
  if (options === undefined) return true;
  if (!isRecord(options)) return false;
  for (const key of Object.keys(options)) {
    if (key !== "assetBounds") return false;
  }
  return readAssetBounds(own(options, "assetBounds")) !== null;
}

function rowOf(id: string, rail: Rail, verdict: Verdict): JobRowV2 {
  return {
    id,
    rail,
    finished: verdict[0],
    paidTo: verdict[1],
    paidRaw: verdict[2],
    terminal: verdict[3],
    hold: verdict[4],
    checkReason: verdict[5],
    needsChecking: verdict[6],
    state: verdict[7],
  };
}

const ASSERTED: Verdict = [false, null, null, null, null, "asserted", true, null];
const MISSING: Verdict = [false, null, null, null, null, "missing", true, null];
// The marker problem for these events is x402-unmapped or tempo-unmapped: no rail reader is built.
const UNMAPPED: Verdict = [false, null, null, null, "unreadable", "unreadable", true, null];

interface Job {
  readonly id: string;
  readonly rail: Rail;
  readonly origin: "observed" | "asserted";
  readonly events: readonly unknown[];
  readonly finality: unknown;
}

function readJob(raw: unknown): Job | null {
  if (!isRecord(raw)) return null;
  for (const key of Object.keys(raw)) {
    if (key !== "id" && key !== "rail" && key !== "origin" && key !== "events" && key !== "finality") return null;
  }
  const id = own(raw, "id");
  const rail = own(raw, "rail");
  const origin = own(raw, "origin");
  const events = own(raw, "events");
  if (typeof id !== "string" || !JOB_ID.test(id)) return null;
  if (rail !== "flop" && rail !== "x402" && rail !== "tempo") return null;
  if (origin !== "observed" && origin !== "asserted") return null;
  if (!Array.isArray(events) || events.length > MAX_EVENTS) return null;
  const hasFinality = Object.prototype.hasOwnProperty.call(raw, "finality");
  if (hasFinality && rail !== "flop") return null;
  return { id, rail, origin, events, finality: hasFinality ? own(raw, "finality") : undefined };
}

function verdictFor(job: Job): Verdict {
  if (job.rail === "flop") return verdictOf(job.origin, job.events, job.finality);
  if (job.origin === "asserted") return ASSERTED;
  if (job.events.length === 0) return MISSING;
  return UNMAPPED;
}

export function reconcileV2(raw: unknown, options?: ReconcileOptionsV2): ReconcileResultV2 {
  if (!readOptions(options)) return { ok: false, problem: "config" };
  if (!sameKeys(raw, ["v", "jobs"])) return { ok: false, problem: "schema" };
  if (own(raw, "v") !== JOB_SCHEMA_V2) return { ok: false, problem: "schema" };
  const listed = own(raw, "jobs");
  if (!Array.isArray(listed) || listed.length > MAX_JOBS) return { ok: false, problem: "schema" };
  const jobs: Job[] = [];
  const seen = new Set<string>();
  let rail: Rail | null = null;
  for (const item of listed) {
    const job = readJob(item);
    if (job === null) return { ok: false, problem: "schema" };
    const folded = job.id.toLowerCase();
    if (seen.has(folded)) return { ok: false, problem: "schema" };
    seen.add(folded);
    if (rail !== null && job.rail !== rail) return { ok: false, problem: "schema" };
    rail = job.rail;
    jobs.push(job);
  }
  const rows: JobRowV2[] = [];
  for (const job of jobs) rows.push(rowOf(job.id, job.rail, verdictFor(job)));
  return {
    ok: true,
    report: { v: JOB_SCHEMA_V2, offline: true, retry: "not_inferred", newPaidRequest: false, jobs: rows },
  };
}
