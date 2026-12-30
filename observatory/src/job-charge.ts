// Finish before charge for a schema version 2 or 3 report. A pure decision table, read once over the
// whole result of reconcileV2 or reconcileV3. It signs, sends and settles nothing, and grants no paid
// request. In version 2 only a final flop settle with an amount of at least 1 is charged, and it is
// charged exactly its paidRaw. In version 3 a settle is charged everything it took from the escrow,
// its grossSettledRaw, also when the miner received nothing of it.
// Every other row, UNKNOWN included, is charged "0". Every x402 and tempo row is charged "0".
// The 0 is a decision not to charge, never a fact about the payment: only id is copied from a row.
// A report that its reader cannot produce refuses the whole document, so no row of it is charged.

import { own } from "./own.js";
import { ROW_KEYS_V3, answerV3 } from "./job-rows-v3.js";
import { JOB_ID, isRecord, sameKeys } from "./job-shape.js";
import { JOB_SCHEMA_V2, LIMITS, uintOf } from "./job-v2.js";
import { JOB_SCHEMA_V3 } from "./job-v3.js";

export const CHARGE_SCHEMA = "job-charge/1";

const MAX_JOBS = 64;
const ROW_KEYS = ["id", "rail", "finished", "paidTo", "paidRaw", "terminal", "hold", "checkReason", "needsChecking", "state"];
const ENVELOPE_KEYS = ["v", "offline", "retry", "newPaidRequest", "jobs"];
const HOLDS = ["reconcile", "closed-no-receipt", "unreadable", "expired-open"];
const SETTLED = "ComputeChannel.Settled";
const REFUNDED = "ComputeChannel.TimedOutRefunded";

/** Only a version 3 report has zero-miner-paid. */
export type ChargeBasis = "settled-final" | "zero-miner-paid" | "settled-zero" | "refunded" | "not-finished" | "unknown";
export type ChargeProblem = "input" | "envelope" | "row-shape" | "job-id" | "rail" | "row-value" | "schema" | "config";

export interface ChargeV2 {
  readonly id: string;
  readonly charged: string;
  readonly basis: ChargeBasis;
}

export interface ChargeDocumentV2 {
  readonly v: typeof CHARGE_SCHEMA;
  readonly retry: "not_inferred";
  readonly newPaidRequest: false;
  readonly problem: ChargeProblem | null;
  readonly charges: readonly ChargeV2[];
  readonly total: string;
}

function refused(problem: ChargeProblem): ChargeDocumentV2 {
  return { v: CHARGE_SCHEMA, retry: "not_inferred", newPaidRequest: false, problem, charges: [], total: "0" };
}

function isHold(value: unknown): value is string {
  return typeof value === "string" && HOLDS.includes(value);
}

// The version 2 rows every rail can emit, field by field, with their charge. Any other row gives null.
function decide(row: Record<string, unknown>): { charged: string; basis: ChargeBasis } | null {
  const rail = own(row, "rail");
  const finished = own(row, "finished");
  const paidTo = own(row, "paidTo");
  const paidRaw = own(row, "paidRaw");
  const terminal = own(row, "terminal");
  const hold = own(row, "hold");
  const checkReason = own(row, "checkReason");
  const needsChecking = own(row, "needsChecking");
  const state = own(row, "state");
  if (finished === "UNKNOWN") {
    const unknown =
      paidTo === "UNKNOWN" && paidRaw === "UNKNOWN" && terminal === "UNKNOWN" && hold === null &&
      checkReason === "finality" && needsChecking === true && state === null;
    return unknown ? { charged: "0", basis: "unknown" } : null;
  }
  if (finished === false) {
    if (paidTo !== null || paidRaw !== null || terminal !== null || needsChecking !== true) return null;
    if (isHold(hold)) {
      if (checkReason !== hold) return null;
      if (rail === "flop") return state === "Open" || state === "Closed" || state === null ? { charged: "0", basis: "not-finished" } : null;
      if (hold !== "reconcile" && hold !== "unreadable") return null;
      return state === null ? { charged: "0", basis: "not-finished" } : null;
    }
    if (hold !== null) return null;
    if (checkReason === "asserted" || checkReason === "missing") {
      return state === null ? { charged: "0", basis: "not-finished" } : null;
    }
    if (rail === "flop" && checkReason === "open-view") {
      return state === "Open" || state === "Closed" ? { charged: "0", basis: "not-finished" } : null;
    }
    if (rail === "x402" && checkReason === "settlement_pending") return state === null ? { charged: "0", basis: "not-finished" } : null;
    if (rail === "tempo" && checkReason === "proof-no-payment") return state === null ? { charged: "0", basis: "not-finished" } : null;
    return null;
  }
  if (finished !== true || rail !== "flop") return null;
  if (hold !== null || checkReason !== null || needsChecking !== false || state !== "Closed") return null;
  const amount = uintOf(paidRaw, LIMITS.flopAmount);
  if (amount === null) return null;
  if (paidTo === "miner" && terminal === SETTLED) {
    return amount >= 1n ? { charged: String(paidRaw), basis: "settled-final" } : { charged: "0", basis: "settled-zero" };
  }
  if (paidTo === "buyer" && terminal === REFUNDED) return { charged: "0", basis: "refunded" };
  return null;
}

/** The one rail that every version 2 row names. A version 3 row names none. */
function railsFit(rows: readonly Record<string, unknown>[]): boolean {
  let rail: unknown = null;
  for (const row of rows) {
    const each = own(row, "rail");
    if (each !== "flop" && each !== "x402" && each !== "tempo") return false;
    if (rail !== null && each !== rail) return false;
    rail = each;
  }
  return true;
}

/** One charge decision per job, read once from the whole result. A caller with no decision for a job reads 0. */
export function chargeJobs(result: unknown): ChargeDocumentV2 {
  if (!isRecord(result)) return refused("input");
  const ok = own(result, "ok");
  if (ok === false) {
    if (!sameKeys(result, ["ok", "problem"])) return refused("input");
    const problem = own(result, "problem");
    return refused(problem === "schema" || problem === "config" ? problem : "input");
  }
  if (ok !== true || !sameKeys(result, ["ok", "report"])) return refused("input");
  const report = own(result, "report");
  if (!sameKeys(report, ENVELOPE_KEYS)) return refused("envelope");
  const jobs = own(report, "jobs");
  const isV3 = own(report, "v") === JOB_SCHEMA_V3;
  if (
    (!isV3 && own(report, "v") !== JOB_SCHEMA_V2) || own(report, "offline") !== true || own(report, "retry") !== "not_inferred" ||
    own(report, "newPaidRequest") !== false || !Array.isArray(jobs) || jobs.length > MAX_JOBS
  ) {
    return refused("envelope");
  }
  const rows: Record<string, unknown>[] = [];
  for (const row of jobs) {
    if (!sameKeys(row, isV3 ? ROW_KEYS_V3 : ROW_KEYS)) return refused("row-shape");
    rows.push(row);
  }
  const seen = new Set<string>();
  for (const row of rows) {
    const id = own(row, "id");
    if (typeof id !== "string" || !JOB_ID.test(id)) return refused("job-id");
    const folded = id.toLowerCase();
    if (seen.has(folded)) return refused("job-id");
    seen.add(folded);
  }
  if (!isV3 && !railsFit(rows)) return refused("rail");
  const charges: ChargeV2[] = [];
  let total = 0n;
  for (const row of rows) {
    const decision = isV3 ? answerV3(row) : decide(row);
    if (decision === null) return refused("row-value");
    charges.push({ id: String(own(row, "id")), charged: decision.charged, basis: decision.basis });
    total += BigInt(decision.charged);
  }
  return { v: CHARGE_SCHEMA, retry: "not_inferred", newPaidRequest: false, problem: null, charges, total: total.toString() };
}
