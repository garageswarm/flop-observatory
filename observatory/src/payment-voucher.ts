// Pure offline decoder and verifier for single-block testnet voucher evidence.
// Decodes only reviewed runtime storage entries and constants via src/scale/block.ts.
import type { AnsweredCall } from "./recording-reader.js";
import { NEXT_FEE_MULTIPLIER_KEY, SYSTEM_EVENTS_KEY } from "./channel-cost/recordings.js";
import { UPGRADE_KEYS } from "./upgrade-watch.js";
import {
  decodeConstantValue,
  decodeStorageValue,
  statesTestnetVoucher,
  storageKeyOf,
} from "./scale/block.js";

export interface VoucherBlockEvent {
  index: number;
  phase: unknown;
  pallet: string;
  event: string;
  fields: unknown;
}

// Publicly announced testnet voucher start block (no backfill before this height):
// Flop Labs public post 2127331139803381799 (2026-11-30 09:17 UTC) states work from block 448,897
// counts toward the genesis airdrop; https://docs.flop.network/docs/network-testnet (line 11,
// last updated 2026-11-24) states voucher earning starts at the publicly announced finalized block
// with no backfill for earlier activity.
export const ANNOUNCED_VOUCHER_START_BLOCK = 448897;

const HASH32 = /^0x[0-9a-f]{64}$/;
const HEX_BYTES = /^0x(?:[0-9a-f]{2})*$/;
const NON_EMPTY_HEX_BYTES = /^0x(?:[0-9a-f]{2})+$/;
const DEC_INT = /^(0|[1-9]\d*)$/;
const COMPUTE_CHANNEL_CHANNELS_PREFIX =
  "0x130ba67ef498736437f36679a246a7547759ccc18de172078306ca5973251a7b";

function isKnownNonVoucherStorageKey(keyHex: string): boolean {
  return (
    keyHex === SYSTEM_EVENTS_KEY ||
    keyHex === UPGRADE_KEYS.lastRuntimeUpgrade ||
    keyHex === UPGRADE_KEYS.authorizedUpgrade ||
    keyHex === NEXT_FEE_MULTIPLIER_KEY ||
    keyHex.startsWith(COMPUTE_CHANNEL_CHANNELS_PREFIX)
  );
}
const UTF8_DECODER = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

export type VoucherPartyRole = "buyer" | "miner" | "another account";
export type VoucherCampaignState = "NeverEnabled" | "Active" | "Closed";
export type VoucherCloseReason = "Stopped" | "Expired";
export type VoucherEnvironment = "Unknown" | "Devnet" | "Mainnet" | "Testnet";
export type VoucherEarningSource = "Agent" | "MinerBlockReward" | "MinerInferenceFee";
export type VoucherConversionMode = "Fixed" | "Floating";
export type VoucherAssetStatus = "Live" | "Frozen" | "Destroying";
export type VoucherAccountStatus = "Liquid" | "Frozen" | "Blocked";
export type VoucherIssuanceStatus =
  | "verified"
  | "unverified"
  | "skipped"
  | "not_emitted"
  | "unsupported"
  | "unknown";
export type VoucherIndependenceStatus = "not_checked_on_chain";

export interface VoucherIssuanceFact {
  asset: string;
  beneficiary: string;
  beneficiaryRole: VoucherPartyRole | null;
  beneficiaryRoleEvidence: string;
  unitsRaw: string;
  paired: boolean;
  pallets: readonly ("Assets" | "Ledger")[];
  events: readonly number[];
  evidence: string;
}

export interface StoragePinContext {
  specName: string;
  specVersion: number;
  genesisHash: string;
  metadata: Uint8Array;
  lastRuntimeUpgrade: Uint8Array;
  shapeText: string;
}

export interface MatchedStorageRead {
  call: AnsweredCall;
  decoded: ReturnType<typeof decodeStorageValue>;
  badResult: boolean;
}

export interface VoucherCampaignReport {
  state: VoucherCampaignState | null;
  closeReason: VoucherCloseReason | null;
  environment: VoucherEnvironment | null;
  deploymentGenesis: string | null;
  deploymentInstruments: readonly string[] | null;
  activatedAtMs: string | null;
  expiresAtMs: string | null;
  observedBlock: number | null;
  observedTimeMs: string | null;
  blockTimestampMs: string | null;
  cutoffBlock: number | null;
  bootstrappedAt: number | null;
  eligibleAtBlock: boolean | null;
  evidence: string;
}

export interface VoucherPauseReport {
  globalPaused: boolean | null;
  retainedMintPaused: boolean | null;
  ledgerPaused: boolean | null;
  anyPaused: boolean | null;
  evidence: string;
}

export interface VoucherRoleIssuanceReport {
  status: VoucherIssuanceStatus;
  instrument: string | null;
  earningSource: VoucherEarningSource | null;
  conversionMode: VoucherConversionMode | null;
  expectedSourceMatch: boolean | null;
  inDeployment: boolean | null;
  unitsRaw: string | null;
  paired: boolean | null;
  symbol: string | null;
  decimals: number | null;
  assetStatus: VoucherAssetStatus | null;
  minimumBalanceRaw: string | null;
  balanceBeforeRaw: string | null;
  balanceAfterRaw: string | null;
  balanceDeltaMatches: boolean | null;
  accountStatus: VoucherAccountStatus | null;
  accountFrozen: boolean | null;
  onHoldRaw: string | null;
  nonTransferableOrHeld: boolean | null;
  skippedError: string | null;
  evidence: string;
}

export interface VoucherIndependenceReport {
  status: VoucherIndependenceStatus;
  distinctAccounts: boolean | null;
  evidence: string;
}

export interface PaymentVoucherReport {
  runtimeSupport: boolean;
  beforeAnnouncedStart: boolean;
  hasVoucherStorageReads: boolean;
  maxInstruments: number | null;
  campaign: VoucherCampaignReport;
  pauseState: VoucherPauseReport;
  buyerIssuance: VoucherRoleIssuanceReport;
  minerIssuance: VoucherRoleIssuanceReport;
  independence: VoucherIndependenceReport;
  evidence: string;
}

export interface CheckPaymentVoucherInput {
  calls: readonly AnsweredCall[];
  pin: StoragePinContext;
  blockHash: string;
  parentHash: string;
  height: number;
  sourceSeq: number;
  settled: VoucherBlockEvent | undefined;
  settledMixed: boolean;
  settledGroup: readonly VoucherBlockEvent[];
  issuances: readonly VoucherIssuanceFact[] | null;
  buyer: string | null;
  miner: string | null;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function hexToBytes(hex: string): Uint8Array {
  return Uint8Array.from(Buffer.from(hex.slice(2), "hex"));
}

function bytesToHex(bytes: Uint8Array): string {
  return "0x" + Buffer.from(bytes).toString("hex");
}

function decodeUtf8Hex(value: unknown): string | null {
  if (typeof value !== "string" || !HEX_BYTES.test(value)) return null;
  try {
    const text = UTF8_DECODER.decode(hexToBytes(value));
    return text.length > 0 ? text : null;
  } catch {
    return null;
  }
}

function unitVariant(value: unknown): string | null {
  const obj = asRecord(value);
  if (!obj || typeof obj.variant !== "string" || obj.fields !== null) return null;
  return obj.variant;
}

function readDecInt(value: unknown): string | null {
  return typeof value === "string" && DEC_INT.test(value) ? value : null;
}

function readU32(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= 0xffffffff ? value : null;
}

function readHash32(value: unknown): string | null {
  return typeof value === "string" && HASH32.test(value) ? value : null;
}

function parseEnvironment(value: unknown): VoucherEnvironment | null {
  const v = unitVariant(value);
  if (v === "Unknown" || v === "Devnet" || v === "Mainnet" || v === "Testnet") return v;
  return null;
}

function parseEarningSource(value: unknown): VoucherEarningSource | null {
  const v = unitVariant(value);
  if (v === "Agent" || v === "MinerBlockReward" || v === "MinerInferenceFee") return v;
  return null;
}

function parseConversionMode(value: unknown): VoucherConversionMode | null {
  const v = unitVariant(value);
  if (v === "Fixed" || v === "Floating") return v;
  return null;
}

function parseAssetStatus(value: unknown): VoucherAssetStatus | null {
  const v = unitVariant(value);
  if (v === "Live" || v === "Frozen" || v === "Destroying") return v;
  return null;
}

function parseAccountStatus(value: unknown): VoucherAccountStatus | null {
  const v = unitVariant(value);
  if (v === "Liquid" || v === "Frozen" || v === "Blocked") return v;
  return null;
}

function formatDispatchError(value: unknown): string | null {
  const outer = asRecord(value);
  if (!outer || typeof outer.variant !== "string") return null;
  if (outer.fields === null) return outer.variant;
  const fields = asRecord(outer.fields);
  if (!fields) return outer.variant;
  if (outer.variant === "Module") {
    const idx = readU32(fields.index);
    const errHex = typeof fields.error === "string" && HEX_BYTES.test(fields.error) ? fields.error : null;
    if (idx !== null && errHex !== null) return `Module(${idx}, ${errHex})`;
    return "Module";
  }
  const innerVariant = unitVariant(outer.fields);
  if (innerVariant !== null) return `${outer.variant}::${innerVariant}`;
  return outer.variant;
}

/** Encodes a short UTF-8 string as SCALE compact length prefix + UTF-8 bytes. */
export function scaleUtf8Bytes(text: string): Uint8Array {
  const body = Buffer.from(text, "utf8");
  const n = body.length;
  if (n < 64) {
    const out = new Uint8Array(1 + n);
    out.set([n << 2], 0);
    out.set(body, 1);
    return out;
  }
  if (n < 16384) {
    const v = (n << 2) | 1;
    const out = new Uint8Array(2 + n);
    out.set([v & 0xff, (v >> 8) & 0xff], 0);
    out.set(body, 2);
    return out;
  }
  throw Error("SCALE string length exceeds two-byte compact limit");
}

/** Matches recorded state_getStorage calls at `targetHash` against the derived key of `(pallet, entry, keys)`. */
export function matchStorageReadAt(
  calls: readonly AnsweredCall[],
  pin: StoragePinContext,
  pallet: string,
  entry: string,
  keys: readonly Uint8Array[],
  targetHash: string,
): MatchedStorageRead[] {
  const atHash = calls.filter((c) => {
    if (c.method !== "state_getStorage" || c.params.length !== 2 || c.params.at(1) !== targetHash) return false;
    const rawKey = c.params.at(0);
    if (typeof rawKey !== "string" || !NON_EMPTY_HEX_BYTES.test(rawKey)) return false;
    return keys.length === 0 ? rawKey.length === 66 : rawKey.length > 66;
  });
  if (atHash.length === 0) return [];
  const derived = storageKeyOf({
    specName: pin.specName,
    specVersion: pin.specVersion,
    genesisHash: pin.genesisHash,
    metadata: pin.metadata,
    lastRuntimeUpgrade: pin.lastRuntimeUpgrade,
    shapeText: pin.shapeText,
    pallet,
    entry,
    keys,
  });
  if (!derived.derived) return [];
  const expectedKeyHex = bytesToHex(derived.key);
  const candidates = atHash.filter((c) => c.params.at(0) === expectedKeyHex);
  const out: MatchedStorageRead[] = [];
  for (const c of candidates) {
    const validHexResult = typeof c.result === "string" && NON_EMPTY_HEX_BYTES.test(c.result);
    const decoded = decodeStorageValue({
      specName: pin.specName,
      specVersion: pin.specVersion,
      genesisHash: pin.genesisHash,
      metadata: pin.metadata,
      lastRuntimeUpgrade: pin.lastRuntimeUpgrade,
      shapeText: pin.shapeText,
      pallet,
      entry,
      keys,
      key: hexToBytes(expectedKeyHex),
      answer: validHexResult ? hexToBytes(c.result as string) : null,
    });
    out.push({ call: c, decoded, badResult: c.result !== null && !validHexResult });
  }
  return out;
}

type ReadSingleResult =
  | { kind: "missing" }
  | { kind: "ambiguous"; label: string }
  | { kind: "invalid"; reason: string }
  | { kind: "ok"; seq: number; stored: boolean; value: unknown };

function readSingleStorage(
  calls: readonly AnsweredCall[],
  pin: StoragePinContext,
  pallet: string,
  entry: string,
  keys: readonly Uint8Array[],
  targetHash: string,
  label: string,
): ReadSingleResult {
  const matches = matchStorageReadAt(calls, pin, pallet, entry, keys, targetHash);
  if (matches.length === 0) return { kind: "missing" };
  if (matches.length > 1) return { kind: "ambiguous", label };
  const m = matches.at(0)!;
  if (m.badResult) return { kind: "invalid", reason: `${label} seq ${m.call.seq} has non-hex storage bytes` };
  if (!m.decoded.decoded) return { kind: "invalid", reason: `${label} seq ${m.call.seq} refused: ${m.decoded.refused}` };
  return { kind: "ok", seq: m.call.seq, stored: m.decoded.stored, value: m.decoded.value };
}

interface ParsedDeployment {
  genesis: string | null;
  environment: VoucherEnvironment | null;
  instruments: readonly string[] | null;
}

function parseDeployment(value: unknown): ParsedDeployment | null {
  const rec = asRecord(value);
  if (!rec) return null;
  const genesis = readHash32(rec.genesis);
  const environment = parseEnvironment(rec.environment);
  const rawInstruments = rec.instruments;
  let instruments: string[] | null = null;
  if (Array.isArray(rawInstruments)) {
    const valid: string[] = [];
    for (const item of rawInstruments) {
      const h = readHash32(item);
      if (h !== null) valid.push(h);
    }
    if (valid.length === rawInstruments.length && valid.length > 0) {
      instruments = valid;
    }
  }
  return { genesis, environment, instruments };
}

function emptyRoleIssuance(status: VoucherIssuanceStatus, evidence: string): VoucherRoleIssuanceReport {
  return {
    status,
    instrument: null,
    earningSource: null,
    conversionMode: null,
    expectedSourceMatch: null,
    inDeployment: null,
    unitsRaw: null,
    paired: null,
    symbol: null,
    decimals: null,
    assetStatus: null,
    minimumBalanceRaw: null,
    balanceBeforeRaw: null,
    balanceAfterRaw: null,
    balanceDeltaMatches: null,
    accountStatus: null,
    accountFrozen: null,
    onHoldRaw: null,
    nonTransferableOrHeld: null,
    skippedError: null,
    evidence,
  };
}

function buildIndependenceReport(buyer: string | null, miner: string | null): VoucherIndependenceReport {
  if (buyer === null || miner === null) {
    return {
      status: "not_checked_on_chain",
      distinctAccounts: null,
      evidence: "Buyer and miner independence is not checked on chain; at least one party account is missing in this recording.",
    };
  }
  const distinctAccounts = buyer !== miner;
  return {
    status: "not_checked_on_chain",
    distinctAccounts,
    evidence: distinctAccounts
      ? "Buyer and miner independence is not checked on chain; recorded accounts differ (buyer !== miner), which does not prove separate off-chain control."
      : "Buyer and miner independence is not checked on chain; recorded channel record names one account as both agent and miner.",
  };
}

function parsePauseRead(
  read: ReadSingleResult,
  label: string,
  hash: string,
): { paused: boolean | null; sawRead: boolean; note: string } {
  if (read.kind === "missing") return { paused: null, sawRead: false, note: `${label} not recorded at ${hash}` };
  if (read.kind === "ambiguous") return { paused: null, sawRead: true, note: `${label} ambiguous at ${hash}` };
  if (read.kind === "invalid") return { paused: null, sawRead: true, note: read.reason };
  if (!read.stored) return { paused: false, sawRead: true, note: `${label} seq ${read.seq} returned null` };
  const rec = asRecord(read.value);
  const reasonText = rec ? decodeUtf8Hex(rec.reason) : null;
  const activated = rec ? readU32(rec.activated_at) : null;
  const expires = rec ? readU32(rec.expires_at) : null;
  const detailParts = [
    reasonText ? `reason ${JSON.stringify(reasonText)}` : null,
    activated !== null && expires !== null ? `blocks ${activated}..${expires}` : null,
  ].filter((x): x is string => x !== null);
  const suffix = detailParts.length > 0 ? ` (${detailParts.join(", ")})` : "";
  return { paused: true, sawRead: true, note: `${label} seq ${read.seq} active${suffix}` };
}

interface ParsedSkippedEvent {
  index: number;
  source: VoucherEarningSource | null;
  unitsRaw: string | null;
  errorText: string | null;
}

function findSkippedEventsForAccount(
  settledGroup: readonly VoucherBlockEvent[],
  account: string,
): ParsedSkippedEvent[] {
  const out: ParsedSkippedEvent[] = [];
  for (const ev of settledGroup) {
    if (ev.pallet !== "RetainedMint" || ev.event !== "VoucherMintSkipped") continue;
    const f = asRecord(ev.fields);
    if (!f || readHash32(f.beneficiary) !== account) continue;
    out.push({
      index: ev.index,
      source: parseEarningSource(f.source),
      unitsRaw: readDecInt(f.units),
      errorText: formatDispatchError(f.error),
    });
  }
  return out;
}

function anyVoucherMapReadPresent(
  calls: readonly AnsweredCall[],
  pin: StoragePinContext,
  blockHash: string,
  parentHash: string,
  instruments: readonly string[],
  accounts: readonly string[],
): boolean {
  const mapCalls = calls.filter((c) => {
    if (c.method !== "state_getStorage" || c.params.length !== 2) return false;
    const h = c.params.at(1);
    const k = c.params.at(0);
    return (h === blockHash || h === parentHash) && typeof k === "string" && NON_EMPTY_HEX_BYTES.test(k) && k.length > 66;
  });
  if (mapCalls.length === 0) return false;
  for (const asset of instruments) {
    const assetBytes = hexToBytes(asset);
    for (const [pallet, entry] of [
      ["Ledger", "Instruments"],
      ["Assets", "Asset"],
      ["Assets", "Metadata"],
    ] as const) {
      if (matchStorageReadAt(mapCalls, pin, pallet, entry, [assetBytes], blockHash).length > 0) return true;
    }
    for (const acct of accounts) {
      const acctBytes = hexToBytes(acct);
      if (matchStorageReadAt(mapCalls, pin, "Assets", "Account", [assetBytes, acctBytes], parentHash).length > 0) return true;
      if (matchStorageReadAt(mapCalls, pin, "Assets", "Account", [assetBytes, acctBytes], blockHash).length > 0) return true;
      if (matchStorageReadAt(mapCalls, pin, "Holder", "BalancesOnHold", [assetBytes, acctBytes], blockHash).length > 0) return true;
    }
  }
  return false;
}

function checkRoleIssuance(opts: {
  role: "buyer" | "miner";
  roleAccount: string | null;
  buyer: string | null;
  miner: string | null;
  settled: VoucherBlockEvent | undefined;
  settledMixed: boolean;
  settledGroup: readonly VoucherBlockEvent[];
  issuances: readonly VoucherIssuanceFact[] | null;
  sourceSeq: number;
  calls: readonly AnsweredCall[];
  pin: StoragePinContext;
  blockHash: string;
  parentHash: string;
  hasVoucherStorageReads: boolean;
  deploymentInstruments: readonly string[] | null;
  eligibleAtBlock: boolean | null;
}): VoucherRoleIssuanceReport {
  const {
    role,
    roleAccount,
    buyer,
    miner,
    settled,
    settledMixed,
    settledGroup,
    issuances,
    sourceSeq,
    calls,
    pin,
    blockHash,
    parentHash,
    hasVoucherStorageReads,
    deploymentInstruments,
    eligibleAtBlock,
  } = opts;

  if (!settled) {
    return emptyRoleIssuance("unknown", "Missing ComputeChannel.Settled for this channel in the recorded block.");
  }
  if (settledMixed) {
    return emptyRoleIssuance(
      "unknown",
      "Settlement extrinsic is shared with another channel; voucher issuance cannot be attributed to this channel.",
    );
  }
  if (buyer !== null && miner !== null && buyer === miner) {
    return emptyRoleIssuance(
      "unknown",
      "Ambiguous channel parties: parent channel record names one account as both agent and miner.",
    );
  }
  if (roleAccount === null) {
    return emptyRoleIssuance(
      "unknown",
      `Missing proved ${role} account for this channel; voucher role attribution requires ComputeChannel.Channels or ChannelOpened.`,
    );
  }

  const roleIssuances = (issuances ?? []).filter((item) => item.beneficiary === roleAccount);
  const skippedEvents = findSkippedEventsForAccount(settledGroup, roleAccount);

  if (roleIssuances.length === 0 && skippedEvents.length > 0) {
    if (skippedEvents.length > 1) {
      return emptyRoleIssuance(
        "unverified",
        `Multiple RetainedMint.VoucherMintSkipped events matched the ${role} account in the settlement extrinsic.`,
      );
    }
    const sk = skippedEvents.at(0)!;
    const expectedSourceMatch =
      sk.source === null
        ? null
        : role === "buyer"
          ? sk.source === "Agent"
          : sk.source === "MinerInferenceFee" || sk.source === "MinerBlockReward";
    return {
      ...emptyRoleIssuance(
        "skipped",
        `System.Events seq ${sourceSeq}, event ${sk.index}, RetainedMint.VoucherMintSkipped (${sk.errorText ?? "dispatch error"}) for ${role}`,
      ),
      earningSource: sk.source,
      expectedSourceMatch,
      unitsRaw: sk.unitsRaw,
      skippedError: sk.errorText,
    };
  }

  if (!hasVoucherStorageReads) {
    return emptyRoleIssuance(
      "unknown",
      roleIssuances.length > 0
        ? `No voucher storage reads recorded at ${blockHash}; cannot verify instrument descriptor, campaign eligibility, or balance delta for the ${role} issuance.`
        : `No voucher storage reads recorded at ${blockHash}; voucher issuance status for ${role} stays UNKNOWN.`,
    );
  }

  if (roleIssuances.length === 0) {
    const why =
      eligibleAtBlock === false
        ? `Campaign or mint is ineligible at block; no Assets.Issued, Ledger.Issued, or RetainedMint.VoucherMintSkipped event fired for ${role} in the settlement extrinsic.`
        : `No Assets.Issued, Ledger.Issued, or RetainedMint.VoucherMintSkipped event fired for ${role} in the settlement extrinsic.`;
    return emptyRoleIssuance("not_emitted", why);
  }

  if (roleIssuances.length > 1) {
    return emptyRoleIssuance(
      "unverified",
      `Multiple (${roleIssuances.length}) separate issuances matched the ${role} account in the settlement extrinsic; never blended into one total.`,
    );
  }

  const row = roleIssuances.at(0)!;
  const assetBytes = hexToBytes(row.asset);
  const accountBytes = hexToBytes(roleAccount);

  const instRead = readSingleStorage(calls, pin, "Ledger", "Instruments", [assetBytes], blockHash, "Ledger.Instruments");
  let earningSource: VoucherEarningSource | null = null;
  let conversionMode: VoucherConversionMode | null = null;
  let descriptorGenesis: string | null = null;
  let descriptorEnv: VoucherEnvironment | null = null;
  if (instRead.kind === "ok" && instRead.stored) {
    const rec = asRecord(instRead.value);
    if (rec) {
      earningSource = parseEarningSource(rec.source);
      conversionMode = parseConversionMode(rec.conversion_mode);
      descriptorGenesis = readHash32(rec.genesis);
      descriptorEnv = parseEnvironment(rec.environment);
    }
  }

  const assetRead = readSingleStorage(calls, pin, "Assets", "Asset", [assetBytes], blockHash, "Assets.Asset");
  let assetStatus: VoucherAssetStatus | null = null;
  let minimumBalanceRaw: string | null = null;
  if (assetRead.kind === "ok" && assetRead.stored) {
    const rec = asRecord(assetRead.value);
    if (rec) {
      assetStatus = parseAssetStatus(rec.status);
      minimumBalanceRaw = readDecInt(rec.min_balance);
    }
  }

  const metaRead = readSingleStorage(calls, pin, "Assets", "Metadata", [assetBytes], blockHash, "Assets.Metadata");
  let symbol: string | null = null;
  let decimals: number | null = null;
  if (metaRead.kind === "ok" && metaRead.stored) {
    const rec = asRecord(metaRead.value);
    if (rec) {
      symbol = decodeUtf8Hex(rec.symbol);
      decimals = typeof rec.decimals === "number" && Number.isSafeInteger(rec.decimals) && rec.decimals >= 0 && rec.decimals <= 255
        ? rec.decimals
        : null;
    }
  }

  const beforeRead = readSingleStorage(
    calls,
    pin,
    "Assets",
    "Account",
    [assetBytes, accountBytes],
    parentHash,
    "Assets.Account(before)",
  );
  let balanceBeforeRaw: string | null = null;
  let priorBalance: bigint | null = null;
  if (beforeRead.kind === "ok") {
    if (beforeRead.stored) {
      const rec = asRecord(beforeRead.value);
      const bal = rec ? readDecInt(rec.balance) : null;
      if (bal !== null) {
        balanceBeforeRaw = bal;
        priorBalance = BigInt(bal);
      }
    } else {
      // Explicitly recorded absent pre-block account means zero prior balance for delta check, while keeping reported balanceBeforeRaw null (never 0).
      priorBalance = 0n;
    }
  }

  const afterRead = readSingleStorage(
    calls,
    pin,
    "Assets",
    "Account",
    [assetBytes, accountBytes],
    blockHash,
    "Assets.Account(after)",
  );
  let balanceAfterRaw: string | null = null;
  let accountStatus: VoucherAccountStatus | null = null;
  let accountFrozen: boolean | null = null;
  if (afterRead.kind === "ok" && afterRead.stored) {
    const rec = asRecord(afterRead.value);
    if (rec) {
      balanceAfterRaw = readDecInt(rec.balance);
      accountStatus = parseAccountStatus(rec.status);
      if (accountStatus !== null) {
        accountFrozen = accountStatus === "Frozen" || accountStatus === "Blocked";
      }
    }
  }

  const balanceDeltaMatches =
    priorBalance !== null && balanceAfterRaw !== null
      ? BigInt(balanceAfterRaw) - priorBalance === BigInt(row.unitsRaw)
      : null;

  const holdRead = readSingleStorage(
    calls,
    pin,
    "Holder",
    "BalancesOnHold",
    [assetBytes, accountBytes],
    blockHash,
    "Holder.BalancesOnHold",
  );
  let onHoldRaw: string | null = null;
  let holdRecordedAbsent = false;
  if (holdRead.kind === "ok") {
    if (holdRead.stored) {
      onHoldRaw = readDecInt(holdRead.value);
    } else {
      holdRecordedAbsent = true;
    }
  }

  const holdNonZero = onHoldRaw !== null && BigInt(onHoldRaw) > 0n;
  const assetBlocked = assetStatus === "Frozen" || assetStatus === "Destroying";
  let nonTransferableOrHeld: boolean | null = null;
  if (assetBlocked || accountFrozen === true || holdNonZero) {
    nonTransferableOrHeld = true;
  } else if (
    assetStatus === "Live" &&
    accountStatus === "Liquid" &&
    (holdRecordedAbsent || (onHoldRaw !== null && BigInt(onHoldRaw) === 0n))
  ) {
    nonTransferableOrHeld = false;
  }

  const inDeployment = deploymentInstruments !== null ? deploymentInstruments.includes(row.asset) : null;
  const expectedSourceMatch =
    earningSource === null
      ? null
      : role === "buyer"
        ? earningSource === "Agent"
        : earningSource === "MinerInferenceFee" || earningSource === "MinerBlockReward";
  const descriptorChainOk =
    descriptorGenesis === null
      ? true
      : descriptorGenesis === pin.genesisHash && (descriptorEnv === null || descriptorEnv === "Testnet");

  const verified =
    row.paired &&
    expectedSourceMatch === true &&
    inDeployment === true &&
    eligibleAtBlock === true &&
    balanceDeltaMatches === true &&
    descriptorChainOk;

  const notes: string[] = [row.evidence];
  if (instRead.kind === "ok" && instRead.stored && earningSource !== null) {
    notes.push(`Ledger.Instruments seq ${instRead.seq} (${earningSource}/${conversionMode ?? "unrecorded"})`);
  } else if (instRead.kind === "ok" && !instRead.stored) {
    notes.push(`Ledger.Instruments seq ${instRead.seq} returned null`);
  } else if (instRead.kind === "ambiguous") {
    notes.push(`${instRead.label} ambiguous`);
  } else if (instRead.kind === "invalid") {
    notes.push(instRead.reason);
  } else {
    notes.push("Ledger.Instruments not recorded");
  }

  if (!row.paired) notes.push("unpaired issuance (Assets.Issued and Ledger.Issued did not match)");
  if (expectedSourceMatch === false) {
    notes.push(`instrument EarningSource ${earningSource} mismatches ${role} role`);
  }
  if (inDeployment === false) notes.push("instrument is not in Deployment.instruments");
  if (descriptorGenesis !== null && descriptorGenesis !== pin.genesisHash) {
    notes.push("instrument descriptor genesis mismatches chain genesis");
  }
  if (descriptorEnv !== null && descriptorEnv !== "Testnet") {
    notes.push(`instrument descriptor environment is ${descriptorEnv}`);
  }
  if (eligibleAtBlock === false) notes.push("campaign or pause check is not eligible at block");
  else if (eligibleAtBlock === null) notes.push("campaign or cutoff eligibility unrecorded");
  if (balanceDeltaMatches === true) {
    notes.push(`Assets.Account delta matches unitsRaw at ${blockHash}`);
  } else if (balanceDeltaMatches === false) {
    notes.push(`Assets.Account balance delta disagrees with issued unitsRaw ${row.unitsRaw}`);
  } else {
    notes.push("Assets.Account pre/post balance delta unrecorded");
  }
  if (nonTransferableOrHeld === true) {
    notes.push("non-transferable or held constraint present (asset/account freeze or Holder hold)");
  }

  return {
    status: verified ? "verified" : "unverified",
    instrument: row.asset,
    earningSource,
    conversionMode,
    expectedSourceMatch,
    inDeployment,
    unitsRaw: row.unitsRaw,
    paired: row.paired,
    symbol,
    decimals,
    assetStatus,
    minimumBalanceRaw,
    balanceBeforeRaw,
    balanceAfterRaw,
    balanceDeltaMatches,
    accountStatus,
    accountFrozen,
    onHoldRaw,
    nonTransferableOrHeld,
    skippedError: null,
    evidence: notes.join("; "),
  };
}

/** Evaluates recorded voucher campaign, pause, instrument, issuance, and balance evidence for one block. */
export function checkPaymentVoucher(input: CheckPaymentVoucherInput): PaymentVoucherReport {
  const {
    calls,
    pin,
    blockHash,
    parentHash,
    height,
    sourceSeq,
    settled,
    settledMixed,
    settledGroup,
    issuances,
    buyer,
    miner,
  } = input;

  const runtimeSupport = statesTestnetVoucher(pin.specName, pin.specVersion);
  const beforeAnnouncedStart = height < ANNOUNCED_VOUCHER_START_BLOCK;
  const independence = buildIndependenceReport(buyer, miner);

  if (!runtimeSupport) {
    const startNote = beforeAnnouncedStart
      ? ` Block ${height} is before announced voucher start block ${ANNOUNCED_VOUCHER_START_BLOCK}; no voucher earned amount is reported.`
      : "";
    const reason =
      `No voucher pallets exist in runtime ${pin.specName} ${pin.specVersion} (supported on flop-testnet >= 1014042).${startNote}`;
    return {
      runtimeSupport: false,
      beforeAnnouncedStart,
      hasVoucherStorageReads: false,
      maxInstruments: null,
      campaign: {
        state: null,
        closeReason: null,
        environment: null,
        deploymentGenesis: null,
        deploymentInstruments: null,
        activatedAtMs: null,
        expiresAtMs: null,
        observedBlock: null,
        observedTimeMs: null,
        blockTimestampMs: null,
        cutoffBlock: null,
        bootstrappedAt: null,
        eligibleAtBlock: beforeAnnouncedStart ? false : null,
        evidence: reason,
      },
      pauseState: {
        globalPaused: null,
        retainedMintPaused: null,
        ledgerPaused: null,
        anyPaused: null,
        evidence: reason,
      },
      buyerIssuance: emptyRoleIssuance("unsupported", reason),
      minerIssuance: emptyRoleIssuance("unsupported", reason),
      independence,
      evidence: reason,
    };
  }

  const maxInstDecoded = decodeConstantValue({
    specName: pin.specName,
    specVersion: pin.specVersion,
    genesisHash: pin.genesisHash,
    metadata: pin.metadata,
    lastRuntimeUpgrade: pin.lastRuntimeUpgrade,
    shapeText: pin.shapeText,
    pallet: "Ledger",
    constant: "MaxInstruments",
  });
  const maxInstruments = maxInstDecoded.decoded ? readU32(maxInstDecoded.value) : null;

  // Exclude known non-voucher storage keys at this block and its parent so recordings without voucher reads do zero voucher key derivation.
  const voucherCalls = calls.filter((c) => {
    if (c.method !== "state_getStorage" || c.params.length !== 2) return false;
    const rawKey = c.params.at(0);
    const target = c.params.at(1);
    if (target !== blockHash && target !== parentHash) return false;
    if (typeof rawKey !== "string" || !NON_EMPTY_HEX_BYTES.test(rawKey)) return false;
    return !isKnownNonVoucherStorageKey(rawKey);
  });

  const campRead = readSingleStorage(voucherCalls, pin, "Campaign", "Campaign", [], blockHash, "Campaign.Campaign");
  const obsRead = readSingleStorage(voucherCalls, pin, "Campaign", "ObservedTime", [], blockHash, "Campaign.ObservedTime");
  const tsRead = readSingleStorage(voucherCalls, pin, "Timestamp", "Now", [], blockHash, "Timestamp.Now");
  const cutoffRead = readSingleStorage(voucherCalls, pin, "RetainedMint", "Cutoff", [], blockHash, "RetainedMint.Cutoff");
  const cfgRead = readSingleStorage(
    voucherCalls,
    pin,
    "RetainedBootstrap",
    "Configuration",
    [],
    blockHash,
    "RetainedBootstrap.Configuration",
  );
  const bootRead = readSingleStorage(
    voucherCalls,
    pin,
    "RetainedBootstrap",
    "BootstrappedAt",
    [],
    blockHash,
    "RetainedBootstrap.BootstrappedAt",
  );
  const globalPauseRead = readSingleStorage(
    voucherCalls,
    pin,
    "EmergencyPause",
    "GlobalPause",
    [],
    blockHash,
    "EmergencyPause.GlobalPause",
  );
  const rmPauseRead = readSingleStorage(
    voucherCalls,
    pin,
    "EmergencyPause",
    "PausedPallets",
    [scaleUtf8Bytes("RetainedMint")],
    blockHash,
    'EmergencyPause.PausedPallets("RetainedMint")',
  );
  const ledgerPauseRead = readSingleStorage(
    voucherCalls,
    pin,
    "EmergencyPause",
    "PausedPallets",
    [scaleUtf8Bytes("Ledger")],
    blockHash,
    'EmergencyPause.PausedPallets("Ledger")',
  );

  let state: VoucherCampaignState | null = null;
  let closeReason: VoucherCloseReason | null = null;
  let deployment: ParsedDeployment | null = null;
  let activatedAtMs: string | null = null;
  let expiresAtMs: string | null = null;
  const campNotes: string[] = [];

  if (campRead.kind === "ok") {
    if (!campRead.stored) {
      state = "NeverEnabled";
      campNotes.push(`Campaign.Campaign seq ${campRead.seq} at ${blockHash} returned null (NeverEnabled)`);
    } else {
      const obj = asRecord(campRead.value);
      const variant = obj && typeof obj.variant === "string" ? obj.variant : null;
      if (variant === "NeverEnabled" && obj?.fields === null) {
        state = "NeverEnabled";
        campNotes.push(`Campaign.Campaign seq ${campRead.seq} at ${blockHash}: NeverEnabled`);
      } else if (variant === "Active") {
        state = "Active";
        const act = asRecord(obj?.fields);
        if (act) {
          deployment = parseDeployment(act.deployment);
          activatedAtMs = readDecInt(act.activated_at);
          expiresAtMs = readDecInt(act.expires_at);
        }
        campNotes.push(`Campaign.Campaign seq ${campRead.seq} at ${blockHash}: Active`);
      } else if (variant === "Closed") {
        state = "Closed";
        const closed = asRecord(obj?.fields);
        if (closed) {
          const act = asRecord(closed.activation);
          if (act) {
            deployment = parseDeployment(act.deployment);
            activatedAtMs = readDecInt(act.activated_at);
            expiresAtMs = readDecInt(act.expires_at);
          }
          const cr = unitVariant(closed.reason);
          if (cr === "Stopped" || cr === "Expired") closeReason = cr;
        }
        campNotes.push(
          `Campaign.Campaign seq ${campRead.seq} at ${blockHash}: Closed (${closeReason ?? "reason unrecorded"})`,
        );
      } else {
        campNotes.push(`Campaign.Campaign seq ${campRead.seq} returned unrecognized CampaignState`);
      }
    }
  } else if (campRead.kind === "missing") {
    campNotes.push(`No Campaign.Campaign read recorded at ${blockHash}`);
  } else if (campRead.kind === "ambiguous") {
    campNotes.push(`Ambiguous Campaign.Campaign reads at ${blockHash}`);
  } else {
    campNotes.push(campRead.reason);
  }

  let observedBlock: number | null = null;
  let observedTimeMs: string | null = null;
  if (obsRead.kind === "ok" && obsRead.stored && Array.isArray(obsRead.value) && obsRead.value.length === 2) {
    observedBlock = readU32(obsRead.value.at(0));
    observedTimeMs = readDecInt(obsRead.value.at(1));
    campNotes.push(`ObservedTime seq ${obsRead.seq}`);
  } else if (obsRead.kind === "ok" && !obsRead.stored) {
    campNotes.push(`ObservedTime seq ${obsRead.seq} returned null`);
  }

  let blockTimestampMs: string | null = null;
  if (tsRead.kind === "ok" && tsRead.stored) {
    blockTimestampMs = readDecInt(tsRead.value);
    campNotes.push(`Timestamp.Now seq ${tsRead.seq}`);
  } else if (tsRead.kind === "ok" && !tsRead.stored) {
    campNotes.push(`Timestamp.Now seq ${tsRead.seq} unstored`);
  }

  let cutoffBlock: number | null = null;
  if (cutoffRead.kind === "ok" && cutoffRead.stored) {
    cutoffBlock = readU32(cutoffRead.value);
    campNotes.push(`RetainedMint.Cutoff seq ${cutoffRead.seq} block ${cutoffBlock}`);
  } else if (cutoffRead.kind === "ok" && !cutoffRead.stored) {
    campNotes.push(`RetainedMint.Cutoff seq ${cutoffRead.seq} returned null`);
  }

  if (cfgRead.kind === "ok" && cfgRead.stored) {
    const rec = asRecord(cfgRead.value);
    const cfgDep = rec ? parseDeployment(rec.deployment) : null;
    if (deployment === null && cfgDep !== null) {
      deployment = cfgDep;
    }
    campNotes.push(`RetainedBootstrap.Configuration seq ${cfgRead.seq}`);
  } else if (cfgRead.kind === "ok" && !cfgRead.stored) {
    campNotes.push(`RetainedBootstrap.Configuration seq ${cfgRead.seq} returned null`);
  }

  let bootstrappedAt: number | null = null;
  if (bootRead.kind === "ok" && bootRead.stored) {
    bootstrappedAt = readU32(bootRead.value);
    campNotes.push(`RetainedBootstrap.BootstrappedAt seq ${bootRead.seq} block ${bootstrappedAt}`);
  } else if (bootRead.kind === "ok" && !bootRead.stored) {
    campNotes.push(`RetainedBootstrap.BootstrappedAt seq ${bootRead.seq} returned null`);
  }

  const globalPause = parsePauseRead(globalPauseRead, "GlobalPause", blockHash);
  const rmPause = parsePauseRead(rmPauseRead, 'PausedPallets("RetainedMint")', blockHash);
  const ledgerPause = parsePauseRead(ledgerPauseRead, 'PausedPallets("Ledger")', blockHash);
  const anyPauseSawRead = globalPause.sawRead || rmPause.sawRead || ledgerPause.sawRead;

  let anyPaused: boolean | null = null;
  if (globalPause.paused === true || rmPause.paused === true || ledgerPause.paused === true) {
    anyPaused = true;
  } else if (globalPause.paused === false && rmPause.paused === false && ledgerPause.paused === false) {
    anyPaused = false;
  }

  const pauseEvidence = anyPauseSawRead
    ? [globalPause.note, rmPause.note, ledgerPause.note].join("; ")
    : `No EmergencyPause storage reads recorded at ${blockHash}.`;

  const deploymentGenesis = deployment?.genesis ?? null;
  const environment = deployment?.environment ?? null;
  const deploymentInstruments = deployment?.instruments ?? null;

  let eligibleAtBlock: boolean | null = null;
  if (beforeAnnouncedStart) {
    eligibleAtBlock = false;
  } else if (
    state === "NeverEnabled" ||
    state === "Closed" ||
    anyPaused === true ||
    (cutoffBlock !== null && height < cutoffBlock) ||
    (environment !== null && environment !== "Testnet") ||
    (deploymentGenesis !== null && deploymentGenesis !== pin.genesisHash) ||
    (expiresAtMs !== null && blockTimestampMs !== null && BigInt(blockTimestampMs) >= BigInt(expiresAtMs))
  ) {
    eligibleAtBlock = false;
  } else if (
    state === "Active" &&
    environment === "Testnet" &&
    deploymentGenesis === pin.genesisHash &&
    cutoffBlock !== null &&
    height >= cutoffBlock &&
    anyPaused === false
  ) {
    eligibleAtBlock = true;
  }

  const candidateInstruments = [
    ...(deploymentInstruments ?? []),
    ...(issuances ?? []).map((item) => item.asset),
  ];
  const candidateAccounts = [buyer, miner].filter((a): a is string => a !== null);
  const anyStateReadPresent =
    campRead.kind !== "missing" ||
    obsRead.kind !== "missing" ||
    tsRead.kind !== "missing" ||
    cutoffRead.kind !== "missing" ||
    cfgRead.kind !== "missing" ||
    bootRead.kind !== "missing" ||
    anyPauseSawRead;
  const hasVoucherStorageReads =
    anyStateReadPresent ||
    anyVoucherMapReadPresent(voucherCalls, pin, blockHash, parentHash, candidateInstruments, candidateAccounts);

  const buyerIssuance = checkRoleIssuance({
    role: "buyer",
    roleAccount: buyer,
    buyer,
    miner,
    settled,
    settledMixed,
    settledGroup,
    issuances,
    sourceSeq,
    calls: voucherCalls,
    pin,
    blockHash,
    parentHash,
    hasVoucherStorageReads,
    deploymentInstruments,
    eligibleAtBlock,
  });

  const minerIssuance = checkRoleIssuance({
    role: "miner",
    roleAccount: miner,
    buyer,
    miner,
    settled,
    settledMixed,
    settledGroup,
    issuances,
    sourceSeq,
    calls: voucherCalls,
    pin,
    blockHash,
    parentHash,
    hasVoucherStorageReads,
    deploymentInstruments,
    eligibleAtBlock,
  });

  const campaign: VoucherCampaignReport = {
    state,
    closeReason,
    environment,
    deploymentGenesis,
    deploymentInstruments,
    activatedAtMs,
    expiresAtMs,
    observedBlock,
    observedTimeMs,
    blockTimestampMs,
    cutoffBlock,
    bootstrappedAt,
    eligibleAtBlock,
    evidence: campNotes.join("; "),
  };

  const pauseState: VoucherPauseReport = {
    globalPaused: globalPause.paused,
    retainedMintPaused: rmPause.paused,
    ledgerPaused: ledgerPause.paused,
    anyPaused,
    evidence: pauseEvidence,
  };

  let evidence: string;
  if (!hasVoucherStorageReads) {
    evidence =
      `Runtime ${pin.specName} ${pin.specVersion} includes voucher pallets, and no voucher storage reads were recorded at ${blockHash}; campaign, pause, and issuance verification stay unproved.`;
  } else if (beforeAnnouncedStart) {
    evidence = `Block ${height} is before announced voucher start block ${ANNOUNCED_VOUCHER_START_BLOCK}; no voucher earned amount is reported.`;
  } else {
    evidence =
      `Voucher state at ${blockHash}: campaign ${state ?? "unrecorded"}, paused ${anyPaused === null ? "unrecorded" : String(anyPaused)}, buyer ${buyerIssuance.status}, miner ${minerIssuance.status}.`;
  }

  return {
    runtimeSupport: true,
    beforeAnnouncedStart,
    hasVoucherStorageReads,
    maxInstruments,
    campaign,
    pauseState,
    buyerIssuance,
    minerIssuance,
    independence,
    evidence,
  };
}

function renderRoleSummary(role: VoucherRoleIssuanceReport | null | undefined, label: string, fallback: string): string {
  if (!role || role.status === "unknown" || role.status === "unsupported") {
    return `${label} UNKNOWN (${role?.evidence ?? fallback})`;
  }
  if (role.status === "skipped") {
    const err = role.skippedError ?? "dispatch error";
    const src = role.earningSource ?? "unproved";
    const units = role.unitsRaw ?? "unrecorded";
    return `${label} skipped source ${src} units (raw) ${units} error ${err} (${role.evidence})`;
  }
  if (role.status === "not_emitted") {
    return `${label} not emitted (${role.evidence})`;
  }
  if (role.instrument === null || role.unitsRaw === null) {
    return `${label} ${role.status} (${role.evidence})`;
  }
  const src = role.earningSource ?? "unproved";
  const constraintTag = role.nonTransferableOrHeld === true ? " [non-transferable/held]" : "";
  return `${label} ${role.status} instrument ${role.instrument} source ${src} units (raw) ${role.unitsRaw}${constraintTag} (${role.evidence})`;
}

/** Renders human-readable single-block voucher lines for `check-payment --format text`. */
export function renderVoucherLines(
  voucher: PaymentVoucherReport | null | undefined,
  fallbackEvidence?: string,
): string[] {
  const missingWhy = fallbackEvidence ?? "missing voucher report";
  if (voucher == null) {
    return [`Voucher evidence UNKNOWN (${missingWhy})`];
  }
  const buyer = voucher.buyerIssuance;
  const miner = voucher.minerIssuance;
  const detailed = voucher.hasVoucherStorageReads || buyer?.status === "skipped" || miner?.status === "skipped";
  if (!detailed) {
    const summaryStatus = !voucher.runtimeSupport ? "unsupported" : "UNKNOWN";
    const indNote = voucher.independence
      ? ` Buyer and miner independence is ${voucher.independence.status}.`
      : "";
    return [`Voucher evidence ${summaryStatus} (${voucher.evidence ?? missingWhy}${indNote})`];
  }
  const topStatus = !voucher.runtimeSupport
    ? "unsupported"
    : !voucher.hasVoucherStorageReads
      ? "UNKNOWN"
      : `${buyer?.status ?? "unknown"}/${miner?.status ?? "unknown"}`;

  const campaign = voucher.campaign;
  const campState =
    campaign?.state == null
      ? `UNKNOWN (${campaign?.evidence ?? voucher.evidence ?? missingWhy})`
      : campaign.closeReason !== null
        ? `${campaign.state} (${campaign.closeReason}) (${campaign.evidence})`
        : `${campaign.state} (${campaign.evidence})`;

  const pause = voucher.pauseState;
  const pauseText =
    pause?.anyPaused === true
      ? `paused (${pause.evidence})`
      : pause?.anyPaused === false
        ? `not paused (${pause.evidence})`
        : `UNKNOWN (${pause?.evidence ?? voucher.evidence ?? missingWhy})`;

  const ind = voucher.independence;
  const indLine =
    ind == null
      ? "Voucher independence UNKNOWN (missing independence check)"
      : `Voucher independence ${ind.status} (${ind.evidence})`;

  return [
    `Voucher evidence ${topStatus} (${voucher.evidence ?? missingWhy})`,
    `Voucher campaign ${campState}`,
    `Voucher pause ${pauseText}`,
    renderRoleSummary(buyer, "Voucher buyer issuance", voucher.evidence ?? missingWhy),
    renderRoleSummary(miner, "Voucher miner issuance", voucher.evidence ?? missingWhy),
    indLine,
  ];
}
