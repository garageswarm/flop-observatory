import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { checkPayment, renderPayment } from "../src/payment-check.js";
import { sample } from "./helpers/payment-sample.js";

const OBS_ROOT = new URL("../", import.meta.url).pathname;
const PAGE_PATH = join(OBS_ROOT, "PAYMENT-JSON.md");
const SHAPE_PATH = join(OBS_ROOT, "shapes", "flop-testnet-1014042.json");
const CHECKER_SRC_PATH = join(OBS_ROOT, "src", "payment-check.ts");
const VOUCHER_SRC_PATH = join(OBS_ROOT, "src", "payment-voucher.ts");
const RECEIPT_SRC_PATH = join(OBS_ROOT, "src", "payment-receipt.ts");
const NO_CHANNEL_FIXTURE = "fixtures/payment-318078";
const NO_CHANNEL_ID = "0xf7baf1ba6dbcedc32cf3a67e370c2260d295bc2a59539487811065c52f638179";
const NO_CHANNEL_AMOUNT = "0.085";

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterAll(() => {
  for (const d of tempDirs) rmSync(d, { recursive: true, force: true });
});

interface FieldRow {
  field: string;
  type: string;
  whenPresent: string;
  meaning: string;
  evidence: string;
  whenUnknown: string;
}

interface RefRow {
  recording: string;
  channel: string;
  amount: string;
}

interface ObservedRun {
  recording: string;
  withFeeSplit?: boolean;
  withAmount: boolean;
  withReceipt: boolean;
  hasChannelRead: boolean;
  output: Record<string, unknown>;
}

function readPage(): string {
  return readFileSync(PAGE_PATH, "utf8");
}

function sectionOf(pageText: string, heading: string): string {
  const marker = `\n## ${heading}\n`;
  const idx = pageText.indexOf(marker);
  if (idx === -1) throw new Error(`missing heading: ## ${heading}`);
  const rest = pageText.slice(idx + marker.length);
  const next = rest.indexOf("\n## ");
  return next === -1 ? rest : rest.slice(0, next);
}

function parseMarkdownTable(sectionText: string): string[][] {
  const lines = sectionText
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.startsWith("|") && l.endsWith("|"));
  if (lines.length < 3) throw new Error("expected markdown header, separator, and rows");
  return lines.slice(2).map((line) =>
    line
      .slice(1, -1)
      .split("|")
      .map((cell) => cell.trim()),
  );
}

function stripBackticks(s: string): string {
  return s.replace(/^`([^`]+)`$/, "$1");
}

function parseReferenceRecordings(pageText: string): RefRow[] {
  const rows = parseMarkdownTable(sectionOf(pageText, "Reference recordings"));
  if (rows.length !== 3) throw new Error(`expected 3 reference recordings, found ${rows.length}`);
  return rows.map((cols) => ({
    recording: stripBackticks(cols[0]!),
    channel: stripBackticks(cols[1]!),
    amount: stripBackticks(cols[2]!),
  }));
}

function parseFieldTable(pageText: string): FieldRow[] {
  const rows = parseMarkdownTable(sectionOf(pageText, "JSON fields"));
  return rows.map((cols) => {
    if (cols.length !== 6) throw new Error(`expected 6 columns in JSON fields table, got ${cols.length}`);
    return {
      field: stripBackticks(cols[0]!),
      type: cols[1]!,
      whenPresent: cols[2]!,
      meaning: cols[3]!,
      evidence: cols[4]!,
      whenUnknown: cols[5]!,
    };
  });
}

function parseEnumTable(pageText: string): Map<string, Set<string>> {
  const rows = parseMarkdownTable(sectionOf(pageText, "Enum values"));
  const out = new Map<string, Set<string>>();
  for (const cols of rows) {
    const field = stripBackticks(cols[0]!);
    const values = new Set([...cols[1]!.matchAll(/`([^`]+)`/g)].map((m) => m[1]!));
    out.set(field, values);
  }
  return out;
}

function genesisOfRecording(recDir: string): string {
  const runsDir = join(recDir, "runs");
  for (const run of readdirSync(runsDir).sort()) {
    const tapeLines = readFileSync(join(runsDir, run, "tape.jsonl"), "utf8").trimEnd().split("\n").slice(1);
    for (const line of tapeLines) {
      const row = JSON.parse(line) as { request?: { method?: string; params?: unknown[] }; answer?: { result?: unknown } };
      if (row.request?.method === "chain_getBlockHash" && JSON.stringify(row.request.params) === "[0]") {
        return row.answer?.result as string;
      }
    }
  }
  throw new Error(`missing genesis call in ${recDir}`);
}

function makeSampleReceipt(
  recDir: string,
  channel: string,
  outDir: string,
  name: string,
  base: Record<string, unknown>,
): string {
  const filePath = join(outDir, `${name}-receipt.json`);
  const payload = {
    v: "justweight-receipt/1",
    prev: "sha256:" + "0".repeat(64),
    hash: "sha256:" + "1".repeat(64),
    outputSha256: "sha256:" + "2".repeat(64),
    request: { maxUsd: "0.01" },
    caps: { maxTokens: 100 },
    route: { provider: "sample-provider" },
    cost: { chargedUsd: "0.005", chargedFlop: "1.0", escrowFlop: "2.0" },
    flopSettlement: {
      genesis: genesisOfRecording(recDir),
      channelId: channel,
      settledBlock: null,
      settledBlockHash: null,
      eventIndex: null,
      agent: base.buyer,
      miner: base.miner,
      modelHash: "0x" + "3".repeat(64),
      aggregateGn: base.measuredCompute,
      minerPaid: base.reportedMinerRaw,
      burned: "0",
      escrow: base.escrowRaw,
      settleTx: "0x" + "4".repeat(64),
      cooperative: true,
      complete: false,
      completeWith: "step-2",
    },
  };
  writeFileSync(filePath, JSON.stringify(payload), "utf8");
  return filePath;
}

function collectKeyPaths(value: unknown, prefix = "", types = new Map<string, Set<string>>()): Map<string, Set<string>> {
  const addType = (path: string, kind: string) => {
    if (!types.has(path)) types.set(path, new Set());
    types.get(path)!.add(kind);
  };
  if (value === null) {
    if (prefix) addType(prefix, "null");
    return types;
  }
  if (Array.isArray(value)) {
    if (value.length === 0) {
      addType(prefix, "array<empty>");
      return types;
    }
    for (const el of value) {
      if (el !== null && typeof el === "object" && !Array.isArray(el)) {
        addType(prefix, "array<object>");
        for (const [k, childVal] of Object.entries(el)) {
          collectKeyPaths(childVal, `${prefix}[].${k}`, types);
        }
      } else {
        addType(prefix, `array<${el === null ? "null" : typeof el}>`);
      }
    }
    return types;
  }
  if (typeof value === "object") {
    if (prefix) addType(prefix, "object");
    for (const [k, childVal] of Object.entries(value)) {
      collectKeyPaths(childVal, prefix ? `${prefix}.${k}` : k, types);
    }
    return types;
  }
  addType(prefix, typeof value);
  return types;
}

function unionKeyTypes(runs: readonly ObservedRun[]): Map<string, Set<string>> {
  const union = new Map<string, Set<string>>();
  for (const run of runs) {
    for (const [path, kinds] of collectKeyPaths(run.output)) {
      if (!union.has(path)) union.set(path, new Set());
      for (const k of kinds) union.get(path)!.add(k);
    }
  }
  return union;
}

function runReferenceMatrix(pageText: string): { refs: RefRow[]; runs: ObservedRun[] } {
  const refs = parseReferenceRecordings(pageText);
  const rcptDir = makeTempDir("obs-json-shape-");
  const runs: ObservedRun[] = [];
  for (const ref of refs) {
    const recDir = join(OBS_ROOT, ref.recording);
    const noAmt = checkPayment(recDir, ref.channel) as Record<string, unknown>;
    const rcptPath = makeSampleReceipt(recDir, ref.channel, rcptDir, ref.recording.replaceAll("/", "_"), noAmt);
    runs.push({
      recording: ref.recording, withAmount: false, withReceipt: false, hasChannelRead: true,
      withFeeSplit: true, output: checkPayment(recDir, ref.channel, undefined, undefined, "testnet-1014042"),
    });
    runs.push({ recording: ref.recording, withAmount: false, withReceipt: false, hasChannelRead: true, output: noAmt });
    runs.push({
      recording: ref.recording,
      withAmount: true,
      withReceipt: false,
      hasChannelRead: true,
      output: checkPayment(recDir, ref.channel, ref.amount) as Record<string, unknown>,
    });
    runs.push({
      recording: ref.recording,
      withAmount: false,
      withReceipt: true,
      hasChannelRead: true,
      output: checkPayment(recDir, ref.channel, undefined, rcptPath) as Record<string, unknown>,
    });
    runs.push({
      recording: ref.recording,
      withAmount: true,
      withReceipt: true,
      hasChannelRead: true,
      output: checkPayment(recDir, ref.channel, ref.amount, rcptPath) as Record<string, unknown>,
    });
  }
  runs.push({
    recording: NO_CHANNEL_FIXTURE, withAmount: false, withReceipt: false, hasChannelRead: false,
    withFeeSplit: true, output: checkPayment(join(OBS_ROOT, NO_CHANNEL_FIXTURE), NO_CHANNEL_ID, undefined, undefined, "testnet-1014042"),
  });
  return { refs, runs };
}

function allowedTypesForRow(typeCell: string): Set<string> {
  return new Set([...typeCell.matchAll(/`([^`]+)`/g)].map((m) => m[1]!));
}

function validateOutputCoveredByPage(pageText: string, emittedTypes: Map<string, Set<string>>): void {
  const rows = parseFieldTable(pageText);
  const pageSet = new Set(rows.map((r) => r.field));
  const missing = [...emittedTypes.keys()].filter((k) => !pageSet.has(k));
  if (missing.length > 0) {
    throw new Error(`emitted JSON path(s) missing from page: ${missing.join(", ")}`);
  }
}

function validatePageHasNoUnknownFields(pageText: string, emittedTypes: Map<string, Set<string>>): void {
  const rows = parseFieldTable(pageText);
  const extras = rows.map((r) => r.field).filter((f) => !emittedTypes.has(f));
  if (extras.length > 0) {
    throw new Error(`page lists field(s) absent from output union: ${extras.join(", ")}`);
  }
}

function validateConditionalPresence(pageText: string, refRuns: readonly ObservedRun[], noChannelRuns: readonly ObservedRun[]): void {
  const byField = new Map(parseFieldTable(pageText).map((r) => [r.field, r]));
  const hasKey = (out: Record<string, unknown>, path: string) => collectKeyPaths(out).has(path);

  for (const row of byField.values()) {
    if ((row.field === "feeSplit" || row.field.startsWith("feeSplit.")) && !row.whenPresent.includes("`--fee-split`")) {
      throw new Error(row.field + " must document presence with --fee-split");
    }
  }
  for (const run of refRuns) {
    if (hasKey(run.output, "feeSplit") !== Boolean(run.withFeeSplit)) throw new Error("feeSplit presence disagrees with flag");
    if (run.withReceipt) {
      if (!hasKey(run.output, "receipt")) throw new Error("expected receipt when --receipt is passed");
    } else {
      if (hasKey(run.output, "receipt")) throw new Error("unexpected receipt without --receipt");
    }
    if (run.withAmount) {
      if (hasKey(run.output, "fieldEvidence.expectedMinerRaw")) {
        throw new Error("unexpected fieldEvidence.expectedMinerRaw when --amount is given");
      }
      if (run.output.expectedMinerRaw === null) throw new Error("expected non-null expectedMinerRaw with --amount");
    } else {
      if (!hasKey(run.output, "fieldEvidence.expectedMinerRaw")) {
        throw new Error("expected fieldEvidence.expectedMinerRaw when --amount is omitted");
      }
      if (run.output.expectedMinerRaw !== null || run.output.matchesExpected !== null) {
        throw new Error("expected expectedMinerRaw and matchesExpected null without --amount");
      }
    }
  }

  for (const rKey of [
    "receipt",
    "receipt.schema",
    "receipt.complete",
    "receipt.threeBlockFieldsLeftNull",
    "receipt.claims",
    "receipt.claims[].field",
    "receipt.claims[].status",
    "receipt.claims[].receiptValue",
    "receipt.claims[].chainValue",
    "receipt.claims[].evidence",
    "receipt.evidence",
  ]) {
    const row = byField.get(rKey);
    if (!row || !/with `--receipt`/i.test(row.whenPresent)) {
      throw new Error(`${rKey} must document presence as with --receipt`);
    }
  }

  const expEvRow = byField.get("fieldEvidence.expectedMinerRaw");
  if (!expEvRow || !/without `--amount`/i.test(expEvRow.whenPresent)) {
    throw new Error("fieldEvidence.expectedMinerRaw must document presence as without --amount");
  }

  const channelDependent = [
    "grossSettlementRaw",
    "issuances",
    "issuances[].asset",
    "issuances[].beneficiary",
    "issuances[].beneficiaryRole",
    "issuances[].beneficiaryRoleEvidence",
    "issuances[].unitsRaw",
    "issuances[].paired",
    "issuances[].pallets",
    "issuances[].events",
    "issuances[].evidence",
    "channelAfter",
    "channelAfter.recordPresent",
    "channelAfter.state",
    "channelAfter.openingDepositRaw",
    "channelAfter.stillReserved",
    "channelAfter.stillReservedReason",
    "channelAfter.summary",
    "channelAfter.evidence",
    "transcriptCommitment",
    "transcriptCommitment.present",
    "transcriptCommitment.commitment",
    "transcriptCommitment.retention",
    "transcriptCommitment.evidence",
    "fieldEvidence.grossSettlementRaw",
    "fieldEvidence.issuances",
    "fieldEvidence.channelAfter",
    "fieldEvidence.transcriptCommitment",
    "fees[].payerRole",
    "fees[].payerRoleEvidence",
  ];
  for (const run of noChannelRuns) {
    for (const k of channelDependent) {
      if (hasKey(run.output, k)) throw new Error(`${k} must be absent without parent channel read`);
    }
  }
  for (const k of channelDependent) {
    const row = byField.get(k);
    if (!row || !/parent channel read/i.test(row.whenPresent)) {
      throw new Error(`${k} must document presence as requiring parent channel read`);
    }
  }
}

function validateNullNotZero(pageText: string, runs: readonly ObservedRun[]): void {
  const rows = parseFieldTable(pageText);
  const byField = new Map(rows.map((r) => [r.field, r]));
  const nullObserved = new Set<string>();
  for (const run of runs) {
    for (const [k, kinds] of collectKeyPaths(run.output)) {
      if (kinds.has("null")) nullObserved.add(k);
    }
  }
  for (const k of nullObserved) {
    const row = byField.get(k);
    if (!row) throw new Error(`null field missing from table: ${k}`);
    if (!allowedTypesForRow(row.type).has("null")) {
      throw new Error(`nullable field ${k} missing null in Type column`);
    }
    if (!row.whenUnknown || /^never$/i.test(row.whenUnknown)) {
      throw new Error(`nullable field ${k} must explain when it is null/UNKNOWN`);
    }
  }
  for (const row of rows) {
    const combined = `${row.meaning} ${row.whenUnknown}`;
    if (/(?:null|UNKNOWN)\s+(?:means|equals|is|counts as)\s+(?:the\s+digit\s+)?0\b/i.test(combined)) {
      throw new Error(`${row.field} equates null or UNKNOWN with 0`);
    }
  }
  if (!/UNKNOWN, never `?0`?/i.test(pageText)) {
    throw new Error("page must state null/missing fee or unknown values mean UNKNOWN, never 0");
  }
}

function validateEvidenceHonesty(pageText: string): void {
  const byField = new Map(parseFieldTable(pageText).map((r) => [r.field, r]));
  const ancestryRow = byField.get("atOrUnderFinalizedHead");
  const ancestryDetailRow = byField.get("ancestryDetail");
  if (!ancestryRow || !ancestryDetailRow) throw new Error("missing ancestry field rows");
  const ancestryText = `${ancestryRow.meaning} ${ancestryRow.evidence} ${ancestryRow.whenUnknown}`;
  if (/proves? (?:consensus )?finality|\bis finality\b/i.test(ancestryRow.meaning)) {
    throw new Error("atOrUnderFinalizedHead must not claim finality");
  }
  if (!/not finality/i.test(ancestryText) || !/consensus finality (?:was )?not checked/i.test(ancestryText)) {
    throw new Error("atOrUnderFinalizedHead must state it is not finality and consensus finality was not checked");
  }
  if (!/consensus finality (?:was )?not checked/i.test(`${ancestryDetailRow.meaning} ${ancestryDetailRow.evidence}`)) {
    throw new Error("ancestryDetail must state consensus finality was not checked");
  }
  const scoringRow = byField.get("scoring");
  if (!scoringRow) throw new Error("missing scoring");
  if (scoringRow.type !== "`null`") throw new Error("scoring type must stay null");
  if (!/no buyer scoring pallet or activation block exists in runtime state/i.test(scoringRow.whenUnknown)) {
    throw new Error("scoring must keep the missing scoring pallet reason");
  }
  if (/(?:^|\b)(?:was|is|gives|shows)\s+(?:a\s+)?measured\b/i.test(scoringRow.meaning) && !/never a measured/i.test(scoringRow.meaning)) {
    throw new Error("scoring must not claim measured value");
  }
  const voucherRow = byField.get("voucher");
  if (!voucherRow) throw new Error("missing voucher");
  if (voucherRow.type !== "`object`") throw new Error("voucher type must be object");
  if (/\b(?:mainnet FLOP|tradable|on-chain independence)\b/i.test(`${voucherRow.meaning} ${voucherRow.evidence}`)) {
    throw new Error("voucher must not claim mainnet FLOP conversion, tradability, or on-chain independence");
  }
  const stillReserved = byField.get("channelAfter.stillReserved");
  if (!stillReserved || stillReserved.type !== "`null`" || !/opening deposit and does not fall on settle/i.test(stillReserved.whenUnknown)) {
    throw new Error("channelAfter.stillReserved must stay null with the opening deposit reason");
  }
}

function validateObservedTypes(pageText: string, emittedTypes: Map<string, Set<string>>, runs: readonly ObservedRun[]): void {
  const byField = new Map(parseFieldTable(pageText).map((r) => [r.field, r]));
  for (const [path, observed] of emittedTypes.entries()) {
    const row = byField.get(path);
    if (!row) throw new Error(`missing row for ${path}`);
    const allowed = allowedTypesForRow(row.type);
    for (const kind of observed) {
      if (kind === "array<empty>") {
        if (![...allowed].some((t) => t.startsWith("array<"))) {
          throw new Error(`${path}: observed empty array, documented ${row.type}`);
        }
        continue;
      }
      if (!allowed.has(kind)) {
        throw new Error(`${path}: observed type ${kind}, documented ${row.type}`);
      }
    }
  }
  for (const run of runs) {
    const mVal = run.output.matchesExpected;
    if (run.withAmount && run.output.minerPaidRaw !== null && typeof mVal !== "boolean") {
      throw new Error("matchesExpected must be boolean when --amount is given alongside proved transfer");
    }
    if (!run.withAmount && mVal !== null) {
      throw new Error("matchesExpected must be null when --amount is omitted");
    }
  }
}

function sourceEnums(): Map<string, Set<string>> {
  const shape = JSON.parse(readFileSync(SHAPE_PATH, "utf8")) as {
    compute_channel: { channel_states: { name: string }[] };
  };
  const checkerSrc = readFileSync(CHECKER_SRC_PATH, "utf8");
  const voucherSrc = readFileSync(VOUCHER_SRC_PATH, "utf8");
  const receiptSrc = readFileSync(RECEIPT_SRC_PATH, "utf8");

  const unionValues = (src: string, typeName: string) => {
    const re = new RegExp(`export type ${typeName}\\s*=\\s*([\\s\\S]+?);`);
    const body = re.exec(src)![1]!;
    return new Set([...body.matchAll(/"([^"]+)"/g)].map((m) => m[1]!));
  };

  const partyRoles = unionValues(checkerSrc, "PartyRole");
  const palletsLine = /pallets:\s*readonly\s*\(([^)]+)\)\[\]/.exec(checkerSrc)![1]!;
  const pallets = new Set([...palletsLine.matchAll(/"([^"]+)"/g)].map((m) => m[1]!));
  const receiptStatuses = unionValues(receiptSrc, "ReceiptClaimStatus");
  const retentionClasses = unionValues(checkerSrc, "TranscriptRetention");
  const deliveryStatuses = unionValues(checkerSrc, "DeliveryLinkStatus");
  const campaignStates = unionValues(voucherSrc, "VoucherCampaignState");
  const closeReasons = unionValues(voucherSrc, "VoucherCloseReason");
  const environments = unionValues(voucherSrc, "VoucherEnvironment");
  const issuanceStatuses = unionValues(voucherSrc, "VoucherIssuanceStatus");
  const earningSources = unionValues(voucherSrc, "VoucherEarningSource");
  const conversionModes = unionValues(voucherSrc, "VoucherConversionMode");
  const assetStatuses = unionValues(voucherSrc, "VoucherAssetStatus");
  const accountStatuses = unionValues(voucherSrc, "VoucherAccountStatus");
  const independenceStatuses = unionValues(voucherSrc, "VoucherIndependenceStatus");

  const channelStates = new Set(shape.compute_channel.channel_states.map((s) => s.name));
  return new Map([
    ["status", new Set(["settled", "not seen"])],
    ["fees[].kind", new Set(["validator", "audit earmark", "transaction"])],
    ["fees[].payerRole", partyRoles],
    ["issuances[].beneficiaryRole", partyRoles],
    ["issuances[].pallets", pallets],
    ["channelAfter.state", channelStates],
    ["transcriptCommitment.retention", retentionClasses],
    ["delivery.status", deliveryStatuses],
    ["receipt.claims[].status", receiptStatuses],
    ["voucher.campaign.state", campaignStates],
    ["voucher.campaign.closeReason", closeReasons],
    ["voucher.campaign.environment", environments],
    ["voucher.buyerIssuance.status", issuanceStatuses],
    ["voucher.buyerIssuance.earningSource", earningSources],
    ["voucher.buyerIssuance.conversionMode", conversionModes],
    ["voucher.buyerIssuance.assetStatus", assetStatuses],
    ["voucher.buyerIssuance.accountStatus", accountStatuses],
    ["voucher.minerIssuance.status", issuanceStatuses],
    ["voucher.minerIssuance.earningSource", earningSources],
    ["voucher.minerIssuance.conversionMode", conversionModes],
    ["voucher.minerIssuance.assetStatus", assetStatuses],
    ["voucher.minerIssuance.accountStatus", accountStatuses],
    ["voucher.independence.status", independenceStatuses],
  ]);
}

function validateEnums(pageText: string, runs: readonly ObservedRun[]): void {
  const documented = parseEnumTable(pageText);
  const expected = sourceEnums();
  if (JSON.stringify([...(documented.get("feeSplit.verdict") ?? [])].sort()) !== JSON.stringify(["CHANGED", "SAME", "UNKNOWN"])) {
    throw new Error("feeSplit.verdict must list exactly SAME, CHANGED and UNKNOWN");
  }
  for (const [field, vals] of expected.entries()) {
    const docVals = documented.get(field);
    if (!docVals) throw new Error(`enum table missing field ${field}`);
    for (const v of vals) {
      if (!docVals.has(v)) throw new Error(`enum ${field} missing value ${v}`);
    }
  }
  for (const run of runs) {
    const out = run.output;
    const split = out.feeSplit as { verdict: string } | undefined;
    if (split !== undefined && !documented.get("feeSplit.verdict")?.has(split.verdict)) {
      throw new Error("emitted feeSplit.verdict absent from enum table: " + split.verdict);
    }
    if (!documented.get("status")?.has(String(out.status))) {
      throw new Error(`status value ${String(out.status)} missing from enum table`);
    }
    const fees = out.fees as Record<string, unknown>[];
    for (const f of fees) {
      if (!documented.get("fees[].kind")?.has(String(f.kind))) {
        throw new Error(`fee kind ${String(f.kind)} missing from enum table`);
      }
      if (typeof f.payerRole === "string" && !documented.get("fees[].payerRole")?.has(f.payerRole)) {
        throw new Error(`payerRole ${f.payerRole} missing from enum table`);
      }
    }
    if (Array.isArray(out.issuances)) {
      for (const item of out.issuances as Record<string, unknown>[]) {
        if (typeof item.beneficiaryRole === "string" && !documented.get("issuances[].beneficiaryRole")?.has(item.beneficiaryRole)) {
          throw new Error(`beneficiaryRole ${item.beneficiaryRole} missing from enum table`);
        }
        for (const p of item.pallets as string[]) {
          if (!documented.get("issuances[].pallets")?.has(p)) {
            throw new Error(`pallet ${p} missing from enum table`);
          }
        }
      }
    }
    const chAfter = out.channelAfter as Record<string, unknown> | undefined;
    if (chAfter && typeof chAfter.state === "string" && !documented.get("channelAfter.state")?.has(chAfter.state)) {
      throw new Error(`channelAfter.state ${chAfter.state} missing from enum table`);
    }
    const tr = out.transcriptCommitment as Record<string, unknown> | undefined;
    if (tr && typeof tr.retention === "string" && !documented.get("transcriptCommitment.retention")?.has(tr.retention)) {
      throw new Error(`transcriptCommitment.retention ${tr.retention} missing from enum table`);
    }
    const del = out.delivery as Record<string, unknown> | undefined;
    if (del && !documented.get("delivery.status")?.has(String(del.status))) {
      throw new Error(`delivery.status ${String(del.status)} missing from enum table`);
    }
    const rcpt = out.receipt as { claims?: { status: string }[] } | undefined;
    if (rcpt?.claims) {
      for (const c of rcpt.claims) {
        if (!documented.get("receipt.claims[].status")?.has(c.status)) {
          throw new Error(`receipt claim status ${c.status} missing from enum table`);
        }
      }
    }
    const v = out.voucher as {
      campaign?: Record<string, unknown>;
      buyerIssuance?: Record<string, unknown>;
      minerIssuance?: Record<string, unknown>;
      independence?: Record<string, unknown>;
    };
    if (v?.campaign) {
      for (const k of ["state", "closeReason", "environment"] as const) {
        if (typeof v.campaign[k] === "string" && !documented.get(`voucher.campaign.${k}`)?.has(v.campaign[k] as string)) {
          throw new Error(`voucher.campaign.${k} ${String(v.campaign[k])} missing from enum table`);
        }
      }
    }
    for (const roleKey of ["buyerIssuance", "minerIssuance"] as const) {
      const roleObj = v?.[roleKey];
      if (!roleObj) continue;
      for (const k of ["status", "earningSource", "conversionMode", "assetStatus", "accountStatus"] as const) {
        if (typeof roleObj[k] === "string" && !documented.get(`voucher.${roleKey}.${k}`)?.has(roleObj[k] as string)) {
          throw new Error(`voucher.${roleKey}.${k} ${String(roleObj[k])} missing from enum table`);
        }
      }
    }
    if (typeof v?.independence?.status === "string" && !documented.get("voucher.independence.status")?.has(v.independence.status)) {
      throw new Error(`voucher.independence.status ${v.independence.status} missing from enum table`);
    }
  }
}

function validateExactJsonKeyNames(pageText: string): void {
  const rows = parseFieldTable(pageText);
  const keySyntax = /^[a-zA-Z][a-zA-Z0-9]*(\[\])?(\.[a-zA-Z][a-zA-Z0-9]*(\[\])?)*$/;
  for (const row of rows) {
    if (!keySyntax.test(row.field)) {
      throw new Error(`field column must hold exact JSON key path, not display label: ${row.field}`);
    }
  }
}

function validateAgainstWordList(text: string, wordListFile: string): void {
  const raw = readFileSync(wordListFile, "utf8");
  const assign = /^[a-z_]+='([^'\n]+)'/m.exec(raw);
  const words = assign
    ? assign[1]!.split("|").filter(Boolean)
    : raw
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter((l) => l && !l.startsWith("#"));
  if (words.length === 0) throw new Error(`no words read from ${wordListFile}`);
  for (const w of words) {
    const re = new RegExp(`(?:^|[^a-zA-Z0-9])${w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?:[^a-zA-Z0-9]|$)`, "i");
    if (re.test(text)) throw new Error(`disallowed word matched from word list`);
  }
}

function validateCleanPublicText(pageText: string): void {
  if (/(?:^|[\s(`"'])\/[A-Za-z]/.test(pageText)) {
    throw new Error("disallowed absolute path on page");
  }
  for (const bad of ["progress/", "field-1b", "door-out", "on this tree"]) {
    if (pageText.toLowerCase().includes(bad.toLowerCase())) {
      throw new Error(`disallowed local reference on page: ${bad}`);
    }
  }
}

describe("payment check JSON answer shape page and offline parity", () => {
  it("every key path emitted by check-payment across the three reference recordings and flag modes is documented on the page", () => {
    const pageText = readPage();
    const { runs } = runReferenceMatrix(pageText);
    const emitted = unionKeyTypes(runs);
    validateOutputCoveredByPage(pageText, emitted);

    const dropFeePayer = pageText
      .split("\n")
      .filter((l) => !l.startsWith("| `fees[].payer` |"))
      .join("\n");
    expect(() => validateOutputCoveredByPage(dropFeePayer, emitted)).toThrow(/fees\[\]\.payer/);

    const dropExpected = pageText
      .split("\n")
      .filter((l) => !l.startsWith("| `expectedMinerRaw` |"))
      .join("\n");
    expect(() => validateOutputCoveredByPage(dropExpected, emitted)).toThrow(/expectedMinerRaw/);
  });

  it("every field listed on the page appears in the union of check-payment outputs across the reference recordings and flag modes", () => {
    const pageText = readPage();
    const { runs } = runReferenceMatrix(pageText);
    const emitted = unionKeyTypes(runs);
    validatePageHasNoUnknownFields(pageText, emitted);

    const withGhost = pageText.replace(
      "\n## Enum values\n",
      "| `ghostField` | `string` | always | invented field | none | none |\n\n## Enum values\n",
    );
    expect(() => validatePageHasNoUnknownFields(withGhost, emitted)).toThrow(/ghostField/);
  });

  it("nested object and array-element fields are walked across every array item, not only top-level keys or first items", () => {
    const pageText = readPage();
    const { runs } = runReferenceMatrix(pageText);
    const emitted = unionKeyTypes(runs);
    const firstFeesOnly = (runs[0]!.output.fees as Record<string, unknown>[])[0]!;
    expect(Object.hasOwn(firstFeesOnly, "payer")).toBe(false);
    expect(emitted.has("fees[].payer")).toBe(true);
    expect(emitted.has("runtime.specName")).toBe(true);
    expect(emitted.has("channelAfter.stillReserved")).toBe(true);
    expect(emitted.has("receipt.claims[].status")).toBe(true);

    validateOutputCoveredByPage(pageText, emitted);
    const dropNested = pageText
      .split("\n")
      .filter((l) => !l.startsWith("| `channelAfter.stillReserved` |"))
      .join("\n");
    expect(() => validateOutputCoveredByPage(dropNested, emitted)).toThrow(/channelAfter\.stillReserved/);
  });

  it("flag-dependent and recording-dependent fields match presence and absence across amount, receipt, and channel-read modes", () => {
    const pageText = readPage();
    const { runs } = runReferenceMatrix(pageText);
    const noChDir = join(OBS_ROOT, NO_CHANNEL_FIXTURE);
    const noChannelRuns: ObservedRun[] = [
      {
        recording: NO_CHANNEL_FIXTURE,
        withAmount: false,
        withReceipt: false,
        hasChannelRead: false,
        output: checkPayment(noChDir, NO_CHANNEL_ID) as Record<string, unknown>,
      },
      {
        recording: NO_CHANNEL_FIXTURE,
        withAmount: true,
        withReceipt: false,
        hasChannelRead: false,
        output: checkPayment(noChDir, NO_CHANNEL_ID, NO_CHANNEL_AMOUNT) as Record<string, unknown>,
      },
    ];
    validateConditionalPresence(pageText, runs, noChannelRuns);

    const alwaysReceipt = pageText.replace("| `receipt` | `object` | present with `--receipt` only |", "| `receipt` | `object` | always |");
    expect(() => validateConditionalPresence(alwaysReceipt, runs, noChannelRuns)).toThrow(/with --receipt/);

    const alwaysExpectedEvidence = pageText.replace(
      "| `fieldEvidence.expectedMinerRaw` | `string` | present only without `--amount` |",
      "| `fieldEvidence.expectedMinerRaw` | `string` | always |",
    );
    expect(() => validateConditionalPresence(alwaysExpectedEvidence, runs, noChannelRuns)).toThrow(/without --amount/);
  });

  it("every field that can be null is documented as UNKNOWN or absent and never as the digit zero", () => {
    const pageText = readPage();
    const { runs } = runReferenceMatrix(pageText);
    const noChDir = join(OBS_ROOT, NO_CHANNEL_FIXTURE);
    const allRuns: ObservedRun[] = [
      ...runs,
      {
        recording: NO_CHANNEL_FIXTURE,
        withAmount: false,
        withReceipt: false,
        hasChannelRead: false,
        output: checkPayment(noChDir, NO_CHANNEL_ID) as Record<string, unknown>,
      },
      {
        recording: NO_CHANNEL_FIXTURE,
        withAmount: true,
        withReceipt: false,
        hasChannelRead: false,
        output: checkPayment(noChDir, NO_CHANNEL_ID, NO_CHANNEL_AMOUNT) as Record<string, unknown>,
      },
    ];
    validateNullNotZero(pageText, allRuns);

    const zeroRefund = pageText.replace(
      "Verified refund in raw units backed by a unique escrow-to-buyer transfer.",
      "null means 0.",
    );
    expect(() => validateNullNotZero(zeroRefund, allRuns)).toThrow(/equates null or UNKNOWN with 0/);
  });

  it("evidence descriptions never claim consensus finality or measured scoring or voucher values", () => {
    const pageText = readPage();
    validateEvidenceHonesty(pageText);

    const overclaim = pageText.replace(
      "Block-height/hash ancestry comparison from recorded calls only (`atOrUnderFinalizedHead` is not finality; consensus finality was not checked).",
      "proves consensus finality.",
    );
    expect(() => validateEvidenceHonesty(overclaim)).toThrow(/finality/);

    const measuredScoring = pageText.replace(
      "Reserved placeholder for scoring applicability; never a measured scoring result.",
      "This is a measured scoring result.",
    );
    expect(() => validateEvidenceHonesty(measuredScoring)).toThrow(/measured/);
  });

  it("documented JSON types match every observed value type across all reference runs and flag modes", () => {
    const pageText = readPage();
    const { runs } = runReferenceMatrix(pageText);
    const noChDir = join(OBS_ROOT, NO_CHANNEL_FIXTURE);
    const allRuns: ObservedRun[] = [
      ...runs,
      {
        recording: NO_CHANNEL_FIXTURE,
        withAmount: false,
        withReceipt: false,
        hasChannelRead: false,
        output: checkPayment(noChDir, NO_CHANNEL_ID) as Record<string, unknown>,
      },
      {
        recording: NO_CHANNEL_FIXTURE,
        withAmount: true,
        withReceipt: false,
        hasChannelRead: false,
        output: checkPayment(noChDir, NO_CHANNEL_ID, NO_CHANNEL_AMOUNT) as Record<string, unknown>,
      },
    ];
    const emitted = unionKeyTypes(allRuns);
    validateObservedTypes(pageText, emitted, allRuns);

    const wrongHeight = pageText.replace("| `height` | `number` |", "| `height` | `string` |");
    expect(() => validateObservedTypes(wrongHeight, emitted, allRuns)).toThrow(/height: observed type number/);

    const wrongMatch = pageText.replace("| `matchesExpected` | `boolean`, `null` |", "| `matchesExpected` | `number`, `null` |");
    expect(() => validateObservedTypes(wrongMatch, emitted, allRuns)).toThrow(/matchesExpected: observed type boolean/);
  });

  it("every enum field documents all values defined in the checker and runtime shape sources as well as all fixture values", () => {
    const pageText = readPage();
    const { runs } = runReferenceMatrix(pageText);
    validateEnums(pageText, runs);

    const dropState = pageText.replaceAll(", `PendingAck`", "");
    expect(() => validateEnums(dropState, runs)).toThrow(/missing value PendingAck/);

    const dropRole = pageText.replaceAll(", `another account`", "");
    expect(() => validateEnums(dropRole, runs)).toThrow(/missing value another account/);
  });

  it("documented field names are exact JSON key paths and never text receipt display labels", () => {
    const pageText = readPage();
    validateExactJsonKeyNames(pageText);

    const renamed = pageText.replace("| `expectedMinerRaw` |", "| `Expected miner payout (raw)` |");
    expect(() => validateExactJsonKeyNames(renamed)).toThrow(/exact JSON key path/);
  });

  it("the JSON shape page and its test contain no local paths, disallowed words, or runtime-joined words", () => {
    const pageText = readPage();
    validateCleanPublicText(pageText);
    expect(() => validateCleanPublicText(pageText + "\n/tmp/local\n")).toThrow(/absolute path/);
    expect(() => validateCleanPublicText(pageText + "\nSee progress/live.log\n")).toThrow(/local reference/);

    const wordDir = makeTempDir("obs-words-");
    const sampleList = join(wordDir, "words.txt");
    writeFileSync(sampleList, "sampleterm\n", "utf8");
    validateAgainstWordList(pageText, sampleList);
    expect(() => validateAgainstWordList(pageText + "\nsampleterm\n", sampleList)).toThrow(/disallowed word/);

    const externalList = process.env.OBSERVATORY_WORD_LIST_FILE;
    if (externalList) {
      validateAgainstWordList(pageText, externalList);
      const testSelf = readFileSync(new URL(import.meta.url), "utf8");
      validateAgainstWordList(testSelf, externalList);
    }

    const testSelf = readFileSync(new URL(import.meta.url), "utf8");
    expect(testSelf.match(/\[\s*"[^"\n]*"\s*(?:,\s*"[^"\n]*"\s*)+\]\.join\(""\)/g) ?? []).toEqual([]);
    const titles = [...testSelf.matchAll(/\b(?:it|test|describe)\(\s*["'`]([^"'`]*)["'`]/g)].map((m) => m[1]!);
    expect(titles.filter((t) => /\bway \d+\b|\bseat\b/i.test(t))).toEqual([]);
  });

  it("filled ancestryDetail strings match what the page says about each of the four texts", () => {
    const pageText = readPage();
    const row = parseFieldTable(pageText).find((r) => r.field === "ancestryDetail");
    if (!row) throw new Error("missing ancestryDetail row");
    const ref396572 = parseReferenceRecordings(pageText).find((r) => r.recording === "fixtures/payment-396572-with-channel");
    if (!ref396572) throw new Error("missing fixtures/payment-396572-with-channel reference row");

    const childDir = sample("child");
    tempDirs.push(childDir);
    const nullHeaderDir = sample("null-header");
    tempDirs.push(nullHeaderDir);

    const childOut = checkPayment(childDir, ref396572.channel, ref396572.amount) as { ancestryDetail: string | null };
    const nullHeaderOut = checkPayment(nullHeaderDir, ref396572.channel, ref396572.amount) as { ancestryDetail: string | null };
    expect(childOut.ancestryDetail).toMatch(/recorded head names the payment block as its direct parent/);
    expect(nullHeaderOut.ancestryDetail).toMatch(/chain_getHeader returned null for the reported head/);
    expect(childOut.ancestryDetail).not.toContain("consensus finality was not checked");
    expect(nullHeaderOut.ancestryDetail).not.toContain("consensus finality was not checked");

    if (/explicitly states consensus finality was not checked when populated/i.test(row.meaning)) {
      expect(childOut.ancestryDetail).toContain("consensus finality was not checked");
    }

    expect(row.meaning).toContain("recorded head names the payment block as its direct parent");
    expect(row.meaning).toContain("at or under the finalized head, by this endpoint's answers");
    expect(row.meaning).toContain("consensus finality was not checked");
    expect(row.meaning).toContain("no finalized head claim: header run");
    expect(row.meaning).toContain("chain_getHeader returned null for the reported head");
    expect(row.meaning).toMatch(/only the endpoint finalized-head reading/i);

    const checkerSrc = readFileSync(CHECKER_SRC_PATH, "utf8");
    expect(checkerSrc).toContain("; consensus finality was not checked");
  });

  it("the page opening states unproved fields are null or omitted where the table says so, matching bundles without a parent channel read", () => {
    const pageText = readPage();
    const opening = pageText.split(/\n## /)[0] ?? "";
    const noChannelOut = checkPayment(join(OBS_ROOT, NO_CHANNEL_FIXTURE), NO_CHANNEL_ID) as Record<string, unknown>;

    for (const key of ["grossSettlementRaw", "issuances", "channelAfter"]) {
      expect(Object.hasOwn(noChannelOut, key)).toBe(false);
    }

    if (/Any field that is unproved or unavailable from the recording is emitted as JSON `null`/i.test(opening)) {
      expect(Object.hasOwn(noChannelOut, "grossSettlementRaw")).toBe(true);
    }

    expect(opening).toMatch(/\bomitted\b/i);
    expect(opening).toMatch(/When present/i);
    expect(opening).toMatch(/`?UNKNOWN`?, never `?0`?, and never treated as satisfied/i);
  });
});

it("keeps both default receipt formats byte identical when the fee comparison is omitted", () => {
  const dir = join(OBS_ROOT, "fixtures/payment-456258-with-channel");
  const channel = "0xb9cf90c5cbe33c93aa50e8d97bb270efb78a38e130cfa8ff4095f572aea7f6ba";
  const plain = checkPayment(dir, channel);
  const digest = (s: string) => createHash("sha256").update(s + "\n").digest("hex");
  expect(digest(JSON.stringify(plain, null, 2))).toBe("2a00f1dcf88381f512fa77b8ddb4be8373237d739809d582e2eed6e16977d7d6");
  expect(digest(renderPayment(plain))).toBe("662e2b7f41b9071898651dc5272e745dbdfd4c6c058ffe5a762c1d42f16d8a3a");
  const { feeSplit, ...rest } = checkPayment(dir, channel, undefined, undefined, "testnet-1014042");
  expect(rest).toEqual(plain);
  expect(feeSplit?.verdict).toBe("SAME");
});
