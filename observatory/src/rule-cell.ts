// The cells of a rules table: what a column of a row says, and whether an amount fits it.

import { LIMITS, uintOf } from "./job-v2.js";

export type Cell = string | null;

/** Whether an amount is what the table's cell says: no amount, UNKNOWN, any amount, 0, or 1 and more. */
export function amountFits(cell: Cell, raw: unknown): boolean {
  if (cell === null || cell === "UNKNOWN") return raw === cell;
  const amount = uintOf(raw, LIMITS.flopAmount);
  if (amount === null) return false;
  return cell === ">=0" || (amount === 0n) === (cell === "0");
}
