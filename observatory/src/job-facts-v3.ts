// One pass over a saved flop job of schema version 3, whose receipts say how a settlement was split.
// Phase 1 only adds facts, contradictions and holds. Phase 2 reads that state once and gives the
// row's cells. A step never removes a member and never rewrites a fact, and it compares an event
// with the facts of the events before it only, never with the event itself.
// The version 1 accumulator, job-facts.ts, reads other receipts by other rules and is not used here.

import type { ContradictionName, FactHold, ViewState } from "./job-facts.js";
import { sameKeys } from "./job-shape.js";
import { LIMITS, uintOf } from "./job-v2.js";
import { own } from "./own.js";

export const SETTLED = "ComputeChannel.Settled";
export const REFUNDED = "ComputeChannel.TimedOutRefunded";

/** The one form of a channel id: 0x and 64 lower case hex digits. All zeros name no channel. */
export const CHANNEL_ID_V3 = /^(?!0x0{64}$)0x[0-9a-f]{64}$/;

export type ContradictionV3 = Exclude<ContradictionName, "settle-on-expired-open" | "settle-after-open"> | "settle-after-expiry";

/** What a settlement took from the escrow, in its four parts. */
export interface Split {
  readonly minerPaid: bigint;
  readonly validatorFee: bigint;
  readonly auditFee: bigint;
  readonly burned: bigint;
}

export type Terminal =
  | ({ readonly kind: "S"; readonly channelId: string } & Split)
  | { readonly kind: "R"; readonly channelId: string; readonly refunded: bigint };

export interface FactV3 {
  readonly h: number;
  readonly state: ViewState;
  /** The receipt of this event, only when it is the event's one receipt and fits its channel. */
  readonly terminal: Terminal | null;
  /** An open view above its expiry. */
  readonly expired: boolean;
}

export interface AccumulatedV3 {
  readonly facts: readonly FactV3[];
  readonly contradictions: ReadonlySet<ContradictionV3>;
  readonly holds: ReadonlySet<FactHold>;
}

interface Observation {
  readonly h: number;
  readonly id: string;
  readonly state: ViewState;
  readonly expiry: number;
  readonly escrow: bigint;
  readonly receipts: readonly Terminal[];
}

/** Everything a settlement took: the sum of its four parts. */
export function grossOf({ minerPaid, validatorFee, auditFee, burned }: Split): bigint {
  return minerPaid + validatorFee + auditFee + burned;
}

// ---------------------------------------------------------------------------------------------
// Reading one event

function heightOf(value: unknown): number | null {
  const height = uintOf(value, LIMITS.flopHeight);
  return height === null ? null : Number(height);
}

function readReceipt(raw: unknown): Terminal | null {
  const settled = sameKeys(raw, ["name", "channelId", "minerPaid", "validatorFee", "auditFee", "burned"]);
  if (!settled && !sameKeys(raw, ["name", "channelId", "refunded"])) return null;
  const channelId = own(raw, "channelId");
  if (typeof channelId !== "string" || !CHANNEL_ID_V3.test(channelId)) return null;
  if (own(raw, "name") !== (settled ? SETTLED : REFUNDED)) return null;
  const amount = (key: string): bigint | null => uintOf(own(raw, key), LIMITS.flopAmount);
  if (!settled) {
    const refunded = amount("refunded");
    return refunded === null ? null : { kind: "R", channelId, refunded };
  }
  const minerPaid = amount("minerPaid");
  const validatorFee = amount("validatorFee");
  const auditFee = amount("auditFee");
  const burned = amount("burned");
  if (minerPaid === null || validatorFee === null || auditFee === null || burned === null) return null;
  return { kind: "S", channelId, minerPaid, validatorFee, auditFee, burned };
}

/** The event, or null when any part of it is not in its one form. One bad receipt spoils its event. */
function readEvent(raw: unknown): Observation | null {
  if (!sameKeys(raw, ["now", "channel", "receipts"])) return null;
  const channel = own(raw, "channel");
  const listed = own(raw, "receipts");
  if (!sameKeys(channel, ["id", "state", "expiry", "escrow"]) || !Array.isArray(listed)) return null;
  const h = heightOf(own(raw, "now"));
  const id = own(channel, "id");
  const state = own(channel, "state");
  const expiry = heightOf(own(channel, "expiry"));
  const escrow = uintOf(own(channel, "escrow"), LIMITS.flopAmount);
  if (h === null || expiry === null || escrow === null) return null;
  if (typeof id !== "string" || !CHANNEL_ID_V3.test(id) || (state !== "Open" && state !== "Closed")) return null;
  const receipts: Terminal[] = [];
  for (const item of listed) {
    const receipt = readReceipt(item);
    if (receipt === null) return null;
    receipts.push(receipt);
  }
  return { h, id, state, expiry, escrow, receipts };
}

/** The one channel that every event and every receipt names, or null for no event, for two names, or beside an unreadable event. */
export function channelOf(events: readonly unknown[]): string | null {
  const names = new Set<string>();
  for (const raw of events) {
    const event = readEvent(raw);
    if (event === null) return null;
    names.add(event.id);
    for (const receipt of event.receipts) names.add(receipt.channelId);
  }
  const [name = null] = names;
  return names.size > 1 ? null : name;
}

// ---------------------------------------------------------------------------------------------
// Phase 1

/** The receipt names its event's channel and accounts for the whole escrow, exactly. */
function fits(receipt: Terminal, { id, escrow }: Observation): boolean {
  return receipt.channelId === id && (receipt.kind === "S" ? grossOf(receipt) : receipt.refunded) === escrow;
}

function sameTerminal(a: Terminal, b: Terminal): boolean {
  if (a.channelId !== b.channelId) return false;
  if (a.kind === "R" || b.kind === "R") return a.kind === "R" && b.kind === "R" && a.refunded === b.refunded;
  return a.minerPaid === b.minerPaid && a.validatorFee === b.validatorFee && a.auditFee === b.auditFee && a.burned === b.burned;
}

const isOpen = ({ state }: FactV3): boolean => state === "Open";
const isClosed = ({ state }: FactV3): boolean => state === "Closed";
const hasTerminal = ({ terminal }: FactV3): boolean => terminal !== null;

export function accumulateV3(events: readonly unknown[]): AccumulatedV3 {
  const facts: FactV3[] = [];
  const contradictions = new Set<ContradictionV3>();
  const holds = new Set<FactHold>();
  let first: Observation | null = null;
  for (const raw of events) {
    const event = readEvent(raw);
    if (event === null) {
      holds.add("unreadable");
      continue;
    }
    const { h, state, expiry, receipts } = event;
    const lower = facts.filter((fact) => fact.h < h);
    const same = facts.filter((fact) => fact.h === h);
    const expired = state === "Open" && h > expiry;

    if (facts.some((fact) => fact.h > h)) contradictions.add("height-regress");
    first ??= event;
    if (event.id !== first.id || expiry !== first.expiry || event.escrow !== first.escrow) contradictions.add("identity-change");
    if (same.some((fact) => fact.state !== state)) contradictions.add("same-height-open-closed");
    if (state === "Open") {
      if (lower.some(isClosed)) contradictions.add("open-after-closed");
      if (lower.some(hasTerminal) || same.some(hasTerminal)) contradictions.add("open-after-terminal");
    }
    if (expired) holds.add("expired-open");
    if (state === "Closed" && receipts.length === 0 && !lower.some(hasTerminal)) holds.add("closed-no-receipt");

    // Only a lone receipt that fits is recorded, and only a recorded one is held against the rest.
    if (receipts.length > 1) contradictions.add("receipt-count");
    const lone = receipts.length === 1 ? receipts.at(0) : undefined;
    const terminal = lone !== undefined && fits(lone, event) ? lone : null;
    if (lone !== undefined && terminal === null) contradictions.add("receipt-mismatch");
    if (terminal !== null) {
      if (same.some(isOpen)) contradictions.add("open-after-terminal");
      if (facts.some((fact) => fact.terminal !== null && !sameTerminal(fact.terminal, terminal))) contradictions.add("terminal-conflict");
      if (terminal.kind === "S") {
        if (h > expiry) contradictions.add("settle-after-expiry");
      } else {
        if (h <= expiry) contradictions.add("early-refund");
        if (state === "Closed" && !lower.some(isOpen)) contradictions.add("refund-without-open");
        if (facts.some((fact) => fact.terminal?.kind === "R")) contradictions.add("refund-repeated");
      }
    }
    facts.push({ h, state, terminal, expired });
  }
  return { facts, contradictions, holds };
}

// ---------------------------------------------------------------------------------------------
// Phase 2

/** What a row says of a settlement's deductions. */
export interface Fees {
  readonly validator: string;
  readonly audit: string;
  readonly burned: string;
}

/** A row without its id. */
export interface RowCells {
  readonly finished: boolean | "UNKNOWN";
  readonly paidTo: "miner" | "buyer" | "UNKNOWN" | null;
  /** What paidTo received: the miner's own part of a settlement, or the whole refund. */
  readonly paidRaw: string | null;
  /** Everything a settlement took from the escrow. */
  readonly grossSettledRaw: string | null;
  readonly feesRaw: Fees | "UNKNOWN" | null;
  readonly terminal: typeof SETTLED | typeof REFUNDED | "UNKNOWN" | null;
  readonly hold: "reconcile" | "zero-miner-paid" | FactHold | null;
  readonly checkReason: string | null;
  readonly needsChecking: boolean;
  readonly state: ViewState | null;
}

/** Holds in the order that names the row. */
const HOLD_ORDER: readonly FactHold[] = ["closed-no-receipt", "unreadable", "expired-open"];

/**
 * The job ended, and each receipt of its end is above every expired open view. That end is a refund:
 * a settlement above such a view is after expiry, which is a contradiction and never gets here.
 */
function cleanRefund(facts: readonly FactV3[]): boolean {
  const ends = facts.filter(hasTerminal);
  const expired = facts.filter((fact) => fact.expired);
  return ends.length > 0 && ends.every((end) => expired.every((open) => end.h > open.h));
}

function unfinished(hold: RowCells["hold"], checkReason: string, state: ViewState | null): RowCells {
  return {
    finished: false, paidTo: null, paidRaw: null, grossSettledRaw: null, feesRaw: null, terminal: null,
    hold, checkReason, needsChecking: true, state,
  };
}

const UNKNOWN_END: RowCells = {
  finished: "UNKNOWN", paidTo: "UNKNOWN", paidRaw: "UNKNOWN", grossSettledRaw: "UNKNOWN", feesRaw: "UNKNOWN", terminal: "UNKNOWN",
  hold: null, checkReason: "finality", needsChecking: true, state: null,
};

/** The row of a trusted end. The miner's part of a settlement is never the gross, and fees alone finish nothing. */
function ended(terminal: Terminal): RowCells {
  const done = { finished: true, hold: null, checkReason: null, needsChecking: false, state: "Closed" } as const;
  if (terminal.kind === "R") {
    return { ...done, paidTo: "buyer", paidRaw: terminal.refunded.toString(), grossSettledRaw: null, feesRaw: null, terminal: REFUNDED };
  }
  const gross = grossOf(terminal);
  const money = {
    paidRaw: terminal.minerPaid.toString(),
    grossSettledRaw: gross.toString(),
    feesRaw: { validator: terminal.validatorFee.toString(), audit: terminal.auditFee.toString(), burned: terminal.burned.toString() },
    terminal: SETTLED,
  } as const;
  if (terminal.minerPaid === 0n && gross > 0n) return { ...unfinished("zero-miner-paid", "zero-miner-paid", "Closed"), ...money };
  return { ...done, paidTo: "miner", ...money };
}

/** The first of these that fits decides: a claim, nothing, a contradiction, a hold, no end, an untrusted end, the end. */
export function cellsOf(origin: "observed" | "asserted", events: readonly unknown[], finality: unknown): RowCells {
  if (origin === "asserted") return unfinished(null, "asserted", null);
  if (events.length === 0) return unfinished(null, "missing", null);
  const { facts, contradictions, holds } = accumulateV3(events);
  const state = facts.length === 0 ? null : facts.some((fact) => isClosed(fact) || hasTerminal(fact)) ? "Closed" : "Open";
  if (contradictions.size > 0) return unfinished("reconcile", "reconcile", state);
  const lifted = cleanRefund(facts);
  const hold = HOLD_ORDER.find((name) => holds.has(name) && !(name === "expired-open" && lifted));
  if (hold !== undefined) return unfinished(hold, hold, state);
  // Without a contradiction every recorded terminal is the same one.
  const terminal = facts.find(hasTerminal)?.terminal ?? null;
  if (terminal === null) return unfinished(null, "open-view", state);
  return finality === "fixture_trusted" ? ended(terminal) : UNKNOWN_END;
}
