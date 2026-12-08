// A fee observed in a receipt is never itself a multiplier-sensitive amount.
import { createHash } from "node:crypto";
import { groupEventsByExtrinsic } from "../extrinsic-events.js";
import { own } from "../own.js";
import type { CostBlock, readFeeTarget } from "./recordings.js";
import { assessWallet, isWalletLifecycle, type WalletStep } from "./wallet.js";

type Target = ReturnType<typeof readFeeTarget>;
const max = (1n << 128n) - 1n;
function uint(value: unknown) {
  if (typeof value !== "string" || !/^(0|[1-9]\d{0,38})$/.test(value)) return null;
  return BigInt(value) <= max ? value : null;
}
function field(value: unknown, name: string) {
  return value && typeof value === "object" ? own(value, name) : undefined;
}

export function feeInventory(blocks: readonly CostBlock[]) {
  const rows = [];
  for (const b of blocks) {
    const body = b.feeBody;
    const groups = groupEventsByExtrinsic(b.events, b.height, undefined, body?.extrinsics.length);
    for (const e of b.events) {
      if (e.pallet === "TransactionPayment" && e.event === "TransactionFeePaid" && e.phase.variant !== "ApplyExtrinsic")
        throw Error("fee outside an extrinsic at block " + b.height + " event " + e.index);
    }
    for (const [phase, events] of groups) {
      const fees = events.filter(e => e.pallet === "TransactionPayment" && e.event === "TransactionFeePaid");
      if (!fees.length) continue;
      const outcomes = events.filter(e => e.pallet === "System" && (e.event === "ExtrinsicSuccess" || e.event === "ExtrinsicFailed"));
      const outcome = outcomes.length === 1 ? outcomes[0] : undefined;
      const info = outcome?.fields.dispatch_info, weight = field(info, "weight");
      const cls = field(field(info, "class"), "variant"), pays = field(field(info, "pays_fee"), "variant");
      const encoded = body?.extrinsics.at(phase);
      const names = events.filter(e => e.pallet === "ComputeChannel").map(e => e.event);
      for (const fee of fees) {
        const actual = uint(fee.fields.actual_fee), tip = uint(fee.fields.tip);
        const amount = actual !== null && tip !== null && BigInt(actual) >= BigInt(tip) ? String(BigInt(actual) - BigInt(tip)) : null;
        const payer = fee.fields.who;
        const refund = events.some(e => e.pallet === "Balances" && e.event === "Deposit" && e.fields.who === payer);
        rows.push({ genesis: b.genesis ?? null, spec: b.specVersion ?? null, block: b.hash, height: b.height, phase,
          event: fee.index, outcomeEvent: outcome?.index ?? null, parent: b.walletTerms?.parent ?? null,
          source: b.run + "/tape.jsonl seq " + b.seq, bodySource: body?.source ?? null,
          metadata: b.metadataSource ?? null, levelSource: b.walletTerms?.multiplier.source ?? null,
          feeRaw: amount, tipRaw: tip, multiplier: uint(b.walletTerms?.multiplier.raw),
          length: encoded ? (encoded.length - 2) / 2 : null,
          extrinsicSha256: encoded ? createHash("sha256").update(Buffer.from(encoded.slice(2), "hex")).digest("hex") : null,
          dispatchClass: typeof cls === "string" ? cls : null, paysFee: pays === "Yes",
          refTime: uint(field(weight, "ref_time")), proofSize: uint(field(weight, "proof_size")), names,
          reason: fees.length !== 1 ? "ambiguous fee" : !outcome ? "ambiguous or missing dispatch outcome" :
            refund || names.includes("SessionEvidenceRegistered") ? "known or possible capped or refunded charge outside scope" : null });
      }
    }
  }
  return rows;
}
export type FeeRow = ReturnType<typeof feeInventory>[number];
export const feeKey = (r: FeeRow) => JSON.stringify([r.genesis, r.spec, r.block, r.phase, r.event]);
function evidence(r: FeeRow) {
  const { source, bodySource, metadata, levelSource, ...facts } = r;
  return JSON.stringify(facts);
}
export function distinctFees(rows: readonly FeeRow[]) {
  const unique = new Map<string, FeeRow>();
  for (const r of rows) {
    const key = feeKey(r), previous = unique.get(key);
    if (previous && evidence(previous) !== evidence(r)) throw Error("conflicting fee evidence at " + previous.source + " and " + r.source);
    if (!previous) unique.set(key, r);
  }
  return [...unique.values()];
}

// A reviewed rule supplies post-dispatch components only for positively identified,
// ordinary fee treatment. In particular a pre-dispatch quote is insufficient.
export interface FeeProfile {
  genesis: string; spec: number; precision: bigint; source: string;
  corpus: readonly string[]; // identities of all independently inventoried fee rows
  // These independently sealed observations must cover the full reviewed corpus,
  // including examples held back from any coefficient fit.
  observations: readonly FeeRow[];
  basis: { kind: "recorded post-dispatch rule" } | { kind: "bounded candidate family"; fitBlocks: readonly string[]; holdoutBlocks: readonly string[] };
  components: (input: { encodedLength: number; dispatchClass: string; refTime: bigint; proofSize: bigint;
    extrinsicSha256: string; events: readonly string[] }) => { base: bigint; length: bigint; weight: bigint } | null;
}
const reviewedProfiles: readonly FeeProfile[] = [];


function split(row: FeeRow, rule: FeeProfile, level: string | null) {
  if (row.genesis !== rule.genesis || row.spec !== rule.spec || row.reason || !row.paysFee || !row.dispatchClass ||
      row.feeRaw === null || row.tipRaw === null || row.multiplier === null || !row.metadata || row.metadata.at !== row.parent ||
      row.refTime === null || row.proofSize === null || !row.extrinsicSha256 || row.length === null ||
      rule.precision <= 0n || rule.precision > max || uint(level) === null) return null;
  const parts = rule.components({ encodedLength: row.length, dispatchClass: row.dispatchClass,
    refTime: BigInt(row.refTime), proofSize: BigInt(row.proofSize), extrinsicSha256: row.extrinsicSha256, events: row.names });
  if (!parts || [parts.base, parts.length, parts.weight].some(v => v < 0n || v > max)) return null;
  const adjusted = parts.weight * BigInt(level!) / rule.precision;
  const fee = parts.base + parts.length + adjusted;
  if (fee > max) return null;
  return { baseRaw: String(parts.base), lengthRaw: String(parts.length), unadjustedWeightRaw: String(parts.weight),
    adjustedWeightRaw: String(adjusted), feeRaw: String(fee) };
}

export function replayRule(rows: readonly FeeRow[], profile: FeeProfile) {
  const relevant = distinctFees(rows.filter(r => r.genesis === profile.genesis && r.spec === profile.spec));
  const keys = new Set(relevant.map(feeKey));
  let missing = 0, mismatched = 0, matched = 0;
  let first: { where: string; differenceRaw: string | null } | null = null;
  for (const key of new Set(profile.corpus)) {
    if (!keys.has(key)) { missing++; first ??= { where: key, differenceRaw: null }; }
  }
  for (const r of relevant) {
    const estimated = split(r, profile, r.multiplier);
    if (!estimated) { missing++; first ??= { where: feeKey(r), differenceRaw: null }; }
    else if (estimated.feeRaw !== r.feeRaw) {
      mismatched++;
      first ??= { where: feeKey(r), differenceRaw: String(BigInt(estimated.feeRaw) - BigInt(r.feeRaw!)) };
    } else matched++;
  }
  const levels = new Map<string, Set<string>>();
  for (const row of relevant) {
    for (const kind of row.names.filter(isWalletLifecycle)) {
      const seen = levels.get(kind) ?? new Set<string>();
      if (row.multiplier !== null) seen.add(row.multiplier);
      levels.set(kind, seen);
    }
  }
  const singleLevelSteps = [...levels].filter(([, seen]) => seen.size < 2).map(([kind]) => kind);
  const basis = profile.basis;
  let independent = true;
  if (basis.kind === "bounded candidate family") {
    const fit = new Set(basis.fitBlocks), held = new Set(basis.holdoutBlocks);
    const fitRows = relevant.filter(r => fit.has(r.block));
    independent = held.size > 0 && [...held].every(b => !fit.has(b) && relevant.some(r => r.block === b)) &&
      [...fit].every(b => relevant.some(r => r.block === b)) && new Set(fitRows.map(r => r.length)).size > 1 &&
      new Set(fitRows.map(r => r.refTime + "/" + r.proofSize)).size > 1;
  }
  return { total: matched + missing + mismatched, matched, missing, mismatched, first, singleLevelSteps,
    admitted: !singleLevelSteps.length && independent && profile.corpus.length > 0 && matched > 0 && missing === 0 && mismatched === 0 };
}

export function runtimeReplay(rows: readonly FeeRow[], genesis: string | null, spec: number | null) {
  return reviewedProfiles.filter(p => p.genesis === genesis && p.spec === spec).map(rule =>
    ({ source: rule.source, ...replayRule([...rule.observations, ...rows], rule) }));
}

export function projectWallet(amount: bigint, steps: readonly WalletStep[], target: Target, supplied: readonly FeeRow[],
    profiles: readonly FeeProfile[] = reviewedProfiles) {
  const rows = distinctFees(supplied);
  const rules = profiles.filter(p => p.genesis === target.genesis && p.spec === target.specVersion);
  const audits = rules.map(rule => ({ rule, replay: replayRule([...rule.observations, ...rows], rule) }));
  const valid = audits.filter(a => a.replay.admitted);
  const level = target.terms?.multiplier.raw ?? null;
  for (const r of rows) {
    if (r.genesis !== target.genesis) continue;
    const sameHeightConflict = r.height === target.height &&
      (r.block !== target.hash || (r.parent !== null && r.parent !== target.parent));
    const sourceBelowConflict = r.height === target.height - 1 && r.block !== target.parent;
    const sourceAboveConflict = r.height - 1 === target.height && r.parent !== null && r.parent !== target.hash;
    if (sameHeightConflict || sourceBelowConflict || sourceAboveConflict)
      throw Error("conflicting source and target anchors at " + r.source + " and " + target.headerSource);
    if (r.parent === target.parent && r.multiplier !== null && level !== null && r.multiplier !== level)
      throw Error("conflicting exact-parent multipliers at " + r.levelSource + " and " + target.terms?.multiplier.source);
  }
  const estimates = [...steps].sort((a, b) => a.height - b.height || a.phase - b.phase).map(step => {
    const row = rows.find(r => r.block === step.hash && r.phase === step.phase && r.event === step.feeEvent);
    let reason = target.reason ?? (level === null ? "missing target multiplier" : null);
    if (!reason && (!row || row.spec !== target.specVersion || row.genesis !== target.genesis)) reason = "missing or different source runtime";
    if (!reason && row && (row.feeRaw !== step.feeExcludingTipRaw || row.parent !== step.terms?.parent))
      reason = "fee inventory disagrees with observed step";
    if (!reason && row?.reason) reason = row.reason;
    if (!reason && !valid.length) reason = rules.length ? "runtime fee replay incomplete or mismatched" : "no reviewed runtime fee rule";
    const prices: NonNullable<ReturnType<typeof split>>[] = [];
    if (!reason && row) {
      for (const { rule } of valid) {
        const value = split(row, rule, level);
        if (!value) { reason = "target fee components unproved"; break; }
        prices.push(value);
      }
      if (prices.some(p => JSON.stringify(p) !== JSON.stringify(prices[0]))) reason = "ambiguous fee split at target level";
    }
    const price = reason ? null : prices[0] ?? null;
    return { step, price, reason };
  });
  const wallet = assessWallet(amount, estimates.map(({ step, price, reason }) => ({
    ...step, terms: target.terms, feeExcludingTipRaw: price?.feeRaw ?? null,
    reasons: [...step.reasons, ...(reason ? [reason] : []), ...(target.terms?.deposit.raw == null ? ["missing target existential deposit"] : [])],
  })));
  return { target, decision: wallet.decision, reasons: wallet.reasons, observedFeeRows: rows.length,
    audits: audits.map(a => ({ source: a.rule.source, ...a.replay })),
    steps: wallet.steps.map((s, i) => ({ ...s, sourceTerms: estimates.at(i)!.step.terms, split: estimates.at(i)!.price })) };
}

export function renderProjection(p: ReturnType<typeof projectWallet>) {
  const lines = ["At recorded target block " + p.target.height + " " + p.target.hash + ", parent " + p.target.parent,
    "Target multiplier raw " + (p.target.terms?.multiplier.raw ?? "UNKNOWN") + " at " + (p.target.terms?.multiplier.source ?? "UNKNOWN")];
  for (const step of p.steps) {
    lines.push("Source block " + step.height + " #" + step.phase + " " + step.label + " (upper bound), " + step.source,
      "Base " + (step.split?.baseRaw ?? "UNKNOWN") + ", length " + (step.split?.lengthRaw ?? "UNKNOWN") +
      ", adjusted weight " + (step.split?.adjustedWeightRaw ?? "UNKNOWN") + ", fee excluding tip " + (step.feeExcludingTipRaw ?? "UNKNOWN") +
      " raw. " + step.reasons.join(", "));
  }
  lines.push("Wallet at target level: " + p.decision);
  return lines.join("\n");
}
