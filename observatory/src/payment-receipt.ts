// Local reader and comparer for external session receipts built from the documented field shape.
import { readRegularFile } from "./files.js";
import { heightFromText } from "./height.js";
import { JsonNumberToken } from "./json-number.js";
import { own } from "./own.js";
import { strictJson } from "./transport.js";

const RECEIPT_SCHEMA = "justweight-receipt/1";
const HASH32 = /^0x[0-9a-f]{64}$/;
const RAW_INT = /^(0|[1-9]\d*)$/;

export type ReceiptClaimStatus = "match" | "mismatch" | "not_checked" | "unknown";

export interface ReceiptClaim {
  field: string;
  status: ReceiptClaimStatus;
  receiptValue: string | boolean | null;
  chainValue: string | boolean | null;
  evidence: string;
}

export interface PaymentReceiptReport {
  schema: string;
  complete: false;
  threeBlockFieldsLeftNull: boolean;
  claims: readonly ReceiptClaim[];
  evidence: string;
}

export interface ChainFactsForReceipt {
  genesis: string;
  genesisSeq: number;
  channel: string;
  height: number;
  headerSeq: number;
  blockHash: string;
  eventsSeq: number;
  settledEventIndex: number | null;
  buyer: string | null;
  buyerEvidence: string;
  miner: string | null;
  minerEvidence: string;
  escrowRaw: string | null;
  escrowEvidence: string;
  reportedMinerRaw: string | null;
  burnedRaw: string | null;
  measuredCompute: string | null;
  measuredComputeEvidence: string;
  cooperative: boolean | null;
  cooperativeEvidence: string;
  modelHash: string | null;
  modelHashEvidence: string;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) && !(value instanceof JsonNumberToken);
}

function parseOptionalObject(value: unknown, name: string): Record<string, unknown> | null {
  if (value === undefined || value === null) return null;
  if (!isPlainObject(value)) throw Error("receipt refused: invalid " + name);
  return value;
}

function parseOptionalInt(value: unknown, name: string): number | null {
  if (value === undefined || value === null) return null;
  const number = value instanceof JsonNumberToken ? heightFromText(value.text, "decimal") : null;
  if (number !== null) return number;
  throw Error("receipt refused: invalid " + name);
}

function parseOptionalHash(value: unknown, name: string): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value === "string" && HASH32.test(value)) return value;
  throw Error("receipt refused: invalid " + name);
}

function parseOptionalRaw(value: unknown, name: string, emptyMeansNull = false): string | null {
  if (value === undefined || value === null || (emptyMeansNull && value === "")) return null;
  if (typeof value === "string" && RAW_INT.test(value)) return value;
  throw Error("receipt refused: invalid " + name);
}

function parseOptionalBool(value: unknown, name: string): boolean | null {
  if (value === undefined || value === null) return null;
  if (typeof value === "boolean") return value;
  throw Error("receipt refused: invalid " + name);
}

function parseOptionalText(value: unknown, name: string): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value === "string") return value;
  throw Error("receipt refused: invalid " + name);
}

function compareClaim(
  field: string,
  receiptValue: string | boolean | null,
  chainValue: string | boolean | null,
  chainEvidence: string,
  nullReason: string,
): ReceiptClaim {
  if (receiptValue === null) {
    return { field, status: "unknown", receiptValue: null, chainValue, evidence: nullReason };
  }
  if (chainValue === null) {
    return {
      field,
      status: "not_checked",
      receiptValue,
      chainValue: null,
      evidence: "receipt's word only; " + chainEvidence,
    };
  }
  if (receiptValue === chainValue) {
    return {
      field,
      status: "match",
      receiptValue,
      chainValue,
      evidence: field + " equals " + chainEvidence,
    };
  }
  return {
    field,
    status: "mismatch",
    receiptValue,
    chainValue,
    evidence: field + " disagrees with " + chainEvidence,
  };
}

function uncheckedClaim(field: string, value: string | boolean | null, reason: string): ReceiptClaim {
  if (value === null) {
    return {
      field,
      status: "unknown",
      receiptValue: null,
      chainValue: null,
      evidence: "receipt left " + field + " null; " + reason,
    };
  }
  return {
    field,
    status: "not_checked",
    receiptValue: value,
    chainValue: null,
    evidence: "receipt's word only; " + reason,
  };
}

export function checkPaymentReceipt(receiptPath: string, chain: ChainFactsForReceipt): PaymentReceiptReport {
  let bytes: Buffer;
  try {
    bytes = readRegularFile(receiptPath);
  } catch {
    throw Error("receipt refused: cannot read regular file");
  }
  const parsed = strictJson(bytes, true);
  if ("problem" in parsed) throw Error("receipt refused: " + parsed.problem);
  if (!isPlainObject(parsed.value)) throw Error("receipt refused: expected a JSON object");

  const doc = parsed.value;
  const schema = own(doc, "v");
  if (schema !== RECEIPT_SCHEMA) throw Error("receipt refused: expected schema " + RECEIPT_SCHEMA);

  const settlementRaw = own(doc, "flopSettlement");
  if (!isPlainObject(settlementRaw)) throw Error("receipt refused: missing flopSettlement object");

  const receiptGenesis = parseOptionalHash(own(settlementRaw, "genesis"), "flopSettlement.genesis");
  if (receiptGenesis !== chain.genesis) {
    throw Error("receipt refused: receipt genesis does not match recorded chain genesis");
  }

  const receiptChannel = parseOptionalHash(own(settlementRaw, "channelId"), "flopSettlement.channelId");
  if (receiptChannel !== chain.channel) {
    throw Error("receipt refused: receipt channelId does not match asked channel");
  }

  const settledBlock = parseOptionalInt(own(settlementRaw, "settledBlock"), "flopSettlement.settledBlock");
  const settledBlockHash = parseOptionalHash(own(settlementRaw, "settledBlockHash"), "flopSettlement.settledBlockHash");
  const eventIndex = parseOptionalInt(own(settlementRaw, "eventIndex"), "flopSettlement.eventIndex");
  const agent = parseOptionalHash(own(settlementRaw, "agent"), "flopSettlement.agent");
  const miner = parseOptionalHash(own(settlementRaw, "miner"), "flopSettlement.miner");
  const modelHash = parseOptionalText(own(settlementRaw, "modelHash"), "flopSettlement.modelHash");
  const aggregateGn = parseOptionalRaw(own(settlementRaw, "aggregateGn"), "flopSettlement.aggregateGn", true);
  const minerPaid = parseOptionalRaw(own(settlementRaw, "minerPaid"), "flopSettlement.minerPaid");
  const burned = parseOptionalRaw(own(settlementRaw, "burned"), "flopSettlement.burned");
  const escrow = parseOptionalRaw(own(settlementRaw, "escrow"), "flopSettlement.escrow");
  const settleTx = parseOptionalText(own(settlementRaw, "settleTx"), "flopSettlement.settleTx");
  const cooperative = parseOptionalBool(own(settlementRaw, "cooperative"), "flopSettlement.cooperative");
  const settledComplete = parseOptionalBool(own(settlementRaw, "complete"), "flopSettlement.complete");
  const completeWith = parseOptionalText(own(settlementRaw, "completeWith"), "flopSettlement.completeWith");

  const prev = parseOptionalText(own(doc, "prev"), "prev");
  const hash = parseOptionalText(own(doc, "hash"), "hash");
  const outputSha256 = parseOptionalText(own(doc, "outputSha256"), "outputSha256");
  const requestObj = parseOptionalObject(own(doc, "request"), "request");
  const capsObj = parseOptionalObject(own(doc, "caps"), "caps");
  const routeObj = parseOptionalObject(own(doc, "route"), "route");
  const costObj = parseOptionalObject(own(doc, "cost"), "cost");

  const maxUsd = requestObj ? parseOptionalText(own(requestObj, "maxUsd"), "request.maxUsd") : null;
  const chargedUsd = costObj ? parseOptionalText(own(costObj, "chargedUsd"), "cost.chargedUsd") : null;
  const chargedFlop = costObj ? parseOptionalText(own(costObj, "chargedFlop"), "cost.chargedFlop") : null;
  const escrowFlop = costObj ? parseOptionalText(own(costObj, "escrowFlop"), "cost.escrowFlop") : null;

  const missingSettled = "Missing ComputeChannel.Settled for this channel in the recorded block.";
  const settledPrefix =
    chain.settledEventIndex === null
      ? missingSettled
      : "System.Events seq " + chain.eventsSeq + ", event " + chain.settledEventIndex + ", ComputeChannel.Settled";

  const claims: ReceiptClaim[] = [
    compareClaim(
      "flopSettlement.genesis",
      receiptGenesis,
      chain.genesis,
      "chain_getBlockHash(0) seq " + chain.genesisSeq,
      "receipt left flopSettlement.genesis null",
    ),
    compareClaim(
      "flopSettlement.channelId",
      receiptChannel,
      chain.channel,
      chain.settledEventIndex === null
        ? "asked channel (System.Events seq " + chain.eventsSeq + " has no Settled event)"
        : "asked channel and " + settledPrefix + ".channel_id",
      "receipt left flopSettlement.channelId null",
    ),
    compareClaim(
      "flopSettlement.settledBlock",
      settledBlock === null ? null : String(settledBlock),
      String(chain.height),
      "chain_getHeader seq " + chain.headerSeq + " number",
      "receipt left flopSettlement.settledBlock null; only a finalized block knows it",
    ),
    compareClaim(
      "flopSettlement.settledBlockHash",
      settledBlockHash,
      chain.blockHash,
      "System.Events seq " + chain.eventsSeq + " block hash",
      "receipt left flopSettlement.settledBlockHash null; only a finalized block knows it",
    ),
    compareClaim(
      "flopSettlement.eventIndex",
      eventIndex === null ? null : String(eventIndex),
      chain.settledEventIndex === null ? null : String(chain.settledEventIndex),
      settledPrefix,
      "receipt left flopSettlement.eventIndex null; only a finalized block knows it",
    ),
    compareClaim(
      "flopSettlement.agent",
      agent,
      chain.buyer,
      chain.buyerEvidence,
      "receipt left flopSettlement.agent null",
    ),
    compareClaim(
      "flopSettlement.miner",
      miner,
      chain.miner,
      chain.minerEvidence,
      "receipt left flopSettlement.miner null",
    ),
    compareClaim(
      "flopSettlement.escrow",
      escrow,
      chain.escrowRaw,
      chain.escrowEvidence,
      "receipt left flopSettlement.escrow null",
    ),
    compareClaim(
      "flopSettlement.minerPaid",
      minerPaid,
      chain.reportedMinerRaw,
      chain.settledEventIndex === null ? missingSettled : settledPrefix + ".miner_paid",
      "receipt left flopSettlement.minerPaid null",
    ),
    compareClaim(
      "flopSettlement.burned",
      burned,
      chain.burnedRaw,
      chain.settledEventIndex === null ? missingSettled : settledPrefix + ".burned",
      "receipt left flopSettlement.burned null",
    ),
    compareClaim(
      "flopSettlement.aggregateGn",
      aggregateGn,
      chain.measuredCompute,
      chain.measuredComputeEvidence,
      "receipt left flopSettlement.aggregateGn absent or null",
    ),
    modelHash === null || HASH32.test(modelHash)
      ? compareClaim(
          "flopSettlement.modelHash",
          modelHash,
          chain.modelHash,
          chain.modelHashEvidence,
          "receipt left flopSettlement.modelHash null",
        )
      : uncheckedClaim(
          "flopSettlement.modelHash",
          modelHash,
          "flopSettlement.modelHash is not a 32-byte lowercase hex hash",
        ),
    compareClaim(
      "flopSettlement.cooperative",
      cooperative,
      chain.cooperative,
      chain.cooperativeEvidence,
      "receipt left flopSettlement.cooperative null",
    ),
    uncheckedClaim("flopSettlement.settleTx", settleTx, "settleTx is not checked by this reader"),
    uncheckedClaim(
      "flopSettlement.complete",
      settledComplete,
      "complete flag stays the receipt's word and never marks chain evidence complete",
    ),
    uncheckedClaim(
      "flopSettlement.completeWith",
      completeWith,
      "names an upstream step and is not a chain fact",
    ),
    uncheckedClaim("prev", prev, "canonical JSON byte rules are outside the note; hash link not checked"),
    uncheckedClaim("hash", hash, "canonical JSON byte rules are outside the note; hash not checked"),
  ];

  if (costObj !== null) {
    claims.push(
      uncheckedClaim("cost.chargedFlop", chargedFlop, "writer append is absent from the note; no recorded counterpart"),
      uncheckedClaim("cost.escrowFlop", escrowFlop, "writer append is absent from the note; no recorded counterpart"),
      uncheckedClaim("cost.chargedUsd", chargedUsd, "USD figure is not a chain unit and is never a chain zero"),
    );
  }
  if (requestObj !== null) {
    claims.push(
      uncheckedClaim("request", "present", "not a chain field"),
      uncheckedClaim("request.maxUsd", maxUsd, "USD cap is not a chain unit and is never a chain zero"),
    );
  }
  if (capsObj !== null) claims.push(uncheckedClaim("caps", "present", "not a chain field"));
  if (routeObj !== null) claims.push(uncheckedClaim("route", "present", "not a chain field"));
  if (outputSha256 !== null) claims.push(uncheckedClaim("outputSha256", outputSha256, "not a chain field"));

  const threeBlockFieldsLeftNull = settledBlock === null && settledBlockHash === null && eventIndex === null;
  const nullNote = threeBlockFieldsLeftNull
    ? "The three settlement block fields (settledBlock, settledBlockHash, eventIndex) were left null by the receipt."
    : "Receipt provided non-null value(s) for settlement block locator fields; checked above against recorded header/block/event.";

  return {
    schema: RECEIPT_SCHEMA,
    complete: false,
    threeBlockFieldsLeftNull,
    claims,
    evidence:
      "Receipt read locally without outside code or network. " +
      nullNote +
      " Unchecked claims remain the receipt's word only and never alter chain evidence or finality.",
  };
}
