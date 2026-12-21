// Stated examples projected onto the saved evidence fields.
// The projection does not infer a retry and does not grant a paid request.
// A stated figure is not an observed chain payout.

import { own } from "./own.js";
import type { PaymentReceiptReport, ReceiptClaim } from "./payment-receipt.js";

export const CASES_SCHEMA = "job-cases/1";
export const CASE_SCHEMA = "job-case/1";
export const REPLAY_SCHEMA = "job-replay/1";
export const REPLAY_BUDGET_SECONDS = 90;

const LABEL = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;
const TOKEN = /^[A-Za-z0-9]{1,16}$/;
const LONG_HEX = /0x[0-9a-fA-F]{8,}/;

export interface SavedField {
  readonly origin: "asserted";
  readonly value: null;
}

export interface SavedEvidence {
  readonly receipts: readonly never[];
  readonly channel: SavedField;
  readonly terminal: SavedField;
  readonly voucher: SavedField;
  readonly account: SavedField;
  readonly nonce: SavedField;
  readonly error: SavedField;
}

export interface CaseReport {
  readonly v: typeof CASE_SCHEMA;
  readonly caseId: string;
  readonly offline: true;
  readonly retry: "not_inferred";
  readonly newPaidRequest: false;
  readonly basis: "stated";
  readonly savedEvidence: SavedEvidence;
  readonly job: {
    readonly finished: false;
    readonly paidTo: null;
    readonly paidRaw: null;
    readonly needsChecking: true;
    readonly checkReason: "asserted";
  };
  readonly subset: Readonly<Record<string, unknown>>;
}

export interface ReplayFixture {
  readonly v: typeof REPLAY_SCHEMA;
  readonly caseId: string;
  readonly budgetSeconds: typeof REPLAY_BUDGET_SECONDS;
  readonly offline: true;
  readonly networkCalls: 0;
  readonly retry: "not_inferred";
  readonly newPaidRequest: false;
  readonly subset: Readonly<Record<string, unknown>>;
}

export interface CaseBundle {
  readonly report: CaseReport;
  readonly markdown: string;
  readonly replay: ReplayFixture;
}

export type CaseResult =
  | { readonly ok: true; readonly bundles: readonly CaseBundle[] }
  | { readonly ok: false; readonly problem: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function canonical(value: unknown): value is string {
  if (typeof value !== "string" || value.length === 0) return false;
  if (value[0] === "0" && value !== "0") return false;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 48 || code > 57) return false;
  }
  return true;
}

function rawString(value: unknown): string | null {
  return canonical(value) ? value : null;
}

function canonicalChannelId(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (trimmed.length === 0) return null;
  const prefixed = /^0x([0-9a-fA-F]{64})$/i.exec(trimmed);
  if (prefixed?.[1]) return "0x" + prefixed[1].toLowerCase();
  if (/^[0-9a-fA-F]{64}$/.test(trimmed)) return "0x" + trimmed.toLowerCase();
  if (/^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/.test(value)) return value;
  return null;
}

function safeCount(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isInteger(value)) return null;
  if (value < 0 || value > Number.MAX_SAFE_INTEGER) return null;
  return value;
}

function plain(value: unknown, max: number): string | null {
  if (typeof value !== "string" || value.length === 0 || value.length > max) return null;
  if (LONG_HEX.test(value) || /[\r\n]/.test(value)) return null;
  return value;
}

function parseDecimal(text: string): { units: bigint; scale: number } | null {
  if (!/^\d+(?:\.\d+)?$/.test(text)) return null;
  const dot = text.indexOf(".");
  const whole = dot === -1 ? text : text.slice(0, dot);
  const frac = dot === -1 ? "" : text.slice(dot + 1);
  if (whole.length > 1 && whole.startsWith("0")) return null;
  return { units: BigInt(whole + frac), scale: frac.length };
}

function formatDecimal(units: bigint, scale: number): string | null {
  if (units < 0n) return null;
  if (scale === 0) return units.toString();
  const digits = units.toString().padStart(scale + 1, "0");
  const cut = digits.length - scale;
  return digits.slice(0, cut) + "." + digits.slice(cut);
}

function align(text: string, scale: number): bigint | null {
  const parsed = parseDecimal(text);
  if (!parsed || parsed.scale > scale) return null;
  return parsed.units * (10n ** BigInt(scale - parsed.scale));
}

function sumDecimals(values: readonly string[]): { text: string; scale: number } | null {
  let scale = 0;
  for (const value of values) {
    const parsed = parseDecimal(value);
    if (!parsed) return null;
    if (parsed.scale > scale) scale = parsed.scale;
  }
  let total = 0n;
  for (const value of values) {
    const units = align(value, scale);
    if (units === null) return null;
    total += units;
  }
  const text = formatDecimal(total, scale);
  if (text === null) return null;
  return { text, scale };
}

function subtractDecimals(left: string, right: string): string | null {
  const a = parseDecimal(left);
  const b = parseDecimal(right);
  if (!a || !b) return null;
  const scale = a.scale > b.scale ? a.scale : b.scale;
  const au = align(left, scale);
  const bu = align(right, scale);
  if (au === null || bu === null || au < bu) return null;
  return formatDecimal(au - bu, scale);
}

function exactRatio(numerator: bigint, denominator: bigint): string | null {
  if (denominator <= 0n || numerator < 0n) return null;
  for (let scale = 0; scale <= 8; scale += 1) {
    const scaled = numerator * (10n ** BigInt(scale));
    if (scaled % denominator === 0n) return formatDecimal(scaled / denominator, scale);
  }
  return null;
}

function divDecimal(left: string, right: string): string | null {
  const a = parseDecimal(left);
  const b = parseDecimal(right);
  if (!a || !b || b.units === 0n) return null;
  return exactRatio(a.units * (10n ** BigInt(b.scale)), b.units * (10n ** BigInt(a.scale)));
}

function jobsAB(value: unknown): boolean {
  return Array.isArray(value) && value.length === 2 && value[0] === "A" && value[1] === "B";
}

function gs01(input: Record<string, unknown>): Record<string, unknown> | null {
  const attempts = own(input, "independent_attempts");
  if (!Array.isArray(attempts) || attempts.length === 0) return null;
  if (typeof own(input, "independently_verified") !== "boolean") return null;
  for (const item of attempts) {
    if (!isRecord(item)) return null;
    if (typeof own(item, "operation") !== "string") return null;
    if (typeof own(item, "reported_result") !== "string") return null;
  }
  return {
    job_payment: "UNKNOWN",
    infer_single_job: false,
    assume_miner_paid: false,
  };
}

function gs02(input: Record<string, unknown>): Record<string, unknown> | null {
  const height = safeCount(own(input, "second_channel_observation_height"));
  const expiry = safeCount(own(input, "second_channel_reported_expiry"));
  const pairs = own(input, "reported_pairs");
  if (height === null || expiry === null || expiry < height) return null;
  if (typeof own(input, "independently_verified") !== "boolean") return null;
  if (!Array.isArray(pairs) || pairs.length === 0) return null;
  return {
    second_blocks_before_reported_expiry: expiry - height,
    refund_claim: "REPORTED",
    refund_verified: false,
    fee_payer_verified: false,
    economic_outcome: "UNKNOWN",
  };
}

function gs03(input: Record<string, unknown>): Record<string, unknown> | null {
  const amounts = own(input, "amounts_display_flop");
  const free = own(input, "free_display_flop");
  const quote = own(input, "single_timeout_quote_display_flop");
  if (!isRecord(amounts) || typeof free !== "string" || typeof quote !== "string") return null;
  const values: string[] = [];
  for (const value of Object.values(amounts)) {
    if (typeof value !== "string") return null;
    values.push(value);
  }
  if (values.length === 0) return null;
  const total = sumDecimals(values);
  const gap = subtractDecimals(quote, free);
  const freeUnits = align(free, 4);
  const quoteUnits = align(quote, 4);
  if (!total || gap === null || freeUnits === null || quoteUnits === null) return null;
  return {
    reported_escrow_total_display_flop: total.text,
    illustrative_first_fee_gap_display_flop: gap,
    covers_first_fee_at_snapshot: freeUnits >= quoteUnits,
    terminal_outcome: "UNKNOWN",
  };
}

function gs04(input: Record<string, unknown>): Record<string, unknown> | null {
  if (own(input, "mock_close") !== "finalized_rejection") return null;
  if (own(input, "mock_channel") !== "OPEN") return null;
  if (safeCount(own(input, "mock_calls_after_classification_only_change")) === null) return null;
  return {
    mock_transaction: "REJECTED",
    mock_channel: "OPEN",
    job_payment: "UNKNOWN",
    second_close_allowed: false,
  };
}

function gs05(input: Record<string, unknown>): Record<string, unknown> | null {
  const reserved = safeCount(own(input, "reported_reserved"));
  const capacity = safeCount(own(input, "capacity"));
  if (reserved === null || capacity === null || capacity === 0) return null;
  if (typeof own(input, "operator_log_bundle_provided") !== "boolean") return null;
  const fraction = exactRatio(BigInt(reserved), BigInt(capacity));
  if (fraction === null) return null;
  return {
    reported_reserved_fraction: fraction,
    handshake_independently_confirmed: false,
    root_cause: "UNKNOWN",
  };
}

function gs06(input: Record<string, unknown>): Record<string, unknown> | null {
  const fee = own(input, "reported_open_fee_display_flop");
  const escrow = own(input, "example_escrow_display_flop");
  if (typeof fee !== "string" || typeof escrow !== "string") return null;
  if (typeof own(input, "fresh_quote") !== "boolean") return null;
  const ratio = divDecimal(fee, escrow);
  if (ratio === null) return null;
  return {
    illustrative_fee_over_escrow: ratio,
    live_fee: "UNKNOWN",
    current_affordability: "UNKNOWN",
  };
}

type FinalityMark = "absent" | "trusted" | "other";

interface FieldPayment {
  readonly payee: "UNKNOWN";
  readonly finalityTrusted: boolean;
  readonly finalityOther: boolean;
  readonly finalityAbsentOnSettlement: boolean;
  readonly receipt: PaymentReceiptReport;
}

function finalityMark(record: Record<string, unknown>): FinalityMark {
  if (!Object.prototype.hasOwnProperty.call(record, "finality")) return "absent";
  if (own(record, "finality") === "fixture_trusted") return "trusted";
  return "other";
}

function statedReports(input: Record<string, unknown>): FieldPayment {
  let trusted = false;
  let other = false;
  let absentSettlement = false;
  const claims: ReceiptClaim[] = [];
  const direct = finalityMark(input);
  if (direct === "trusted") trusted = true;
  if (direct === "other") other = true;
  const channels = own(input, "channels");
  if (Array.isArray(channels)) {
    for (const channel of channels) {
      if (!isRecord(channel) || own(channel, "payment") !== "SETTLED") continue;
      const mark = finalityMark(channel);
      if (mark === "trusted") trusted = true;
      if (mark === "other") other = true;
      if (mark === "absent") absentSettlement = true;
      const payable = own(channel, "payable_atomic");
      if (typeof payable === "string") {
        claims.push({
          field: "payable_atomic",
          status: mark === "trusted" ? "not_checked" : "unknown",
          receiptValue: payable,
          chainValue: null,
          evidence: "stated field, not a recorded chain receipt",
        });
      }
    }
  } else if (own(input, "payment") === "SETTLED") {
    if (direct === "absent") absentSettlement = true;
    const payable = own(input, "payable_atomic");
    if (typeof payable === "string") {
      claims.push({
        field: "payable_atomic",
        status: direct === "trusted" ? "not_checked" : "unknown",
        receiptValue: payable,
        chainValue: null,
        evidence: "stated field, not a recorded chain receipt",
      });
    }
  }
  return {
    payee: "UNKNOWN",
    finalityTrusted: trusted && !other && !absentSettlement,
    finalityOther: other,
    finalityAbsentOnSettlement: absentSettlement,
    receipt: {
      schema: CASE_SCHEMA,
      complete: false,
      threeBlockFieldsLeftNull: true,
      claims,
      evidence: "stated fields, not a recorded chain receipt",
    },
  };
}

function unknownPayee(reports: FieldPayment, costs: boolean): Record<string, unknown> {
  const subset: Record<string, unknown> = {
    settled_channel_count: null,
    aggregate_payable_atomic: null,
    request_allocation: "UNKNOWN",
    payee: reports.payee,
  };
  if (costs) subset.job_costs_atomic = { A: null, B: null };
  else subset.broker_total_outflow_atomic = null;
  return subset;
}

function gs07(input: Record<string, unknown>, reports: FieldPayment): Record<string, unknown> | null {
  if (!jobsAB(own(input, "jobs"))) return null;
  if (own(input, "allocation_evidence") !== null) return null;
  const channels = own(input, "channels");
  if (!Array.isArray(channels) || channels.length === 0) return null;
  if (reports.receipt.complete !== false) return null;
  if (reports.finalityOther) return null;
  if (reports.finalityAbsentOnSettlement) return unknownPayee(reports, true);
  const settled = new Map<string, string>();
  const stated = new Map<string, string>();
  const folded = new Map<string, string>();
  let unknown = false;
  for (const channel of channels) {
    if (!isRecord(channel)) return null;
    const key = canonicalChannelId(own(channel, "id"));
    if (key === null) {
      unknown = true;
      continue;
    }
    if (!/^0x[0-9a-f]{64}$/.test(key)) {
      const fold = key.trim().toLowerCase();
      const first = folded.get(fold);
      if (first !== undefined && first !== key) unknown = true;
      else folded.set(fold, key);
    }
    const payment = own(channel, "payment");
    if (payment !== "SETTLED") {
      const prior = stated.get(key);
      if ((prior !== undefined && prior !== "open") || settled.has(key)) unknown = true;
      stated.set(key, "open");
      continue;
    }
    if (finalityMark(channel) !== "trusted") return null;
    const payable = rawString(own(channel, "payable_atomic"));
    if (payable === null) return null;
    const priorPay = settled.get(key);
    if (priorPay === undefined) {
      if (stated.get(key) === "open") unknown = true;
      settled.set(key, payable);
    } else if (priorPay !== payable) {
      unknown = true;
    }
    stated.set(key, "SETTLED");
  }
  if (unknown) {
    return {
      settled_channel_count: "UNKNOWN",
      aggregate_payable_atomic: "UNKNOWN",
      job_costs_atomic: { A: null, B: null },
      request_allocation: "UNKNOWN",
    };
  }
  let count = 0;
  let total = 0n;
  for (const payable of settled.values()) {
    count += 1;
    total += BigInt(payable);
  }
  if (count === 0) return null;
  return {
    settled_channel_count: count,
    aggregate_payable_atomic: total.toString(),
    job_costs_atomic: { A: null, B: null },
    request_allocation: "UNKNOWN",
  };
}

function gs08(input: Record<string, unknown>, reports: FieldPayment): Record<string, unknown> | null {
  if (!jobsAB(own(input, "jobs"))) return null;
  if (own(input, "payment") !== "SETTLED") return null;
  if (reports.receipt.complete !== false) return null;
  if (reports.finalityOther) return null;
  const payable = rawString(own(input, "payable_atomic"));
  const openFee = rawString(own(input, "open_fee_atomic"));
  const other = rawString(own(input, "other_fees_atomic"));
  const split = own(input, "accepted_split_atomic");
  if (payable === null || openFee === null || other === null || !isRecord(split)) return null;
  const left = rawString(own(split, "A"));
  const right = rawString(own(split, "B"));
  if (left === null || right === null) return null;
  if (own(input, "open_fee_payer") !== "broker") return null;
  if (reports.finalityAbsentOnSettlement || !reports.finalityTrusted) return unknownPayee(reports, false);
  const matched = BigInt(left) + BigInt(right) === BigInt(payable);
  return {
    settled_channel_count: 1,
    aggregate_payable_atomic: payable,
    request_allocation: matched ? "MATCHED" : "UNKNOWN",
    broker_total_outflow_atomic: (BigInt(payable) + BigInt(openFee) + BigInt(other)).toString(),
  };
}

function gs09(input: Record<string, unknown>): Record<string, unknown> | null {
  if (typeof own(input, "http") !== "number") return null;
  if (typeof own(input, "broker_error") !== "string") return null;
  if (!Object.prototype.hasOwnProperty.call(input, "channel_id")) return null;
  return {
    payment: "UNKNOWN",
    next_read: "ORIGINAL_REQUEST_AND_WALLET_HISTORY",
    new_request_allowed: false,
  };
}

function gs10(input: Record<string, unknown>): Record<string, unknown> | null {
  const spendable = rawString(own(input, "spendable_after_minimum_atomic"));
  const committed = rawString(own(input, "already_committed_unreflected_atomic"));
  const next = rawString(own(input, "next_open_with_recovery_atomic"));
  if (spendable === null || committed === null || next === null) return null;
  if (own(input, "same_payer") !== true) {
    return {
      uncommitted_atomic: null,
      shortfall_atomic: null,
      within_policy: false,
    };
  }
  const uncommitted = BigInt(spendable) - BigInt(committed);
  if (uncommitted < 0n) return null;
  const gap = BigInt(next) - uncommitted;
  const shortfall = gap > 0n ? gap : 0n;
  return {
    uncommitted_atomic: uncommitted.toString(),
    shortfall_atomic: shortfall.toString(),
    within_policy: false,
  };
}

function gs11(input: Record<string, unknown>): Record<string, unknown> | null {
  const root = own(input, "root_matches");
  const header = own(input, "header_matches");
  if (typeof root !== "boolean" || typeof header !== "boolean") return null;
  if (typeof own(input, "finality") !== "string") return null;
  if (typeof own(input, "claimed_result") !== "string") return null;
  return {
    state_consistency: root === true && header === true ? "MATCH" : "UNKNOWN",
    independent_finality: false,
    verified_payment: "UNKNOWN",
  };
}

function gs12(input: Record<string, unknown>): Record<string, unknown> | null {
  const mint = rawString(own(input, "observed_mint_atomic"));
  const sponsor = own(input, "sponsored_free_work");
  const rules = own(input, "as_of_rules");
  if (mint === null || typeof sponsor !== "string" || typeof rules !== "string") return null;
  const excluded = sponsor === "confirmed_by_broker_records" && rules.length > 0;
  return {
    observed_mint_atomic: mint,
    campaign_treatment: excluded ? "EXCLUDED_UNDER_STATED_RULE" : "UNKNOWN",
    mainnet_amount_atomic: null,
  };
}

function gs13(input: Record<string, unknown>): Record<string, unknown> | null {
  if (typeof own(input, "http") !== "number") return null;
  if (typeof own(input, "payment_challenge_present") !== "boolean") return null;
  return {
    mpp_challenge: own(input, "payment_challenge_present") === true,
    new_charge_allowed: false,
  };
}

function gs14(input: Record<string, unknown>): Record<string, unknown> | null {
  const amount = rawString(own(input, "amount_atomic"));
  if (amount === null || own(input, "receipt") !== "success") return null;
  if (typeof own(input, "method") !== "string") return null;
  if (own(input, "mode") !== "proof" || amount !== "0") return null;
  return {
    financial_transfer: false,
    amount_paid_atomic: amount,
    flop_delivery: "UNKNOWN",
  };
}

function gs15(input: Record<string, unknown>): Record<string, unknown> | null {
  if (typeof own(input, "waitForConfirmation") !== "boolean") return null;
  if (own(input, "receipt") !== "success") return null;
  if (!Object.prototype.hasOwnProperty.call(input, "confirmation")) return null;
  return {
    payment: "UNCONFIRMED",
    payment_final: false,
    new_charge_allowed: false,
  };
}

function gs16(input: Record<string, unknown>): Record<string, unknown> | null {
  const ref = own(input, "transaction_reference");
  const report = own(input, "report_id");
  const stored = own(input, "stored_result");
  if (typeof ref !== "string" || !TOKEN.test(ref)) return null;
  if (typeof report !== "string" || !TOKEN.test(report)) return null;
  if (typeof stored !== "boolean") return null;
  if (typeof own(input, "retry_same_authorized_customer") !== "boolean") return null;
  const authorized = own(input, "retry_same_authorized_customer") === true;
  return {
    next_read: "RECONCILE_" + ref,
    new_charge_allowed: false,
    after_confirmed: authorized && stored ? "REDELIVER_STORED_" + report : "UNKNOWN",
  };
}

function gs17(input: Record<string, unknown>): Record<string, unknown> | null {
  const outcome = own(input, "report_outcome");
  if (own(input, "challenge_sent") !== false) return null;
  if (outcome !== "UNKNOWN") return null;
  return {
    challenge_allowed: false,
    report_fee_atomic: "0",
  };
}

function labels(value: unknown): string[] | null {
  if (!Array.isArray(value) || value.length === 0) return null;
  const items: string[] = [];
  for (const item of value) {
    if (typeof item !== "string" || !LABEL.test(item)) return null;
    items.push(item);
  }
  return items;
}

function gs18(input: Record<string, unknown>): Record<string, unknown> | null {
  const manifest = labels(own(input, "buyer_manifest"));
  const rows = labels(own(input, "reported_rows"));
  if (manifest === null || rows === null) return null;
  if (typeof own(input, "calculation_proof") !== "string") return null;
  const seen = new Map<string, number>();
  for (const row of rows) seen.set(row, (seen.get(row) ?? 0) + 1);
  const missing: string[] = [];
  for (const item of manifest) {
    if ((seen.get(item) ?? 0) === 0) missing.push(item);
  }
  const duplicates: string[] = [];
  const marked = new Set<string>();
  for (const row of rows) {
    if ((seen.get(row) ?? 0) > 1 && !marked.has(row)) {
      marked.add(row);
      duplicates.push(row);
    }
  }
  let extra = false;
  for (const row of rows) {
    let found = false;
    for (const item of manifest) {
      if (item === row) found = true;
    }
    if (!found) extra = true;
  }
  return {
    missing,
    duplicates,
    complete_manifest: missing.length === 0 && duplicates.length === 0 && !extra && rows.length === manifest.length,
    invoice_accepted: false,
  };
}

function hasField(record: Record<string, unknown>, name: string): boolean {
  return Object.prototype.hasOwnProperty.call(record, name);
}

function mapFields(input: Record<string, unknown>, reports: FieldPayment): Record<string, unknown> | null {
  const chosen: ((row: Record<string, unknown>, payment: FieldPayment) => Record<string, unknown> | null)[] = [];
  if (Array.isArray(own(input, "independent_attempts"))) chosen.push(gs01);
  if (hasField(input, "second_channel_observation_height")) chosen.push(gs02);
  if (hasField(input, "amounts_display_flop")) chosen.push(gs03);
  if (hasField(input, "mock_close")) chosen.push(gs04);
  if (hasField(input, "reported_reserved")) chosen.push(gs05);
  if (hasField(input, "reported_open_fee_display_flop")) chosen.push(gs06);
  if (Array.isArray(own(input, "channels"))) chosen.push(gs07);
  if (hasField(input, "accepted_split_atomic")) chosen.push(gs08);
  if (hasField(input, "broker_error")) chosen.push(gs09);
  if (hasField(input, "spendable_after_minimum_atomic")) chosen.push(gs10);
  if (hasField(input, "root_matches")) chosen.push(gs11);
  if (hasField(input, "observed_mint_atomic")) chosen.push(gs12);
  if (hasField(input, "payment_challenge_present")) chosen.push(gs13);
  if (hasField(input, "mode")) chosen.push(gs14);
  if (hasField(input, "waitForConfirmation")) chosen.push(gs15);
  if (hasField(input, "transaction_reference")) chosen.push(gs16);
  if (hasField(input, "challenge_sent")) chosen.push(gs17);
  if (hasField(input, "buyer_manifest")) chosen.push(gs18);
  if (chosen.length !== 1 || reports.receipt.complete !== false) return null;
  const map = chosen[0];
  if (map === undefined) return null;
  return map(input, reports);
}

function assertedEvidence(): SavedEvidence {
  const field: SavedField = { origin: "asserted", value: null };
  return {
    receipts: [],
    channel: field,
    terminal: field,
    voucher: field,
    account: field,
    nonce: field,
    error: field,
  };
}

function shown(value: unknown): string {
  if (typeof value === "string") return LONG_HEX.test(value) ? "omitted" : value;
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number") return String(value);
  if (value === null) return "null";
  if (Array.isArray(value)) {
    const parts: string[] = [];
    for (const item of value) parts.push(shown(item));
    return parts.join(", ");
  }
  if (isRecord(value)) {
    const parts: string[] = [];
    for (const name of Object.keys(value)) {
      if (LONG_HEX.test(name)) continue;
      parts.push(name + "=" + shown(own(value, name)));
    }
    return parts.join(", ");
  }
  return "omitted";
}

function card(id: string, kind: string, subset: Record<string, unknown>): string {
  const lines = [
    "# " + id,
    "",
    "Kind: " + kind,
    "",
    "Offline. No live call. No transaction.",
    "",
    "Retry is not inferred.",
    "A new paid request is not allowed.",
    "Stated fields are not an observed chain payout.",
    "",
  ];
  for (const name of Object.keys(subset)) {
    if (LONG_HEX.test(name)) continue;
    lines.push(name + ": " + shown(own(subset, name)));
  }
  lines.push("", "Identifiers are omitted.", "");
  return lines.join("\n");
}

function bundle(id: string, kind: string, subset: Record<string, unknown>): CaseBundle {
  const report: CaseReport = {
    v: CASE_SCHEMA,
    caseId: id,
    offline: true,
    retry: "not_inferred",
    newPaidRequest: false,
    basis: "stated",
    savedEvidence: assertedEvidence(),
    job: {
      finished: false,
      paidTo: null,
      paidRaw: null,
      needsChecking: true,
      checkReason: "asserted",
    },
    subset,
  };
  const replay: ReplayFixture = {
    v: REPLAY_SCHEMA,
    caseId: id,
    budgetSeconds: REPLAY_BUDGET_SECONDS,
    offline: true,
    networkCalls: 0,
    retry: "not_inferred",
    newPaidRequest: false,
    subset,
  };
  return { report, markdown: card(id, kind, subset), replay };
}

export function projectCases(raw: unknown): CaseResult {
  if (!isRecord(raw) || own(raw, "v") !== CASES_SCHEMA) return { ok: false, problem: "schema" };
  const cases = own(raw, "cases");
  if (!Array.isArray(cases) || cases.length === 0) return { ok: false, problem: "schema" };
  const bundles: CaseBundle[] = [];
  const seen: string[] = [];
  for (const item of cases) {
    if (!isRecord(item)) return { ok: false, problem: "schema" };
    const id = own(item, "id");
    const title = plain(own(item, "title"), 120);
    const kind = own(item, "kind");
    const input = own(item, "input");
    if (typeof id !== "string" || !LABEL.test(id) || seen.includes(id) || title === null) return { ok: false, problem: "schema" };
    if (kind !== "public_report" && kind !== "synthetic") return { ok: false, problem: "schema" };
    if (!isRecord(input)) return { ok: false, problem: "schema" };
    const subset = mapFields(input, statedReports(input));
    if (subset === null) return { ok: false, problem: "schema" };
    seen.push(id);
    bundles.push(bundle(id, kind, subset));
  }
  return { ok: true, bundles };
}
