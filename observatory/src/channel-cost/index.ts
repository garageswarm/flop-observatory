// The channel cost view: what one compute channel cost, from saved recordings only. It joins the events of a
// channel to the fee events of the same extrinsic, and says what it could not see. UNKNOWN is never 0.
import { groupEventsByExtrinsic } from "../extrinsic-events.js";
import { assessWallet, observedStep, type WalletStep } from "./wallet.js";
import type { CostBlock, CostEvent } from "./recordings.js";

export { readBlocks, readJoinedWalletBlocks } from "./recordings.js";
export type { CostBlock, CostEvent } from "./recordings.js";

interface Party {
  account: string;
  roles: Set<string>;
  fees: bigint;
  received: bigint | null;
}

const unknown = "This level is UNKNOWN. UNKNOWN is never 0.";
const limits =
  "What this view cannot know: blocks not in the recordings, calls it cannot decode, costs off chain. The recordings come from one RPC node: they show what that node answered, not what the network agreed. UNKNOWN is never 0.";
const netLabel = "Net of the fees seen in these blocks, from received and fees seen in the recorded blocks.";

function requiredText(value: unknown): string {
  if (typeof value !== "string") throw Error("missing decoded event field");
  return value;
}

// An amount is a canonical integer, as the payment check reads one (src/payment-check.ts raw). Any other spelling of a
// number (a sign, a leading zero, a space, hex) is no amount this view sums: UNKNOWN, with why.
const canonical = (amount: string): boolean => /^(0|[1-9]\d*)$/.test(amount);
const notCanonical = "amount is not a canonical integer";

export function view(blocks: readonly CostBlock[], channel: string, wallet?: bigint) {
  if (!/^0x[0-9a-f]{64}$/.test(channel)) throw Error("expected a 32-byte channel id");
  const seen = new Set();
  const heights = new Set();
  const transactions = [];
  const walletSteps: WalletStep[] = [];
  const settlements = [];
  const escrowEvents = [];
  const parties = new Map<string, Party>();
  const counts = { fees: 0, channelPhase: 0, channelId: 0 };
  let missing = 0;
  let unattributed: bigint | null = 0n;
  // A fee of a phase that names this channel but is not this channel's alone: whose it is, is unknown, so every
  // party's fees seen, and its net, are unknown, never 0.
  // Every reason an account's receipt is UNKNOWN, kept whole: a later reason never erases an earlier one.
  const receiptGaps = new Map<string, Set<string>>();
  const gap = (addr: string, reason: string) => {
    if (!receiptGaps.has(addr)) receiptGaps.set(addr, new Set());
    receiptGaps.get(addr)!.add(reason);
  };
  // A claim that names no account of its role, where no party of that role is seen, is placed on no party. It is
  // printed on its own line, its receipt UNKNOWN with why, never dropped.
  const unplaced: { height: number; phase: number; eventIndex: number; event: string; role: string; amount: string | null; reason: string }[] = [];
  const feeGaps = new Set<string>();
  function party(account: string, role: string) {
    if (!parties.has(account)) parties.set(account, { account, roles: new Set<string>(), fees: 0n, received: null });
    const p = parties.get(account)!;
    if (role !== "payer") p.roles.add(role);
    return p;
  }
  for (const block of blocks) {
    if (seen.has(block.hash) || heights.has(block.height)) throw Error("duplicate block or conflicting height");
    seen.add(block.hash);
    heights.add(block.height);
    const phases = groupEventsByExtrinsic(block.events, block.height);
    for (const e of block.events) {
      // The view reads one unit, the decoder's raw base units. An event that names a unit of its own is refused whole.
      if (Object.hasOwn(e.fields, "amount_unit")) {
        throw Error(`block ${block.height}: event ${e.pallet}.${e.event} carries an amount_unit field, and a unit it names is not the unit this view reads (the decoder's raw base units). Refused whole.`);
      }
    }
    for (const [phase, events] of phases) {
      const cc = events.filter((e) => e.pallet === "ComputeChannel");
      const ids = new Set(cc.map((e) => e.fields.channel_id).filter(Boolean));
      // A channel event with no channel id may be another channel's: its phase is mixed, as one with another id is.
      const bare = cc.some((e) => !e.fields.channel_id);
      const selected = ids.has(channel);
      const single = ids.size === 1 && !bare;
      // A fee whose actual_fee is not a canonical integer has no amount: null in the JSON, with why, as the text says.
      const fees: { payer: string; amount: string | null; tip: unknown; eventIndex: number; reason?: string }[] = [];
      for (const e of events.filter((e) => e.pallet === "TransactionPayment" && e.event === "TransactionFeePaid")) {
        counts.fees++;
        if (cc.length) counts.channelPhase++;
        if (single) counts.channelId++;
        const f = e.fields;
        const payer = requiredText(f.who);
        const actual = requiredText(f.actual_fee);
        if (!single) {
          missing++;
          unattributed = unattributed === null || !canonical(actual) ? null : unattributed + BigInt(actual);
          if (selected) feeGaps.add("fee in a phase without a unique channel");
        }
        if (selected && single) {
          if (canonical(actual)) party(payer, "payer").fees += BigInt(actual);
          else {
            party(payer, "payer");
            feeGaps.add("fee amount is not a canonical integer");
          }
          fees.push({ payer, amount: canonical(actual) ? actual : null, tip: f.tip, eventIndex: e.index, ...(canonical(actual) ? {} : { reason: notCanonical }) });
        }
      }
      if (!selected) continue;
      if (!fees.length && !events.some(e => e.pallet === "TransactionPayment" && e.event === "TransactionFeePaid")) {
        feeGaps.add("missing TransactionFeePaid in a selected phase");
      }
      const named = cc.filter((e) => e.fields.channel_id === channel);
      if (wallet !== undefined) walletSteps.push(observedStep(block, phase, events, named, single));
      const location = { height: block.height, hash: block.hash, phase, run: block.run, seq: block.seq };
      transactions.push({ ...location, events: named.map((e) => ({ name: e.event, index: e.index })), fees, signer: null, call: null });
      // A transfer answers at most one named event: once it is taken, the next event that would match it has no
      // payment seen, so its payment stays unknown.
      const taken = new Map<CostEvent, Set<string>>();
      for (const e of named) {
        if (typeof e.fields.miner === "string") party(e.fields.miner, "miner");
        if (typeof e.fields.agent === "string") party(e.fields.agent, "agent");
        if (e.event === "ValidatorFeeAccrued" && single) party(requiredText(e.fields.fee_account), "validator fee account");
      }
      for (const e of named) {
        const deposited = e.event === "ChannelOpened" ? e.fields.escrow : e.event === "EscrowToppedUp" ? e.fields.added : undefined;
        if (typeof deposited === "string") escrowEvents.push({ ...location, eventIndex:e.index, event:e.event, amount:deposited });
        if (e.event === "Settled" || e.event === "ValidatorFeeAccrued" || e.event === "AuditFeeEarmarked" || "refunded" in e.fields) {
          settlements.push({ ...location, eventIndex: e.index, event: e.event, fields: e.fields });
        }
        if (!single) continue;
        let amount: string;
        let account: string | undefined;
        let role: string;
        if (e.event === "Settled") {
          amount = requiredText(e.fields.miner_paid);
          role = "miner";
        } else if (e.event === "ValidatorFeeAccrued") {
          amount = requiredText(e.fields.amount);
          account = requiredText(e.fields.fee_account);
          role = "validator fee account";
        } else if ("refunded" in e.fields) {
          amount = requiredText(e.fields.refunded);
          role = "agent";
        } else continue;
        const known = [...parties.values()].filter((p) => p.roles.has(role)).map((p) => p.account);
        if (!account && !known.length) {
          const reasons = [`no ${role} account is named in these blocks`, ...(canonical(amount) ? [] : [notCanonical])];
          unplaced.push({ height: block.height, phase, eventIndex: e.index, event: e.event, role, amount: canonical(amount) ? amount : null, reason: reasons.join(", ") });
          continue;
        }
        // A claim's amount is a canonical integer, or it is no amount this view sums, even where a transfer spells it
        // the same: UNKNOWN, with why.
        if (!canonical(amount)) {
          for (const addr of account ? [account] : known) gap(addr, notCanonical);
          continue;
        }
        const transfers = events.filter(
          (t) => !taken.has(t) && t.pallet === "Balances" && t.event === "Transfer" && Boolean(block.escrowAccount) && t.fields.from === block.escrowAccount && t.fields.from !== t.fields.to && t.fields.amount === amount && (account ? t.fields.to === account : known.length === 1 && t.fields.to === known[0]),
        );
        if (transfers.length === 1) {
          taken.set(transfers[0]!, new Set([role]));
          const p = party(requiredText(transfers[0]!.fields.to), role);
          p.received = (p.received ?? 0n) + BigInt(amount);
        } else {
          for (const addr of account ? [account] : known) {
            // Distinct roles may describe the same receipt at account scope.
            // A second claim for the same role still needs its own transfer.
            const shared = [...taken].find(([t,roles]) =>
              t.fields.to === addr && t.fields.amount === amount && !roles.has(role));
            if (shared) {
              shared[1].add(role);
              continue;
            }
            gap(addr, block.escrowAccount ? "missing unique escrow transfer" : "runtime escrow account unavailable");
          }
        }
      }
    }
  }
  const genesis = new Set(blocks.map(b => b.genesis));
  if (genesis.size > 1) throw Error("conflicting genesis in cost blocks");
  const decoding = blocks.map(b => ({
    height: b.height, exactParent: b.exactParent, metadata: b.metadataSource ?? null,
    specName: b.specName ?? null, specVersion: b.specVersion ?? null,
  }));
  return {
    channel,
    ...(wallet === undefined ? {} : { wallet: assessWallet(wallet, walletSteps) }),
    coverage: { blocks: seen.size, exactParent: blocks.filter((b) => b.exactParent).length, headerRehashed: false, genesis: blocks[0]?.genesis ?? null, decoding },
    counts,
    transactions,
    settlements,
    escrowEvents,
    unattributed: { count: missing, amount: unattributed === null ? null : String(unattributed) },
    unplaced,
    parties: [...parties.values()].map((p) => {
      const reasons = [...(receiptGaps.get(p.account) ?? [])].sort();
      const unproved = reasons.length > 0;
      return {
        account: p.account,
        role: p.roles.size > 1 ? null : [...p.roles][0] ?? "payer",
        roleReason: p.roles.size > 1 ? "recordings name multiple roles for this account" : null,
        received: unproved ? null : p.received?.toString() ?? null,
        receiptReason: unproved ? reasons.join(", ") : null,
        feesSeen: feeGaps.size ? null : String(p.fees),
        feesSeenScope: `in these ${seen.size} recorded blocks`,
        net: unproved || p.received === null || feeGaps.size ? null : String(p.received - p.fees),
      };
    }),
    evidence: { event: transactions.length ? "An event seen in a recorded block." : unknown, storage: unknown, consensus: unknown },
    feeReason: [...feeGaps].sort().join(", ") || null,
    netLabel,
    limits,
  };
}

export function render(r: ReturnType<typeof view>) {
  const lines = [r.channel, r.coverage.blocks + " recorded blocks. Amounts in raw test FLOP units. Raw units per FLOP: UNKNOWN.", r.evidence.event];
  lines.push("Genesis: " + (r.coverage.genesis ?? "UNKNOWN"));
  for (const b of r.coverage.decoding) {
    const source = b.metadata ? b.metadata.run + "/tape.jsonl seq " + b.metadata.seq + " at " + b.metadata.at : "UNKNOWN";
    lines.push("Block " + b.height + " runtime " + (b.specName ?? "UNKNOWN") + " " + (b.specVersion ?? "UNKNOWN")
      + " · " + (b.exactParent ? "exact parent" : "fallback") + " metadata: " + source);
  }
  for (const t of r.transactions) {
    lines.push(
      t.height + " #" + t.phase + " " + t.events.map((e) => e.name).join(", "),
      "  " + (t.fees.map((f) => f.payer + " paid " + (f.amount ?? "UNKNOWN (" + f.reason + ")")).join(", ") || "Fee UNKNOWN (no uniquely attributable TransactionFeePaid)") + " · " + t.run + "/tape.jsonl seq " + t.seq,
    );
  }
  for (const e of r.escrowEvents) lines.push(e.event + " escrow " + e.amount + " raw · " + e.run + "/tape.jsonl seq " + e.seq + " event " + e.eventIndex);
  for (const s of r.settlements) lines.push(s.event + " " + JSON.stringify(s.fields));
  for (const u of r.unplaced) {
    lines.push(u.role + " account UNKNOWN · received UNKNOWN (" + u.reason + ") · " + u.event + " " + (u.amount ?? "amount UNKNOWN") + " at " + u.height + " #" + u.phase + " event " + u.eventIndex);
  }
  lines.push(r.netLabel);
  for (const p of r.parties) {
    lines.push((p.role ?? "role UNKNOWN (" + p.roleReason + ")") + " " + p.account + " · received " + (p.received ?? (p.receiptReason && r.feeReason ? "UNKNOWN (" + p.receiptReason + ")" : "UNKNOWN")) + " · fees seen " + p.feesSeenScope + " " + (p.feesSeen ?? "UNKNOWN") + " · net " + (p.net ?? "UNKNOWN") + (r.feeReason ? " (" + r.feeReason + ")" : p.received === null ? " (" + (p.receiptReason ?? "no uniquely matched receipt") + ")" : ""));
  }
  lines.push(
    "Fees without a unique channel: " + r.unattributed.count + " totaling " + (r.unattributed.amount ?? "UNKNOWN (a fee amount is not a canonical integer)"),
    "Header hash check: UNKNOWN. Exact-parent metadata reads: " + r.coverage.exactParent + "/" + r.coverage.blocks,
    r.evidence.storage,
    r.evidence.consensus,
    r.limits,
  );
  return lines.join("\n");
}
