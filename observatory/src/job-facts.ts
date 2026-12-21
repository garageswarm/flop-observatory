// One pass over a saved job. Phase 1 only adds facts, contradictions and holds.
// Phase 2 reads that state once and returns the verdict row.
// A step never removes a member and never rewrites a fact.

import { own } from "./own.js";

const HEIGHT_LIMIT = 4294967296n;
const AMOUNT_LIMIT = 1n << 128n;
const DECIMAL = /^(?:0|[1-9][0-9]*)$/;
const CHANNEL_ID = /^0x[0-9a-f]{64}$/;

export type FactHold = "closed-no-receipt" | "unreadable" | "expired-open";
export type RowHold = "reconcile" | FactHold;
export type ContradictionName =
  | "height-regress"
  | "identity-change"
  | "same-height-open-closed"
  | "open-after-closed"
  | "open-after-terminal"
  | "receipt-count"
  | "receipt-mismatch"
  | "early-refund"
  | "settle-on-expired-open"
  | "settle-after-open"
  | "terminal-conflict"
  | "refund-without-open"
  | "refund-repeated";

export type ViewState = "Open" | "Closed";
export type ReceiptKind = "S" | "R";
export type Terminal = readonly [ReceiptKind, bigint, string];

export interface Fact {
  readonly h: number;
  readonly state: ViewState;
  readonly terminal: Terminal | null;
  readonly expired: boolean;
}

export interface Accumulated {
  readonly facts: readonly Fact[];
  readonly contradictions: ReadonlySet<ContradictionName>;
  readonly holds: ReadonlySet<FactHold>;
}

export type Verdict = readonly [
  boolean | "UNKNOWN",
  "miner" | "buyer" | "UNKNOWN" | null,
  string | null,
  "ComputeChannel.Settled" | "ComputeChannel.TimedOutRefunded" | "UNKNOWN" | null,
  RowHold | null,
  string | null,
  boolean,
  ViewState | null,
];

interface Receipt {
  readonly kind: ReceiptKind;
  readonly amount: bigint;
  readonly channelId: string;
}

interface Observation {
  readonly h: number;
  readonly id: string;
  readonly state: ViewState;
  readonly expiry: bigint;
  readonly escrow: bigint;
  readonly receipts: readonly Receipt[];
}

interface Identity {
  readonly id: string;
  readonly expiry: bigint;
  readonly escrow: bigint;
}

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

function uint(value: unknown, limit: bigint): bigint | null {
  if (typeof value !== "string" || !DECIMAL.test(value)) return null;
  const n = BigInt(value);
  if (n >= limit) return null;
  return n;
}

function kindOf(name: unknown): ReceiptKind | null {
  if (name === "Settled" || name === "ComputeChannel.Settled") return "S";
  if (name === "TimedOutRefunded" || name === "ComputeChannel.TimedOutRefunded") return "R";
  return null;
}

function parseObservation(raw: unknown): Observation | null {
  if (!sameKeys(raw, ["channel", "now", "receipts"])) return null;
  const height = uint(own(raw, "now"), HEIGHT_LIMIT);
  const channel = own(raw, "channel");
  if (height === null || !sameKeys(channel, ["escrow", "expiry", "id", "state"])) return null;
  const id = own(channel, "id");
  if (typeof id !== "string" || !CHANNEL_ID.test(id)) return null;
  const expiry = uint(own(channel, "expiry"), HEIGHT_LIMIT);
  const escrow = uint(own(channel, "escrow"), AMOUNT_LIMIT);
  const state = own(channel, "state");
  if (expiry === null || escrow === null || (state !== "Open" && state !== "Closed")) return null;
  const listed = own(raw, "receipts");
  if (!Array.isArray(listed)) return null;
  const receipts: Receipt[] = [];
  for (const item of listed) {
    if (!sameKeys(item, ["amount", "channelId", "name"])) return null;
    const kind = kindOf(own(item, "name"));
    const channelId = own(item, "channelId");
    const amount = uint(own(item, "amount"), AMOUNT_LIMIT);
    if (kind === null || typeof channelId !== "string" || !CHANNEL_ID.test(channelId) || amount === null) return null;
    receipts.push({ kind, amount, channelId });
  }
  return { h: Number(height), id, state, expiry, escrow, receipts };
}

function anyState(list: readonly Fact[], state: ViewState): boolean {
  for (const fact of list) {
    if (fact.state === state) return true;
  }
  return false;
}

function anyTerminal(list: readonly Fact[]): boolean {
  for (const fact of list) {
    if (fact.terminal !== null) return true;
  }
  return false;
}

function anyOtherTerminal(list: readonly Fact[], terminal: Terminal): boolean {
  for (const fact of list) {
    const seen = fact.terminal;
    if (seen === null) continue;
    if (seen[0] !== terminal[0] || seen[1] !== terminal[1] || seen[2] !== terminal[2]) return true;
  }
  return false;
}

function anyRefund(list: readonly Fact[]): boolean {
  for (const fact of list) {
    const seen = fact.terminal;
    if (seen !== null && seen[0] === "R") return true;
  }
  return false;
}

function viewState(facts: readonly Fact[]): ViewState | null {
  if (facts.length === 0) return null;
  for (const fact of facts) {
    if (fact.state === "Closed" || fact.terminal !== null) return "Closed";
  }
  return "Open";
}

// Facts stay in file order.
function cleanRefund(facts: readonly Fact[]): boolean {
  let sawTerminal = false;
  for (const terminalFact of facts) {
    if (terminalFact.terminal === null) continue;
    sawTerminal = true;
    for (const expiredFact of facts) {
      if (!expiredFact.expired) continue;
      if (!(terminalFact.h > expiredFact.h)) return false;
    }
  }
  return sawTerminal;
}

function firstListedHold(holds: ReadonlySet<FactHold>): FactHold | null {
  if (holds.has("closed-no-receipt")) return "closed-no-receipt";
  if (holds.has("unreadable")) return "unreadable";
  if (holds.has("expired-open")) return "expired-open";
  return null;
}

export function accumulate(events: readonly unknown[]): Accumulated {
  const facts: Fact[] = [];
  const contradictions = new Set<ContradictionName>();
  const holds = new Set<FactHold>();
  let identity: Identity | null = null;
  let top: number | null = null;
  for (const raw of events) {
    const observation = parseObservation(raw);
    if (observation === null) {
      holds.add("unreadable");
      continue;
    }
    const h = observation.h;
    const lower: Fact[] = [];
    const same: Fact[] = [];
    for (const fact of facts) {
      if (fact.h < h) lower.push(fact);
      else if (fact.h === h) same.push(fact);
    }
    if (top !== null && h < top) contradictions.add("height-regress");
    const ident = { id: observation.id, expiry: observation.expiry, escrow: observation.escrow };
    if (identity === null) identity = ident;
    else if (ident.id !== identity.id || ident.expiry !== identity.expiry || ident.escrow !== identity.escrow) {
      contradictions.add("identity-change");
    }
    if (same.some((fact) => fact.state !== observation.state)) contradictions.add("same-height-open-closed");
    const expired = observation.state === "Open" && BigInt(h) > observation.expiry;
    let openAfterTerminal = false;
    if (observation.state === "Open") {
      if (anyState(lower, "Closed")) contradictions.add("open-after-closed");
      if (anyTerminal(lower) || anyTerminal(same)) openAfterTerminal = true;
      if (expired) holds.add("expired-open");
    }
    let terminal: Terminal | null = null;
    if (observation.receipts.length > 1) {
      contradictions.add("receipt-count");
    } else if (observation.receipts.length === 1) {
      const receipt = observation.receipts[0];
      if (receipt !== undefined) {
        if (receipt.channelId !== observation.id || receipt.amount !== observation.escrow) {
          contradictions.add("receipt-mismatch");
        } else {
          terminal = [receipt.kind, receipt.amount, receipt.channelId];
          if (receipt.kind === "R" && BigInt(h) <= observation.expiry) contradictions.add("early-refund");
          if (receipt.kind === "S" && observation.state === "Open" && BigInt(h) > observation.expiry) {
            contradictions.add("settle-on-expired-open");
          }
          if (receipt.kind === "S" && observation.state === "Closed" && anyState(lower, "Open") && !anyTerminal(lower)) {
            contradictions.add("settle-after-open");
          }
          if (anyOtherTerminal(facts, terminal)) contradictions.add("terminal-conflict");
          if (receipt.kind === "R" && observation.state === "Closed" && !anyState(lower, "Open")) {
            contradictions.add("refund-without-open");
          }
          if (receipt.kind === "R" && anyRefund(facts)) contradictions.add("refund-repeated");
          if (anyState(same, "Open")) openAfterTerminal = true;
        }
      }
    } else if (observation.state === "Closed" && !anyTerminal(lower)) {
      holds.add("closed-no-receipt");
    }
    if (openAfterTerminal) contradictions.add("open-after-terminal");
    facts.push({ h, state: observation.state, terminal, expired });
    top = top === null ? h : Math.max(top, h);
  }
  return { facts, contradictions, holds };
}

function table(facts: readonly Fact[], contradictions: ReadonlySet<ContradictionName>, holds: ReadonlySet<FactHold>, finality: unknown): Verdict {
  const state = viewState(facts);
  if (contradictions.size > 0) return [false, null, null, null, "reconcile", "reconcile", true, state];
  const blocking = new Set(holds);
  if (cleanRefund(facts)) blocking.delete("expired-open");
  if (blocking.size > 0) {
    const name = firstListedHold(holds);
    if (name === null) throw new Error("unnamed hold");
    return [false, null, null, null, name, name, true, state];
  }
  let chosen: Terminal | null = null;
  let kinds = 0;
  for (const fact of facts) {
    const seen = fact.terminal;
    if (seen === null) continue;
    if (chosen === null || seen[0] !== chosen[0] || seen[1] !== chosen[1] || seen[2] !== chosen[2]) {
      kinds += 1;
      chosen = seen;
    }
  }
  if (chosen === null || kinds === 0) return [false, null, null, null, null, "open-view", true, state];
  if (kinds !== 1) throw new Error("mixed terminal");
  if (finality !== "fixture_trusted") return ["UNKNOWN", "UNKNOWN", "UNKNOWN", "UNKNOWN", null, "finality", true, null];
  if (chosen[0] === "S") return [true, "miner", chosen[1].toString(), "ComputeChannel.Settled", null, null, false, "Closed"];
  return [true, "buyer", chosen[1].toString(), "ComputeChannel.TimedOutRefunded", null, null, false, "Closed"];
}

export function verdictOf(origin: "observed" | "asserted", events: readonly unknown[], finality: unknown): Verdict {
  if (origin === "asserted") return [false, null, null, null, null, "asserted", true, null];
  if (events.length === 0) return [false, null, null, null, null, "missing", true, null];
  const accumulated = accumulate(events);
  return table(accumulated.facts, accumulated.contradictions, accumulated.holds, finality);
}
