// May a purchase be tried again? One answer over every prior payment attempt that the host lists for it.
// The host's inventory and the stored verdict envelopes of its attempts in, and one gs-retry/0-draft
// line out. The purchase holds unless every attempt, never just any, reads CLEAR, the list is sealed and
// nothing is reserved. All of that is what the files say, and nothing here checks it against a chain.
// It reads no file, clock or environment and writes nothing: scripts/retry-decision.mjs does.
// ELIGIBLE_FOR_OWNER_REVIEW is a question for the owner. It is no permission to pay.

import { createHash } from "node:crypto";
import { sameKeys } from "./job-shape.js";
import { EXIT } from "./run-command.js";
import { canonicalJson } from "./store.js";
import { readStrictJson } from "./strict-json.js";
import type { LoadedText, VerdictEnvelope } from "./verdict-envelopes.js";

// ---------------------------------------------------------------------------------------------
// The rules in force

/** What a verdict says of an attempt, what a line says and in which order it is decided. */
export const TRACK2B_RULES = {
  classifyTable: [
    { verdict: "UNKNOWN", verdictBasis: "refunded_trusted", state: "CLEAR" },
    { verdict: "UNKNOWN", verdictBasis: "settled_zero_trusted", state: "CLEAR" },
    { verdict: "COULD_PAY_TWICE", verdictBasis: "settled_trusted", state: "PAID" },
    { verdict: "COULD_PAY_TWICE", verdictBasis: "open", state: "LIVE" },
    { verdict: "COULD_PAY_TWICE", verdictBasis: "pending_authorization", state: "LIVE" },
    { verdict: "COULD_PAY_TWICE", verdictBasis: "hold", state: "UNKNOWN" },
    { verdict: "COULD_PAY_TWICE", verdictBasis: "untrusted_finality", state: "UNKNOWN" },
    { verdict: "COULD_PAY_TWICE", verdictBasis: "unverified_claim", state: "UNKNOWN" },
    { verdict: "UNKNOWN", verdictBasis: "asserted", state: "UNKNOWN" },
    { verdict: "UNKNOWN", verdictBasis: "missing", state: "UNKNOWN" },
    { verdict: "UNKNOWN", verdictBasis: "proof_no_payment", state: "UNKNOWN" },
  ],
  disclosure:
    "Offline read-only retry check only. " +
    "GarageSwarm does not enforce ERC-8409 single-use consumption or duplicate-payment prevention. " +
    "sealed, reserved, and the bindings of envelopes to invocationId are the host's own statements. " +
    "CLEAR rests on fixture_trusted, which is the input file's own claim. " +
    "No x402 or Tempo envelope reaches CLEAR without an independent verifier. " +
    "Neither ELIGIBLE_FOR_OWNER_REVIEW nor HOLD grants spending authority; autoRetry is always false.",
  inventoryBlocks: ["reserved_while_could_pay_twice", "inventory_unsealed", "empty_inventory", "attempts_share_job", "already_reserved"],
  outcomeOrder: [
    "track2b.eligible_for_owner_review",
    "track2b.reserved_while_could_pay_twice",
    "track2b.prior_attempt_paid",
    "track2b.prior_attempt_live",
    "track2b.already_reserved",
    "track2b.inventory_unsealed",
    "track2b.empty_inventory",
    "track2b.attempts_share_job",
    "track2b.prior_attempt_unknown",
  ],
  outputKeys: {
    attempt: ["attemptId", "checkReason", "envelopeDigest", "jobId", "rail", "state", "verdict", "verdictBasis"],
    top: [
      "attemptCount", "attempts", "autoRetry", "blockingAttempts", "couldPayTwice", "decision", "disclosure", "inventoryBlocks", "inventorySha256",
      "invocationId", "offline", "outcome", "reasonCode", "reserved", "rules", "sealed", "v",
    ],
  },
} as const;

/** The hash of the canonical JSON of TRACK2B_RULES. Rules that change also need a new name in the line's rules. */
export const TRACK2B_RULES_SHA256 = "386c6baa04a9a2ee6b5f6a72ac767f32f5b474044c83be5550f4d66f3becb338";

/** The one line on standard error of a run that succeeds. */
export const RETRY_WARNING = "warning: read-only retry check; host inventory and fixture_trusted are not verified";

/** The most attempts an inventory lists, and the most envelopes a run takes. */
export const MAX_ATTEMPTS = 64;

export type AttemptState = (typeof TRACK2B_RULES.classifyTable)[number]["state"];
export type InventoryBlock = (typeof TRACK2B_RULES.inventoryBlocks)[number];
export type ReasonCode = (typeof TRACK2B_RULES.outcomeOrder)[number];
export type Outcome = "VERIFIED" | "REFUTED" | "UNVERIFIABLE";

// ---------------------------------------------------------------------------------------------
// Refusals

export type RetryProblem = "usage" | "loader" | "file" | "schema" | "internal";

export interface RetryRefusal {
  readonly ok: false;
  readonly code: 1 | 2 | 4;
  readonly reason: string;
}

/** A refusal: one of these fixed reasons with its exit code, and no text of the caller. */
export function refused(problem: RetryProblem): RetryRefusal {
  const code = problem === "usage" ? EXIT.usage : problem === "internal" ? EXIT.crashed : EXIT.refused;
  return { ok: false, code, reason: `track2b: ${problem}` };
}

// ---------------------------------------------------------------------------------------------
// The decision

/** What a verdict and its basis say of one attempt, or null for a pair that no envelope has. */
export function classifyAttempt(verdict: unknown, verdictBasis: unknown): AttemptState | null {
  const found = TRACK2B_RULES.classifyTable.find((row) => row.verdict === verdict && row.verdictBasis === verdictBasis);
  return found === undefined ? null : found.state;
}

/** One attempt as the decision reads it and the line prints it. */
export interface AttemptRecord {
  readonly attemptId: string;
  readonly rail: string;
  readonly envelopeDigest: string | null;
  readonly jobId: string | null;
  /** One of the four states. Any other word blocks as UNKNOWN does. */
  readonly state: string;
  readonly verdict: string | null;
  readonly verdictBasis: string | null;
  readonly checkReason: string | null;
}

export interface Decision {
  readonly decision: "ELIGIBLE_FOR_OWNER_REVIEW" | "HOLD";
  readonly couldPayTwice: boolean;
  readonly autoRetry: false;
  readonly inventoryBlocks: readonly InventoryBlock[];
  readonly blockingAttempts: readonly AttemptRecord[];
  readonly outcome: Outcome;
  readonly reasonCode: ReasonCode;
}

function allDiffer(values: readonly unknown[]): boolean {
  return new Set(values).size === values.length;
}

/**
 * Whether two attempts name one job. The rail readers take two ids that differ in letter case only as
 * one id, so this does too: one escrow saved under both would otherwise count as two clear attempts.
 */
function shareJob(attempts: readonly AttemptRecord[]): boolean {
  return !allDiffer(attempts.flatMap(({ rail, jobId }) => (jobId === null ? [] : [JSON.stringify([rail, jobId.toLowerCase()])])));
}

function outcomeOf(reason: ReasonCode): Outcome {
  switch (reason) {
    case "track2b.eligible_for_owner_review":
      return "VERIFIED";
    case "track2b.reserved_while_could_pay_twice":
    case "track2b.prior_attempt_paid":
    case "track2b.prior_attempt_live":
    case "track2b.already_reserved":
      return "REFUTED";
    default:
      // No attempt is paid or live and nothing is reserved, but something the answer needs is not known.
      return "UNVERIFIABLE";
  }
}

/** The answer over all attempts. Every block that holds is listed, and the first reason in order is the outcome's. */
export function decide({ sealed, reserved, attempts }: { readonly sealed: boolean; readonly reserved: boolean; readonly attempts: readonly AttemptRecord[] }): Decision {
  const blockingAttempts = attempts.filter(({ state }) => state !== "CLEAR");
  const couldPayTwice = !sealed || blockingAttempts.length > 0;
  const empty = attempts.length === 0;
  const shared = shareJob(attempts);
  const eligible = sealed === true && !empty && blockingAttempts.length === 0 && reserved === false && !shared;

  const holds = (reason: ReasonCode): boolean => {
    switch (reason) {
      case "track2b.eligible_for_owner_review":
        return eligible;
      case "track2b.reserved_while_could_pay_twice":
        return reserved && couldPayTwice;
      case "track2b.prior_attempt_paid":
        return attempts.some(({ state }) => state === "PAID");
      case "track2b.prior_attempt_live":
        return attempts.some(({ state }) => state === "LIVE");
      case "track2b.already_reserved":
        return reserved;
      case "track2b.inventory_unsealed":
        return !sealed;
      case "track2b.empty_inventory":
        return empty;
      case "track2b.attempts_share_job":
        return shared;
      case "track2b.prior_attempt_unknown":
        // The last in order: whatever nothing above names.
        return true;
    }
  };
  const reasonCode = TRACK2B_RULES.outcomeOrder.find(holds) as ReasonCode;
  return {
    decision: eligible ? "ELIGIBLE_FOR_OWNER_REVIEW" : "HOLD",
    couldPayTwice,
    autoRetry: false,
    inventoryBlocks: TRACK2B_RULES.inventoryBlocks.filter((block) => holds(`track2b.${block}`)),
    blockingAttempts,
    outcome: outcomeOf(reasonCode),
    reasonCode,
  };
}

// ---------------------------------------------------------------------------------------------
// The host's inventory

/** One attempt as the host lists it. No digest means that the host has no envelope for it. */
export interface InventoryAttempt {
  readonly attemptId: string;
  readonly rail: "flop" | "x402" | "tempo";
  readonly envelopeDigest: string | null;
}

interface InventoryFile {
  readonly v: "gs-retry-inventory/1";
  readonly invocationId: string;
  readonly sealed: boolean;
  readonly reserved: boolean;
  readonly attempts: readonly InventoryAttempt[];
}

/** An inventory with the hash of the bytes it was read from. */
export interface Inventory extends InventoryFile {
  readonly sha256: string;
}

const INVOCATION_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const ATTEMPT_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;
const DIGEST = /^[0-9a-f]{64}$/;
const RAILS: readonly unknown[] = ["flop", "x402", "tempo"];

function isAttempt(value: unknown): value is InventoryAttempt {
  if (!sameKeys(value, ["attemptId", "rail", "envelopeDigest"])) return false;
  const { attemptId, rail, envelopeDigest } = value;
  if (typeof attemptId !== "string" || !ATTEMPT_ID.test(attemptId) || !RAILS.includes(rail)) return false;
  return envelopeDigest === null || (typeof envelopeDigest === "string" && DIGEST.test(envelopeDigest));
}

function isInventory(value: unknown): value is InventoryFile {
  if (!sameKeys(value, ["v", "invocationId", "sealed", "reserved", "attempts"])) return false;
  const { v, invocationId, sealed, reserved, attempts } = value;
  if (v !== "gs-retry-inventory/1" || typeof sealed !== "boolean" || typeof reserved !== "boolean") return false;
  if (typeof invocationId !== "string" || !INVOCATION_ID.test(invocationId)) return false;
  if (!Array.isArray(attempts) || attempts.length > MAX_ATTEMPTS || !attempts.every(isAttempt)) return false;
  // Two attempts with one envelope would count its evidence twice. Any number may have none.
  const digests = attempts.flatMap(({ envelopeDigest }) => (envelopeDigest === null ? [] : [envelopeDigest]));
  return allDiffer(attempts.map(({ attemptId }) => attemptId)) && allDiffer(digests);
}

function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/** Reads the text of an inventory. A key, an id or a word in any other form than its own refuses it. */
export function readInventory(file: LoadedText): { readonly ok: true; readonly inventory: Inventory } | RetryRefusal {
  const read = readStrictJson(file.text, file.maxBytes, "unread");
  if (!read.ok) return refused("file");
  return isInventory(read.value) ? { ok: true, inventory: { ...read.value, sha256: sha256(file.text) } } : refused("schema");
}

// ---------------------------------------------------------------------------------------------
// From the inventory and its envelopes to the line

/** A stored envelope that was checked, with the digest of its line. */
export interface CheckedEnvelope {
  readonly digest: string;
  readonly envelope: VerdictEnvelope;
}

/** The record of an attempt and its envelope, if it has one, or null when the envelope's verdict is not in the table. */
function recordOf(attempt: InventoryAttempt, envelope: VerdictEnvelope | null): AttemptRecord | null {
  if (envelope === null) return { ...attempt, jobId: null, state: "UNKNOWN", verdict: null, verdictBasis: null, checkReason: "no_envelope" };
  const { verdict, verdictBasis, job } = envelope;
  const state = classifyAttempt(verdict, verdictBasis);
  if (state === null) return null;
  return {
    ...attempt,
    jobId: job.id as string,
    state,
    verdict: verdict as string,
    verdictBasis: verdictBasis as string,
    checkReason: job.checkReason as string | null,
  };
}

/**
 * One record for each attempt, in the inventory's order. Every digest listed needs its envelope, of the
 * attempt's own rail, and every envelope given needs its attempt; no envelope is given twice or left over.
 */
export function attemptRecords(attempts: readonly InventoryAttempt[], given: readonly CheckedEnvelope[]): { readonly ok: true; readonly records: readonly AttemptRecord[] } | RetryRefusal {
  if (!allDiffer(given.map(({ digest }) => digest))) return refused("schema");
  const left = new Map(given.map(({ digest, envelope }) => [digest, envelope]));
  const pairs: [InventoryAttempt, VerdictEnvelope | null][] = [];
  for (const attempt of attempts) {
    const { envelopeDigest, rail } = attempt;
    if (envelopeDigest === null) {
      pairs.push([attempt, null]);
      continue;
    }
    const envelope = left.get(envelopeDigest);
    if (envelope === undefined || envelope.rail !== rail) return refused("schema");
    left.delete(envelopeDigest);
    pairs.push([attempt, envelope]);
  }
  if (left.size > 0) return refused("schema");
  const records: AttemptRecord[] = [];
  for (const [attempt, envelope] of pairs) {
    const record = recordOf(attempt, envelope);
    // A verdict this table does not know is a fault of the program, never a state of the attempt.
    if (record === null) return refused("internal");
    records.push(record);
  }
  return { ok: true, records };
}

/** The one line of canonical JSON for an inventory and the envelopes given for it, or the refusal of the run. */
export function retryLine(inventory: Inventory, given: readonly CheckedEnvelope[]): { readonly ok: true; readonly line: string } | RetryRefusal {
  const built = attemptRecords(inventory.attempts, given);
  if (!built.ok) return built;
  const { invocationId, sealed, reserved, sha256: inventorySha256 } = inventory;
  const attempts = built.records;
  const line = {
    v: "gs-retry/0-draft",
    offline: true,
    rules: "track2b-rules/1",
    inventorySha256,
    invocationId,
    sealed,
    reserved,
    attemptCount: `${attempts.length}`,
    attempts,
    ...decide({ sealed, reserved, attempts }),
    disclosure: TRACK2B_RULES.disclosure,
  } satisfies Record<(typeof TRACK2B_RULES.outputKeys.top)[number], unknown>;
  return { ok: true, line: canonicalJson(line) };
}
