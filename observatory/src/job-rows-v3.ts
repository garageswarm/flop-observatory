// The rows that a version 3 job report can hold, each with its charge and its verdict, in one table.
// The charge table and the verdict envelopes both read it, for a fresh report and for a stored line,
// so a row that is wrong in any cell has no charge and no verdict.

import type { ChargeBasis } from "./job-charge.js";
import { REFUNDED, SETTLED, grossOf } from "./job-facts-v3.js";
import { sameKeys } from "./job-shape.js";
import { LIMITS, uintOf } from "./job-v2.js";
import { own } from "./own.js";
import { amountFits, type Cell } from "./rule-cell.js";

const TWICE = "COULD_PAY_TWICE";
const UNKNOWN = "UNKNOWN";
const OPEN = ["Open"];
const CLOSED = ["Closed"];
const SEEN = ["Closed", "Open"];
const ANY = ["Closed", "Open", null];
const NONE = [null];

/** The keys of a row in a version 3 report. */
export const ROW_KEYS_V3 = [
  "id", "finished", "paidTo", "paidRaw", "grossSettledRaw", "feesRaw", "terminal", "hold", "checkReason", "needsChecking", "state",
] as const;

/** One row: the cells of the job it fits, then its charge and its verdict. "split" is the fees that, with paidRaw, add up to the gross. */
function rule(
  row: string, finished: boolean | "UNKNOWN", paidTo: Cell, paidRaw: Cell, grossSettledRaw: Cell, feesRaw: "split" | "UNKNOWN" | null, terminal: Cell,
  hold: Cell, checkReason: Cell, needsChecking: boolean, states: readonly Cell[],
  charged: "grossSettledRaw" | "0", chargeBasis: ChargeBasis, verdict: string, verdictBasis: string,
) {
  return { row, finished, paidTo, paidRaw, grossSettledRaw, feesRaw, terminal, hold, checkReason, needsChecking, states, charged, chargeBasis, verdict, verdictBasis };
}

export const TABLE_V3 = [
  rule("T0", false, null, null, null, null, null, null, "asserted", true, NONE, "0", "not-finished", UNKNOWN, "asserted"),
  rule("T1", false, null, null, null, null, null, null, "missing", true, NONE, "0", "not-finished", UNKNOWN, "missing"),
  rule("T2", false, null, null, null, null, null, "reconcile", "reconcile", true, SEEN, "0", "not-finished", TWICE, "hold"),
  rule("T3", false, null, null, null, null, null, "closed-no-receipt", "closed-no-receipt", true, CLOSED, "0", "not-finished", TWICE, "hold"),
  rule("T3", false, null, null, null, null, null, "unreadable", "unreadable", true, ANY, "0", "not-finished", TWICE, "hold"),
  rule("T3", false, null, null, null, null, null, "expired-open", "expired-open", true, SEEN, "0", "not-finished", TWICE, "hold"),
  rule("T4", false, null, null, null, null, null, null, "open-view", true, OPEN, "0", "not-finished", TWICE, "open"),
  rule("T5", UNKNOWN, UNKNOWN, UNKNOWN, UNKNOWN, UNKNOWN, UNKNOWN, null, "finality", true, NONE, "0", "unknown", TWICE, "untrusted_finality"),
  rule("T6a", true, "miner", ">=1", ">=1", "split", SETTLED, null, null, false, CLOSED, "grossSettledRaw", "settled-final", TWICE, "settled_trusted"),
  rule("T6b", false, null, "0", ">=1", "split", SETTLED, "zero-miner-paid", "zero-miner-paid", true, CLOSED, "grossSettledRaw", "zero-miner-paid", TWICE, "hold"),
  rule("T6c", true, "miner", "0", "0", "split", SETTLED, null, null, false, CLOSED, "0", "settled-zero", UNKNOWN, "settled_zero_trusted"),
  rule("T7", true, "buyer", ">=0", null, null, REFUNDED, null, null, false, CLOSED, "0", "refunded", UNKNOWN, "refunded_trusted"),
] as const;

/** Whether the miner's part and the three deductions are exact amounts that add up to the gross. */
function splitFits(paidRaw: unknown, grossSettledRaw: unknown, feesRaw: unknown): boolean {
  if (!sameKeys(feesRaw, ["validator", "audit", "burned"])) return false;
  const amount = (value: unknown): bigint | null => uintOf(value, LIMITS.flopAmount);
  const minerPaid = amount(paidRaw);
  const validatorFee = amount(own(feesRaw, "validator"));
  const auditFee = amount(own(feesRaw, "audit"));
  const burned = amount(own(feesRaw, "burned"));
  if (minerPaid === null || validatorFee === null || auditFee === null || burned === null) return false;
  return grossOf({ minerPaid, validatorFee, auditFee, burned }) === amount(grossSettledRaw);
}

export interface AnswerV3 {
  readonly charged: string;
  readonly basis: ChargeBasis;
  readonly verdict: string;
  readonly verdictBasis: string;
}

/** The charge and the verdict of a row, or null for a row that no version 3 report holds. Its id is not read. */
export function answerV3(row: Readonly<Record<string, unknown>>): AnswerV3 | null {
  const cell = (key: (typeof ROW_KEYS_V3)[number]): unknown => own(row, key);
  const paidRaw = cell("paidRaw");
  const gross = cell("grossSettledRaw");
  const fees = cell("feesRaw");
  const found = TABLE_V3.find((each) =>
    each.finished === cell("finished") && each.paidTo === cell("paidTo") && each.terminal === cell("terminal") && each.hold === cell("hold") &&
    each.checkReason === cell("checkReason") && each.needsChecking === cell("needsChecking") && each.states.some((state) => state === cell("state")) &&
    amountFits(each.paidRaw, paidRaw) && amountFits(each.grossSettledRaw, gross) &&
    (each.feesRaw === "split" ? splitFits(paidRaw, gross, fees) : fees === each.feesRaw));
  if (found === undefined) return null;
  const { charged, chargeBasis, verdict, verdictBasis } = found;
  return { charged: charged === "0" ? charged : String(gross), basis: chargeBasis, verdict, verdictBasis };
}
