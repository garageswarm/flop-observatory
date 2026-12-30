// Events, receipts and documents of schema version 3 for the job tests. Every id and amount is made up.

export type Json = Record<string, unknown>;

export const CHANNEL = "0x" + "11".repeat(32);
export const OTHER = "0x" + "22".repeat(32);
/** 64 zeros: the form of a channel id, but the name of no channel. */
export const ZEROS = "0x" + "0".repeat(64);
export const MAX = ((1n << 128n) - 1n).toString();

/** Miner, validator fee, audit fee, burn. */
export type Parts = readonly [string, string, string, string];

export const settled = ([minerPaid, validatorFee, auditFee, burned]: Parts = ["40", "7", "2", "1"], over: Json = {}): Json =>
  ({ name: "ComputeChannel.Settled", channelId: CHANNEL, minerPaid, validatorFee, auditFee, burned, ...over });

export const refunded = (amount = "50", over: Json = {}): Json =>
  ({ name: "ComputeChannel.TimedOutRefunded", channelId: CHANNEL, refunded: amount, ...over });

/** One view of a channel with a deposit of 50 that expires at 100. */
export const seen = (now: number, state: "Open" | "Closed", receipts: readonly unknown[] = [], channel: Json = {}): Json =>
  ({ now: String(now), channel: { id: CHANNEL, state, expiry: "100", escrow: "50", ...channel }, receipts });

export const job = (events: unknown, over: Json = {}): Json => ({ id: "job-1", origin: "observed", finality: "fixture_trusted", events, ...over });

export const documentOf = (...jobs: readonly unknown[]): Json => ({ v: "job-reconciliation/3", jobs });

/** A settlement that took a deposit of 50 in these parts, seen open first. */
export const settlement = (parts?: Parts, escrow = "50"): Json[] => [seen(10, "Open", [], { escrow }), seen(20, "Closed", [settled(parts)], { escrow })];

/** A deposit of 50 that went back to the buyer after expiry. */
export const REFUND = [seen(10, "Open"), seen(101, "Closed", [refunded()])];
