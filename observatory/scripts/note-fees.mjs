import { groupEventsByExtrinsic } from "../dist/extrinsic-events.js";
import { units } from "../dist/units.js";
import { requireFact } from "./note-recordings.mjs";

const kinds = {
  opened: ["ComputeChannel.ChannelOpened", "ComputeChannel.CalibrationSnapshotted"],
  timeout: ["ComputeChannel.TimedOutRefunded"],
  settled: ["ComputeChannel.ValidatorFeeAccrued", "ComputeChannel.AuditFeeEarmarked", "ComputeChannel.Settled"],
  evidence: ["ComputeChannel.SessionEvidenceRegistered"],
  transfer: ["Balances.Transfer"],
};
const bookkeeping = new Set(["Balances.Withdraw", "Balances.Deposit", "TransactionPayment.TransactionFeePaid",
  "System.ExtrinsicSuccess"]);
const nameOf = event => event.pallet + "." + event.event;
const amount = value => ({ raw: value.toString(), FLOP: units(value) });

function kindOf(events) {
  const domain = events.map(nameOf).filter(name => !bookkeeping.has(name));
  if (domain.length === 1 && domain[0] === "Balances.Transfer") return "transfer";
  if (domain.join(" ") === "DaRegistry.BlobRegistered ComputeChannel.SessionEvidenceRegistered") return "evidence";
  // Channel phases may emit transfers and voucher issues as part of the same payment.
  const channel = domain.filter(name => name !== "Balances.Transfer" && name !== "Ledger.Issued" && name !== "Assets.Issued");
  return Object.keys(kinds).find(kind => kind !== "transfer" &&
    channel.length === kinds[kind].length && channel.every((name, i) => name === kinds[kind][i]));
}

export function analyzeFees(blocks) {
  const examples = { before: new Map(), after: new Map() };
  const evidence = { before: [], after: [] };
  for (const block of blocks) {
    const groups = groupEventsByExtrinsic(block.events, block.height, undefined, block.callCount);
    for (const [extrinsic, events] of [...groups].sort(([a], [b]) => a - b)) {
      const kind = kindOf(events);
      if (!kind || events.some(e => nameOf(e) === "System.ExtrinsicFailed")) continue;
      const source = block.source + " block " + block.height + " extrinsic " + extrinsic;
      function one(matches, name) {
        requireFact(matches.length === 1, source + ": expected one " + name);
        return matches[0];
      }
      one(events.filter(e => nameOf(e) === "System.ExtrinsicSuccess"), "successful outcome");
      const fee = one(events.filter(e => nameOf(e) === "TransactionPayment.TransactionFeePaid"), "fee event");
      const actual = BigInt(fee.fields.actual_fee), tip = BigInt(fee.fields.tip);
      requireFact(actual >= tip, source + ": fee below tip");
      const row = { height: block.height, hash: block.hash, extrinsic, feeEvent: fee.index,
        source: block.source, seq: block.seq, events: events.map(e => [e.index, nameOf(e)]),
        actualFee: amount(actual), tip: amount(tip), excludingTip: amount(actual - tip) };
      if (kind === "evidence") {
        const payer = fee.fields.who;
        const own = (e, name) => nameOf(e) === name && e.fields.who === payer;
        const withdrawal = one(events.filter(e => own(e, "Balances.Withdraw")), "payer withdrawal");
        const refund = one(events.filter(e => own(e, "Balances.Deposit")), "payer refund");
        const withdrawn = BigInt(withdrawal.fields.amount), refunded = BigInt(refund.fields.amount);
        requireFact(withdrawn - refunded === actual, source + ": withdrawal minus refund differs from fee");
        Object.assign(row, { withdrawalEvent: withdrawal.index, refundEvent: refund.index,
          withdrawn: amount(withdrawn), refunded: amount(refunded), upfrontExcludingTip: amount(withdrawn - tip) });
        evidence[block.side].push(row);
      }
      const picks = examples[block.side];
      if (block.side === "before" || !picks.has(kind)) picks.set(kind, row);
    }
  }
  const fees = {};
  for (const kind of Object.keys(kinds)) {
    const before = examples.before.get(kind), after = examples.after.get(kind);
    requireFact(before && after, "no matching successful before/after pair for " + kind);
    fees[kind] = { before, after };
  }
  fees.upfront = Object.fromEntries(["before","after"].map(side => {
    const row = fees.evidence[side];
    return [side, { ...row, reported: row.upfrontExcludingTip }];
  }));
  function range(rows) {
    const values = rows.map(r => BigInt(r.upfrontExcludingTip.raw));
    const min = values.reduce((a,b) => a < b ? a : b), max = values.reduce((a,b) => a > b ? a : b);
    return { count: rows.length, minimum: rows[values.indexOf(min)], maximum: rows[values.indexOf(max)] };
  }
  const all = [...evidence.before, ...evidence.after];
  const finalFees = [...new Set(all.map(r => r.excludingTip.raw))].map(v => amount(BigInt(v)));
  return { fees, evidence: { before: range(evidence.before), after: range(evidence.after), count: all.length,
    withdrawalMinusRefundEqualsActualFee: all.length, finalFeesExcludingTip: finalFees } };
}
