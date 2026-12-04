// Observed at testnet blocks 456258 and 461430, as percentages of gross settlement.
export const FEE_BASELINE = "testnet-1014042";
export interface SplitEvidence {
  height: number;
  blockHash: string;
  channel: string;
  specVersion: number;
  settled: boolean;
  verifiedParent: boolean;
  mixed: boolean;
  grossRaw: string | null;
  minerRaw: string | null;
  burnedRaw: string | null;
  fees: readonly { kind: string; raw: string }[];
}

export function compareFeeSplit(input: SplitEvidence) {
  function singleFee(kind: string) {
    const matches = input.fees.filter(fee => fee.kind === kind);
    return matches.length === 1 ? matches[0]!.raw : null;
  }
  const amounts = {
    miner: input.minerRaw,
    validator: singleFee("validator"),
    audit: singleFee("audit earmark"),
    burn: input.burnedRaw,
  };
  const result = {
    baseline: FEE_BASELINE, height: input.height, blockHash: input.blockHash,
    channel: input.channel, specVersion: input.specVersion,
    grossRaw: input.grossRaw, legsRaw: amounts,
  };
  const unknown = (reason: string) => ({ ...result, ratios: null, verdict: "UNKNOWN" as const, reason });
  if (!input.settled) return unknown("Settlement absent from this block.");
  if (!input.verifiedParent) return unknown("Missing stored channel at the exact parent.");
  if (input.mixed) return unknown("Settlement extrinsic contains another or unidentified channel.");
  if (amounts.miner === null) return unknown("Missing unique escrow transfer to the recorded miner.");
  if (amounts.validator === null) return unknown("Missing or ambiguous validator fee.");
  if (amounts.audit === null) return unknown("Missing or ambiguous audit earmark.");
  if (amounts.burn === null) return unknown("Missing settlement burn.");
  if (input.grossRaw === null) return unknown("Missing gross settlement.");
  const gross = BigInt(input.grossRaw);
  if (gross < 0n) return unknown("Gross settlement is negative.");
  if (gross === 0n) return unknown("Gross settlement is zero.");
  const legs = [
    { name: "miner", amount: BigInt(amounts.miner), percent: 85n },
    { name: "validator", amount: BigInt(amounts.validator), percent: 14n },
    { name: "audit", amount: BigInt(amounts.audit), percent: 1n },
    { name: "burn", amount: BigInt(amounts.burn), percent: 0n },
  ];
  if (legs.some(leg => leg.amount < 0n)) return unknown("Settlement contains a negative escrow leg.");
  if (legs.reduce((sum, leg) => sum + leg.amount, 0n) !== gross) return unknown("Escrow legs do not sum to gross.");
  // Exact, unreduced fractions retain the measured raw numerator and common denominator.
  const ratios = {
    miner: amounts.miner + "/" + gross, validator: amounts.validator + "/" + gross,
    audit: amounts.audit + "/" + gross, burn: amounts.burn + "/" + gross,
  };
  if (legs.some(leg => gross * leg.percent % 100n !== 0n)) {
    return { ...result, ratios, verdict: "UNKNOWN" as const, reason: "Baseline implies fractional raw units; rounding is unreviewed." };
  }
  const different = legs.filter(leg => leg.amount * 100n !== gross * leg.percent);
  return {
    ...result, ratios, verdict: different.length ? "CHANGED" as const : "SAME" as const,
    reason: different.length ? "Different share for " + different.map(leg => leg.name).join(", ") + "." : "All four shares match 85/14/1/0 exactly.",
  };
}

export function renderFeeSplit(split: ReturnType<typeof compareFeeSplit>): string {
  const amounts = Object.entries(split.legsRaw).map(([name, raw]) => name + "=" + (raw ?? "UNKNOWN")).join(" ");
  return "Fee split " + split.baseline + " " + split.verdict + " (" + split.reason + ") Block " +
    split.height + " " + split.blockHash + " channel " + split.channel + " spec " + split.specVersion + ". Gross raw=" +
    (split.grossRaw ?? "UNKNOWN") + " " + amounts + ". Ratios (each leg / gross): " +
    (split.ratios === null ? "UNKNOWN" : Object.values(split.ratios).join(", "));
}
