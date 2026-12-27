// The miner board: one row per miner account, counted from the ComputeChannel events of one recorded window, read by
// the cost view's own reader (readBlocks). It reads the recording's files, and the shape file of each runtime the
// recording holds (observatory/shapes). It counts what the chain recorded and never grades a miner; what the chain does
// not say is UNKNOWN. Every count, the window facts' included, keeps the tape file, seq, event index and field it came
// from. Accounts: a miner's account shows on its row only when accountKey decodes it (trimmed, exact length), else the
// row shows WITHHELD (undecodable) and is counted; a buyer's account is never kept or printed, only counted (distinct
// payers, self paid channels); and every account the caller lists as ours is withheld from every row and counted, never
// named. A miner that also paid in the window is a buyer, so its row is withheld too, and counted apart. Accounts are
// compared by their public key, so one account written in another case, with surrounding space or under another SS58
// prefix is still the same account and one row. Nothing
// here knows whose an account is, so the list of ours is the caller's, and it is required: there is no default.
import { readFileSync } from "node:fs";
import { basename } from "node:path";
import { type CostBlock, type CostEvent, readBlocks } from "./channel-cost/recordings.js";
import { headLine, readFinalityWindow, strictDisclosure } from "./channel-cost/recordings.js";
import { eventsInBlock } from "./extrinsic-events.js";
import { own } from "./own.js";
import { accountKey, identity, SS58_SHAPE } from "./account-key.js";

export const QUALITY = "UNKNOWN (the chain records settlement, not answer quality)";
export const UNIT = "Amounts in raw test FLOP units, as recorded. Raw units per FLOP: UNKNOWN.";
export const UNDECODABLE = "WITHHELD (undecodable)";

export interface Source { file: string; seq: number; height: number; event: number; field: string }
export const FACTS = ["settledMinerUnknown", "timedOutMinerUnknown", "askedNoOutcomeDeadlinePassed"] as const;
export type Fact = (typeof FACTS)[number];
const COUNTS = ["opened", "openedFromAsk", "asked", "askedOpened", "askedExpired", "askedPending", "expiredAskedBefore",
  "settled", "cooperative", "timedOutRefunded", "openAtEnd", "capacityRateSet"] as const;
type Count = (typeof COUNTS)[number];
export type Row = { miner: string } & Record<Count, number> & {
  distinctPayers: number; selfPaidChannels: number; smallestEscrowRaw: string | null; largestEscrowRaw: string | null;
  resultQuality: string; sources: Record<Count | "distinctPayers" | "selfPaidChannels" | "escrow", Source[]>;
};

type At = { b: CostBlock; e: CostEvent };
const text = (e: CostEvent, k: string) => {
  const v = own(e.fields, k);
  if (typeof v !== "string") throw Error(`ComputeChannel.${e.event}.${k} is not recorded text`);
  return v;
};
const source = ({ b, e }: At, field: string): Source => ({ file: b.run + "/tape.jsonl", seq: b.seq, height: b.height, event: e.index, field });
const path = (e: CostEvent, k: string) => `ComputeChannel.${e.event}.${k}`;

const needOurs = (ours: unknown) => {
  if (!(ours instanceof Set)) throw Error("the board needs the list of ours: give an empty list when there is none");
  for (const a of ours) if (typeof a !== "string" || accountKey(a) === null) throw Error("the list of ours holds a value that is not an account the board reads");
};

export function boardOf(blocks: CostBlock[], recording: string, ours: ReadonlySet<string>) {
  needOurs(ours);
  if (!blocks.length) throw Error("no recorded block in the recording");
  blocks.forEach((b, i) => {
    if (i > 0 && b.height !== blocks.at(i - 1)!.height + 1) throw Error("the board needs a contiguous window: heights " + blocks.at(i - 1)!.height + " and " + b.height);
  });
  const first = blocks[0]!.height, last = blocks.at(-1)!.height;
  const events: At[] = [];
  for (const b of blocks) {
    for (const { event } of eventsInBlock(b.events, b.height)) {
      if (event.pallet === "ComputeChannel") events.push({ b, e: event });
    }
  }
  const byChannel = (name: string) => new Map(events.filter(({ e }) => e.event === name).map((x) => [text(x.e, "channel_id"), x]));
  const asks = byChannel("ForceOpenRequested"), opens = byChannel("ChannelOpened"), expiries = byChannel("ForceOpenExpired");
  const buyers = new Set<string>(), rows = new Map<string, Row>(), payers = new Map<string, Set<string>>(), selfPaid = new Map<string, Set<string>>(), escrows = new Map<string, bigint[]>();
  const row = (rawMiner: string): Row => {
    const id = identity(rawMiner);
    if (!rows.has(id)) {
      const r: Row = {
        miner: rawMiner.trim(), distinctPayers: 0, selfPaidChannels: 0, smallestEscrowRaw: null, largestEscrowRaw: null, resultQuality: QUALITY,
        sources: {
          distinctPayers: [], selfPaidChannels: [], escrow: [],
          opened: [], openedFromAsk: [], asked: [], askedOpened: [], askedExpired: [], askedPending: [],
          expiredAskedBefore: [], settled: [], cooperative: [], timedOutRefunded: [], openAtEnd: [], capacityRateSet: [],
        },
        opened: 0, openedFromAsk: 0, asked: 0, askedOpened: 0, askedExpired: 0, askedPending: 0,
        expiredAskedBefore: 0, settled: 0, cooperative: 0, timedOutRefunded: 0, openAtEnd: 0, capacityRateSet: 0,
      };
      rows.set(id, r); payers.set(id, new Set()); selfPaid.set(id, new Set()); escrows.set(id, []);
    }
    return rows.get(id)!;
  };
  const add = (r: Row, k: Count, s: Source) => {
    if (k === "opened") r.opened++;
    else if (k === "openedFromAsk") r.openedFromAsk++;
    else if (k === "asked") r.asked++;
    else if (k === "askedOpened") r.askedOpened++;
    else if (k === "askedExpired") r.askedExpired++;
    else if (k === "askedPending") r.askedPending++;
    else if (k === "expiredAskedBefore") r.expiredAskedBefore++;
    else if (k === "settled") r.settled++;
    else if (k === "cooperative") r.cooperative++;
    else if (k === "timedOutRefunded") r.timedOutRefunded++;
    else if (k === "openAtEnd") r.openAtEnd++;
    else r.capacityRateSet++;
    own(r.sources, k)!.push(s);
  };
  const facts = { settledMinerUnknown: 0, timedOutMinerUnknown: 0, askedNoOutcomeDeadlinePassed: 0, sources: { settledMinerUnknown: [], timedOutMinerUnknown: [], askedNoOutcomeDeadlinePassed: [] } as Record<Fact, Source[]> };
  const live = new Map<string, At>(), ended = new Set<string>();
  for (const at of events) {
    const { e } = at;
    if (e.event === "ChannelOpened" || e.event === "ForceOpenRequested") {
      const channel = text(e, "channel_id"), rawMiner = text(e, "miner"), miner = identity(rawMiner), agent = text(e, "agent"), r = row(rawMiner);
      payers.get(miner)!.add(identity(agent)); buyers.add(identity(agent)); r.sources.distinctPayers.push(source(at, path(e, "agent")));
      if (identity(agent) === identity(miner) && !selfPaid.get(miner)!.has(channel)) { selfPaid.get(miner)!.add(channel); r.sources.selfPaidChannels.push(source(at, path(e, "agent") + " equals " + path(e, "miner"))); }
      if (e.event === "ChannelOpened") {
        // A chain opens a channel id again only after it closed; an open of a channel still open refuses the window.
        if (live.has(channel)) throw Error(`${path(e, "channel_id")}: a channel opened twice in the window with no close between, at height ${at.b.height} event ${e.index}`);
        live.set(channel, at); ended.delete(channel);
        const escrow = text(e, "escrow");
        if (!/^(0|[1-9]\d*)$/.test(escrow)) throw Error(path(e, "escrow") + " is not a canonical integer");
        escrows.get(miner)!.push(BigInt(escrow)); r.sources.escrow.push(source(at, path(e, "escrow")));
        add(r, "opened", source(at, path(e, "miner")));
        if (asks.has(channel)) add(r, "openedFromAsk", source(at, path(e, "channel_id") + ", equal to a ForceOpenRequested.channel_id in the window"));
      } else {
        add(r, "asked", source(at, path(e, "miner")));
        const o = opens.get(channel), x = expiries.get(channel);
        if (o) add(r, "askedOpened", source(at, `${path(e, "channel_id")}, opened at height ${o.b.height} event ${o.e.index}`));
        else if (x) add(r, "askedExpired", source(at, `${path(e, "channel_id")}, expired at height ${x.b.height} event ${x.e.index}`));
        else {
          add(r, "askedPending", source(at, `${path(e, "channel_id")}, no ChannelOpened or ForceOpenExpired of it in the window`));
          const deadline = e.fields.ack_deadline;
          if (typeof deadline !== "number" || !Number.isSafeInteger(deadline) || deadline < 0) throw Error(path(e, "ack_deadline") + " is not a recorded height");
          if (deadline <= last) {
            facts.askedNoOutcomeDeadlinePassed++;
            facts.sources.askedNoOutcomeDeadlinePassed.push(source(at, `${path(e, "ack_deadline")} ${deadline}, at or before the last height ${last}`));
          }
        }
      }
    } else if (e.event === "ForceOpenExpired") {
      const channel = text(e, "channel_id"), r = row(text(e, "miner"));
      if (!asks.has(channel)) add(r, "expiredAskedBefore", source(at, path(e, "miner") + ", with no ForceOpenRequested of its channel_id in the window"));
    } else if (e.event === "Settled" || e.event === "TimedOutRefunded") {
      const channel = text(e, "channel_id"), o = live.get(channel);
      // cooperative is the event's field as recorded. A close that does not record it true or false refuses
      // the window, as any field not recorded does; it is never counted as not cooperative.
      if (e.event === "Settled" && typeof e.fields.cooperative !== "boolean") throw Error(path(e, "cooperative") + " is not recorded true or false");
      // A close joins the open before it. A chain closes a channel once per open, so a second close with no open
      // between refuses the window, as a field not recorded does; it is never counted twice.
      if (ended.has(channel)) throw Error(`${path(e, "channel_id")}: a channel closed twice in the window with no open between, at height ${at.b.height} event ${e.index}`);
      live.delete(channel); ended.add(channel);
      if (!o) {
        const k = e.event === "Settled" ? "settledMinerUnknown" : "timedOutMinerUnknown";
        if (k === "settledMinerUnknown") facts.settledMinerUnknown++; else facts.timedOutMinerUnknown++;
        own(facts.sources, k)!.push(source(at, path(e, "channel_id") + ", with no ChannelOpened of it earlier in the window"));
        continue;
      }
      const r = row(text(o.e, "miner")), s = source(at, `${path(e, "channel_id")}, joined to ComputeChannel.ChannelOpened.channel_id at height ${o.b.height} event ${o.e.index}`);
      if (e.event === "TimedOutRefunded") add(r, "timedOutRefunded", s);
      else {
        add(r, "settled", s);
        if (e.fields.cooperative === true) add(r, "cooperative", { ...s, field: path(e, "cooperative") + " true" });
      }
    } else if (e.event === "CapacityReservationRateSet") add(row(text(e, "miner")), "capacityRateSet", source(at, path(e, "miner")));
  }
  for (const o of live.values()) add(rows.get(identity(text(o.e, "miner")))!, "openAtEnd", source(o, path(o.e, "channel_id") + ", with no Settled or TimedOutRefunded of it in the window"));
  for (const [id, r] of rows) {
    r.distinctPayers = payers.get(id)!.size; r.selfPaidChannels = selfPaid.get(id)!.size;
    const list = escrows.get(id)!;
    if (list.length) {
      r.smallestEscrowRaw = list.reduce((a, b) => (b < a ? b : a)).toString();
      r.largestEscrowRaw = list.reduce((a, b) => (b > a ? b : a)).toString();
    }
  }
  const mine = new Set([...ours].map(identity)), all = [...rows.values()];
  const isOurs = (r: Row) => mine.has(identity(r.miner)), isBuyer = (r: Row) => buyers.has(identity(r.miner));
  const shown = all.filter((r) => !isOurs(r) && !isBuyer(r));
  for (const r of shown) if (accountKey(r.miner) === null) r.miner = UNDECODABLE;
  const undecodable = shown.filter((r) => r.miner === UNDECODABLE).length;
  const withheld = { ours: all.filter(isOurs).length, buyers: all.filter((r) => !isOurs(r) && isBuyer(r)).length, undecodable };
  return { span: { recording, first, last, blocks: blocks.length }, unit: UNIT, resultQuality: QUALITY, facts, withheld, rows: shown };
}

export function minerBoard(dir: string, ours: ReadonlySet<string>) {
  needOurs(ours);
  return boardOf(readBlocks(dir), basename(dir), ours);
}

// The accounts of ours, one per line; blank lines and lines that start with "#" are left out. Every other line must be
// an account the board reads, SS58 or 64 hex digits; any other line refuses the list by its number, so a mistyped
// account cannot leave its row shown. The
// file is read and never printed.
export function readOurs(path: string): Set<string> {
  const out = new Set<string>();
  readFileSync(path, "utf8").split("\n").forEach((line, i) => {
    const l = line.trim();
    if (!l || l.startsWith("#")) return;
    if (accountKey(l) === null) throw Error(`line ${i + 1} of the list of ours is not an account` + (SS58_SHAPE.test(l) ? ": its SS58 checksum fails" : " the board reads"));
    out.add(l);
  });
  return out;
}

const COLUMNS: [string, (r: Row) => string | number][] = [
  ["miner", (r) => r.miner], ["opened", (r) => r.opened], ["of them acknowledging a force open asked in the window", (r) => r.openedFromAsk],
  ["force open asked in the window", (r) => r.asked], ["asked in the window, then opened", (r) => r.askedOpened],
  ["asked in the window, then expired", (r) => r.askedExpired], ["asked in the window, no outcome by its end", (r) => r.askedPending],
  ["force open expired, asked before the window", (r) => r.expiredAskedBefore], ["settled", (r) => r.settled], ["of them cooperative", (r) => r.cooperative],
  ["timed out and refunded", (r) => r.timedOutRefunded], ["open at the window's end", (r) => r.openAtEnd], ["distinct payers", (r) => r.distinctPayers],
  ["channels whose payer is the miner", (r) => r.selfPaidChannels], ["smallest escrow (raw units)", (r) => r.smallestEscrowRaw ?? "none opened"],
  ["largest escrow (raw units)", (r) => r.largestEscrowRaw ?? "none opened"], ["capacity rate set", (r) => r.capacityRateSet], ["result quality", (r) => r.resultQuality],
];

export function renderBoard(b: ReturnType<typeof boardOf>) {
  const w = `heights ${b.span.first} to ${b.span.last}`;
  return [
    `Recording ${b.span.recording}, ${w} (${b.span.blocks} recorded blocks). ${b.unit}`,
    `Result quality: ${b.resultQuality}`,
    `Settled, channel opened before the window, miner UNKNOWN: ${b.facts.settledMinerUnknown}`,
    `Timed out, channel opened before the window, miner UNKNOWN: ${b.facts.timedOutMinerUnknown}`,
    `Asked in the window, no outcome, ack_deadline at or before the last height: ${b.facts.askedNoOutcomeDeadlinePassed}`,
    "Who is behind an account: UNKNOWN. Whether this window is typical: UNKNOWN. Anything outside the window: UNKNOWN.",
    `Rows withheld, accounts of ours: ${b.withheld.ours}`,
    `Rows withheld, miners that also paid in the window: ${b.withheld.buyers}`,
    `Accounts withheld, undecodable: ${b.withheld.undecodable}`,
    ["recording", "span", ...COLUMNS.map(([h]) => h)].join("\t"),
    ...b.rows.map((r) => [b.span.recording, w, ...COLUMNS.map(([, f]) => f(r))].join("\t")),
  ].join("\n");
}

export function sourcesFor(b: ReturnType<typeof boardOf>, miner: string) {
  const key = accountKey(miner);
  const row = key === null ? undefined : b.rows.find((r) => accountKey(r.miner) === key);
  if (!row) throw Error("no row for that miner in the recording");
  return row.sources;
}

export function factSourcesFor(b: ReturnType<typeof boardOf>, fact: string): Partial<Record<Fact, Source[]>> {
  if (!(FACTS as readonly string[]).includes(fact)) throw Error("no window fact of that name; expected one of " + FACTS.join(", "));
  const list = own(b.facts.sources, fact)!;
  if (fact === "settledMinerUnknown") return { settledMinerUnknown: list };
  if (fact === "timedOutMinerUnknown") return { timedOutMinerUnknown: list };
  return { askedNoOutcomeDeadlinePassed: list };
}

export function renderSources(sources: Record<string, Source[]>) {
  return Object.entries(sources).flatMap(([k, list]) => list.map((s) => `${k}\t${s.file} seq ${s.seq}\theight ${s.height} event ${s.event}\t${s.field}`)).join("\n");
}

// Strict finality: a count per miner account would name a payee, so the strict views hold window
// facts only, and no account.

/**
 * How many of the window's blocks match, miss or have no chain. Each is an exact count, unless no
 * block has a chain: then none was judged, and how many match or miss is UNKNOWN, never 0.
 */
export function strictBoard(dir: string) {
  const { observation, blocks } = readFinalityWindow(dir);
  const count = (match: boolean | null) => blocks.filter((b) => b.atOrUnderFinalizedHead === match).length;
  const noChain = count(null), judged = noChain < blocks.length;
  return {
    schema: "flop-observatory/miner-board-strict@1",
    finality: observation,
    disclosure: strictDisclosure(),
    status: "UNKNOWN",
    // One recording, so it needs no label. Its folder name is the caller's text and could word an outcome.
    span: { first: blocks[0]!.height, last: blocks.at(-1)!.height, blocks: blocks.length },
    headerMatch: {
      linked: judged ? count(true) : "UNKNOWN",
      notLinked: judged ? count(false) : "UNKNOWN",
      noChain,
    },
  };
}

export function renderStrictBoard(b: ReturnType<typeof strictBoard>): string {
  return [
    headLine(b.finality),
    b.disclosure,
    `Heights ${b.span.first} to ${b.span.last} (${b.span.blocks} recorded blocks).`,
    `status: ${b.status}`,
    `header match linked: ${b.headerMatch.linked}`,
    `header match not linked: ${b.headerMatch.notLinked}`,
    `header match no chain: ${b.headerMatch.noChain}`,
  ].join("\n");
}

/**
 * Where each block's header match comes from. A source request names a miner or a window fact as
 * the default view does; strict finality answers neither, and lists the blocks instead.
 */
export function strictSources(dir: string, miner: string | undefined, fact: string | undefined) {
  if (miner !== undefined && accountKey(miner) === null) throw Error("--sources takes a miner account");
  if (fact !== undefined && !(FACTS as readonly string[]).includes(fact)) throw Error("no window fact of that name; expected one of " + FACTS.join(", "));
  const { observation, blocks } = readFinalityWindow(dir);
  return {
    finality: observation,
    disclosure: strictDisclosure(),
    status: "UNKNOWN",
    blocks: blocks.map((b) => ({
      height: b.height,
      atOrUnderFinalizedHead: b.atOrUnderFinalizedHead,
      reason: b.reason,
      source: { run: b.run, file: "tape.jsonl", seq: b.seq },
    })),
  };
}

export function renderStrictSources(s: ReturnType<typeof strictSources>): string {
  return [
    "finality: " + headLine(s.finality),
    s.disclosure,
    `status: ${s.status}`,
    ...s.blocks.map((b) => `header match\trun ${b.source.run} ${b.source.file} seq ${b.source.seq}\theight ${b.height}\t${b.atOrUnderFinalizedHead}`),
  ].join("\n");
}
