// Saved job reconciliation. One file in, one report out. No network.
// Observations are folded once. The verdict table is read at the end.
// A payee, a paid amount, a finished result, or a settled terminal is
// reported only when finality is fixture_trusted.
// Missing finality and RPC_REPORTED return UNKNOWN.

import { own } from "./own.js";
import { verdictOf, type RowHold, type Verdict } from "./job-facts.js";

export const JOB_SCHEMA = "job-reconciliation/1";

const JOB_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;
const MAX_JOBS = 64;
const MAX_EVENTS = 64;

export type JobProblem = "schema" | "bad-integer" | "missing";
export type Payee = "miner" | "buyer";
export type PublicTerminal = "ComputeChannel.Settled" | "ComputeChannel.TimedOutRefunded";

export interface JobRow {
  readonly id: string;
  readonly finished: boolean | "UNKNOWN";
  readonly paidTo: Payee | "UNKNOWN" | null;
  readonly paidRaw: string | null;
  readonly needsChecking: boolean;
  readonly checkReason: string | null;
  readonly hold: RowHold | null;
  readonly terminal: PublicTerminal | "UNKNOWN" | null;
  readonly state: "Open" | "Closed" | null;
}

export interface JobReport {
  readonly v: typeof JOB_SCHEMA;
  readonly offline: true;
  readonly retry: "not_inferred";
  readonly newPaidRequest: false;
  readonly jobs: readonly JobRow[];
}

export type ReconcileResult =
  | { readonly ok: true; readonly report: JobReport }
  | { readonly ok: false; readonly problem: JobProblem };

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function sameKeys(value: unknown, names: readonly string[]): value is Record<string, unknown> {
  if (!isRecord(value)) return false;
  const keys = Object.keys(value);
  if (keys.length !== names.length) return false;
  for (const name of names) {
    if (!Object.prototype.hasOwnProperty.call(value, name)) return false;
  }
  return true;
}

function rowFromVerdict(id: string, verdict: Verdict): JobRow {
  return {
    id,
    finished: verdict[0],
    paidTo: verdict[1],
    paidRaw: verdict[2],
    needsChecking: verdict[6],
    checkReason: verdict[5],
    hold: verdict[4],
    terminal: verdict[3],
    state: verdict[7],
  };
}

function jobShape(raw: unknown): Record<string, unknown> | null {
  if (!isRecord(raw)) return null;
  const keys = Object.keys(raw);
  for (const key of keys) {
    if (key !== "id" && key !== "origin" && key !== "events" && key !== "finality") return null;
  }
  if (!Object.prototype.hasOwnProperty.call(raw, "id")) return null;
  if (!Object.prototype.hasOwnProperty.call(raw, "origin")) return null;
  if (!Object.prototype.hasOwnProperty.call(raw, "events")) return null;
  return raw;
}

function oneJob(raw: unknown): JobRow | JobProblem {
  const job = jobShape(raw);
  if (!job) return "schema";
  const id = own(job, "id");
  const origin = own(job, "origin");
  const events = own(job, "events");
  if (typeof id !== "string" || !JOB_ID.test(id)) return "schema";
  if (origin !== "observed" && origin !== "asserted") return "schema";
  if (!Array.isArray(events) || events.length > MAX_EVENTS) return "schema";
  const finality = Object.prototype.hasOwnProperty.call(job, "finality") ? own(job, "finality") : undefined;
  return rowFromVerdict(id, verdictOf(origin, events, finality));
}

export function reconcileDocument(raw: unknown): ReconcileResult {
  if (!sameKeys(raw, ["v", "jobs"])) return { ok: false, problem: "schema" };
  if (own(raw, "v") !== JOB_SCHEMA) return { ok: false, problem: "schema" };
  const jobs = own(raw, "jobs");
  if (!Array.isArray(jobs) || jobs.length > MAX_JOBS) return { ok: false, problem: "schema" };
  const rows: JobRow[] = [];
  const seen = new Set<string>();
  for (const job of jobs) {
    const row = oneJob(job);
    if (typeof row === "string") return { ok: false, problem: row };
    const folded = row.id.toLowerCase();
    if (seen.has(folded)) return { ok: false, problem: "schema" };
    seen.add(folded);
    rows.push(row);
  }
  return {
    ok: true,
    report: {
      v: JOB_SCHEMA,
      offline: true,
      retry: "not_inferred",
      newPaidRequest: false,
      jobs: rows,
    },
  };
}
