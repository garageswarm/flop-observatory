// Offline third-party dashboard snapshot verification and like-for-like comparison against saved FLOP Observatory recordings.
// Offline reader: no network imports, third-party URL fetches, or exported-path snapshot reads.
import { hasAbsoluteLocalPath } from "./compare-provenance.js";
import { heightFromText, isBoundedInteger } from "./height.js";
import { JsonNumberToken } from "./json-number.js";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { readBlocks } from "./channel-cost/recordings.js";
import { evidenceFeeFromBundle } from "./evidence-fee.js";
import { feeLevel } from "./fee-level.js";
import { feedText } from "./feed.js";
import { readRegularFile } from "./files.js";
import { findDeniedAccounts } from "./live-page.js";
import { own } from "./own.js";
import { cell, esc, PAGE_CSS, row } from "./page-sections.js";
import { checkPayment, paymentCalls } from "./payment-check.js";
import { readyOutFolder } from "./record-run.js";
import { readAnsweredRecording } from "./recording-reader.js";
import { EXIT, readFlags, sumsText } from "./run-command.js";
import { reviewedGenesisOf } from "./scale/block.js";
import { parseZoned } from "./strict.js";
import { sumsOf } from "./sums.js";
import { strictJson } from "./transport.js";
import { units } from "./units.js";

export const DASHBOARD_SNAPSHOT_SCHEMA = "flop-observatory/dashboard-snapshot@0";
export const DASHBOARD_COMPARE_SCHEMA = "flop-observatory/dashboard-compare@0";
export const STUCK_ESCROW_REPORT_SCHEMA = "flop-observatory/stuck-escrow@0";
export const STUCK_ESCROW_BUNDLE_SCHEMA = "flop-observatory/stuck-escrow-bundle@0";

export const FIGURE_IDS = ["fee_multiplier", "evidence_cost", "expired_channel_refunds", "stuck_escrow"] as const;
export type FigureId = (typeof FIGURE_IDS)[number];
export type CompareVerdict = "SAME" | "DIFFERENT" | "UNKNOWN";

export const COMPARE_BANNER_NOTE =
  "Read only. Offline comparison of saved FLOP Observatory recordings against one timestamped snapshot of a third-party testnet dashboard. Blank grey cells mean unknown, never 0. Each row states what our recording shows at its recorded block and never claims a third-party figure is wrong. Trust is single-endpoint RPC, not consensus proof.";

export const NOT_COMPARED_FIGURES: readonly { name: string; reason: string }[] = [
  { name: "Blocks", reason: "UNKNOWN (our status checks read head only, not full chain history metrics)" },
  { name: "Paid sessions", reason: "UNKNOWN (no chain-wide lifetime paid-session counter in Phase 1 recordings)" },
  { name: "FLOP spent", reason: "UNKNOWN (Phase 1 recordings do not query lifetime Total* settlement counters)" },
  { name: "Miners who can earn", reason: "UNKNOWN (our miner board covers an activity window, not live eligible sets)" },
  { name: "Validators", reason: "UNKNOWN (validator set metrics are outside reviewed Phase 1 storage shapes)" },
  { name: "Incidents", reason: "UNKNOWN (observatory detects local pauses and chain resets only)" },
];

const FIGURE_LABELS = new Map<FigureId, string>([
  ["fee_multiplier", "Fee multiplier"],
  ["evidence_cost", "Evidence cost"],
  ["expired_channel_refunds", "Expired channel refunds"],
  ["stuck_escrow", "Stuck escrow in expired channels"],
]);

const PKG_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const REPO_ROOT = resolve(PKG_ROOT, "..");
const EXPORTED_ROOTS = [PKG_ROOT, resolve(REPO_ROOT, "public-root"), resolve(REPO_ROOT, "LICENSE")];

const DEC_UINT = /^(0|[1-9]\d*)$/;
const DEC_NUM = /^(0|[1-9]\d*)(?:\.(\d+))?$/;
const SHA256_HEX = /^[0-9a-f]{64}$/;
const HASH32 = /^0x[0-9a-f]{64}$/;

const STUCK_ESCROW_DEFINITIONS = new Set([
  "non_closed_past_pending_ack_deadline",
  "non_closed_past_settling_challenge_end",
]);

export class CompareRefusal extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CompareRefusal";
  }
}

export interface SnapshotArtifact {
  file: string;
  url: string;
  http_status: number;
  content_type: string | null;
  fetched_at_utc: string;
  bytes: number;
  sha256: string;
}

export interface SnapshotFigureSpec {
  figure_id: FigureId;
  artifact_file: string;
  locator: string;
  raw_text: string;
  unit: string | null;
  definition: string | null;
  block_height: number | null;
  block_span: [number, number] | null;
  as_of_utc: string | null;
  runtime_spec: number | null;
  rounding_tolerance_raw: string | null;
}

export interface DashboardSnapshot {
  dir: string;
  sha256sums_sha256: string;
  manifest_sha256: string;
  schema: typeof DASHBOARD_SNAPSHOT_SCHEMA;
  subject_label: string;
  captured_at_utc: string;
  captured_by: string;
  artifacts: SnapshotArtifact[];
  figures: SnapshotFigureSpec[];
}

export interface CompareRow {
  figure_id: FigureId;
  label: string;
  our_value: string | null;
  our_unit: string | null;
  our_source: string | null;
  our_block: string | null;
  snapshot_value: string | null;
  snapshot_unit: string | null;
  snapshot_source: string | null;
  snapshot_block_or_time: string | null;
  verdict: CompareVerdict;
  reason: string;
}

export interface CompareReport {
  schema: typeof DASHBOARD_COMPARE_SCHEMA;
  trust: "fixture";
  banner_note: string;
  snapshot: {
    subject_label: string;
    captured_at_utc: string;
    captured_by: string;
    manifest_sha256: string;
    sha256sums_sha256: string;
    artifacts: SnapshotArtifact[];
  };
  recordings: {
    kind: string;
    detail: string;
  }[];
  rows: CompareRow[];
  not_compared: { name: string; reason: string }[];
}

export interface CompareDashboardArgs {
  dashboardSnapshot: string;
  ours: string;
  out: string;
  feeRecording: string | null;
  evidenceRecording: string | null;
  refundRecording: string | null;
  boardRecording: string | null;
  escrowRecording: string | null;
}

export interface CompareDashboardOptions {
  dashboardSnapshot: string;
  ours: ReadonlySet<string>;
  out: string;
  feeRecording: string | null;
  evidenceRecording: string | null;
  refundRecording: string | null;
  boardRecording: string | null;
  escrowRecording: string | null;
}

export interface BuildCompareResult {
  code: number;
  reason: string;
  report: CompareReport | null;
}

function refuse(message: string): never {
  throw new CompareRefusal(message);
}

function sha256Hex(data: string | Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

function asObj(v: unknown, label: string): Record<string, unknown> {
  if (v === null || typeof v !== "object" || Array.isArray(v) || v instanceof JsonNumberToken) refuse(`${label} must be an object`);
  return v as Record<string, unknown>;
}

function asNonEmptyStr(v: unknown, label: string): string {
  if (typeof v !== "string" || v.trim() === "") refuse(`${label} must be a non-empty string`);
  return v;
}

function asNullableStr(v: unknown, label: string): string | null {
  if (v === null) return null;
  return asNonEmptyStr(v, label);
}

function asSafeInt(v: unknown, label: string): number {
  const n = v instanceof JsonNumberToken ? heightFromText(v.text, "decimal", -Number.MAX_SAFE_INTEGER) : v;
  if (!isBoundedInteger(n, -Number.MAX_SAFE_INTEGER)) refuse(`${label} must be a safe integer`);
  return n;
}

function asHeight(v: unknown, label: string): number {
  const n = asSafeInt(v, label);
  if (!isBoundedInteger(n)) refuse(`${label} must be a non-negative integer`);
  return n;
}

function asNullableHeight(v: unknown, label: string): number | null {
  return v === null ? null : asHeight(v, label);
}

function asUtcTimestamp(v: unknown, label: string): string {
  const s = asNonEmptyStr(v, label);
  if (!s.endsWith("Z") || parseZoned(s) === null) refuse(`${label} must be a valid UTC ISO-8601 timestamp ending in Z`);
  return s;
}

function canonicalPath(p: string): string {
  const abs = resolve(p);
  let cur = abs;
  const tail: string[] = [];
  while (!existsSync(cur)) {
    const parent = resolve(cur, "..");
    if (parent === cur) return abs;
    tail.unshift(relative(parent, cur));
    cur = parent;
  }
  try {
    return resolve(realpathSync(cur), ...tail);
  } catch {
    return abs;
  }
}

function pathWithinRoot(root: string, target: string): boolean {
  const rel = relative(root, target);
  return rel === "" || (rel !== ".." && !rel.startsWith("../") && !rel.startsWith("..\\") && resolve(root, rel) === target);
}

/** True iff `targetDir` equals or sits inside an exported repository root (`observatory/`, `public-root/`, `LICENSE`), lexically or physically. */
export function isInsideExportedPath(targetDir: string, repoRoot: string = REPO_ROOT): boolean {
  const resolvedTarget = resolve(targetDir);
  const physicalTarget = canonicalPath(resolvedTarget);
  const roots =
    resolve(repoRoot) === REPO_ROOT
      ? EXPORTED_ROOTS
      : [resolve(repoRoot, "observatory"), resolve(repoRoot, "public-root"), resolve(repoRoot, "LICENSE")];
  for (const root of roots) {
    const physicalRoot = canonicalPath(root);
    if (pathWithinRoot(root, resolvedTarget) || pathWithinRoot(physicalRoot, physicalTarget)) {
      return true;
    }
  }
  return false;
}

function readRealDirEntries(dir: string, label: string): string[] {
  let st;
  try {
    st = lstatSync(dir);
  } catch {
    refuse(`${label} is missing or unreadable`);
  }
  if (st.isSymbolicLink() || !st.isDirectory()) refuse(`${label} must be a real non-symlink directory`);
  return readdirSync(dir).sort();
}

function collectSortedFolderFiles(dir: string, allowedTopDirs: ReadonlySet<string>, allowedTopFiles: ReadonlySet<string>, label: string): readonly (readonly [string, Buffer])[] {
  const entries: [string, Buffer][] = [];
  const topNames = readRealDirEntries(dir, label);
  for (const name of topNames) {
    if (name === "SHA256SUMS") continue;
    const abs = join(dir, name);
    const st = lstatSync(abs);
    if (st.isSymbolicLink()) refuse(`${label} contains symlink ${name}`);
    if (allowedTopFiles.has(name)) {
      if (!st.isFile()) refuse(`${label} entry ${name} must be a regular file`);
      entries.push([name, readRegularFile(abs)]);
      continue;
    }
    if (allowedTopDirs.has(name)) {
      if (!st.isDirectory()) refuse(`${label} entry ${name} must be a directory`);
      const stack = [name];
      while (stack.length > 0) {
        const curRel = stack.pop()!;
        const curAbs = join(dir, curRel);
        for (const child of readdirSync(curAbs).sort()) {
          const childRel = `${curRel}/${child}`;
          const childAbs = join(dir, childRel);
          const childStat = lstatSync(childAbs);
          if (childStat.isSymbolicLink()) refuse(`${label} contains symlink ${childRel}`);
          if (childStat.isDirectory()) stack.push(childRel);
          else if (childStat.isFile()) entries.push([childRel, readRegularFile(childAbs)]);
          else refuse(`${label} entry ${childRel} must be a regular file or directory`);
        }
      }
      continue;
    }
    refuse(`${label} contains unexpected entry ${name}`);
  }
  entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return entries;
}

/** Evaluates a `json:<RFC6901>` or `byte:<start>:<end>` locator against raw response bytes. */
export function extractLocator(rawBytes: Uint8Array, locator: string): string {
  if (locator.startsWith("json:")) {
    const ptr = locator.slice(5);
    const parsed = strictJson(rawBytes, true);
    if ("problem" in parsed) refuse(`locator ${locator} target is invalid JSON: ${parsed.problem}`);
    let cur: unknown = parsed.value;
    if (ptr !== "") {
      if (!ptr.startsWith("/")) refuse(`invalid JSON pointer locator: ${locator}`);
      const segments = ptr
        .slice(1)
        .split("/")
        .map((s) => s.replace(/~1/g, "/").replace(/~0/g, "~"));
      for (const seg of segments) {
        if (Array.isArray(cur)) {
          if (!DEC_UINT.test(seg)) refuse(`locator ${locator}: invalid array index ${seg}`);
          const idx = heightFromText(seg, "decimal");
          if (idx === null || idx >= cur.length) refuse(`locator ${locator}: index out of range`);
          cur = cur.at(idx);
        } else if (cur !== null && typeof cur === "object" && !(cur instanceof JsonNumberToken)) {
          const val = own(cur, seg);
          if (val === undefined) refuse(`locator ${locator}: missing key ${seg}`);
          cur = val;
        } else {
          refuse(`locator ${locator}: cannot traverse primitive value`);
        }
      }
    }
    if (typeof cur === "string") return cur;
    if (cur instanceof JsonNumberToken) return cur.text;
    if (typeof cur === "boolean") return String(cur);
    refuse(`locator ${locator}: target must resolve to string, number, or boolean`);
  }
  if (locator.startsWith("byte:")) {
    const match = /^byte:(\d+):(\d+)$/.exec(locator);
    if (!match) refuse(`invalid byte locator: ${locator}`);
    const start = heightFromText(match.at(1), "padded-decimal");
    const end = heightFromText(match.at(2), "padded-decimal");
    if (start === null || end === null || end <= start || end > rawBytes.length) {
      refuse(`locator ${locator}: byte range out of bounds (length ${rawBytes.length})`);
    }
    try {
      return new TextDecoder("utf-8", { fatal: true }).decode(rawBytes.subarray(start, end));
    } catch {
      refuse(`locator ${locator}: slice is not valid UTF-8`);
    }
  }
  refuse(`unsupported locator scheme in ${locator} (expected json: or byte:)`);
}

/** Reads and strictly verifies a committed dashboard snapshot folder outside every exported root. */
export function readDashboardSnapshot(dir: string): DashboardSnapshot {
  if (isInsideExportedPath(dir)) {
    refuse(`dashboard snapshot folder ${dir} must stay outside every exported path`);
  }
  const files = collectSortedFolderFiles(
    dir,
    new Set(["raw"]),
    new Set(["dashboard-snapshot.json"]),
    "dashboard snapshot",
  );
  const sumsBytes = readRegularFile(join(dir, "SHA256SUMS"));
  const sumsTextVal = sumsBytes.toString("utf8");
  const actualSums = sumsOf(files);
  if (actualSums !== sumsTextVal) refuse("dashboard snapshot SHA256SUMS mismatch");

  const fileMap = new Map<string, Buffer>(files);
  const manifestBytes = fileMap.get("dashboard-snapshot.json");
  if (!manifestBytes) refuse("dashboard snapshot missing dashboard-snapshot.json");
  const rawFiles = files.filter(([rel]) => rel.startsWith("raw/"));
  if (rawFiles.length === 0) refuse("dashboard snapshot missing raw/ artifacts");

  const parsed = strictJson(manifestBytes, true);
  if ("problem" in parsed) refuse(`dashboard-snapshot.json invalid: ${parsed.problem}`);
  const doc = asObj(parsed.value, "dashboard-snapshot.json");
  if (own(doc, "schema") !== DASHBOARD_SNAPSHOT_SCHEMA) {
    refuse(`unexpected dashboard-snapshot.json schema: ${String(own(doc, "schema"))}`);
  }
  const subjectLabel = asNonEmptyStr(own(doc, "subject_label"), "subject_label");
  if (hasAbsoluteLocalPath(subjectLabel)) refuse("subject_label must not disclose local machine paths");
  const capturedAtUtc = asUtcTimestamp(own(doc, "captured_at_utc"), "captured_at_utc");
  const capturedBy = asNonEmptyStr(own(doc, "captured_by"), "captured_by");
  if (hasAbsoluteLocalPath(capturedBy)) refuse("captured_by must not disclose local machine paths");

  const rawArtifacts = own(doc, "artifacts");
  if (!Array.isArray(rawArtifacts) || rawArtifacts.length === 0) refuse("artifacts must be a non-empty list");
  const artifacts: SnapshotArtifact[] = [];
  const seenFiles = new Set<string>();
  let prevArtifactFile = "";
  for (const item of rawArtifacts) {
    const obj = asObj(item, "artifact");
    const file = asNonEmptyStr(own(obj, "file"), "artifact.file");
    if (!file.startsWith("raw/") || file.includes("..")) refuse(`artifact.file must lie under raw/: ${file}`);
    if (seenFiles.has(file)) refuse(`duplicate artifact.file: ${file}`);
    if (prevArtifactFile !== "" && file < prevArtifactFile) refuse("artifacts must be sorted by file");
    prevArtifactFile = file;
    seenFiles.add(file);
    const bytesOnDisk = fileMap.get(file);
    if (!bytesOnDisk) refuse(`artifact listed in manifest missing from raw/: ${file}`);
    const url = asNonEmptyStr(own(obj, "url"), `${file}.url`);
    if (!url.startsWith("https://")) refuse(`artifact url must be https:// (${file})`);
    const status = asSafeInt(own(obj, "http_status"), `${file}.http_status`);
    if (status < 100 || status > 599) refuse(`invalid http_status for ${file}: ${status}`);
    const contentType = own(obj, "content_type") === null ? null : asNonEmptyStr(own(obj, "content_type"), `${file}.content_type`);
    const fetchedAtUtc = asUtcTimestamp(own(obj, "fetched_at_utc"), `${file}.fetched_at_utc`);
    const declaredBytes = asSafeInt(own(obj, "bytes"), `${file}.bytes`);
    if (declaredBytes !== bytesOnDisk.length) {
      refuse(`byte length mismatch for ${file}: declared ${declaredBytes}, actual ${bytesOnDisk.length}`);
    }
    const declaredSha = asNonEmptyStr(own(obj, "sha256"), `${file}.sha256`);
    if (!SHA256_HEX.test(declaredSha) || declaredSha !== sha256Hex(bytesOnDisk)) {
      refuse(`sha256 mismatch for ${file}`);
    }
    artifacts.push({
      file,
      url,
      http_status: status,
      content_type: contentType,
      fetched_at_utc: fetchedAtUtc,
      bytes: declaredBytes,
      sha256: declaredSha,
    });
  }
  for (const [rel] of rawFiles) {
    if (!seenFiles.has(rel)) refuse(`unlisted file in raw/: ${rel}`);
  }

  const rawFigures = own(doc, "figures");
  if (!Array.isArray(rawFigures)) refuse("figures must be an array");
  const figures: SnapshotFigureSpec[] = [];
  const seenFigureIds = new Set<FigureId>();
  const validFigureSet = new Set<string>(FIGURE_IDS);
  for (const item of rawFigures) {
    const obj = asObj(item, "figure");
    const figureIdRaw = asNonEmptyStr(own(obj, "figure_id"), "figure.figure_id");
    if (!validFigureSet.has(figureIdRaw)) refuse(`unsupported figure_id: ${figureIdRaw}`);
    const figureId = figureIdRaw as FigureId;
    if (seenFigureIds.has(figureId)) refuse(`duplicate figure_id: ${figureId}`);
    seenFigureIds.add(figureId);

    const artifactFile = asNonEmptyStr(own(obj, "artifact_file"), `${figureId}.artifact_file`);
    const artifact = artifacts.find((a) => a.file === artifactFile);
    if (!artifact) refuse(`${figureId}.artifact_file ${artifactFile} is not in artifacts`);
    const rawBytes = fileMap.get(artifactFile)!;
    const locator = asNonEmptyStr(own(obj, "locator"), `${figureId}.locator`);
    const locatorTarget = locator.startsWith("json:/")
      ? locator.slice(6).replace(/~1/g, "/").replace(/~0/g, "~")
      : locator.startsWith("json:")
        ? locator.slice(5)
        : locator;
    if (hasAbsoluteLocalPath(locatorTarget)) refuse(`${figureId}.locator must not disclose local machine paths`);
    const rawText = asNonEmptyStr(own(obj, "raw_text"), `${figureId}.raw_text`);
    const extracted = extractLocator(rawBytes, locator);
    if (extracted !== rawText) {
      refuse(`${figureId}.raw_text disagrees with extracted value at ${artifactFile} ${locator}`);
    }
    if (hasAbsoluteLocalPath(rawText)) refuse(`${figureId}.raw_text must not disclose local machine paths`);
    const spanRaw = own(obj, "block_span");
    let blockSpan: [number, number] | null = null;
    if (spanRaw !== null) {
      if (!Array.isArray(spanRaw) || spanRaw.length !== 2) refuse(`${figureId}.block_span must be [first, last] or null`);
      const first = asSafeInt(spanRaw.at(0), `${figureId}.block_span[0]`);
      const last = asSafeInt(spanRaw.at(1), `${figureId}.block_span[1]`);
      if (first < 0 || last < first) refuse(`${figureId}.block_span range is invalid`);
      blockSpan = [first, last];
    }
    const runtimeSpecRaw = own(obj, "runtime_spec");
    const runtimeSpec = runtimeSpecRaw === undefined || runtimeSpecRaw === null ? null : asNullableHeight(runtimeSpecRaw, `${figureId}.runtime_spec`);
    const tolRawVal = own(obj, "rounding_tolerance_raw");
    let roundingTolRaw: string | null = null;
    if (tolRawVal !== undefined && tolRawVal !== null) {
      const s = asNonEmptyStr(tolRawVal, `${figureId}.rounding_tolerance_raw`);
      if (!DEC_UINT.test(s)) refuse(`${figureId}.rounding_tolerance_raw must be a non-negative integer string`);
      roundingTolRaw = s;
    }
    const unitVal = asNullableStr(own(obj, "unit"), `${figureId}.unit`);
    if (unitVal !== null && hasAbsoluteLocalPath(unitVal)) refuse(`${figureId}.unit must not disclose local machine paths`);
    const defVal = asNullableStr(own(obj, "definition"), `${figureId}.definition`);
    if (defVal !== null && hasAbsoluteLocalPath(defVal)) refuse(`${figureId}.definition must not disclose local machine paths`);
    figures.push({
      figure_id: figureId,
      artifact_file: artifactFile,
      locator,
      raw_text: rawText,
      unit: unitVal,
      definition: defVal,
      block_height: asNullableHeight(own(obj, "block_height"), `${figureId}.block_height`),
      block_span: blockSpan,
      as_of_utc: own(obj, "as_of_utc") === null ? null : asUtcTimestamp(own(obj, "as_of_utc"), `${figureId}.as_of_utc`),
      runtime_spec: runtimeSpec,
      rounding_tolerance_raw: roundingTolRaw,
    });
  }

  return {
    dir: resolve(dir),
    sha256sums_sha256: sha256Hex(sumsBytes),
    manifest_sha256: sha256Hex(manifestBytes),
    schema: DASHBOARD_SNAPSHOT_SCHEMA,
    subject_label: subjectLabel,
    captured_at_utc: capturedAtUtc,
    captured_by: capturedBy,
    artifacts,
    figures,
  };
}

interface ParsedAmount {
  raw: bigint;
  rounded: boolean;
}

type UnitFamily = "multiplier" | "flop" | "count";

function parseSnapshotAmount(rawText: string, unit: string, allowed: ReadonlySet<UnitFamily>): { parsed: ParsedAmount } | { reason: string } {
  const trimmed = rawText.trim();
  const isRaw = unit === "raw" || unit === "planck" || unit === "base_units";
  const isCount = unit === "count" || unit === "channels" || unit === "events";
  const isFlop = unit === "FLOP" || unit === "flop";
  const isMult = unit === "multiplier" || unit === "FixedU128" || unit === "1e18";

  if (isCount) {
    if (!allowed.has("count")) return { reason: `snapshot unit ${unit} is incompatible with recorded quantity` };
    if (!DEC_UINT.test(trimmed)) return { reason: `snapshot text ${JSON.stringify(trimmed)} is not an unsigned integer count` };
    return { parsed: { raw: BigInt(trimmed), rounded: false } };
  }
  if (isRaw) {
    if (!allowed.has("flop") && !allowed.has("multiplier")) {
      return { reason: `snapshot unit ${unit} is incompatible with recorded count` };
    }
    if (!DEC_UINT.test(trimmed)) return { reason: `snapshot text ${JSON.stringify(trimmed)} is not an unsigned raw integer` };
    return { parsed: { raw: BigInt(trimmed), rounded: false } };
  }
  if (isFlop || isMult) {
    const family: UnitFamily = isFlop ? "flop" : "multiplier";
    if (!allowed.has(family)) return { reason: `snapshot unit ${unit} is incompatible with this figure` };
    const m = DEC_NUM.exec(trimmed);
    if (!m) return { reason: `snapshot text ${JSON.stringify(trimmed)} is not an exact non-negative decimal` };
    const whole = m.at(1)!;
    const frac = m.at(2) ?? "";
    if (frac.length > 18) return { reason: `snapshot decimal ${JSON.stringify(trimmed)} exceeds 18 fractional digits` };
    const raw = BigInt(whole + frac.padEnd(18, "0"));
    return { parsed: { raw, rounded: frac.length < 18 } };
  }
  return { reason: `unsupported snapshot unit ${JSON.stringify(unit)}` };
}

function compareExactBigInt(
  ourRaw: bigint,
  fig: SnapshotFigureSpec,
  allowed: ReadonlySet<UnitFamily>,
  scopeDesc: string,
): { verdict: CompareVerdict; reason: string } {
  if (fig.unit === null) return { verdict: "UNKNOWN", reason: "snapshot does not state a unit" };
  const parsed = parseSnapshotAmount(fig.raw_text, fig.unit, allowed);
  if ("reason" in parsed) return { verdict: "UNKNOWN", reason: parsed.reason };
  const { raw: snapRaw, rounded } = parsed.parsed;
  if (rounded) {
    if (fig.rounding_tolerance_raw === null) {
      return { verdict: "UNKNOWN", reason: "rounded display cannot be compared losslessly" };
    }
    const tol = BigInt(fig.rounding_tolerance_raw);
    const diff = ourRaw >= snapRaw ? ourRaw - snapRaw : snapRaw - ourRaw;
    return diff <= tol
      ? { verdict: "SAME", reason: `${scopeDesc}; within stated rounding_tolerance_raw=${tol.toString()}` }
      : { verdict: "DIFFERENT", reason: `${scopeDesc}; difference ${diff.toString()} raw exceeds tolerance ${tol.toString()}` };
  }
  return ourRaw === snapRaw
    ? { verdict: "SAME", reason: `${scopeDesc}; exact base-unit equality (${ourRaw.toString()} raw)` }
    : { verdict: "DIFFERENT", reason: `${scopeDesc}; our raw=${ourRaw.toString()} vs snapshot raw=${snapRaw.toString()}` };
}

function formatSnapshotScope(fig: SnapshotFigureSpec): string {
  const parts = [`${fig.artifact_file} (${fig.locator})`];
  if (fig.block_height !== null) parts.push(`block ${fig.block_height}`);
  if (fig.block_span !== null) parts.push(`span [${fig.block_span.at(0)}, ${fig.block_span.at(1)}]`);
  if (fig.as_of_utc !== null) parts.push(`as_of ${fig.as_of_utc}`);
  return parts.join(", ");
}

function unknownRow(figureId: FigureId, fig: SnapshotFigureSpec | undefined, reason: string): CompareRow {
  return {
    figure_id: figureId,
    label: FIGURE_LABELS.get(figureId) ?? figureId,
    our_value: null,
    our_unit: null,
    our_source: null,
    our_block: null,
    snapshot_value: fig ? fig.raw_text : null,
    snapshot_unit: fig ? fig.unit : null,
    snapshot_source: fig ? `${fig.artifact_file} ${fig.locator}` : null,
    snapshot_block_or_time: fig ? formatSnapshotScope(fig) : null,
    verdict: "UNKNOWN",
    reason,
  };
}

function gateHttp200(snapshot: DashboardSnapshot, fig: SnapshotFigureSpec | undefined, figureId: FigureId): CompareRow | null {
  if (!fig) return unknownRow(figureId, undefined, `snapshot does not include figure ${figureId}`);
  const art = snapshot.artifacts.find((a) => a.file === fig.artifact_file);
  if (!art || art.http_status !== 200) {
    return unknownRow(figureId, fig, `snapshot artifact http_status is ${art ? art.http_status : "missing"}, not 200`);
  }
  return null;
}

function compareMultiplierRow(snapshot: DashboardSnapshot, feeDir: string | null): CompareRow {
  const fig = snapshot.figures.find((f) => f.figure_id === "fee_multiplier");
  if (feeDir === null) return unknownRow("fee_multiplier", fig, "no --fee-recording supplied");
  const rep = feeLevel(feeDir);
  const gated = gateHttp200(snapshot, fig, "fee_multiplier");
  if (gated) {
    gated.our_value = rep.multiplier.startsWith("UNKNOWN") ? null : rep.multiplier;
    gated.our_source = `feeLevel.multiplier (spec ${rep.spec})`;
    gated.our_block = `block ${rep.height} (parent ${rep.parent.slice(0, 10)}...)`;
    return gated;
  }
  const activeFig = fig!;
  const m = /\(raw (0|[1-9]\d*),/.exec(rep.multiplier);
  const ourRaw = !rep.multiplier.startsWith("UNKNOWN") && m ? BigInt(m.at(1)!) : null;
  const ourValStr = ourRaw === null ? null : `${units(ourRaw)} (raw ${ourRaw.toString()})`;
  const rowBase: CompareRow = {
    figure_id: "fee_multiplier",
    label: FIGURE_LABELS.get("fee_multiplier")!,
    our_value: ourValStr,
    our_unit: "FixedU128",
    our_source: `feeLevel.multiplier (spec ${rep.spec})`,
    our_block: `block ${rep.height} (parent ${rep.parent.slice(0, 10)}...)`,
    snapshot_value: activeFig.raw_text,
    snapshot_unit: activeFig.unit,
    snapshot_source: `${activeFig.artifact_file} ${activeFig.locator}`,
    snapshot_block_or_time: formatSnapshotScope(activeFig),
    verdict: "UNKNOWN",
    reason: "",
  };
  if (ourRaw === null) {
    rowBase.reason = `our fee multiplier is UNKNOWN: ${rep.multiplier}`;
    return rowBase;
  }
  if (activeFig.block_height === null) {
    rowBase.reason = "dashboard snapshot does not state a block_height for fee_multiplier";
    return rowBase;
  }
  const matchesBlock =
    activeFig.block_height === rep.height ||
    (activeFig.block_height === rep.height - 1 && activeFig.definition === "next_block_multiplier_at_parent");
  if (!matchesBlock) {
    rowBase.reason = `block mismatch: our recording is height ${rep.height}, snapshot names height ${activeFig.block_height}`;
    return rowBase;
  }
  const cmp = compareExactBigInt(
    ourRaw,
    activeFig,
    new Set<UnitFamily>(["multiplier"]),
    `matching block ${rep.height}`,
  );
  rowBase.verdict = cmp.verdict;
  rowBase.reason = cmp.reason;
  return rowBase;
}

function compareEvidenceRow(snapshot: DashboardSnapshot, evidenceDir: string | null): CompareRow {
  const fig = snapshot.figures.find((f) => f.figure_id === "evidence_cost");
  if (evidenceDir === null) return unknownRow("evidence_cost", fig, "no --evidence-recording supplied");
  const rep = evidenceFeeFromBundle(evidenceDir);
  const gated = gateHttp200(snapshot, fig, "evidence_cost");
  if (gated) {
    gated.our_source = `evidenceFeeFromBundle (${rep.rows.length} extrinsics)`;
    gated.our_block = `block ${rep.height} (spec ${rep.specVersion})`;
    return gated;
  }
  const activeFig = fig!;
  const def = activeFig.definition;
  let ourRawStr: string | null = null;
  if (def === "final_post_refund_fee") ourRawStr = rep.uniqueFinalExcludingTipRaw;
  else if (def === "upfront_withdrawal") ourRawStr = rep.uniqueUpfrontExcludingTipRaw;

  const ourRaw = ourRawStr !== null ? BigInt(ourRawStr) : null;
  const rowBase: CompareRow = {
    figure_id: "evidence_cost",
    label: FIGURE_LABELS.get("evidence_cost")!,
    our_value: ourRaw !== null ? `${units(ourRaw)} FLOP (raw ${ourRaw.toString()})` : null,
    our_unit: "FLOP",
    our_source:
      def === "upfront_withdrawal"
        ? `evidenceFee.upfrontExcludingTipRaw (${rep.rows.length} extrinsics)`
        : `evidenceFee.excludingTipRaw (${rep.rows.length} extrinsics)`,
    our_block: `block ${rep.height} (spec ${rep.specVersion})`,
    snapshot_value: activeFig.raw_text,
    snapshot_unit: activeFig.unit,
    snapshot_source: `${activeFig.artifact_file} ${activeFig.locator}`,
    snapshot_block_or_time: formatSnapshotScope(activeFig),
    verdict: "UNKNOWN",
    reason: "",
  };
  if (def !== "final_post_refund_fee" && def !== "upfront_withdrawal") {
    rowBase.reason = "snapshot does not state whether evidence_cost is final_post_refund_fee or upfront_withdrawal";
    return rowBase;
  }
  if (ourRaw === null) {
    rowBase.reason =
      rep.rows.length === 0
        ? `no successful SessionEvidenceRegistered extrinsic in block ${rep.height}`
        : `multiple distinct ${def} values in block ${rep.height}`;
    return rowBase;
  }
  const heightOk = activeFig.block_height !== null && activeFig.block_height === rep.height;
  const specConstantOk =
    def === "final_post_refund_fee" &&
    activeFig.block_height === null &&
    activeFig.runtime_spec !== null &&
    activeFig.runtime_spec === rep.specVersion;
  if (!heightOk && !specConstantOk) {
    rowBase.reason =
      activeFig.block_height === null
        ? "dashboard snapshot gives no matching block_height or runtime_spec for evidence_cost"
        : `block mismatch: our recording is height ${rep.height}, snapshot names height ${activeFig.block_height}`;
    return rowBase;
  }
  const scopeDesc = heightOk ? `matching block ${rep.height} (${def})` : `matching spec ${rep.specVersion} (${def})`;
  const cmp = compareExactBigInt(ourRaw, activeFig, new Set<UnitFamily>(["flop"]), scopeDesc);
  rowBase.verdict = cmp.verdict;
  rowBase.reason = cmp.reason;
  return rowBase;
}

function uniqueChannelFromRefundBundle(dir: string): string {
  const { calls } = paymentCalls(dir);
  const storageKeys = new Set<string>();
  for (const c of calls) {
    if (c.attemptName === "channel" && c.method === "state_getStorage" && typeof c.params.at(0) === "string") {
      const k = c.params.at(0) as string;
      if (k.length === 162 && k.startsWith("0x")) storageKeys.add("0x" + k.slice(-64));
    }
  }
  if (storageKeys.size !== 1) refuse(`refund recording must target exactly 1 channel, found ${storageKeys.size}`);
  return [...storageKeys].at(0)!;
}

function compareRefundRow(snapshot: DashboardSnapshot, refundDir: string | null, boardDir: string | null): CompareRow {
  const fig = snapshot.figures.find((f) => f.figure_id === "expired_channel_refunds");
  if (refundDir === null && boardDir === null) {
    return unknownRow("expired_channel_refunds", fig, "no --refund-recording or --board-recording supplied");
  }
  const gated = gateHttp200(snapshot, fig, "expired_channel_refunds");
  if (gated) return gated;
  const activeFig = fig!;

  if (activeFig.definition === "executed_refund_amount_in_block") {
    if (refundDir === null) return unknownRow("expired_channel_refunds", activeFig, "snapshot requires single-block --refund-recording");
    const channel = uniqueChannelFromRefundBundle(refundDir);
    const pay = checkPayment(refundDir, channel);
    const ourRaw = pay.refundRaw !== null ? BigInt(pay.refundRaw) : null;
    const rowBase: CompareRow = {
      figure_id: "expired_channel_refunds",
      label: FIGURE_LABELS.get("expired_channel_refunds")!,
      our_value: ourRaw !== null ? `${units(ourRaw)} FLOP (raw ${ourRaw.toString()})` : null,
      our_unit: "FLOP",
      our_source: `checkPayment(${channel.slice(0, 10)}...).refundRaw`,
      our_block: `block ${pay.height}`,
      snapshot_value: activeFig.raw_text,
      snapshot_unit: activeFig.unit,
      snapshot_source: `${activeFig.artifact_file} ${activeFig.locator}`,
      snapshot_block_or_time: formatSnapshotScope(activeFig),
      verdict: "UNKNOWN",
      reason: "",
    };
    if (ourRaw === null) {
      rowBase.reason = "single-block payment recording has UNKNOWN verified refund transfer";
      return rowBase;
    }
    if (activeFig.block_height === null || activeFig.block_span !== null) {
      rowBase.reason = "single-block refund requires exact block_height and null block_span";
      return rowBase;
    }
    if (activeFig.block_height !== pay.height) {
      rowBase.reason = `block mismatch: our recording is height ${pay.height}, snapshot names height ${activeFig.block_height}`;
      return rowBase;
    }
    const cmp = compareExactBigInt(ourRaw, activeFig, new Set<UnitFamily>(["flop"]), `matching block ${pay.height}`);
    rowBase.verdict = cmp.verdict;
    rowBase.reason = cmp.reason;
    return rowBase;
  }

  if (activeFig.definition === "executed_refunds_in_window") {
    if (boardDir === null) return unknownRow("expired_channel_refunds", activeFig, "snapshot requires --board-recording for window refunds");
    const blocks = readBlocks(boardDir);
    if (blocks.length === 0) refuse("board recording has 0 blocks");
    const first = blocks.at(0)!.height;
    const last = blocks.at(-1)!.height;
    for (let i = 1; i < blocks.length; i++) {
      if (blocks.at(i)!.height !== blocks.at(i - 1)!.height + 1) {
        refuse(`board recording is not contiguous between ${blocks.at(i - 1)!.height} and ${blocks.at(i)!.height}`);
      }
    }
    const rowBase: CompareRow = {
      figure_id: "expired_channel_refunds",
      label: FIGURE_LABELS.get("expired_channel_refunds")!,
      our_value: null,
      our_unit: "events",
      our_source: `readBlocks(${blocks.length} blocks) (window verified; no comparable refund count)`,
      our_block: `span [${first}, ${last}]`,
      snapshot_value: activeFig.raw_text,
      snapshot_unit: activeFig.unit,
      snapshot_source: `${activeFig.artifact_file} ${activeFig.locator}`,
      snapshot_block_or_time: formatSnapshotScope(activeFig),
      verdict: "UNKNOWN",
      reason: "",
    };
    if (activeFig.block_span === null) {
      rowBase.reason = "snapshot does not state a contiguous block_span for executed_refunds_in_window";
      return rowBase;
    }
    if (activeFig.block_span.at(0) !== first || activeFig.block_span.at(1) !== last) {
      rowBase.reason = `block span mismatch: our window is [${first}, ${last}], snapshot names [${activeFig.block_span.at(0)}, ${activeFig.block_span.at(1)}]`;
      return rowBase;
    }
    rowBase.reason = "window refund definitions are not like-for-like: miner-board timedOutRefunded counts only TimedOutRefunded joined to an earlier ChannelOpened in the window";
    return rowBase;
  }

  return unknownRow(
    "expired_channel_refunds",
    activeFig,
    `snapshot definition ${JSON.stringify(activeFig.definition)} is not like-for-like comparable (requires executed_refund_amount_in_block or executed_refunds_in_window)`,
  );
}

interface VerifiedEscrowData {
  finalizedHeight: number;
  complete: boolean;
  truncationReason: string | null;
  nonClosedDepositRaw: string | null;
  nonClosedCount: number | null;
  pendingAckExpiredRaw: string | null;
  pendingAckExpiredCount: number | null;
  settlingExpiredRaw: string | null;
  settlingExpiredCount: number | null;
}

function readBucketPair(bucketObj: Record<string, unknown>, label: string): { count: number | null; raw: string | null } {
  const c = own(bucketObj, "count");
  const r = own(bucketObj, "opening_deposit_raw");
  const count = c === null ? null : c instanceof JsonNumberToken ? heightFromText(c.text, "decimal") : null;
  if (c !== null && count === null) refuse(`${label}.count invalid`);
  if (r !== null && (typeof r !== "string" || !DEC_UINT.test(r))) refuse(`${label}.opening_deposit_raw invalid`);
  return { count, raw: r as string | null };
}

function readVerifiedEscrowRecording(dir: string): VerifiedEscrowData {
  const topNames = readRealDirEntries(dir, "escrow recording");
  const testnetGenesis = reviewedGenesisOf("flop-testnet");
  if (topNames.includes("stuck-escrow.json")) {
    const files = collectSortedFolderFiles(dir, new Set<string>(), new Set(["stuck-escrow.json"]), "stuck-escrow report");
    const sumsBytes = readRegularFile(join(dir, "SHA256SUMS")).toString("utf8");
    if (sumsOf(files) !== sumsBytes) refuse("escrow report SHA256SUMS mismatch");
    const repBytes = files.find(([n]) => n === "stuck-escrow.json")?.at(1) as Buffer | undefined;
    if (!repBytes) refuse("missing stuck-escrow.json");
    const parsed = strictJson(repBytes, true);
    if ("problem" in parsed) refuse(`stuck-escrow.json invalid: ${parsed.problem}`);
    const doc = asObj(parsed.value, "stuck-escrow.json");
    if (own(doc, "schema") !== STUCK_ESCROW_REPORT_SCHEMA) refuse("unexpected stuck-escrow.json schema");
    if (own(doc, "network") !== "testnet" || own(doc, "genesis") !== testnetGenesis) {
      refuse("escrow report does not match testnet genesis");
    }
    const height = asHeight(own(doc, "finalized_height"), "finalized_height");
    const scan = asObj(own(doc, "scan"), "scan");
    const completeVal = own(scan, "complete");
    if (typeof completeVal !== "boolean") refuse("scan.complete must be boolean");
    const trunc = own(scan, "truncation_reason");
    const truncStr = trunc === null ? null : typeof trunc === "string" ? trunc : refuse("invalid truncation_reason");
    const byState = asObj(own(doc, "by_state"), "by_state");
    const nonClosed = readBucketPair(asObj(own(byState, "non_closed"), "by_state.non_closed"), "non_closed");
    const buckets = asObj(own(doc, "expiry_buckets"), "expiry_buckets");
    const pAck = readBucketPair(
      asObj(own(buckets, "pending_ack_past_deadline"), "pending_ack_past_deadline"),
      "pending_ack_past_deadline",
    );
    const sett = readBucketPair(
      asObj(own(buckets, "settling_past_challenge_end"), "settling_past_challenge_end"),
      "settling_past_challenge_end",
    );
    return {
      finalizedHeight: height,
      complete: completeVal,
      truncationReason: truncStr,
      nonClosedDepositRaw: nonClosed.raw,
      nonClosedCount: nonClosed.count,
      pendingAckExpiredRaw: pAck.raw,
      pendingAckExpiredCount: pAck.count,
      settlingExpiredRaw: sett.raw,
      settlingExpiredCount: sett.count,
    };
  }

  // Raw nested stuck-escrow-bundle@0 (from Release 14 Part 1 recorder).
  const files = collectSortedFolderFiles(dir, new Set(["lists", "runs"]), new Set(["bundle.json"]), "stuck-escrow bundle");
  const sumsTextVal = readRegularFile(join(dir, "SHA256SUMS")).toString("utf8");
  if (sumsOf(files) !== sumsTextVal) refuse("stuck-escrow bundle SHA256SUMS mismatch");
  const fileMap = new Map<string, Buffer>(files);
  const bundleBytes = fileMap.get("bundle.json");
  if (!bundleBytes) refuse("missing bundle.json in stuck-escrow bundle");
  const parsed = strictJson(bundleBytes, true);
  if ("problem" in parsed) refuse(`bundle.json invalid: ${parsed.problem}`);
  const bundle = asObj(parsed.value, "bundle.json");
  if (own(bundle, "schema") !== STUCK_ESCROW_BUNDLE_SCHEMA) refuse("unexpected stuck-escrow bundle schema");
  const rpc = asNonEmptyStr(own(bundle, "rpc"), "bundle.rpc");
  if (own(bundle, "network") !== "testnet" || own(bundle, "genesis") !== testnetGenesis) {
    refuse("stuck-escrow bundle is not testnet");
  }
  const height = asHeight(own(bundle, "finalized_height"), "bundle.finalized_height");
  const finHash = asNonEmptyStr(own(bundle, "finalized_hash"), "bundle.finalized_hash");
  if (!HASH32.test(finHash)) refuse("invalid bundle.finalized_hash");
  const readBundleStage = (stage: string) => {
    const listText = fileMap.get(`lists/${stage}.json`)?.toString("utf8");
    const runSums = fileMap.get(`runs/${stage}/SHA256SUMS`)?.toString("utf8");
    const runJson = fileMap.get(`runs/${stage}/run.json`)?.toString("utf8");
    const tape = fileMap.get(`runs/${stage}/tape.jsonl`)?.toString("utf8");
    if (!listText || !runSums || !runJson || !tape) refuse(`missing files for escrow bundle stage ${stage}`);
    const judged = readAnsweredRecording({ SHA256SUMS: runSums, "run.json": runJson, "tape.jsonl": tape }, listText, `rpc ${rpc}`, stage);
    if (!judged.usable) refuse(`escrow stage ${stage}: ${judged.refused.join(", ")}`);
    return judged.calls;
  };
  readBundleStage("anchor");
  readBundleStage("head-header");
  const keyCalls = readBundleStage("keys");
  const keyCall = keyCalls.at(0);
  if (!keyCall || keyCall.method !== "state_getKeysPaged" || keyCall.params.length !== 4) {
    refuse("invalid keys stage in stuck-escrow bundle");
  }
  const countLimit = asSafeInt(keyCall.params.at(1), "keys.count");
  if (countLimit < 1 || countLimit > 1000 || keyCall.params.at(2) !== null) {
    refuse("keys stage violates RULES.md single-page limits");
  }
  const returned = Array.isArray(keyCall.result) ? keyCall.result.length : refuse("keys result must be array");
  const bundleComplete = own(bundle, "complete") === true && returned < countLimit;
  return {
    finalizedHeight: height,
    complete: bundleComplete,
    truncationReason: bundleComplete ? null : `keys stage returned ${returned} of ${countLimit} or bundle marked incomplete`,
    nonClosedDepositRaw: null,
    nonClosedCount: null,
    pendingAckExpiredRaw: null,
    pendingAckExpiredCount: null,
    settlingExpiredRaw: null,
    settlingExpiredCount: null,
  };
}

function compareEscrowRow(snapshot: DashboardSnapshot, escrowDir: string | null): CompareRow {
  const fig = snapshot.figures.find((f) => f.figure_id === "stuck_escrow");
  if (escrowDir === null) return unknownRow("stuck_escrow", fig, "no --escrow-recording supplied");
  const escData = readVerifiedEscrowRecording(escrowDir);
  const gated = gateHttp200(snapshot, fig, "stuck_escrow");
  if (gated) {
    gated.our_source = "stuck-escrow";
    gated.our_block = `finalized height ${escData.finalizedHeight}`;
    return gated;
  }
  const activeFig = fig!;
  const def = activeFig.definition;
  const wantsCount = activeFig.unit === "count" || activeFig.unit === "channels";

  let ourStr: string | null = null;
  if (escData.complete && def !== null && STUCK_ESCROW_DEFINITIONS.has(def)) {
    if (def === "non_closed_past_pending_ack_deadline") {
      ourStr = wantsCount
        ? escData.pendingAckExpiredCount !== null
          ? String(escData.pendingAckExpiredCount)
          : null
        : escData.pendingAckExpiredRaw;
    } else if (def === "non_closed_past_settling_challenge_end") {
      ourStr = wantsCount
        ? escData.settlingExpiredCount !== null
          ? String(escData.settlingExpiredCount)
          : null
        : escData.settlingExpiredRaw;
    }
  }

  const ourRaw = ourStr !== null ? BigInt(ourStr) : null;
  const rowBase: CompareRow = {
    figure_id: "stuck_escrow",
    label: FIGURE_LABELS.get("stuck_escrow")!,
    our_value:
      ourRaw === null ? null : wantsCount ? ourRaw.toString() : `${units(ourRaw)} FLOP (raw ${ourRaw.toString()})`,
    our_unit: wantsCount ? "channels" : "FLOP",
    our_source: def && STUCK_ESCROW_DEFINITIONS.has(def) ? `stuck-escrow ${def} (excludes Closed)` : "stuck-escrow",
    our_block: `finalized height ${escData.finalizedHeight}`,
    snapshot_value: activeFig.raw_text,
    snapshot_unit: activeFig.unit,
    snapshot_source: `${activeFig.artifact_file} ${activeFig.locator}`,
    snapshot_block_or_time: formatSnapshotScope(activeFig),
    verdict: "UNKNOWN",
    reason: "",
  };

  if (!escData.complete) {
    rowBase.reason = `our stuck-escrow recording is truncated/UNKNOWN: ${escData.truncationReason ?? "incomplete scan"}`;
    return rowBase;
  }
  if (def === null || !STUCK_ESCROW_DEFINITIONS.has(def)) {
    rowBase.reason = `snapshot expiry definition ${JSON.stringify(def)} cannot be compared (Open expiry rules and TotalEscrowReserved stay UNKNOWN)`;
    return rowBase;
  }
  if (ourRaw === null) {
    rowBase.reason = "escrow recording lacks decoded bucket values for comparison (provide stuck-escrow.json report)";
    return rowBase;
  }
  if (activeFig.block_height === null || activeFig.block_height !== escData.finalizedHeight) {
    rowBase.reason =
      activeFig.block_height === null
        ? "dashboard snapshot does not state a block_height for stuck_escrow"
        : `block mismatch: our finalized height is ${escData.finalizedHeight}, snapshot names height ${activeFig.block_height}`;
    return rowBase;
  }
  const allowed = wantsCount ? new Set<UnitFamily>(["count"]) : new Set<UnitFamily>(["flop"]);
  const cmp = compareExactBigInt(ourRaw, activeFig, allowed, `matching finalized height ${escData.finalizedHeight} (${def})`);
  rowBase.verdict = cmp.verdict;
  rowBase.reason = cmp.reason;
  return rowBase;
}

function recordingDetail(kind: string, dir: string): string {
  const sumsPath = join(dir, "SHA256SUMS");
  if (existsSync(sumsPath)) {
    return `${kind} recording (sha256sums ${sha256Hex(readRegularFile(sumsPath)).slice(0, 16)})`;
  }
  const listsDir = join(dir, "lists");
  const listEntries = existsSync(listsDir)
    ? readRealDirEntries(listsDir, `${kind} recording lists`).map((n) => [n, readRegularFile(join(listsDir, n))] as const)
    : [];
  return `${kind} recording (lists ${sha256Hex(Buffer.from(sumsOf(listEntries), "utf8")).slice(0, 16)})`;
}

/** Runs pure offline verification + like-for-like comparison across all 4 dashboard figures. */
export function compareDashboardSnapshot(opts: Omit<CompareDashboardOptions, "out" | "ours">): CompareReport {
  const snapshot = readDashboardSnapshot(opts.dashboardSnapshot);
  const recordings: { kind: string; detail: string }[] = [];
  if (opts.feeRecording !== null) recordings.push({ kind: "fee", detail: recordingDetail("fee", opts.feeRecording) });
  if (opts.evidenceRecording !== null) recordings.push({ kind: "evidence", detail: recordingDetail("evidence", opts.evidenceRecording) });
  if (opts.refundRecording !== null) recordings.push({ kind: "refund", detail: recordingDetail("refund", opts.refundRecording) });
  if (opts.boardRecording !== null) recordings.push({ kind: "board", detail: recordingDetail("board", opts.boardRecording) });
  if (opts.escrowRecording !== null) recordings.push({ kind: "escrow", detail: recordingDetail("escrow", opts.escrowRecording) });

  const rows: CompareRow[] = [
    compareMultiplierRow(snapshot, opts.feeRecording),
    compareEvidenceRow(snapshot, opts.evidenceRecording),
    compareRefundRow(snapshot, opts.refundRecording, opts.boardRecording),
    compareEscrowRow(snapshot, opts.escrowRecording),
  ];

  return {
    schema: DASHBOARD_COMPARE_SCHEMA,
    trust: "fixture",
    banner_note: COMPARE_BANNER_NOTE,
    snapshot: {
      subject_label: snapshot.subject_label,
      captured_at_utc: snapshot.captured_at_utc,
      captured_by: snapshot.captured_by,
      manifest_sha256: snapshot.manifest_sha256,
      sha256sums_sha256: snapshot.sha256sums_sha256,
      artifacts: snapshot.artifacts,
    },
    recordings,
    rows,
    not_compared: NOT_COMPARED_FIGURES.map((x) => ({ name: x.name, reason: x.reason })),
  };
}

/** Renders self-contained static HTML (blank grey `td.unk` for null, zero external links/scripts). */
export function renderCompareHtml(r: CompareReport): string {
  const out: string[] = [];
  out.push(
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light dark"><title>FLOP Observatory — Offline Snapshot Comparison</title><style>${PAGE_CSS}</style></head><body>`,
  );
  out.push(`<h1>FLOP Observatory — Offline Snapshot Comparison</h1>`);
  out.push(`<p class="note">${esc(r.banner_note)}</p>`);

  out.push(`<h2>Input provenance</h2>`);
  out.push(`<div class="card"><table data-section="provenance">`);
  out.push(row("snapshot.subject_label", cell("snapshot.subject_label", r.snapshot.subject_label), "snapshot."));
  out.push(row("snapshot.captured_at_utc", cell("snapshot.captured_at_utc", r.snapshot.captured_at_utc), "snapshot."));
  out.push(row("snapshot.captured_by", cell("snapshot.captured_by", r.snapshot.captured_by), "snapshot."));
  out.push(row("snapshot.manifest_sha256", cell("snapshot.manifest_sha256", r.snapshot.manifest_sha256), "snapshot."));
  out.push(row("snapshot.sha256sums_sha256", cell("snapshot.sha256sums_sha256", r.snapshot.sha256sums_sha256), "snapshot."));
  out.push(`</table></div>`);

  out.push(`<div class="card"><table data-section="snapshot-artifacts"><thead><tr><th>Artifact</th><th>URL</th><th>HTTP</th><th>Bytes</th><th>SHA-256</th></tr></thead><tbody>`);
  for (const a of r.snapshot.artifacts) {
    out.push(
      `<tr>${cell("artifact.file", a.file)}${cell("artifact.url", a.url)}${cell("artifact.http_status", a.http_status)}${cell("artifact.bytes", a.bytes)}${cell("artifact.sha256", a.sha256)}</tr>`,
    );
  }
  out.push(`</tbody></table></div>`);

  out.push(`<h2>Figure comparison</h2>`);
  out.push(
    `<div class="card"><table data-section="comparison"><thead><tr><th>Figure</th><th>Our recorded value</th><th>Our recording, block and field</th><th>Snapshot value</th><th>Snapshot file, location and block/time</th><th>Verdict</th><th>Basis or UNKNOWN reason</th></tr></thead><tbody>`,
  );
  for (const rRow of r.rows) {
    const ourInfo =
      rRow.our_source === null && rRow.our_block === null
        ? null
        : [rRow.our_source, rRow.our_block].filter((x) => x !== null).join(" | ");
    const snapInfo =
      rRow.snapshot_source === null && rRow.snapshot_block_or_time === null
        ? null
        : [rRow.snapshot_block_or_time, rRow.snapshot_source].filter((x) => x !== null).join(" | ");
    out.push(
      `<tr data-figure="${esc(rRow.figure_id)}">` +
        `<td>${esc(rRow.label)}</td>` +
        cell(`${rRow.figure_id}.our_value`, rRow.our_value) +
        cell(`${rRow.figure_id}.our_source`, ourInfo) +
        cell(`${rRow.figure_id}.snapshot_value`, rRow.snapshot_value) +
        cell(`${rRow.figure_id}.snapshot_source`, snapInfo) +
        cell(`${rRow.figure_id}.verdict`, rRow.verdict) +
        cell(`${rRow.figure_id}.reason`, rRow.reason) +
        `</tr>`,
    );
  }
  out.push(`</tbody></table></div>`);

  out.push(`<h2>Dashboard figures not compared here (UNKNOWN)</h2>`);
  out.push(`<div class="card"><table data-section="not-compared">`);
  for (const item of r.not_compared) {
    out.push(`<tr><th scope="row">${esc(item.name)}</th>${cell(`not_compared.${item.name}`, item.reason)}</tr>`);
  }
  out.push(`</table></div></body></html>\n`);
  return out.join("\n");
}

const KNOWN_FLAGS = [
  "--dashboard-snapshot",
  "--ours",
  "--out",
  "--fee-recording",
  "--evidence-recording",
  "--refund-recording",
  "--board-recording",
  "--escrow-recording",
] as const;

/** Parses CLI flags for the standalone `compare-page-bin` command. */
export function parseCompareDashboardArgs(argv: readonly string[]): CompareDashboardArgs | string {
  const got = readFlags(argv, KNOWN_FLAGS, "compare-page");
  if (typeof got === "string") return got;
  const dashboardSnapshot = got.get("--dashboard-snapshot");
  const ours = got.get("--ours");
  const out = got.get("--out");
  if (!dashboardSnapshot) return "missing --dashboard-snapshot";
  if (!ours) return "missing --ours";
  if (!out) return "missing --out";
  return {
    dashboardSnapshot,
    ours,
    out,
    feeRecording: got.get("--fee-recording") ?? null,
    evidenceRecording: got.get("--evidence-recording") ?? null,
    refundRecording: got.get("--refund-recording") ?? null,
    boardRecording: got.get("--board-recording") ?? null,
    escrowRecording: got.get("--escrow-recording") ?? null,
  };
}

/** Validates inputs, runs `findDeniedAccounts` BEFORE touching `--out`, and seals `compare.json`, `index.html`, and `SHA256SUMS`. */
export function buildCompareDashboard(opts: CompareDashboardOptions): BuildCompareResult {
  let report: CompareReport;
  try {
    report = compareDashboardSnapshot({
      dashboardSnapshot: opts.dashboardSnapshot,
      feeRecording: opts.feeRecording,
      evidenceRecording: opts.evidenceRecording,
      refundRecording: opts.refundRecording,
      boardRecording: opts.boardRecording,
      escrowRecording: opts.escrowRecording,
    });
  } catch (e) {
    return {
      code: EXIT.refused,
      reason: e instanceof Error ? e.message : String(e),
      report: null,
    };
  }

  const compareJson = feedText(report);
  const indexHtml = renderCompareHtml(report);
  let hits: { file: string; count: number }[];
  try {
    hits = findDeniedAccounts(
      [
        ["compare.json", compareJson],
        ["index.html", indexHtml],
      ],
      opts.ours,
    );
  } catch (e) {
    return {
      code: EXIT.refused,
      reason: e instanceof Error ? e.message : "invalid --ours account list",
      report: null,
    };
  }
  if (hits.length > 0) {
    return {
      code: EXIT.refused,
      reason: "refused: an account from --ours appeared in generated comparison output",
      report: null,
    };
  }

  const unusable = readyOutFolder(opts.out);
  if (unusable !== null) {
    return { code: EXIT.usage, reason: unusable, report: null };
  }

  mkdirSync(opts.out, { recursive: true });
  writeFileSync(join(opts.out, "compare.json"), compareJson, "utf8");
  writeFileSync(join(opts.out, "index.html"), indexHtml, "utf8");
  writeFileSync(join(opts.out, "SHA256SUMS"), sumsText(opts.out), "utf8");
  return { code: EXIT.ok, reason: "", report };
}
