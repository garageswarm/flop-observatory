// Saved job reconciliation, schema version 3: flop jobs only, with each settlement's split.
// One file in, one report out. No network. Versions 1 and 2 have readers of their own.
// A receipt here says what the miner received and what the validator fee, the audit fee and the burn
// took, and the four add up to the escrow. A file that says otherwise is held, never paid.
// The file is believed as far as it goes: a gross amount typed in as the miner's part looks the same.

import { cellsOf, type RowCells } from "./job-facts-v3.js";
import { JOB_ID, keysAre, sameKeys } from "./job-shape.js";
import { own } from "./own.js";

export const JOB_SCHEMA_V3 = "job-reconciliation/3";

const MAX_JOBS = 64;
const MAX_EVENTS = 64;

export interface JobRowV3 extends RowCells {
  readonly id: string;
}

export interface JobReportV3 {
  readonly v: typeof JOB_SCHEMA_V3;
  readonly offline: true;
  readonly retry: "not_inferred";
  readonly newPaidRequest: false;
  readonly jobs: readonly JobRowV3[];
}

export type ReconcileResultV3 =
  | { readonly ok: true; readonly report: JobReportV3 }
  | { readonly ok: false; readonly problem: "schema" };

function rowOf(job: unknown): JobRowV3 | null {
  if (!keysAre(job, ["id", "origin", "events"], ["finality"])) return null;
  const id = own(job, "id");
  const origin = own(job, "origin");
  const events = own(job, "events");
  if (typeof id !== "string" || !JOB_ID.test(id)) return null;
  if (origin !== "observed" && origin !== "asserted") return null;
  if (!Array.isArray(events) || events.length > MAX_EVENTS) return null;
  const { finished, paidTo, paidRaw, grossSettledRaw, feesRaw, terminal, hold, checkReason, needsChecking, state } = cellsOf(origin, events, own(job, "finality"));
  return { id, finished, paidTo, paidRaw, grossSettledRaw, feesRaw, terminal, hold, checkReason, needsChecking, state };
}

export function reconcileV3(raw: unknown): ReconcileResultV3 {
  const refused = { ok: false, problem: "schema" } as const;
  if (!sameKeys(raw, ["v", "jobs"]) || own(raw, "v") !== JOB_SCHEMA_V3) return refused;
  const listed = own(raw, "jobs");
  if (!Array.isArray(listed) || listed.length > MAX_JOBS) return refused;
  const jobs: JobRowV3[] = [];
  const seen = new Set<string>();
  for (const job of listed) {
    const row = rowOf(job);
    if (row === null || seen.has(row.id.toLowerCase())) return refused;
    seen.add(row.id.toLowerCase());
    jobs.push(row);
  }
  return { ok: true, report: { v: JOB_SCHEMA_V3, offline: true, retry: "not_inferred", newPaidRequest: false, jobs } };
}
