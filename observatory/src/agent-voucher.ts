// One grant and one receipt, with a separate recorded payment check. No network or signing.
import { accountKey } from "./account-key.js";
import { readRegularFile } from "./files.js";
import { TESTNET_GENESIS } from "./network-profile.js";
import { own } from "./own.js";
import { checkPayment } from "./payment-check.js";
import { strictJson } from "./transport.js";
import { units } from "./units.js";

const UNKNOWN = "UNKNOWN";
const FIRST_ELIGIBLE_BLOCK = 448897;
const HASH = /^0x[0-9a-f]{64}$/;
const RAW = /^\d+$/;
const DECIMAL = /^\d+(?:\.\d+)?$/;
const TRANSFER = /^Balances\.Transfer event \d+ from runtime escrow to the recorded miner\.$/;

type Match = boolean | "UNKNOWN";
export interface RecordedPayment {
  buyer: string | null;
  channelId: string;
  genesis: string;
  minerPaidRaw: string | null;
  headerNumber?: number;
  status: "settled" | "not seen";
  fieldEvidence: { minerPaidRaw: string };
}
export interface AgentVoucherInput {
  label: string;
  selectedAccount: string;
  grant?: unknown;
  typedGrantAmount?: string;
  typedRecipient?: string;
  receipt?: unknown;
  secondReceipt?: unknown;
  recording?: RecordedPayment;
}

function object(value: unknown): object | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value : undefined;
}
function field(value: unknown, name: string): unknown {
  const obj = object(value);
  return obj === undefined ? undefined : own(obj, name);
}
function text(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}
function key(value: unknown): string | null {
  return typeof value === "string" ? accountKey(value) : null;
}
function match(a: unknown, b: unknown): Match {
  const left = key(a), right = key(b);
  return left === null || right === null ? UNKNOWN : left === right;
}
function decimal(value: unknown): string | null {
  if (typeof value === "string" && DECIMAL.test(value)) return value;
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return null;
  const shown = String(value);
  if (!DECIMAL.test(shown)) return null;
  const digits = shown.replace(".", "");
  return Number.isSafeInteger(Number(digits)) ? shown : null;
}
function raw(value: unknown): string | null {
  return typeof value === "string" && RAW.test(value) ? BigInt(value).toString() : null;
}
function settlement(receipt: unknown) {
  return field(receipt, "v") === "justweight-receipt/1"
    ? object(field(receipt, "flopSettlement")) : undefined;
}
function grantCell(input: AgentVoucherInput): string {
  const grant = input.grant;
  const tx = text(field(grant, "tx_hash"));
  if (tx === null || !HASH.test(tx) || field(grant, "finalized") !== true) return UNKNOWN;
  const amount = field(grant, "amount");
  const recorded = amount !== undefined;
  const shown = decimal(recorded ? amount : input.typedGrantAmount);
  return shown === null ? UNKNOWN : shown + (recorded ? " recorded" : " typed");
}
function labelOf(label: string): string {
  // A short plain label is not an account, file path, or a multiline statement.
  if (!/^[A-Za-z0-9][A-Za-z0-9 ._-]{0,39}$/.test(label)) throw Error("invalid label");
  return label;
}

export function agentVoucher(input: AgentVoucherInput) {
  const label = labelOf(input.label);
  const first = settlement(input.receipt);
  let buyerMatches = match(input.selectedAccount, field(first, "agent"));
  let amount = raw(field(first, "minerPaid"));
  if (input.secondReceipt !== undefined) {
    const second = settlement(input.secondReceipt);
    const channel = text(field(first, "channelId")), genesis = text(field(first, "genesis"));
    if (channel === null || !HASH.test(channel) || genesis === null || !HASH.test(genesis) ||
        field(second, "channelId") !== channel || field(second, "genesis") !== genesis ||
        match(input.selectedAccount, field(second, "agent")) !== true ||
        amount === null || raw(field(second, "minerPaid")) !== amount) {
      amount = null;
      if (buyerMatches !== false) buyerMatches = UNKNOWN;
    }
  }
  const record = input.recording;
  const channel = text(field(first, "channelId")), genesis = text(field(first, "genesis"));
  const reported = buyerMatches === true && amount !== null;
  const settled = reported && record !== undefined && record.status === "settled" &&
    match(input.selectedAccount, record.buyer) === true &&
    channel !== null && HASH.test(channel) && channel === record.channelId &&
    genesis !== null && HASH.test(genesis) && genesis === record.genesis &&
    raw(record.minerPaidRaw) === amount && TRANSFER.test(record.fieldEvidence.minerPaidRaw);
  const height = settled ? record?.headerNumber : undefined;
  const before = height !== undefined && Number.isSafeInteger(height) && height >= 0 && height < FIRST_ELIGIBLE_BLOCK;
  const row = {
    label,
    claimed: grantCell(input),
    spent: reported ? units(BigInt(amount!)) + (settled ? " settled" : " reported") : UNKNOWN,
    voucher: before ? "earns none" : UNKNOWN,
    miners: "https://testnet.flopscan.io/",
  };
  return { row, buyerMatches, recipientProved: false, independenceProved: false };
}

interface AgentVoucherFiles {
  label: string;
  selectedAccount: string;
  grantPath?: string;
  typedGrantAmount?: string;
  typedRecipient?: string;
  receiptPath?: string;
  secondReceiptPath?: string;
  recordingPath?: string;
}
function read(path: string | undefined): unknown {
  if (path === undefined) return undefined;
  const parsed = strictJson(readRegularFile(path));
  if ("problem" in parsed) throw Error("invalid input JSON");
  return parsed.value;
}

/** Read the existing payment reader's evidence; callers cannot provide a claimed chain result as a file. */
export function readAgentVoucher(files: AgentVoucherFiles) {
  const receipt = read(files.receiptPath);
  const secondReceipt = read(files.secondReceiptPath);
  const grant = read(files.grantPath);
  const first = settlement(receipt);
  let recording: RecordedPayment | undefined;
  const channel = text(field(first, "channelId"));
  if (files.recordingPath !== undefined && channel !== null && HASH.test(channel)) {
    try {
      const result = checkPayment(files.recordingPath, channel);
      // checkPayment refuses a recording outside its reviewed testnet genesis.
      recording = {
        buyer: result.buyer, channelId: result.channel, genesis: TESTNET_GENESIS,
        minerPaidRaw: result.minerPaidRaw, headerNumber: result.height,
        status: result.status === "settled" ? "settled" : "not seen",
        fieldEvidence: { minerPaidRaw: result.fieldEvidence.minerPaidRaw },
      };
    } catch {
      // An unusable recording is not evidence of a settlement. Keep only the receipt report.
    }
  }
  return agentVoucher({
    label: files.label, selectedAccount: files.selectedAccount, grant, receipt, secondReceipt,
    typedGrantAmount: files.typedGrantAmount, typedRecipient: files.typedRecipient, recording,
  }).row;
}
