// Inventories, stored verdict envelopes and the whole line expected from them, for the retry decision.
// Every id and hash here is made up. Nothing here calls the code under test: the envelopes come from the
// saved files of verdict-inputs.ts, and the answer is worked out a second time, by counting.
import { createHash } from "node:crypto";
import { type Json, VERDICT_CASES, canonicalText, envelopeOf, textOf } from "./verdict-inputs.js";

export type { Json };
export { canonicalText };

export const RAILS = ["flop", "x402", "tempo"] as const;
export const STATES = ["CLEAR", "PAID", "LIVE", "UNKNOWN"] as const;
export const FLAGS = [[true, false], [true, true], [false, false], [false, true]] as const;

export const sha256 = (data: string | Uint8Array): string => createHash("sha256").update(data).digest("hex");

export interface Record8 {
  readonly attemptId: string;
  readonly rail: string;
  readonly envelopeDigest: string | null;
  readonly jobId: string | null;
  readonly state: string;
  readonly verdict: string | null;
  readonly verdictBasis: string | null;
  readonly checkReason: string | null;
}

// ---------------------------------------------------------------------------------------------
// Stored envelopes, by the number of their row in the verdict table

/** The state of an attempt whose envelope has this row. The rows not named are UNKNOWN. */
const STATE_OF_ROW: ReadonlyMap<number, string> = new Map([[1, "PAID"], [2, "CLEAR"], [3, "CLEAR"], [4, "LIVE"], [12, "LIVE"]]);
export const ROWS: readonly number[] = Array.from({ length: 23 }, (_, at) => at + 1);

export interface Stored {
  readonly row: number;
  /** The one line, with no line feed. */
  readonly line: string;
  readonly digest: string;
  readonly rail: string;
  readonly jobId: string;
  readonly state: string;
  readonly envelope: Json;
}

/** A stored envelope of this row for this job. Another file gives another digest for the same job. */
export function stored(row: number, jobId = "job-1", file = "saved"): Stored {
  const found = VERDICT_CASES.find((one) => one.row === row);
  if (found === undefined) throw new Error(`no saved file gives row ${row}`);
  const envelope = envelopeOf(found, textOf(found.input), found.config === null ? null : textOf(found.config));
  const changed = { ...envelope, source: { ...(envelope.source as Json), inputSha256: sha256(file) }, job: { ...(envelope.job as Json), id: jobId } };
  const line = canonicalText(changed);
  return { row, line, digest: sha256(line), rail: String(envelope.rail), jobId, state: STATE_OF_ROW.get(row) ?? "UNKNOWN", envelope: changed };
}

// ---------------------------------------------------------------------------------------------
// The inventory, and the line expected

export interface Listed {
  readonly attemptId: string;
  readonly rail: string;
  readonly envelopeDigest: string | null;
}

export const listed = (attemptId: string, { rail, digest }: Stored): Listed => ({ attemptId, rail, envelopeDigest: digest });
export const unread = (attemptId: string, rail = "flop"): Listed => ({ attemptId, rail, envelopeDigest: null });

export interface Purchase {
  readonly invocationId: string;
  readonly sealed: boolean;
  readonly reserved: boolean;
  readonly attempts: readonly Listed[];
}

export function purchase(attempts: readonly Listed[], over: Partial<Purchase> = {}): Purchase {
  return { invocationId: "order-7", sealed: true, reserved: false, attempts, ...over };
}
export const inventoryText = (of: Purchase): string => JSON.stringify({ v: "gs-retry-inventory/1", ...of });

export const DISCLOSURE =
  "Offline read-only retry check only. GarageSwarm does not enforce ERC-8409 single-use consumption or duplicate-payment prevention. sealed, reserved, and the bindings of envelopes to invocationId are the host's own statements. CLEAR rests on fixture_trusted, which is the input file's own claim. No x402 or Tempo envelope reaches CLEAR without an independent verifier. Neither ELIGIBLE_FOR_OWNER_REVIEW nor HOLD grants spending authority; autoRetry is always false.";

const lower = (id: string): string => id.replace(/[A-Z]/g, (c) => "abcdefghijklmnopqrstuvwxyz".charAt(c.charCodeAt(0) - 65));

/** Whether two attempts on one rail have one job id, letter case aside. */
export function sharesJob(attempts: readonly Record8[]): boolean {
  for (const [at, a] of attempts.entries()) {
    for (const b of attempts.slice(0, at)) {
      if (a.jobId !== null && b.jobId !== null && a.rail === b.rail && lower(a.jobId) === lower(b.jobId)) return true;
    }
  }
  return false;
}

/** The answer over these records: how many are in each state decides it. */
export function answerOf(sealed: boolean, reserved: boolean, attempts: readonly Record8[]): Json {
  const count = (state: string): number => attempts.filter((one) => one.state === state).length;
  const blocking = attempts.filter((one) => one.state !== "CLEAR");
  const couldPayTwice = !(sealed && count("CLEAR") === attempts.length);
  const shared = sharesJob(attempts);
  const inventoryBlocks: string[] = [];
  if (reserved && couldPayTwice) inventoryBlocks.push("reserved_while_could_pay_twice");
  if (!sealed) inventoryBlocks.push("inventory_unsealed");
  if (attempts.length === 0) inventoryBlocks.push("empty_inventory");
  if (shared) inventoryBlocks.push("attempts_share_job");
  if (reserved) inventoryBlocks.push("already_reserved");

  let [outcome, reason] = ["UNVERIFIABLE", "prior_attempt_unknown"];
  if (inventoryBlocks.length === 0 && blocking.length === 0) [outcome, reason] = ["VERIFIED", "eligible_for_owner_review"];
  else if (reserved && couldPayTwice) [outcome, reason] = ["REFUTED", "reserved_while_could_pay_twice"];
  else if (count("PAID") > 0) [outcome, reason] = ["REFUTED", "prior_attempt_paid"];
  else if (count("LIVE") > 0) [outcome, reason] = ["REFUTED", "prior_attempt_live"];
  else if (reserved) [outcome, reason] = ["REFUTED", "already_reserved"];
  else if (!sealed) reason = "inventory_unsealed";
  else if (attempts.length === 0) reason = "empty_inventory";
  else if (shared) reason = "attempts_share_job";
  return {
    decision: outcome === "VERIFIED" ? "ELIGIBLE_FOR_OWNER_REVIEW" : "HOLD",
    couldPayTwice, autoRetry: false, inventoryBlocks, blockingAttempts: blocking, outcome, reasonCode: `track2b.${reason}`,
  };
}

/** The record of a listed attempt, from the envelope it names. */
export function recordOf(one: Listed, envelopes: readonly Stored[]): Record8 {
  if (one.envelopeDigest === null) return { ...one, jobId: null, state: "UNKNOWN", verdict: null, verdictBasis: null, checkReason: "no_envelope" };
  const found = envelopes.find(({ digest }) => digest === one.envelopeDigest);
  if (found === undefined) throw new Error(`no envelope for ${one.attemptId}`);
  const { verdict, verdictBasis, job } = found.envelope as { verdict: string; verdictBasis: string; job: { checkReason: string | null } };
  return { ...one, jobId: found.jobId, state: found.state, verdict, verdictBasis, checkReason: job.checkReason };
}

/** The line, with no line feed, for this inventory text and these envelopes. */
export function expectedLine(of: Purchase, envelopes: readonly Stored[], text: string = inventoryText(of)): string {
  const attempts = of.attempts.map((one) => recordOf(one, envelopes));
  return canonicalText({
    v: "gs-retry/0-draft", offline: true, rules: "track2b-rules/1", inventorySha256: sha256(text), invocationId: of.invocationId, sealed: of.sealed, reserved: of.reserved,
    attemptCount: String(attempts.length), attempts, ...answerOf(of.sealed, of.reserved, attempts), disclosure: DISCLOSURE,
  });
}

// ---------------------------------------------------------------------------------------------
// Other spellings of a word

const ASCII = Array.from({ length: 128 }, (_, n) => String.fromCharCode(n));
/** Spaces, controls, a mark, format characters that show nothing, a Latin-1 letter, the two characters that fold to s and k, and one of two units. */
const FOREIGN = ["\u017f", "\u212a", "\u0080", "\u0085", "\u00a0", "\u00ad", "\u00e9", "\u0301", "\u034f", "\u061c", "\u180e", "\u200b", "\u200d", "\u202e", "\u2028", "\u2060", "\u3000", "\ufe0f", "\ufeff", "\ud83d\ude00"];
/** Letters that fold to an ASCII one or look like one. */
const ALIKE: Readonly<Record<string, string>> = {
  a: "\u0430\u00aa", c: "\u0441", d: "\u0501", e: "\u0435\u212e", h: "\u04bb", i: "\u0456\u0131\u2170", I: "\u0130\u0406", j: "\u0458", k: "\u212a", l: "\u217c", o: "\u043e\u00ba",
  p: "\u0440", s: "\u0455\u017f", t: "\u03c4", v: "\u03bd\u2174", x: "\u0445\u2179", "-": "\u2010\u2011\u2212", ".": "\u2024", "/": "\u2215", "0": "\u0660\u2070", "1": "\u0661\u00b9", "4": "\u0664\u2074",
};

/** Every string one ASCII edit away from the word, and the word with a character above ASCII put in or in place of one. */
export function otherSpellings(word: string): string[] {
  const units = Array.from(word);
  const made = new Set<string>();
  const cut = (from: number, to: number, put: string): void => void made.add(word.slice(0, from) + put + word.slice(to));
  for (let at = 0; at <= units.length; at += 1) {
    for (const c of [...ASCII, ...FOREIGN]) cut(at, at, c);
    const unit = units[at];
    if (unit === undefined) continue;
    const wide = unit > " " && unit <= "~" ? [String.fromCharCode(unit.charCodeAt(0) + 0xfee0)] : [];
    for (const c of ["", ...ASCII, ...wide, ...(ALIKE[unit] ?? "")]) cut(at, at + 1, c);
    const next = units[at + 1];
    if (next !== undefined) cut(at, at + 2, next + unit);
  }
  for (const whole of [word.toUpperCase(), `0x${word}`, `${word}/1`, `${word}\r\n`, word + word, `"${word}"`]) made.add(whole);
  made.delete(word);
  return [...made];
}
