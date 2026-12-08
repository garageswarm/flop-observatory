// Affordability for the recorded extrinsics of one channel. All arithmetic uses raw integers.
import { own } from "../own.js";
import type { CostBlock, CostEvent } from "./recordings.js";

function raw(value: unknown): bigint | null {
  if (typeof value !== "string" || !/^(0|[1-9]\d{0,38})$/.test(value)) return null;
  const amount = BigInt(value);
  return amount < 1n << 128n ? amount : null;
}

export function walletAmount(input: string): bigint {
  const value = raw(input);
  if (value === null) throw Error("--wallet needs a canonical unsigned u128 in raw units");
  return value;
}

const lifecycle = new Set(["ChannelOpened", "TimedOutRefunded", "Settled", "ForceOpenRequested", "ForceOpenExpired", "EscrowToppedUp"]);
export const isWalletLifecycle = (name: string) => lifecycle.has(name);
const companion = new Set(["CalibrationSnapshotted", "ChannelFeeProfilePinned", "AssuranceClassPinned", "ValidatorFeeAccrued", "AuditFeeEarmarked"]);

function member(value: unknown, name: string) {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? own(value, name) : undefined;
}

export function observedStep(block: CostBlock, phase: number, events: CostEvent[], channelEvents: CostEvent[], single: boolean) {
  const steps = channelEvents.filter(e => isWalletLifecycle(e.event));
  const offers = channelEvents.filter(e => e.event === "OfferAccepted");
  const acceptedOffer = steps[0]?.event === "ChannelOpened" && offers.length === 1 ? offers[0] : undefined;
  if (!single || steps.length > 1 || (steps.length === 1 && channelEvents.some(
    e => e !== steps[0] && e !== acceptedOffer && !companion.has(e.event))))
    throw Error(`block ${block.height} extrinsic ${phase}: mixed channel or step events; wallet fee attribution refused`);
  const e = steps[0] ?? channelEvents[0]!;
  const reasons: string[] = [];
  if (!steps.length) reasons.push("channel event outside the wallet steps");
  const terms = block.walletTerms;
  if (terms?.multiplier.raw == null) reasons.push("multiplier: " + (terms?.multiplier.reason ?? "no exact-parent read"));
  if (terms?.deposit.raw == null) reasons.push("existential deposit: " + (terms?.deposit.reason ?? "no exact-parent constant"));
  const paid = events.filter(x => x.pallet === "TransactionPayment" && x.event === "TransactionFeePaid");
  const feeEvent = paid.length === 1 ? paid[0] : undefined;
  const actual = raw(feeEvent?.fields.actual_fee), tip = raw(feeEvent?.fields.tip);
  const fee = actual !== null && tip !== null && tip <= actual ? actual - tip : null;
  if (fee === null) reasons.push("missing or ambiguous fee excluding tip");
  const outcomes = events.filter(x => x.pallet === "System" && (x.event === "ExtrinsicSuccess" || x.event === "ExtrinsicFailed"));
  const success = outcomes.length === 1 && outcomes[0]?.event === "ExtrinsicSuccess" ? outcomes[0] : undefined;
  const weight = member(success?.fields.dispatch_info, "weight");
  const refTime = raw(member(weight, "ref_time")), proofSize = raw(member(weight, "proof_size"));
  if (refTime === null || proofSize === null) reasons.push("missing successful dispatch weight");
  const locks = ["ChannelOpened", "ForceOpenRequested", "EscrowToppedUp"].includes(e.event);
  const refunds = ["TimedOutRefunded", "ForceOpenExpired"].includes(e.event);
  const locked = locks ? raw(e.event === "EscrowToppedUp" ? e.fields.added : e.fields.escrow) : null;
  const refund = refunds ? raw(e.fields.refunded) : null;
  if (locks && locked === null) reasons.push("missing escrow amount");
  if (refunds && refund === null) reasons.push("missing refund amount");
  return { event: e.event, label: "the extrinsic that emitted " + e.event, upperBound: true,
    height: block.height, hash: block.hash, phase, eventIndex: e.index, source: block.run + "/tape.jsonl seq " + block.seq,
    terms: terms ?? null, feeEvent: feeEvent?.index ?? null, weightEvent: success?.index ?? null,
    weight: refTime === null || proofSize === null ? null : { refTime: String(refTime), proofSize: String(proofSize) },
    feeExcludingTipRaw: fee?.toString() ?? null, escrowLockedRaw: locked?.toString() ?? null,
    refundReportedRaw: refund?.toString() ?? null, reasons };
}

export type WalletStep = ReturnType<typeof observedStep>;
type Decision = "YES" | "NO" | "UNKNOWN";

export function assessWallet(amount: bigint, observed: WalletStep[]) {
  let spent = 0n, completeInputs = true, affordable = true;
  let state: "start" | "requested" | "open" | "closed" = "start";
  const steps = observed.sort((a, b) => a.height - b.height || a.phase - b.phase).map(step => {
    const reasons = [...step.reasons];
    let escrowLockedRaw = step.escrowLockedRaw;
    const name = step.event;
    if (name === "ForceOpenRequested" && state === "start") state = "requested";
    else if (name === "ChannelOpened" && state === "start") state = "open";
    else if (name === "ChannelOpened" && state === "requested") {
      state = "open";
      escrowLockedRaw = null;
      reasons.push("additional escrow at force-open acknowledgement is unproved");
    } else if (name === "ForceOpenExpired" && state === "requested") state = "closed";
    else if ((name === "TimedOutRefunded" || name === "Settled") && state === "open") state = "closed";
    else if (!(name === "EscrowToppedUp" && state === "open")) reasons.push("missing or conflicting lifecycle evidence");
    if (!completeInputs) reasons.push("prior wallet balance unknown");
    const ed = step.terms?.deposit.raw;
    let requiredRaw: string | null = null;
    let decision: Decision = "UNKNOWN";
    if (!reasons.length && ed != null && step.feeExcludingTipRaw !== null) {
      const debit = BigInt(step.feeExcludingTipRaw) + BigInt(escrowLockedRaw ?? "0");
      requiredRaw = String(spent + debit + BigInt(ed));
      // ED is a minimum remaining balance. It is never charged. A terminal refund cannot prepay its extrinsic.
      affordable = affordable && amount >= BigInt(requiredRaw);
      spent += debit;
      decision = affordable ? "YES" : "NO";
    } else completeInputs = false;
    return { ...step, escrowLockedRaw, reasons, requiredStartingWalletRaw: requiredRaw, decision };
  });
  const last = steps.at(-1);
  const reasons: string[] = [];
  if (!steps.length) reasons.push("no recorded step for this channel");
  else if (!last || !["TimedOutRefunded", "Settled", "ForceOpenExpired"].includes(last.event))
    reasons.push("no recorded closing step");
  if (!completeInputs) reasons.push("one or more steps unknown");
  const decision: Decision = reasons.length ? "UNKNOWN" : affordable ? "YES" : "NO";
  return { walletRaw: amount.toString(), decision, reasons, steps };
}

function money(value: string, decimals: number | null) {
  if (decimals === null) return value + " raw";
  const digits = value.padStart(decimals + 1, "0");
  const fraction = decimals ? digits.slice(-decimals).replace(/0+$/, "") : "";
  return value + " raw (" + (decimals ? digits.slice(0, -decimals) : digits) + (fraction ? "." + fraction : "") + " FLOP)";
}

export function renderWallet(channel: string, result: ReturnType<typeof assessWallet>) {
  const lines = [channel, "Starting wallet: " + result.walletRaw + " raw",
    "This wallet pays the observed fees excluding tips. The assessment covers the recorded steps only."];
  for (const step of result.steps) {
    const terms = step.terms, decimals = terms?.decimals ?? null;
    const show = (value: string | null | undefined) => value == null ? "UNKNOWN" : money(value, decimals);
    lines.push(`Block ${step.height} #${step.phase}: ${step.label} (upper bound) · ${step.source} event ${step.eventIndex}`,
      `  Parent ${terms?.parent ?? "UNKNOWN"} · multiplier raw ${terms?.multiplier.raw ?? "UNKNOWN"} · ${terms?.multiplier.source ?? "no read"}`,
      `  Fee excluding tip ${show(step.feeExcludingTipRaw)} (event ${step.feeEvent ?? "UNKNOWN"}); existential deposit ${show(terms?.deposit.raw)} · ${terms?.deposit.source ?? "no read"}`,
      "  Dispatch weight " + (step.weight ? `ref_time ${step.weight.refTime}, proof_size ${step.weight.proofSize} (event ${step.weightEvent})` : "UNKNOWN"));
    if (["ChannelOpened", "ForceOpenRequested", "EscrowToppedUp"].includes(step.event)) lines.push("  Escrow amount " + show(step.escrowLockedRaw));
    if (["TimedOutRefunded", "ForceOpenExpired"].includes(step.event)) lines.push("  Reported refund " + show(step.refundReportedRaw));
    if (terms?.unitSource) lines.push("  FLOP units from " + terms.unitSource);
    lines.push(`  Wallet ${step.decision}; starting amount needed ${show(step.requiredStartingWalletRaw)}` + (step.reasons.length ? " · " + step.reasons.join(", ") : ""));
  }
  lines.push("At the multipliers printed above, and nowhere else.");
  lines.push("Recorded path: " + result.decision + (result.reasons.length ? " · " + result.reasons.join(", ") : ""));
  return lines.join("\n");
}
