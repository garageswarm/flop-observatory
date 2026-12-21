// Independent verdict table for the suite. It does not import the product module.
// The numbers it walks are the revision 4 alphabet and the transition cover.

const HEIGHT_LIMIT = 4294967296n;
const AMOUNT_LIMIT = 1n << 128n;
const DECIMAL = /^(?:0|[1-9][0-9]*)$/;
const CHANNEL_ID = /^0x[0-9a-f]{64}$/;
const CH = "0x" + "1".repeat(64);
const CH2 = "0x" + "2".repeat(64);

const PUBLIC_NAME = { S: "ComputeChannel.Settled", R: "ComputeChannel.TimedOutRefunded" } as const;
const INTERNAL_NAME = { S: "Settled", R: "TimedOutRefunded" } as const;

type KindName = "S" | "R";
type ViewState = "Open" | "Closed";

interface Kind {
  readonly state: ViewState;
  readonly receipts: readonly (readonly [KindName, number, string, boolean])[];
  readonly escrow: number;
  readonly id: string;
  readonly expiry: number;
}

const KINDS: Record<string, Kind> = {
  o: { state: "Open", receipts: [], escrow: 50, id: CH, expiry: 100 },
  os: { state: "Open", receipts: [["S", 50, CH, false]], escrow: 50, id: CH, expiry: 100 },
  or: { state: "Open", receipts: [["R", 50, CH, false]], escrow: 50, id: CH, expiry: 100 },
  c: { state: "Closed", receipts: [], escrow: 50, id: CH, expiry: 100 },
  cs: { state: "Closed", receipts: [["S", 50, CH, false]], escrow: 50, id: CH, expiry: 100 },
  cr: { state: "Closed", receipts: [["R", 50, CH, false]], escrow: 50, id: CH, expiry: 100 },
  cm: { state: "Closed", receipts: [["S", 49, CH, false]], escrow: 50, id: CH, expiry: 100 },
  c2: { state: "Closed", receipts: [["S", 50, CH, false], ["S", 50, CH, false]], escrow: 50, id: CH, expiry: 100 },
  oe: { state: "Open", receipts: [], escrow: 49, id: CH, expiry: 100 },
  oi: { state: "Open", receipts: [], escrow: 50, id: CH2, expiry: 100 },
  ot: { state: "Open", receipts: [], escrow: 50, id: CH, expiry: 200 },
  ce: { state: "Closed", receipts: [], escrow: 49, id: CH, expiry: 100 },
  cx: { state: "Closed", receipts: [["S", 50, CH2, false]], escrow: 50, id: CH, expiry: 100 },
  csi: { state: "Closed", receipts: [["S", 50, CH, true]], escrow: 50, id: CH, expiry: 100 },
  cri: { state: "Closed", receipts: [["R", 50, CH, true]], escrow: 50, id: CH, expiry: 100 },
  o2: { state: "Open", receipts: [["S", 50, CH, false], ["R", 50, CH, false]], escrow: 50, id: CH, expiry: 100 },
  om: { state: "Open", receipts: [["S", 49, CH, false]], escrow: 50, id: CH, expiry: 100 },
};

export interface RefEvent {
  now: string;
  channel: { id: string; state: ViewState; expiry: string; escrow: string };
  receipts: { name: string; channelId: string; amount: string }[];
  extra?: string;
}

export function eventOf(kind: string, h: number): RefEvent {
  const spec = KINDS[kind];
  if (!spec) throw new Error("kind");
  return {
    now: String(h),
    channel: { id: spec.id, state: spec.state, expiry: String(spec.expiry), escrow: String(spec.escrow) },
    receipts: spec.receipts.map(([name, amount, channelId, internal]) => ({
      name: internal ? INTERNAL_NAME[name] : PUBLIC_NAME[name],
      channelId,
      amount: String(amount),
    })),
  };
}

export function unreadableEvents(): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const leading = eventOf("cs", 10);
  leading.now = "010";
  out.u = leading;
  const other = eventOf("cs", 10);
  other.receipts[0]!.name = "Other";
  out.un = other;
  const extra = eventOf("cs", 10) as RefEvent & { extra: string };
  extra.extra = "1";
  out.uk = extra;
  const amount = eventOf("cs", 10);
  amount.receipts[0]!.amount = String(1n << 128n);
  out.ua = amount;
  const text = eventOf("cs", 10) as unknown as { now: string; channel: RefEvent["channel"]; receipts: string };
  text.receipts = "none";
  out.ur = text;
  const upper = eventOf("c", 10);
  upper.channel.id = "0x" + "1".repeat(63) + "A";
  out.uh = upper;
  const note = eventOf("cs", 10);
  (note.receipts[0] as { name: string; channelId: string; amount: string; note?: string }).note = "x";
  out.uq = note;
  const missing = eventOf("cs", 10);
  delete (missing.receipts[0] as { amount?: string }).amount;
  out.um = missing;
  return out;
}

export function alphabet(): Record<string, unknown> {
  const events: Record<string, unknown> = {};
  for (const kind of Object.keys(KINDS)) {
    for (const h of [10, 11, 100, 101, 102]) events[`${kind}@${h}`] = eventOf(kind, h);
  }
  Object.assign(events, unreadableEvents());
  return events;
}

interface Receipt {
  readonly kind: KindName;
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

interface Fact {
  readonly h: number;
  readonly state: ViewState;
  readonly terminal: readonly [KindName, bigint, string] | null;
  readonly expired: boolean;
}

export type RefRow = readonly [
  boolean | "UNKNOWN",
  "miner" | "buyer" | "UNKNOWN" | null,
  string | null,
  "ComputeChannel.Settled" | "ComputeChannel.TimedOutRefunded" | "UNKNOWN" | null,
  string | null,
  string | null,
  boolean,
  ViewState | null,
];

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function sameKeys(value: unknown, names: readonly string[]): value is Record<string, unknown> {
  if (!isRecord(value)) return false;
  const keys = Object.keys(value);
  if (keys.length !== names.length) return false;
  return names.every((name) => Object.prototype.hasOwnProperty.call(value, name));
}

function read(value: Record<string, unknown>, key: string): unknown {
  for (const [found, item] of Object.entries(value)) {
    if (found === key) return item;
  }
  return undefined;
}

function uint(value: unknown, limit: bigint): bigint | null {
  if (typeof value !== "string" || !DECIMAL.test(value)) return null;
  const n = BigInt(value);
  return n < limit ? n : null;
}

function kindOf(name: unknown): KindName | null {
  if (name === "Settled" || name === "ComputeChannel.Settled") return "S";
  if (name === "TimedOutRefunded" || name === "ComputeChannel.TimedOutRefunded") return "R";
  return null;
}

export function parseEvent(raw: unknown): Observation | null {
  if (!sameKeys(raw, ["channel", "now", "receipts"])) return null;
  const height = uint(read(raw, "now"), HEIGHT_LIMIT);
  const channel = read(raw, "channel");
  if (height === null || !sameKeys(channel, ["escrow", "expiry", "id", "state"])) return null;
  const id = read(channel, "id");
  const expiry = uint(read(channel, "expiry"), HEIGHT_LIMIT);
  const escrow = uint(read(channel, "escrow"), AMOUNT_LIMIT);
  const state = read(channel, "state");
  if (typeof id !== "string" || !CHANNEL_ID.test(id) || expiry === null || escrow === null) return null;
  if (state !== "Open" && state !== "Closed") return null;
  const listed = read(raw, "receipts");
  if (!Array.isArray(listed)) return null;
  const receipts: Receipt[] = [];
  for (const item of listed) {
    if (!sameKeys(item, ["amount", "channelId", "name"])) return null;
    const kind = kindOf(read(item, "name"));
    const channelId = read(item, "channelId");
    const amount = uint(read(item, "amount"), AMOUNT_LIMIT);
    if (kind === null || typeof channelId !== "string" || !CHANNEL_ID.test(channelId) || amount === null) return null;
    receipts.push({ kind, amount, channelId });
  }
  return { h: Number(height), id, state, expiry, escrow, receipts };
}

function hasState(list: readonly Fact[], state: ViewState): boolean {
  return list.some((fact) => fact.state === state);
}

function hasTerminal(list: readonly Fact[]): boolean {
  return list.some((fact) => fact.terminal !== null);
}

function phase1(observations: readonly (Observation | null)[]): { facts: Fact[]; contradictions: Set<string>; holds: Set<string> } {
  const facts: Fact[] = [];
  const contradictions = new Set<string>();
  const holds = new Set<string>();
  let identity: { id: string; expiry: bigint; escrow: bigint } | null = null;
  let top: number | null = null;
  for (const observation of observations) {
    if (observation === null) {
      holds.add("unreadable");
      continue;
    }
    const h = observation.h;
    const lower = facts.filter((fact) => fact.h < h);
    const same = facts.filter((fact) => fact.h === h);
    if (top !== null && h < top) contradictions.add("height-regress");
    if (identity === null) identity = { id: observation.id, expiry: observation.expiry, escrow: observation.escrow };
    else if (identity.id !== observation.id || identity.expiry !== observation.expiry || identity.escrow !== observation.escrow) {
      contradictions.add("identity-change");
    }
    if (same.some((fact) => fact.state !== observation.state)) contradictions.add("same-height-open-closed");
    const expired = observation.state === "Open" && BigInt(h) > observation.expiry;
    let openAfterTerminal = false;
    if (observation.state === "Open") {
      if (hasState(lower, "Closed")) contradictions.add("open-after-closed");
      if (hasTerminal(lower) || hasTerminal(same)) openAfterTerminal = true;
      if (expired) holds.add("expired-open");
    }
    let terminal: Fact["terminal"] = null;
    if (observation.receipts.length > 1) contradictions.add("receipt-count");
    else if (observation.receipts.length === 1) {
      const receipt = observation.receipts[0];
      if (receipt && (receipt.channelId !== observation.id || receipt.amount !== observation.escrow)) {
        contradictions.add("receipt-mismatch");
      } else if (receipt) {
        terminal = [receipt.kind, receipt.amount, receipt.channelId];
        if (receipt.kind === "R" && BigInt(h) <= observation.expiry) contradictions.add("early-refund");
        if (receipt.kind === "S" && observation.state === "Open" && BigInt(h) > observation.expiry) {
          contradictions.add("settle-on-expired-open");
        }
        if (receipt.kind === "S" && observation.state === "Closed" && hasState(lower, "Open") && !hasTerminal(lower)) {
          contradictions.add("settle-after-open");
        }
        if (facts.some((fact) => fact.terminal !== null && (
          fact.terminal[0] !== terminal![0] || fact.terminal[1] !== terminal![1] || fact.terminal[2] !== terminal![2]
        ))) contradictions.add("terminal-conflict");
        if (receipt.kind === "R" && observation.state === "Closed" && !hasState(lower, "Open")) contradictions.add("refund-without-open");
        if (receipt.kind === "R" && facts.some((fact) => fact.terminal !== null && fact.terminal[0] === "R")) {
          contradictions.add("refund-repeated");
        }
        if (hasState(same, "Open")) openAfterTerminal = true;
      }
    } else if (observation.state === "Closed" && !hasTerminal(lower)) holds.add("closed-no-receipt");
    if (openAfterTerminal) contradictions.add("open-after-terminal");
    facts.push({ h, state: observation.state, terminal, expired });
    top = top === null ? h : Math.max(top, h);
  }
  return { facts, contradictions, holds };
}

function viewOf(facts: readonly Fact[]): ViewState | null {
  if (facts.length === 0) return null;
  if (facts.some((fact) => fact.state === "Closed" || fact.terminal !== null)) return "Closed";
  return "Open";
}

function cleanRefund(facts: readonly Fact[]): boolean {
  const terminals = facts.filter((fact) => fact.terminal !== null);
  if (terminals.length === 0) return false;
  return terminals.every((terminal) => facts.every((fact) => !fact.expired || terminal.h > fact.h));
}

function phase2(facts: readonly Fact[], contradictions: ReadonlySet<string>, holds: ReadonlySet<string>, finality: unknown, nEvents: number, origin: string): RefRow {
  if (origin === "asserted") return [false, null, null, null, null, "asserted", true, null];
  if (nEvents === 0) return [false, null, null, null, null, "missing", true, null];
  const state = viewOf(facts);
  if (contradictions.size > 0) return [false, null, null, null, "reconcile", "reconcile", true, state];
  const blocking = new Set(holds);
  if (cleanRefund(facts)) blocking.delete("expired-open");
  if (blocking.size > 0) {
    const name = (["closed-no-receipt", "unreadable", "expired-open"] as const).find((item) => holds.has(item)) ?? null;
    return [false, null, null, null, name, name, true, state];
  }
  const terminals = new Set<string>();
  let chosen: Fact["terminal"] = null;
  for (const fact of facts) {
    if (fact.terminal === null) continue;
    chosen = fact.terminal;
    terminals.add(`${fact.terminal[0]}:${fact.terminal[1].toString()}:${fact.terminal[2]}`);
  }
  if (chosen === null) return [false, null, null, null, null, "open-view", true, state];
  if (terminals.size !== 1) return [false, null, null, null, "reconcile", "reconcile", true, state];
  if (finality !== "fixture_trusted") return ["UNKNOWN", "UNKNOWN", "UNKNOWN", "UNKNOWN", null, "finality", true, null];
  const paidTo = chosen[0] === "S" ? "miner" : "buyer";
  const terminal = chosen[0] === "S" ? "ComputeChannel.Settled" : "ComputeChannel.TimedOutRefunded";
  return [true, paidTo, chosen[1].toString(), terminal, null, null, false, "Closed"];
}

export interface Walk {
  readonly facts: readonly Fact[];
  readonly contradictions: ReadonlySet<string>;
  readonly holds: ReadonlySet<string>;
  readonly row: RefRow;
}

export function walk(events: readonly unknown[], finality: unknown = "fixture_trusted", origin = "observed"): Walk {
  const parsed = events.map((event) => parseEvent(event));
  const folded = phase1(parsed);
  return { ...folded, row: phase2(folded.facts, folded.contradictions, folded.holds, finality, events.length, origin) };
}

export function summaryKey(events: readonly unknown[]): string {
  const parsed = events.map((event) => parseEvent(event));
  const folded = phase1(parsed);
  const state = viewOf(folded.facts);
  if (folded.contradictions.size > 0) return JSON.stringify(["T2", state]);
  const factKeys = new Set(folded.facts.map((fact) => JSON.stringify([
    fact.h,
    fact.state,
    fact.terminal === null ? null : [fact.terminal[0], fact.terminal[1].toString(), fact.terminal[2]],
    fact.expired,
  ])));
  const readable = parsed.filter((item): item is Observation => item !== null);
  const ident = readable[0] === undefined ? null : [readable[0].id, readable[0].expiry.toString(), readable[0].escrow.toString()];
  let top: number | null = null;
  for (const item of readable) top = top === null ? item.h : Math.max(top, item.h);
  return JSON.stringify([[...factKeys].sort(), ident, top, [...folded.holds].sort()]);
}

export function transitionCover(events: Record<string, unknown>, letters: readonly string[]): { states: number; edges: number; access: Map<string, string[]> } {
  const cache = new Map<string, string>();
  const keyOf = (seq: readonly string[]): string => {
    const id = seq.join("\u0000");
    const saved = cache.get(id);
    if (saved !== undefined) return saved;
    const made = summaryKey(seq.map((letter) => events[letter]));
    cache.set(id, made);
    return made;
  };
  const start = keyOf([]);
  const access = new Map<string, string[]>([[start, []]]);
  let queue = [start];
  let edges = 0;
  while (queue.length > 0) {
    const next: string[] = [];
    for (const state of queue) {
      const seq = access.get(state);
      if (seq === undefined) continue;
      for (const letter of letters) {
        const extended = seq.concat(letter);
        const nextState = keyOf(extended);
        edges += 1;
        if (!access.has(nextState)) {
          access.set(nextState, extended);
          next.push(nextState);
        }
      }
    }
    queue = next;
  }
  return { states: access.size, edges, access };
}

export function paid(row: readonly unknown[]): boolean {
  return row[0] === true || row[1] === "miner" || row[1] === "buyer" || (row[2] !== null && row[2] !== "UNKNOWN")
    || (typeof row[3] === "string" && row[3].startsWith("ComputeChannel"));
}

const PERMANENT = new Set(["reconcile", "closed-no-receipt", "unreadable"]);

export function heldPrefixOk(prefix: readonly unknown[], row: readonly unknown[]): boolean {
  if (PERMANENT.has(String(prefix[4]))) return row[4] !== null && !paid(row);
  if (prefix[4] === "expired-open") return row[1] !== "miner";
  return true;
}

export function canonical(seq: readonly string[], heightOf: (letter: string) => number | null): string[] {
  const heights = seq.map((letter) => heightOf(letter));
  const out = seq.slice();
  const seen = new Set<number>();
  for (const height of heights) if (height !== null) seen.add(height);
  for (const height of seen) {
    const places: number[] = [];
    for (let i = 0; i < heights.length; i += 1) if (heights[i] === height) places.push(i);
    const ordered = places.map((place) => seq[place]!).sort();
    for (let i = 0; i < places.length; i += 1) out[places[i]!] = ordered[i]!;
  }
  return out;
}

export interface NamedInput {
  readonly name: string;
  readonly events: readonly unknown[];
  readonly origin: "observed" | "asserted";
  readonly finality: unknown;
}

export function namedInputs(): NamedInput[] {
  const t = "fixture_trusted";
  const at = (kind: string, h: number, expiry?: string) => {
    const event = eventOf(kind, h);
    if (expiry !== undefined) event.channel.expiry = expiry;
    return event;
  };
  return [
    { name: "review-a-s1", events: [eventOf("o", 10), eventOf("c", 10), eventOf("cs", 11)], origin: "observed", finality: t },
    { name: "review-a-s1-swapped", events: [eventOf("c", 10), eventOf("o", 10), eventOf("cs", 11)], origin: "observed", finality: t },
    { name: "review-a-s1-4", events: [eventOf("o", 10), eventOf("c", 10), eventOf("cs", 11), eventOf("c", 12)], origin: "observed", finality: t },
    { name: "review-a-s1-5", events: [eventOf("o", 10), eventOf("c", 10), eventOf("cs", 11), eventOf("c", 12), eventOf("cs", 13)], origin: "observed", finality: t },
    { name: "review-a-s3-review-b-1b", events: [eventOf("o", 101), eventOf("c", 102), eventOf("cs", 103)], origin: "observed", finality: t },
    { name: "review-a-read-d-f1", events: [eventOf("os", 10), eventOf("o", 11), eventOf("c", 12)], origin: "observed", finality: t },
    { name: "review-a-read-e-f1", events: [eventOf("o", 10), eventOf("oe", 11), eventOf("os", 12)], origin: "observed", finality: t },
    { name: "review-a-read-e-f1-4", events: [eventOf("o", 10), eventOf("oe", 11), eventOf("os", 12), eventOf("c", 13)], origin: "observed", finality: t },
    { name: "review-a-read-e-f1-5", events: [eventOf("o", 10), eventOf("oe", 11), eventOf("os", 12), eventOf("c", 13), eventOf("cs", 14)], origin: "observed", finality: t },
    { name: "review-b-expiry-change-a", events: [eventOf("o", 10), at("o", 11, "200"), eventOf("os", 12)], origin: "observed", finality: t },
    { name: "review-b-expiry-change-b", events: [eventOf("os", 10), at("cs", 11, "200")], origin: "observed", finality: t },
    { name: "review-b-channel-mismatch", events: [eventOf("cx", 10)], origin: "observed", finality: t },
    { name: "review-b-internal-then-public", events: [eventOf("csi", 10), eventOf("cs", 11)], origin: "observed", finality: t },
    { name: "review-b-unreadable-only", events: [unreadableEvents().u], origin: "observed", finality: t },
    { name: "review-b-amount-2-to-128", events: [unreadableEvents().ua], origin: "observed", finality: t },
    { name: "t0-asserted", events: [eventOf("cs", 10)], origin: "asserted", finality: t },
    { name: "t1-no-events", events: [], origin: "observed", finality: t },
    { name: "owner-clean-refund", events: [eventOf("o", 101), eventOf("cr", 102)], origin: "observed", finality: t },
    { name: "owner-clean-refund-rpc", events: [eventOf("o", 101), eventOf("cr", 102)], origin: "observed", finality: "RPC_REPORTED" },
    { name: "owner-refund-after-bare-close", events: [eventOf("o", 101), eventOf("c", 102), eventOf("cr", 103)], origin: "observed", finality: t },
    { name: "owner-settle-after-expired", events: [eventOf("o", 101), eventOf("cs", 102)], origin: "observed", finality: t },
    { name: "owner-refund-on-expired-open-view", events: [eventOf("or", 101)], origin: "observed", finality: t },
  ];
}
