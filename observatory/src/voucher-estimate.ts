// Offline hypothetical corrected voucher value, not a voucher balance or a chain assertion.
import { compareHeights, consecutiveHeights, isBoundedInteger } from "./height.js";
import { accountKey } from "./account-key.js";
import { readBlocks, type CostBlock, type CostEvent } from "./channel-cost/recordings.js";

export type Scenario = { cutoff: number | null; priceRawPerGn: string | null };
type Evidence = { height: number; hash: string; run: string; seq: number; event: number; field: string };
type Session = {
  channel: string | null; miner: string | null; agent: string | null;
  escrowRaw: string | null; aggregateGn: string | null;
  opened: Evidence | null; settled: Evidence | null;
  reason: string[]; scenarioRaw: string | null;
};
type Tally = { equal: number; different: number; unknownParty: number };
const uint = (v: unknown): string | null =>
  typeof v === "string" && /^(0|[1-9]\d{0,38})$/.test(v) && BigInt(v) < (1n << 128n) ? v : null;
const account = (v: unknown) => typeof v === "string" ? accountKey(v) : null;
const channelId = (v: unknown): string | null => typeof v === "string" && /^0x[0-9a-f]{64}$/.test(v) ? v : null;
const emptyTally = (): Tally => ({ equal: 0, different: 0, unknownParty: 0 });
function tally(t: Tally, s: Session) {
  if (s.miner === null || s.agent === null) t.unknownParty++;
  else if (s.miner === s.agent) t.equal++;
  else t.different++;
}
function evidence(b: CostBlock, e: CostEvent, field: string): Evidence {
  return { height: b.height, hash: b.hash, run: b.run, seq: b.seq, event: e.index, field };
}
function blank(channel: string | null): Session {
  return { channel, miner: null, agent: null, escrowRaw: null, aggregateGn: null,
    opened: null, settled: null, reason: [], scenarioRaw: null };
}
function priceOf(p: string | null): { numerator: bigint; denominator: bigint } | null {
  if (p === null) return null;
  const parts = p.split("/");
  if (parts.length < 1 || parts.length > 2) throw Error("price must be raw units per whole G_n, integer or numerator/denominator");
  const n = uint(parts[0]), d = uint(parts[1] ?? "1");
  if (n === null || d === null || BigInt(n) <= 0n || BigInt(d) <= 0n) throw Error("invalid positive scenario price");
  return { numerator: BigInt(n), denominator: BigInt(d) };
}
const amount = (n: bigint, d: bigint) => n % d === 0n ? String(n / d) : `${n}/${d}`;

export function voucherEstimate(input: readonly CostBlock[], scenario: Scenario) {
  if (scenario.cutoff !== null && !isBoundedInteger(scenario.cutoff)) throw Error("invalid scenario cutoff");
  const price = priceOf(scenario.priceRawPerGn);
  const blocks = new Map<number, CostBlock>();
  const hashes = new Set<string>();
  const genesis = input[0]?.genesis;
  for (const b of input) {
    if (!isBoundedInteger(b.height) || b.specName !== "flop-testnet" ||
        !genesis || b.genesis !== genesis) throw Error("recording lacks matching testnet block identity");
    const prior = blocks.get(b.height);
    if (prior !== undefined) {
      if (prior.hash !== b.hash || JSON.stringify(prior.events) !== JSON.stringify(b.events) ||
          prior.specVersion !== b.specVersion || prior.exactParent !== b.exactParent) throw Error("conflicting recorded block");
      continue;
    }
    if (hashes.has(b.hash)) throw Error("block hash repeated at another height");
    hashes.add(b.hash); blocks.set(b.height,b);
  }
  const ordered = [...blocks.values()].sort((a,b)=>compareHeights(a.height,b.height));
  const live = new Map<string,Session>();
  const sessions: Session[] = [];
  const numerators = new Map<Session,bigint>();
  let previous: number | null = null;
  for (const b of ordered) {
    if (previous !== null && !consecutiveHeights(previous, b.height)) for (const row of live.values()) row.reason.push("gap between recorded opening and closure");
    previous = b.height;
    const seen = new Set<number>();
    for (const e of [...b.events].sort((a,c)=>a.index-c.index)) {
      if (!isBoundedInteger(e.index) || seen.has(e.index)) throw Error("invalid or duplicate event index");
      seen.add(e.index);
      if (e.pallet !== "ComputeChannel") continue;
      const f = e.fields, channel = channelId(f.channel_id);
      if (e.event === "ChannelOpened") {
        const row = blank(channel);
        row.opened=evidence(b,e,"channel_id,escrow,miner,agent");
        row.escrowRaw=uint(f.escrow); row.miner=account(f.miner); row.agent=account(f.agent);
        if (channel === null) row.reason.push("missing channel identity");
        else {
          if (live.has(channel)) throw Error("conflicting openings without closure");
          live.set(channel,row);
        }
        sessions.push(row);
      } else if (e.event === "EscrowToppedUp") {
        const row=channel === null ? undefined : live.get(channel);
        if (row) row.reason.push("escrow changed; applicable escrow snapshot is not established");
      } else if (["Settled","TimedOutRefunded","DegradedRefunded","ForwardSettled","CertificateSettled"].includes(e.event)) {
        const existing=channel === null ? undefined : live.get(channel);
        const row=existing ?? blank(channel);
        if (!existing) { row.reason.push("no matching recorded opening"); sessions.push(row); }
        if (channel !== null) live.delete(channel);
        row.settled=evidence(b,e,"channel_id,aggregate_gn");
        if (e.event !== "Settled") row.reason.push("unsupported settlement event: "+e.event);
        else row.aggregateGn=uint(f.aggregate_gn);
        if (scenario.cutoff === null) row.reason.push("cutoff not supplied");
        else if (compareHeights(b.height, scenario.cutoff) > 0) row.reason.push("after scenario cutoff");
        if (price === null) row.reason.push("scenario price not supplied");
        if (row.miner === null || row.agent === null) row.reason.push("party missing");
        if (row.escrowRaw === null || row.aggregateGn === null) row.reason.push("escrow or aggregate_gn missing");
        if (row.reason.length === 0 && price && row.escrowRaw !== null && row.aggregateGn !== null) {
          const esc=BigInt(row.escrowRaw)*price.denominator, compute=BigInt(row.aggregateGn)*price.numerator;
          const value=esc<compute?esc:compute;
          numerators.set(row,value); row.scenarioRaw=amount(value,price.denominator);
        }
      }
    }
  }
  for (const row of sessions) if (row.settled === null) row.reason.push("no supported recorded closure");
  const totals = new Map<string,{ known: bigint; unknownAmounts:number; sessions:number; tally:Tally }>();
  const all=emptyTally(); let unattributed=0;
  for (const row of sessions) {
    tally(all,row);
    if (row.miner === null) {unattributed++;continue;}
    const total=totals.get(row.miner) ?? {known:0n,unknownAmounts:0,sessions:0,tally:emptyTally()};
    total.sessions++; tally(total.tally,row);
    const n=numerators.get(row);
    if (n===undefined) total.unknownAmounts++; else total.known+=n;
    totals.set(row.miner,total);
  }
  const miners=[...totals.entries()].sort(([a],[b])=>a.localeCompare(b)).map(([miner,t])=>({
    miner,sessions:t.sessions,...t.tally,unknownAmounts:t.unknownAmounts,
    knownSubtotalRaw:t.sessions === t.unknownAmounts ? null : amount(t.known,price?.denominator??1n),
    officialTotalRaw:null,
  }));
  return { status:"hypothetical scenario only", officialTotalRaw:null, scenario,
    assumptions:"Use ChannelOpened.escrow and Settled.aggregate_gn as candidate inputs, whole G_n, price in raw units per G_n, inclusive settlement-height cutoff; official G_n linkage, price, escrow snapshot, eligibility and rounding not established.",
    coverage:{first:ordered[0]?.height??null,last:ordered.at(-1)?.height??null,recordedBlocks:ordered.length,
      finality:"not proved by the supplied recordings", completeTotal:"UNKNOWN"},
    tally:all,unattributedSessions:unattributed,sessions,miners };
}

export function readVoucherEstimate(dir: string, scenario: Scenario) {
  return voucherEstimate(readBlocks(dir),scenario);
}
