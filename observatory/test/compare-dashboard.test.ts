// Self-contained tests for offline third-party dashboard snapshot verification and comparison.
// Uses only synthetic snapshot directories and existing shipped fixtures (zero network calls, zero paths under ../../dashboard-snapshots/).
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { readBlocks } from "../src/channel-cost/recordings.js";
import {
  buildCompareDashboard,
  compareDashboardSnapshot,
  COMPARE_BANNER_NOTE,
  DASHBOARD_COMPARE_SCHEMA,
  DASHBOARD_SNAPSHOT_SCHEMA,
  extractLocator,
  isInsideExportedPath,
  parseCompareDashboardArgs,
  readDashboardSnapshot,
  renderCompareHtml,
  STUCK_ESCROW_BUNDLE_SCHEMA,
  STUCK_ESCROW_REPORT_SCHEMA,
} from "../src/compare-dashboard.js";
import * as evidenceMod from "../src/evidence-fee.js";
import { analyzeEvidenceFees, evidenceFeeFromBundle, type EvidenceEvent } from "../src/evidence-fee.js";
import { feeLevel } from "../src/fee-level.js";
import { feedText } from "../src/feed.js";
import { checkPayment } from "../src/payment-check.js";
import { EXIT } from "../src/run-command.js";
import { reviewedGenesisOf } from "../src/scale/block.js";
import { sumsOf } from "../src/sums.js";
import { units } from "../src/units.js";

const PKG_ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
const REPO_ROOT = resolve(PKG_ROOT, "..");
const FIXTURES_DIR = join(PKG_ROOT, "fixtures");
const SETTLE_BUNDLE = join(FIXTURES_DIR, "testnet-1014049-note/bundles/settle-1064136");
const TIMEOUT_BUNDLE = join(FIXTURES_DIR, "testnet-1014049-note/bundles/timeout-1064137");
const TIMEOUT_CHANNEL = "0x981c602c7378f0703698f90cb129126b9f88aadbf49a861c34a07230f0ee1350";
const WINDOW_BUNDLE = join(FIXTURES_DIR, "testnet-1014040-window");

const TESTNET_GENESIS = reviewedGenesisOf("flop-testnet")!;
const HASH_A = "0x" + "aa".repeat(32);
const HASH_B = "0x" + "bb".repeat(32);
const ACCT_OUR = "0x" + "11".repeat(32);
const ACCT_OTHER = "0x" + "22".repeat(32);

const tempDirs: string[] = [];
function makeTmp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.restoreAllMocks();
  while (tempDirs.length > 0) {
    const d = tempDirs.pop()!;
    rmSync(d, { recursive: true, force: true });
  }
});

function shaHex(bytes: string | Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function writeSealedFolder(dir: string, files: Record<string, string | Uint8Array>): void {
  const entries: [string, string | Uint8Array][] = [];
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(dir, rel);
    mkdirSync(resolve(abs, ".."), { recursive: true });
    writeFileSync(abs, content);
    entries.push([rel, content]);
  }
  writeFileSync(join(dir, "SHA256SUMS"), sumsOf(entries), "utf8");
}

interface SynthFigureInput {
  figure_id: "fee_multiplier" | "evidence_cost" | "expired_channel_refunds" | "stuck_escrow";
  raw_text: string;
  unit: string | null;
  definition: string | null;
  block_height: number | null;
  block_span?: [number, number] | null;
  as_of_utc?: string | null;
  runtime_spec?: number | null;
  rounding_tolerance_raw?: string | null;
  http_status?: number;
  locatorKind?: "json" | "byte";
}

function makeSynthSnapshot(figuresInput: SynthFigureInput[], overrides?: { captured_by?: string; rootDir?: string }): string {
  const dir = overrides?.rootDir ?? makeTmp("dash-snap-");
  mkdirSync(dir, { recursive: true });
  const payloadObj: Record<string, string> = {};
  for (const f of figuresInput) {
    payloadObj[f.figure_id] = f.raw_text;
  }
  const jsonBytes = Buffer.from(feedText({ metrics: payloadObj }), "utf8");
  const htmlStr = `<!doctype html><html><body>${figuresInput.map((f) => `<span id="${f.figure_id}">${f.raw_text}</span>`).join("")}</body></html>\n`;
  const htmlBytes = Buffer.from(htmlStr, "utf8");

  const statusHtml = figuresInput.find((f) => f.locatorKind === "byte")?.http_status ?? 200;
  const statusJson = figuresInput.find((f) => f.locatorKind !== "byte")?.http_status ?? 200;

  const artifacts = [
    {
      file: "raw/01-root.html",
      url: "https://dashboard.example.test/",
      http_status: statusHtml,
      content_type: "text/html; charset=utf-8",
      fetched_at_utc: "2026-12-09T00:00:00Z",
      bytes: htmlBytes.length,
      sha256: shaHex(htmlBytes),
    },
    {
      file: "raw/02-metrics.json",
      url: "https://dashboard.example.test/api/metrics.json",
      http_status: statusJson,
      content_type: "application/json",
      fetched_at_utc: "2026-12-09T00:00:01Z",
      bytes: jsonBytes.length,
      sha256: shaHex(jsonBytes),
    },
  ];

  const figures = figuresInput.map((f) => {
    let artifact_file = "raw/02-metrics.json";
    let locator = `json:/metrics/${f.figure_id}`;
    if (f.locatorKind === "byte") {
      artifact_file = "raw/01-root.html";
      const needle = `<span id="${f.figure_id}">`;
      const start = htmlStr.indexOf(needle) + needle.length;
      const startByte = Buffer.byteLength(htmlStr.slice(0, start), "utf8");
      const endByte = startByte + Buffer.byteLength(f.raw_text, "utf8");
      locator = `byte:${startByte}:${endByte}`;
    }
    return {
      figure_id: f.figure_id,
      artifact_file,
      locator,
      raw_text: f.raw_text,
      unit: f.unit,
      definition: f.definition,
      block_height: f.block_height,
      block_span: f.block_span ?? null,
      as_of_utc: f.as_of_utc ?? "2026-12-09T00:00:00Z",
      runtime_spec: f.runtime_spec ?? null,
      rounding_tolerance_raw: f.rounding_tolerance_raw ?? null,
    };
  });

  const manifestText = feedText({
    schema: DASHBOARD_SNAPSHOT_SCHEMA,
    subject_label: "synthetic third-party testnet dashboard",
    captured_at_utc: "2026-12-09T00:00:02Z",
    captured_by: overrides?.captured_by ?? "manual-fetch",
    artifacts,
    figures,
  });

  writeSealedFolder(dir, {
    "raw/01-root.html": htmlBytes,
    "raw/02-metrics.json": jsonBytes,
    "dashboard-snapshot.json": manifestText,
  });
  return dir;
}

function makeEscrowReportDir(opts: {
  height: number;
  complete: boolean;
  nonClosedCount?: number | null;
  nonClosedRaw?: string | null;
  pendingAckExpiredCount?: number | null;
  pendingAckExpiredRaw?: string | null;
  settlingExpiredCount?: number | null;
  settlingExpiredRaw?: string | null;
  schema?: string;
  /** Null leaves the field out. */
  retention?: unknown;
}): string {
  const dir = makeTmp("escrow-rep-");
  const json = feedText({
    schema: opts.schema ?? STUCK_ESCROW_REPORT_SCHEMA,
    network: "testnet",
    genesis: TESTNET_GENESIS,
    finalized_height: opts.height,
    ...(opts.retention === null ? {} : { retention: opts.retention ?? "unresolved" }),
    scan: {
      complete: opts.complete,
      count_limit: 1000,
      keys_listed: opts.complete ? 2 : 1000,
      truncation_reason: opts.complete ? null : "key listing returned full count (1000); map may be cut",
    },
    by_state: {
      non_closed: {
        count: opts.nonClosedCount ?? null,
        opening_deposit_raw: opts.nonClosedRaw ?? null,
      },
    },
    expiry_buckets: {
      pending_ack_past_deadline: {
        count: opts.pendingAckExpiredCount ?? null,
        opening_deposit_raw: opts.pendingAckExpiredRaw ?? null,
      },
      settling_past_challenge_end: {
        count: opts.settlingExpiredCount ?? null,
        opening_deposit_raw: opts.settlingExpiredRaw ?? null,
      },
    },
    listing_observations: {
      expiry_buckets: { pending_ack_past_deadline: { keys_listed: 1, opening_deposits_sum_raw: "1000000000000000000" } },
    },
  });
  writeSealedFolder(dir, { "stuck-escrow.json": json });
  return dir;
}

function makeEvidenceEvents(opts: { actualFee: string; tip: string; withdrawn: string; refunded: string; failed?: boolean }): EvidenceEvent[] {
  return [
    {
      index: 0,
      pallet: "Balances",
      event: "Withdraw",
      phase: { variant: "ApplyExtrinsic", fields: 1 },
      fields: { who: ACCT_OTHER, amount: opts.withdrawn },
    },
    {
      index: 1,
      pallet: "DaRegistry",
      event: "BlobRegistered",
      phase: { variant: "ApplyExtrinsic", fields: 1 },
      fields: { who: ACCT_OTHER },
    },
    {
      index: 2,
      pallet: "ComputeChannel",
      event: "SessionEvidenceRegistered",
      phase: { variant: "ApplyExtrinsic", fields: 1 },
      fields: { channel_id: HASH_A },
    },
    {
      index: 3,
      pallet: "Balances",
      event: "Deposit",
      phase: { variant: "ApplyExtrinsic", fields: 1 },
      fields: { who: ACCT_OTHER, amount: opts.refunded },
    },
    {
      index: 4,
      pallet: "TransactionPayment",
      event: "TransactionFeePaid",
      phase: { variant: "ApplyExtrinsic", fields: 1 },
      fields: { who: ACCT_OTHER, actual_fee: opts.actualFee, tip: opts.tip },
    },
    {
      index: 5,
      pallet: "System",
      event: opts.failed ? "ExtrinsicFailed" : "ExtrinsicSuccess",
      phase: { variant: "ApplyExtrinsic", fields: 1 },
      fields: {},
    },
  ];
}

describe("offline dashboard snapshot verification and comparison", () => {
  it("enforces export-path exclusion so dashboard-snapshots/ stays outside every exported path", () => {
    expect(isInsideExportedPath(join(REPO_ROOT, "dashboard-snapshots/20261209T000000Z"))).toBe(false);
    expect(isInsideExportedPath(join(PKG_ROOT, "fixtures/snap"))).toBe(true);
    expect(isInsideExportedPath(join(REPO_ROOT, "public-root/snap"))).toBe(true);
    expect(isInsideExportedPath(join(REPO_ROOT, "LICENSE"))).toBe(true);

    // Export check (PLAN 3.3 #6): verify release-cut root allow-list omits dashboard-snapshots.
    const releaseCutSrc = readFileSync(join(PKG_ROOT, "scripts/check-release-cut.mjs"), "utf8");
    expect(releaseCutSrc).toContain('ALLOWED_CANDIDATE_ROOT_ENTRIES');
    expect(releaseCutSrc).not.toContain("dashboard-snapshots");

    // Attempting to verify a snapshot stored inside observatory/ refuses cleanly with EXIT.refused before creating --out.
    const insideDir = join(PKG_ROOT, "tmp-forbidden-snap-test");
    try {
      makeSynthSnapshot(
        [{ figure_id: "fee_multiplier", raw_text: "10", unit: "raw", definition: null, block_height: 1 }],
        { rootDir: insideDir },
      );
      expect(() => readDashboardSnapshot(insideDir)).toThrow(/outside every exported path/);
      const outDir = join(makeTmp("out-exp-"), "site");
      const built = buildCompareDashboard({
        dashboardSnapshot: insideDir,
        ours: new Set(),
        out: outDir,
        feeRecording: null,
        evidenceRecording: null,
        refundRecording: null,
        boardRecording: null,
        escrowRecording: null,
      });
      expect(built.code).toBe(EXIT.refused);
      expect(built.reason).toContain("outside every exported path");
      expect(existsSync(outDir)).toBe(false);
    } finally {
      rmSync(insideDir, { recursive: true, force: true });
    }
  });

  it("extracts json/byte locators strictly and refuses SHA256SUMS tamper, symlinks, snapshot.json, or raw_text mismatch", () => {
    const snap = makeSynthSnapshot([
      { figure_id: "fee_multiplier", raw_text: "12345", unit: "raw", definition: null, block_height: 100, locatorKind: "json" },
      { figure_id: "evidence_cost", raw_text: "0.012", unit: "FLOP", definition: "final_post_refund_fee", block_height: 100, locatorKind: "byte" },
    ]);
    const parsed = readDashboardSnapshot(snap);
    expect(parsed.artifacts).toHaveLength(2);
    expect(parsed.figures).toHaveLength(2);

    // Invalid locators fail closed.
    expect(() => extractLocator(Buffer.from('{"a": 1}'), "json:/missing")).toThrow(/missing key/);
    expect(() => extractLocator(Buffer.from("abcdef"), "byte:4:9")).toThrow(/out of bounds/);

    // 1. Tampered raw bytes vs SHA256SUMS refused before out.
    const badSums = makeTmp("bad-sums-");
    cpSync(snap, badSums, { recursive: true });
    writeFileSync(join(badSums, "SHA256SUMS"), "0".repeat(64) + "  dashboard-snapshot.json\n");
    expect(() => readDashboardSnapshot(badSums)).toThrow(/SHA256SUMS mismatch/);

    // 2. Symlink in raw/ refused cleanly.
    const badSym = makeTmp("bad-sym-");
    cpSync(snap, badSym, { recursive: true });
    const symTgt = join(makeTmp("sym-tgt-"), "payload.html");
    writeFileSync(symTgt, "hi");
    rmSync(join(badSym, "raw/01-root.html"));
    symlinkSync(symTgt, join(badSym, "raw/01-root.html"));
    expect(() => readDashboardSnapshot(badSym)).toThrow(/symlink/);

    // 3. Unexpected snapshot.json file refused cleanly.
    const badTop = makeTmp("bad-top-");
    cpSync(snap, badTop, { recursive: true });
    writeFileSync(join(badTop, "snapshot.json"), "{}\n");
    expect(() => readDashboardSnapshot(badTop)).toThrow(/unexpected entry/);

    // 4. Artifact sha256 or byte length mismatch (even if SHA256SUMS resealed) refused cleanly.
    const badArtSha = makeTmp("bad-artsha-");
    cpSync(snap, badArtSha, { recursive: true });
    const mDoc = JSON.parse(readFileSync(join(badArtSha, "dashboard-snapshot.json"), "utf8"));
    mDoc.artifacts[0].sha256 = "f".repeat(64);
    writeSealedFolder(badArtSha, {
      "raw/01-root.html": readFileSync(join(badArtSha, "raw/01-root.html")),
      "raw/02-metrics.json": readFileSync(join(badArtSha, "raw/02-metrics.json")),
      "dashboard-snapshot.json": feedText(mDoc),
    });
    expect(() => readDashboardSnapshot(badArtSha)).toThrow(/sha256 mismatch/);

    const badArtBytes = makeTmp("bad-artbytes-");
    cpSync(snap, badArtBytes, { recursive: true });
    const mBytesDoc = JSON.parse(readFileSync(join(badArtBytes, "dashboard-snapshot.json"), "utf8"));
    mBytesDoc.artifacts[0].bytes = mBytesDoc.artifacts[0].bytes + 1;
    writeSealedFolder(badArtBytes, {
      "raw/01-root.html": readFileSync(join(badArtBytes, "raw/01-root.html")),
      "raw/02-metrics.json": readFileSync(join(badArtBytes, "raw/02-metrics.json")),
      "dashboard-snapshot.json": feedText(mBytesDoc),
    });
    expect(() => readDashboardSnapshot(badArtBytes)).toThrow(/byte length mismatch/);

    // 5. Figure raw_text disagreeing with raw bytes at locator (json & byte) refused cleanly.
    const badTextJson = makeTmp("bad-rawjson-");
    cpSync(snap, badTextJson, { recursive: true });
    const mJsonTxt = JSON.parse(readFileSync(join(badTextJson, "dashboard-snapshot.json"), "utf8"));
    mJsonTxt.figures[0].raw_text = "99999";
    writeSealedFolder(badTextJson, {
      "raw/01-root.html": readFileSync(join(badTextJson, "raw/01-root.html")),
      "raw/02-metrics.json": readFileSync(join(badTextJson, "raw/02-metrics.json")),
      "dashboard-snapshot.json": feedText(mJsonTxt),
    });
    expect(() => readDashboardSnapshot(badTextJson)).toThrow(/disagrees with extracted value/);

    const badTextByte = makeTmp("bad-rawbyte-");
    cpSync(snap, badTextByte, { recursive: true });
    const mByteTxt = JSON.parse(readFileSync(join(badTextByte, "dashboard-snapshot.json"), "utf8"));
    mByteTxt.figures[1].raw_text = "9.999";
    writeSealedFolder(badTextByte, {
      "raw/01-root.html": readFileSync(join(badTextByte, "raw/01-root.html")),
      "raw/02-metrics.json": readFileSync(join(badTextByte, "raw/02-metrics.json")),
      "dashboard-snapshot.json": feedText(mByteTxt),
    });
    expect(() => readDashboardSnapshot(badTextByte)).toThrow(/disagrees with extracted value/);

    // 6. Local path in captured_by refused.
    const badPath = makeTmp("bad-capby-");
    expect(() => makeSynthSnapshot(
      [{ figure_id: "fee_multiplier", raw_text: "1", unit: "raw", definition: null, block_height: 1 }],
      { captured_by: "Z:\\fixture\\fetch.sh", rootDir: badPath },
    )).not.toThrow();
    expect(() => readDashboardSnapshot(badPath)).toThrow(/local machine paths/);
  });

  it("compares fee_multiplier against real settle-1064136 fixture and forces UNKNOWN on height mismatch, non-200, or rounded decimal", () => {
    const rep = feeLevel(SETTLE_BUNDLE);
    const multMatch = /\(raw (0|[1-9]\d*),/.exec(rep.multiplier)!;
    const ourRaw = BigInt(multMatch[1]!);

    // Exact match in raw base units at matching height -> SAME.
    const snapSameRaw = makeSynthSnapshot([
      { figure_id: "fee_multiplier", raw_text: ourRaw.toString(), unit: "raw", definition: null, block_height: rep.height },
    ]);
    const resSame = compareDashboardSnapshot({
      dashboardSnapshot: snapSameRaw,
      feeRecording: SETTLE_BUNDLE,
      evidenceRecording: null,
      refundRecording: null,
      boardRecording: null,
      escrowRecording: null,
    });
    expect(resSame.rows[0]!.verdict).toBe("SAME");
    expect(resSame.rows[0]!.reason).toContain(`matching block ${rep.height}`);

    // Identical numeric value at different block height -> MUST be UNKNOWN, never SAME.
    const snapWrongHeight = makeSynthSnapshot([
      { figure_id: "fee_multiplier", raw_text: ourRaw.toString(), unit: "raw", definition: null, block_height: rep.height + 1 },
    ]);
    const resWrongH = compareDashboardSnapshot({
      dashboardSnapshot: snapWrongHeight,
      feeRecording: SETTLE_BUNDLE,
      evidenceRecording: null,
      refundRecording: null,
      boardRecording: null,
      escrowRecording: null,
    });
    expect(resWrongH.rows[0]!.verdict).toBe("UNKNOWN");
    expect(resWrongH.rows[0]!.reason).toContain("block mismatch");

    // Different value at matching height -> DIFFERENT.
    const snapDiff = makeSynthSnapshot([
      { figure_id: "fee_multiplier", raw_text: (ourRaw + 1n).toString(), unit: "raw", definition: null, block_height: rep.height },
    ]);
    const resDiff = compareDashboardSnapshot({
      dashboardSnapshot: snapDiff,
      feeRecording: SETTLE_BUNDLE,
      evidenceRecording: null,
      refundRecording: null,
      boardRecording: null,
      escrowRecording: null,
    });
    expect(resDiff.rows[0]!.verdict).toBe("DIFFERENT");

    // Rounded decimal (<18 fractional digits) without tolerance -> UNKNOWN ("rounded display cannot be compared losslessly").
    const snapRounded = makeSynthSnapshot([
      { figure_id: "fee_multiplier", raw_text: "1.0", unit: "FixedU128", definition: null, block_height: rep.height },
    ]);
    const resRounded = compareDashboardSnapshot({
      dashboardSnapshot: snapRounded,
      feeRecording: SETTLE_BUNDLE,
      evidenceRecording: null,
      refundRecording: null,
      boardRecording: null,
      escrowRecording: null,
    });
    expect(resRounded.rows[0]!.verdict).toBe("UNKNOWN");
    expect(resRounded.rows[0]!.reason).toBe("rounded display cannot be compared losslessly");

    // Non-200 HTTP status -> MUST be UNKNOWN even if numeric value matches.
    const snap502 = makeSynthSnapshot([
      { figure_id: "fee_multiplier", raw_text: ourRaw.toString(), unit: "raw", definition: null, block_height: rep.height, http_status: 502 },
    ]);
    const res502 = compareDashboardSnapshot({
      dashboardSnapshot: snap502,
      feeRecording: SETTLE_BUNDLE,
      evidenceRecording: null,
      refundRecording: null,
      boardRecording: null,
      escrowRecording: null,
    });
    expect(res502.rows[0]!.verdict).toBe("UNKNOWN");
    expect(res502.rows[0]!.reason).toContain("http_status is 502");
  });

  it("extracts SessionEvidenceRegistered fees purely in src/ and distinguishes post-refund cap from upfront withdrawal", () => {
    // 1. Pure analyzeEvidenceFees checks (withdrawn - refunded === actual, skipped ExtrinsicFailed, mixed values -> null).
    const okEvents = makeEvidenceEvents({
      actualFee: "12000000000000000", // 0.012 FLOP
      tip: "0",
      withdrawn: "208500000000000000000", // 208.5 FLOP
      refunded: "208488000000000000000",
    });
    const sumOk = analyzeEvidenceFees(okEvents, 1064136, 2);
    expect(sumOk.rows).toHaveLength(1);
    expect(sumOk.uniqueFinalExcludingTipRaw).toBe("12000000000000000");
    expect(sumOk.uniqueUpfrontExcludingTipRaw).toBe("208500000000000000000");

    const failedEvents = makeEvidenceEvents({
      actualFee: "12000000000000000",
      tip: "0",
      withdrawn: "208500000000000000000",
      refunded: "208488000000000000000",
      failed: true,
    });
    expect(analyzeEvidenceFees(failedEvents, 1064136).rows).toHaveLength(0);
    expect(analyzeEvidenceFees(failedEvents, 1064136).uniqueFinalExcludingTipRaw).toBeNull();

    const badCash = makeEvidenceEvents({
      actualFee: "12000000000000000",
      tip: "0",
      withdrawn: "208500000000000000000",
      refunded: "1",
    });
    expect(() => analyzeEvidenceFees(badCash, 1064136)).toThrow(/withdrawal minus refund differs from actual fee/);

    const twoDistinct = [
      ...okEvents,
      ...makeEvidenceEvents({
        actualFee: "15000000000000000",
        tip: "0",
        withdrawn: "208500000000000000000",
        refunded: "208485000000000000000",
      }).map((e) => ({ ...e, phase: { variant: "ApplyExtrinsic", fields: 2 } })),
    ];
    const sumMixed = analyzeEvidenceFees(twoDistinct, 1064136);
    expect(sumMixed.rows).toHaveLength(2);
    expect(sumMixed.uniqueFinalExcludingTipRaw).toBeNull();

    // Real bundle settle-1064136 holds 10 SessionEvidenceRegistered extrinsics at height 1064136.
    const settleEv = evidenceFeeFromBundle(SETTLE_BUNDLE);
    expect(settleEv.height).toBe(1064136);
    expect(settleEv.rows).toHaveLength(10);
    expect(settleEv.uniqueFinalExcludingTipRaw).not.toBeNull();

    // 2. Like-for-like gating on evidence_cost via compareDashboardSnapshot.
    vi.spyOn(evidenceMod, "evidenceFeeFromBundle").mockReturnValue({
      height: 1064136,
      block: HASH_A,
      parent: HASH_B,
      genesis: TESTNET_GENESIS,
      specName: "flop-testnet",
      specVersion: 1014049,
      rows: [
        {
          extrinsic: 1,
          actualFeeRaw: "12000000000000000",
          tipRaw: "0",
          excludingTipRaw: "12000000000000000",
          excludingTipFlop: "0.012",
          withdrawnRaw: "208500000000000000000",
          refundedRaw: "208488000000000000000",
          upfrontExcludingTipRaw: "208500000000000000000",
          upfrontExcludingTipFlop: "208.5",
        },
      ],
      uniqueFinalExcludingTipRaw: "12000000000000000",
      uniqueUpfrontExcludingTipRaw: "208500000000000000000",
    });

    // Exact 18-decimal FLOP matches final_post_refund_fee -> SAME.
    const snapCapSame = makeSynthSnapshot([
      {
        figure_id: "evidence_cost",
        raw_text: "0.012000000000000000",
        unit: "FLOP",
        definition: "final_post_refund_fee",
        block_height: 1064136,
      },
    ]);
    expect(
      compareDashboardSnapshot({
        dashboardSnapshot: snapCapSame,
        feeRecording: null,
        evidenceRecording: SETTLE_BUNDLE,
        refundRecording: null,
        boardRecording: null,
        escrowRecording: null,
      }).rows[1]!.verdict,
    ).toBe("SAME");

    // Unstated definition -> MUST be UNKNOWN (never conflate 0.012 with 208.5).
    const snapUnstatedDef = makeSynthSnapshot([
      {
        figure_id: "evidence_cost",
        raw_text: "0.012000000000000000",
        unit: "FLOP",
        definition: null,
        block_height: 1064136,
      },
    ]);
    const resUnstated = compareDashboardSnapshot({
      dashboardSnapshot: snapUnstatedDef,
      feeRecording: null,
      evidenceRecording: SETTLE_BUNDLE,
      refundRecording: null,
      boardRecording: null,
      escrowRecording: null,
    });
    expect(resUnstated.rows[1]!.verdict).toBe("UNKNOWN");
    expect(resUnstated.rows[1]!.reason).toContain("final_post_refund_fee or upfront_withdrawal");

    // Wrong block height -> UNKNOWN; upfront_withdrawal exact match -> SAME.
    const snapUpfront = makeSynthSnapshot([
      {
        figure_id: "evidence_cost",
        raw_text: "208500000000000000000",
        unit: "raw",
        definition: "upfront_withdrawal",
        block_height: 1064136,
      },
    ]);
    expect(
      compareDashboardSnapshot({
        dashboardSnapshot: snapUpfront,
        feeRecording: null,
        evidenceRecording: SETTLE_BUNDLE,
        refundRecording: null,
        boardRecording: null,
        escrowRecording: null,
      }).rows[1]!.verdict,
    ).toBe("SAME");

    const snapEvWrongH = makeSynthSnapshot([
      {
        figure_id: "evidence_cost",
        raw_text: "12000000000000000",
        unit: "raw",
        definition: "final_post_refund_fee",
        block_height: 1064137,
      },
    ]);
    expect(
      compareDashboardSnapshot({
        dashboardSnapshot: snapEvWrongH,
        feeRecording: null,
        evidenceRecording: SETTLE_BUNDLE,
        refundRecording: null,
        boardRecording: null,
        escrowRecording: null,
      }).rows[1]!.verdict,
    ).toBe("UNKNOWN");
  });

  it("compares single-block refunds but leaves window refunds UNKNOWN (testnet-1014040-window)", () => {
    const pay = checkPayment(TIMEOUT_BUNDLE, TIMEOUT_CHANNEL);
    expect(pay.refundRaw).not.toBeNull();
    const snapSingleSame = makeSynthSnapshot([
      {
        figure_id: "expired_channel_refunds",
        raw_text: pay.refundRaw!,
        unit: "raw",
        definition: "executed_refund_amount_in_block",
        block_height: pay.height,
      },
    ]);
    expect(
      compareDashboardSnapshot({
        dashboardSnapshot: snapSingleSame,
        feeRecording: null,
        evidenceRecording: null,
        refundRecording: TIMEOUT_BUNDLE,
        boardRecording: null,
        escrowRecording: null,
      }).rows[2]!.verdict,
    ).toBe("SAME");

    // Wrong single block height -> UNKNOWN.
    const snapSingleWrongH = makeSynthSnapshot([
      {
        figure_id: "expired_channel_refunds",
        raw_text: pay.refundRaw!,
        unit: "raw",
        definition: "executed_refund_amount_in_block",
        block_height: pay.height + 1,
      },
    ]);
    expect(
      compareDashboardSnapshot({
        dashboardSnapshot: snapSingleWrongH,
        feeRecording: null,
        evidenceRecording: null,
        refundRecording: TIMEOUT_BUNDLE,
        boardRecording: null,
        escrowRecording: null,
      }).rows[2]!.verdict,
    ).toBe("UNKNOWN");

    // Use one complete recorded 16-block scan containing the window's TimedOutRefunded.
    // Copy its original list and sealed run, plus the original genesis, hash and metadata stages.
    // The real reader still verifies and decodes the recording; no event bytes are synthesized.
    const windowSlice = makeTmp("refund-window-slice-");
    mkdirSync(join(windowSlice, "lists"));
    mkdirSync(join(windowSlice, "runs"));
    for (const stage of ["anchor", "meta-304224", "hashes-304223", "scan-304256"]) {
      cpSync(join(WINDOW_BUNDLE, "lists", stage + ".json"), join(windowSlice, "lists", stage + ".json"));
      cpSync(join(WINDOW_BUNDLE, "runs", stage), join(windowSlice, "runs", stage), { recursive: true });
    }
    const winBlocks = readBlocks(windowSlice);
    expect(winBlocks).toHaveLength(16);
    const first = winBlocks[0]!.height;
    const last = winBlocks.at(-1)!.height;
    let refundEvents = 0;
    for (const b of winBlocks) {
      for (const ev of b.events) {
        if (ev.pallet === "ComputeChannel" && (ev.event === "TimedOutRefunded" || ev.event === "DegradedRefunded")) {
          refundEvents++;
        }
      }
    }
    expect(refundEvents).toBeGreaterThan(0);
    const snapWinSame = makeSynthSnapshot([
      {
        figure_id: "expired_channel_refunds",
        raw_text: String(refundEvents),
        unit: "events",
        definition: "executed_refunds_in_window",
        block_height: null,
        block_span: [first, last],
      },
    ]);
    const resWin = compareDashboardSnapshot({
      dashboardSnapshot: snapWinSame,
      feeRecording: null,
      evidenceRecording: null,
      refundRecording: null,
      boardRecording: windowSlice,
      escrowRecording: null,
    });
    expect(resWin.rows[2]!.verdict).toBe("UNKNOWN");
    expect(resWin.rows[2]!.our_value).toBeNull();
    expect(resWin.rows[2]!.reason).toContain("not like-for-like");

    // Mismatched span or lifetime total -> UNKNOWN.
    const snapWinMismatch = makeSynthSnapshot([
      {
        figure_id: "expired_channel_refunds",
        raw_text: String(refundEvents),
        unit: "events",
        definition: "executed_refunds_in_window",
        block_height: null,
        block_span: [first, last + 1],
      },
    ]);
    const resSpanBad = compareDashboardSnapshot({
      dashboardSnapshot: snapWinMismatch,
      feeRecording: null,
      evidenceRecording: null,
      refundRecording: null,
      boardRecording: windowSlice,
      escrowRecording: null,
    });
    expect(resSpanBad.rows[2]!.verdict).toBe("UNKNOWN");
    expect(resSpanBad.rows[2]!.reason).toContain("block span mismatch");
  });

  it("forces truncated or Open-expiry stuck_escrow to UNKNOWN (never 0) and checks complete sealed reports", () => {
    // 1. Truncated scan (complete: false) with snapshot showing 0 -> MUST be UNKNOWN, never SAME or 0.
    const truncDir = makeEscrowReportDir({ height: 1200000, complete: false });
    const snapZero = makeSynthSnapshot([
      {
        figure_id: "stuck_escrow",
        raw_text: "0",
        unit: "raw",
        definition: "non_closed_past_pending_ack_deadline",
        block_height: 1200000,
      },
    ]);
    const resTrunc = compareDashboardSnapshot({
      dashboardSnapshot: snapZero,
      feeRecording: null,
      evidenceRecording: null,
      refundRecording: null,
      boardRecording: null,
      escrowRecording: truncDir,
    });
    expect(resTrunc.rows[3]!.verdict).toBe("UNKNOWN");
    expect(resTrunc.rows[3]!.our_value).toBeNull();
    expect(resTrunc.rows[3]!.reason).toContain("truncated/UNKNOWN");

    // 2. Truncated stuck-escrow-bundle@0 (keys_returned === count_limit) -> ALSO UNKNOWN cleanly.
    const bundleDir = makeTmp("escrow-bundle-");
    const keysList = feedText({
      schema: "flop-observatory/requests@0",
      calls: [{ method: "state_getKeysPaged", params: ["0x1234", 1, null, HASH_A], why: "scan keys" }],
    });
    const anchorList = feedText({
      schema: "flop-observatory/requests@0",
      calls: [{ method: "chain_getBlockHash", params: [0], why: "genesis" }],
    });
    const headerList = feedText({
      schema: "flop-observatory/requests@0",
      calls: [{ method: "chain_getHeader", params: [HASH_A], why: "header" }],
    });
    const tapeRow = (v: unknown): string => JSON.stringify(JSON.parse(feedText(v)));
    const mkStage = (listText: string, reqMethod: string, params: unknown[], result: unknown) => {
      const runMeta = feedText({
        calls: { answered: 1, asked: 1, failed: 0 },
        ended_at: "2026-12-09T00:00:01.000Z",
        endpoint: "rpc wss://testnet.flop.network",
        exit_code: 0,
        exit_reason: "every call was made and recorded: 1 answered, 0 failed on the way",
        request_list_sha256: shaHex(listText),
        schema: "flop-observatory/record-run@0",
        source_sha: null,
        started_at: "2026-12-09T00:00:00.000Z",
      });
      const tape =
        tapeRow({ schema: "flop-observatory/tape@0" }) +
        "\n" +
        tapeRow({ answer: { result }, request: { kind: "rpc", method: reqMethod, params }, seq: 0 }) +
        "\n";
      return {
        "run.json": runMeta,
        "tape.jsonl": tape,
        SHA256SUMS: sumsOf([
          ["run.json", runMeta],
          ["tape.jsonl", tape],
        ]),
      };
    };
    const aSt = mkStage(anchorList, "chain_getBlockHash", [0], TESTNET_GENESIS);
    const hSt = mkStage(headerList, "chain_getHeader", [HASH_A], { number: "0x124f80", parentHash: HASH_B });
    const kSt = mkStage(keysList, "state_getKeysPaged", ["0x1234", 1, null, HASH_A], ["0xdead"]);
    writeSealedFolder(bundleDir, {
      "bundle.json": feedText({
        schema: STUCK_ESCROW_BUNDLE_SCHEMA,
        rpc: "wss://testnet.flop.network",
        network: "testnet",
        genesis: TESTNET_GENESIS,
        finalized_height: 1200000,
        finalized_hash: HASH_A,
        complete: false,
        runs: ["anchor", "head-header", "keys"],
      }),
      "lists/anchor.json": anchorList,
      "lists/head-header.json": headerList,
      "lists/keys.json": keysList,
      "runs/anchor/run.json": aSt["run.json"],
      "runs/anchor/tape.jsonl": aSt["tape.jsonl"],
      "runs/anchor/SHA256SUMS": aSt.SHA256SUMS,
      "runs/head-header/run.json": hSt["run.json"],
      "runs/head-header/tape.jsonl": hSt["tape.jsonl"],
      "runs/head-header/SHA256SUMS": hSt.SHA256SUMS,
      "runs/keys/run.json": kSt["run.json"],
      "runs/keys/tape.jsonl": kSt["tape.jsonl"],
      "runs/keys/SHA256SUMS": kSt.SHA256SUMS,
    });
    const resBundleTrunc = compareDashboardSnapshot({
      dashboardSnapshot: snapZero,
      feeRecording: null,
      evidenceRecording: null,
      refundRecording: null,
      boardRecording: null,
      escrowRecording: bundleDir,
    });
    expect(resBundleTrunc.rows[3]!.verdict).toBe("UNKNOWN");
    expect(resBundleTrunc.rows[3]!.reason).toContain("truncated/UNKNOWN");

    // 3. Complete report: Open expiry stays UNKNOWN for its rule, whatever the listing covers.
    const fullDir = makeEscrowReportDir({ height: 1200000, complete: true });
    const snapOpenDef = makeSynthSnapshot([
      {
        figure_id: "stuck_escrow",
        raw_text: "1000000000000000000",
        unit: "raw",
        definition: "open_past_sla_max_duration",
        block_height: 1200000,
      },
    ]);
    const resOpenDef = compareDashboardSnapshot({
      dashboardSnapshot: snapOpenDef,
      feeRecording: null,
      evidenceRecording: null,
      refundRecording: null,
      boardRecording: null,
      escrowRecording: fullDir,
    });
    expect(resOpenDef.rows[3]!.verdict).toBe("UNKNOWN");
    expect(resOpenDef.rows[3]!.reason).toContain("Open expiry rules");
  });

  const EXPIRY_FIGURES = [
    ["non_closed_past_pending_ack_deadline", "1000000000000000000", "raw"],
    ["non_closed_past_pending_ack_deadline", "1", "channels"],
    ["non_closed_past_pending_ack_deadline", "7", "raw"],
    ["non_closed_past_settling_challenge_end", "0", "raw"],
    ["non_closed_past_settling_challenge_end", "3", "channels"],
  ] as const;
  const escrowRow = (escrowRecording: string, [definition, raw_text, unit]: (typeof EXPIRY_FIGURES)[number], block_height = 1200000) =>
    compareDashboardSnapshot({
      dashboardSnapshot: makeSynthSnapshot([{ figure_id: "stuck_escrow", raw_text, unit, definition, block_height }]),
      feeRecording: null,
      evidenceRecording: null,
      refundRecording: null,
      boardRecording: null,
      escrowRecording,
    }).rows[3]!;

  it("gives no value and no verdict for a complete listing, whether the dashboard equals what the listing holds or not", () => {
    const listing = makeEscrowReportDir({ height: 1200000, complete: true });
    for (const figure of EXPIRY_FIGURES) {
      for (const height of [1200000, 1200001]) {
        expect(escrowRow(listing, figure, height)).toMatchObject({
          our_value: null, verdict: "UNKNOWN", reason: "stuck-escrow retention is unresolved",
        });
      }
    }
  });

  it("takes no saved report's word that its listing was reviewed", () => {
    const claimed = makeEscrowReportDir({
      height: 1200000, complete: true, retention: "reviewed", nonClosedCount: 2, nonClosedRaw: "3000",
      pendingAckExpiredCount: 1, pendingAckExpiredRaw: "1000000000000000000", settlingExpiredCount: 0, settlingExpiredRaw: "0",
    });
    for (const figure of EXPIRY_FIGURES) {
      expect(escrowRow(claimed, figure)).toMatchObject({
        our_value: null, verdict: "UNKNOWN", reason: "a saved report cannot establish reviewed retention",
      });
    }
  });

  it("refuses a report that gives totals without review, that has no known retention, or that has the version before", () => {
    const totals = [
      { nonClosedCount: 2 }, { nonClosedRaw: "3000" }, { pendingAckExpiredCount: 1 }, { pendingAckExpiredRaw: "0" },
      { settlingExpiredCount: 0 }, { settlingExpiredRaw: "7" },
    ];
    for (const total of totals) {
      const dir = makeEscrowReportDir({ height: 1200000, complete: true, ...total });
      expect(() => escrowRow(dir, EXPIRY_FIGURES[0])).toThrow("stuck-escrow.json gives totals while its retention is unresolved");
    }
    for (const retention of [null, "", "Unresolved", "unresolved ", "complete", true, 0, ["unresolved"]]) {
      const dir = makeEscrowReportDir({ height: 1200000, complete: true, retention });
      expect(() => escrowRow(dir, EXPIRY_FIGURES[0])).toThrow("stuck-escrow.json retention must be unresolved or reviewed");
    }
    const old = { schema: "flop-observatory/stuck-escrow@0", retention: null, height: 1200000, complete: true, pendingAckExpiredCount: 1, pendingAckExpiredRaw: "1000000000000000000" };
    for (const figure of EXPIRY_FIGURES) expect(() => escrowRow(makeEscrowReportDir(old), figure)).toThrow(/schema/);
  });

  it("leaves all non-closed opening deposits UNKNOWN as an expiry measure", () => {
    const fullDir = makeEscrowReportDir({ height: 1200000, complete: true });
    for (const [raw_text, unit] of [["3000", "raw"], ["2", "channels"]] as const) {
      const snapshot = makeSynthSnapshot([{
        figure_id: "stuck_escrow",
        raw_text,
        unit,
        definition: "non_closed_opening_deposit",
        block_height: 1200000,
      }]);
      const result = compareDashboardSnapshot({
        dashboardSnapshot: snapshot,
        feeRecording: null,
        evidenceRecording: null,
        refundRecording: null,
        boardRecording: null,
        escrowRecording: fullDir,
      }).rows[3]!;
      expect(result.verdict).toBe("UNKNOWN");
      expect(result.our_value).toBeNull();
      expect(result.reason).toContain("cannot be compared");
    }
  });

  it("refuses any --ours account before creating --out and writes blank grey unk cells and SHA256SUMS when clean", () => {
    const snapWithLeakedAcct = makeSynthSnapshot([
      { figure_id: "fee_multiplier", raw_text: "10", unit: "raw", definition: null, block_height: 1064136 },
    ]);
    // Inject ACCT_OUR into subject_label and reseal synthetic snapshot to test findDeniedAccounts gate.
    const leakDir = makeTmp("snap-leak-");
    cpSync(snapWithLeakedAcct, leakDir, { recursive: true });
    const leakDoc = JSON.parse(readFileSync(join(leakDir, "dashboard-snapshot.json"), "utf8"));
    leakDoc.subject_label = `leaked-${ACCT_OUR}`;
    writeSealedFolder(leakDir, {
      "raw/01-root.html": readFileSync(join(leakDir, "raw/01-root.html")),
      "raw/02-metrics.json": readFileSync(join(leakDir, "raw/02-metrics.json")),
      "dashboard-snapshot.json": feedText(leakDoc),
    });

    const outBlocked = join(makeTmp("out-blk-"), "page");
    const deniedRes = buildCompareDashboard({
      dashboardSnapshot: leakDir,
      ours: new Set([ACCT_OUR]),
      out: outBlocked,
      feeRecording: SETTLE_BUNDLE,
      evidenceRecording: null,
      refundRecording: null,
      boardRecording: null,
      escrowRecording: null,
    });
    expect(deniedRes.code).toBe(EXIT.refused);
    expect(deniedRes.reason).not.toContain(ACCT_OUR);
    expect(existsSync(outBlocked)).toBe(false);

    // Clean build with null rows emits blank grey td.unk cells (never "0" for unknown), exact trust banner, no forbidden words, and valid SHA256SUMS.
    const rep = feeLevel(SETTLE_BUNDLE);
    const multMatch = /\(raw (0|[1-9]\d*),/.exec(rep.multiplier)!;
    const snapClean = makeSynthSnapshot([
      { figure_id: "fee_multiplier", raw_text: multMatch[1]!, unit: "raw", definition: null, block_height: rep.height },
    ]);
    const outClean = makeTmp("out-ok-");
    const built = buildCompareDashboard({
      dashboardSnapshot: snapClean,
      ours: new Set([ACCT_OUR]),
      out: outClean,
      feeRecording: SETTLE_BUNDLE,
      evidenceRecording: null,
      refundRecording: null,
      boardRecording: null,
      escrowRecording: null,
    });
    expect(built.code).toBe(EXIT.ok);
    const html = readFileSync(join(outClean, "index.html"), "utf8");
    const cmpJsonText = readFileSync(join(outClean, "compare.json"), "utf8");
    const cmpDoc = JSON.parse(cmpJsonText);
    expect(cmpDoc.schema).toBe(DASHBOARD_COMPARE_SCHEMA);
    expect(html).toContain(COMPARE_BANNER_NOTE);
    expect(html).toContain('<td data-k="evidence_cost.our_value" class="unk"></td>');
    expect(html).not.toContain("<script");
    expect(html).not.toContain("stale");
    expect(html).not.toContain("broken");
    expect(renderCompareHtml(cmpDoc)).toBe(html);

    const writtenSums = readFileSync(join(outClean, "SHA256SUMS"), "utf8");
    expect(writtenSums).toBe(
      sumsOf([
        ["compare.json", Buffer.from(cmpJsonText, "utf8")],
        ["index.html", Buffer.from(html, "utf8")],
      ]),
    );

    // readyOutFolder rejects non-empty --out cleanly with EXIT.usage.
    const again = buildCompareDashboard({
      dashboardSnapshot: snapClean,
      ours: new Set(),
      out: outClean,
      feeRecording: null,
      evidenceRecording: null,
      refundRecording: null,
      boardRecording: null,
      escrowRecording: null,
    });
    expect(again.code).toBe(EXIT.usage);
  });

  it("validates CLI arguments cleanly and accepts optional rounding_tolerance_raw", () => {
    expect(parseCompareDashboardArgs([])).toContain("missing --dashboard-snapshot");
    expect(parseCompareDashboardArgs(["--dashboard-snapshot", "/a"])).toContain("missing --ours");
    expect(parseCompareDashboardArgs(["--dashboard-snapshot", "/a", "--ours", "/b"])).toContain("missing --out");
    expect(parseCompareDashboardArgs(["--dashboard-snapshot=/a"])).toContain("next argument");
    expect(parseCompareDashboardArgs(["--dashboard-snapshot", "/a", "--ours", "/b", "--out", "/c", "--bogus", "1"])).toContain(
      "is not a flag",
    );
    const okArgs = parseCompareDashboardArgs([
      "--dashboard-snapshot",
      "/a",
      "--ours",
      "/b",
      "--out",
      "/c",
      "--fee-recording",
      "/f",
    ]);
    expect(typeof okArgs).toBe("object");
    if (typeof okArgs === "object") {
      expect(okArgs.feeRecording).toBe("/f");
      expect(okArgs.escrowRecording).toBeNull();
    }

    // A tolerance the snapshot states covers exactly that much of a rounded figure.
    const rep = feeLevel(SETTLE_BUNDLE);
    const ourRaw = BigInt(/\(raw (0|[1-9]\d*),/.exec(rep.multiplier)![1]!);
    const gap = ourRaw > 10n ** 18n ? ourRaw - 10n ** 18n : 10n ** 18n - ourRaw;
    expect(gap).toBeGreaterThan(0n);
    for (const [tolerance, verdict] of [[gap, "SAME"], [gap - 1n, "DIFFERENT"]] as const) {
      const rounded = makeSynthSnapshot([
        { figure_id: "fee_multiplier", raw_text: "1.0", unit: "FixedU128", definition: null, block_height: rep.height, rounding_tolerance_raw: tolerance.toString() },
      ]);
      expect(compareDashboardSnapshot({
        dashboardSnapshot: rounded,
        feeRecording: SETTLE_BUNDLE,
        evidenceRecording: null,
        refundRecording: null,
        boardRecording: null,
        escrowRecording: null,
      }).rows[0]!.verdict).toBe(verdict);
    }
  });
});

it("refuses fractional raw block-height tokens instead of rounding them into a height", () => {
  const dir = makeSynthSnapshot([{ figure_id: "fee_multiplier", raw_text: "10", unit: "raw", definition: null, block_height: 1 }]);
  const manifest = readFileSync(join(dir,"dashboard-snapshot.json"),"utf8");
  const changed = manifest.replace(/"block_height":\s*1\b/, '"block_height":1.00000000000000001');
  expect(changed).not.toBe(manifest);
  writeSealedFolder(dir, {
    "dashboard-snapshot.json": changed,
    "raw/01-root.html": readFileSync(join(dir,"raw/01-root.html")),
    "raw/02-metrics.json": readFileSync(join(dir,"raw/02-metrics.json")),
  });
  expect(()=>readDashboardSnapshot(dir)).toThrow(/safe integer/);
});

it("reads numeric locator text without rounding a raw amount", () => {
  const raw = "900719925474099312345678901";
  expect(extractLocator(Buffer.from('{"amount":'+raw+'}'),"json:/amount")).toBe(raw);
});

it("omits local recording paths from recordings[].detail and gated our_source across compare.json and index.html", () => {
  const localRoot = makeTmp("private-recordings-");
  const localFee = join(localRoot, "fee-dir");
  cpSync(SETTLE_BUNDLE, localFee, { recursive: true });
  const localEscrow = makeEscrowReportDir({ height: 1200000, complete: true });
  const rep = feeLevel(localFee);
  const multRaw = /\(raw (0|[1-9]\d*),/.exec(rep.multiplier)![1]!;

  for (const status of [200, 500]) {
    const snap = makeSynthSnapshot([
      { figure_id: "fee_multiplier", raw_text: multRaw, unit: "raw", definition: null, block_height: rep.height, http_status: status },
      { figure_id: "evidence_cost", raw_text: "12000000000000000", unit: "raw", definition: "final_post_refund_fee", block_height: rep.height, http_status: status },
      { figure_id: "stuck_escrow", raw_text: "1000000000000000000", unit: "raw", definition: "non_closed_past_pending_ack_deadline", block_height: 1200000, http_status: status },
    ]);
    const outDir = join(makeTmp("out-nopath-"), `run-${status}`);
    const built = buildCompareDashboard({
      dashboardSnapshot: snap,
      ours: new Set([ACCT_OUR]),
      out: outDir,
      feeRecording: localFee,
      evidenceRecording: localFee,
      refundRecording: null,
      boardRecording: null,
      escrowRecording: localEscrow,
    });
    expect(built.code).toBe(EXIT.ok);
    const jsonText = readFileSync(join(outDir, "compare.json"), "utf8");
    const htmlText = readFileSync(join(outDir, "index.html"), "utf8");
    expect(jsonText).not.toContain(localFee);
    expect(jsonText).not.toContain(localEscrow);
    expect(htmlText).not.toContain(localFee);
    expect(htmlText).not.toContain(localEscrow);
    expect(built.report!.recordings.map((r) => r.kind)).toEqual(["fee", "evidence", "escrow"]);
    for (const rec of built.report!.recordings) {
      expect(rec.detail).toMatch(/^(fee|evidence|escrow) recording \((sha256sums|lists) [0-9a-f]{16}\)$/);
    }
  }
});

it("refuses local paths in subject_label, locator, raw_text, unit, and definition", () => {
  const localSample = "/" + "Users/example/private";
  const baseSnap = makeSynthSnapshot([
    { figure_id: "fee_multiplier", raw_text: "1", unit: "raw", definition: null, block_height: 1 },
  ]);

  // 1. subject_label
  for (const badSubject of [localSample, "~/private-notes"]) {
    const dir = makeTmp("bad-subject-");
    cpSync(baseSnap, dir, { recursive: true });
    const doc = JSON.parse(readFileSync(join(dir, "dashboard-snapshot.json"), "utf8"));
    doc.subject_label = badSubject;
    writeSealedFolder(dir, {
      "raw/01-root.html": readFileSync(join(dir, "raw/01-root.html")),
      "raw/02-metrics.json": readFileSync(join(dir, "raw/02-metrics.json")),
      "dashboard-snapshot.json": feedText(doc),
    });
    expect(() => readDashboardSnapshot(dir), badSubject).toThrow("subject_label must not disclose local machine paths");
  }

  // 2. unit and definition
  const badUnit = makeSynthSnapshot([
    { figure_id: "fee_multiplier", raw_text: "1", unit: localSample, definition: null, block_height: 1 },
  ]);
  expect(() => readDashboardSnapshot(badUnit)).toThrow("fee_multiplier.unit must not disclose local machine paths");

  const badDef = makeSynthSnapshot([
    { figure_id: "fee_multiplier", raw_text: "1", unit: "raw", definition: "see " + localSample, block_height: 1 },
  ]);
  expect(() => readDashboardSnapshot(badDef)).toThrow("fee_multiplier.definition must not disclose local machine paths");

  // 3. raw_text
  const badRaw = makeSynthSnapshot([
    { figure_id: "fee_multiplier", raw_text: localSample, unit: "raw", definition: null, block_height: 1 },
  ]);
  expect(() => readDashboardSnapshot(badRaw)).toThrow("fee_multiplier.raw_text must not disclose local machine paths");

  // 4. locator disclosing an escaped local path key inside JSON
  const badLoc = makeTmp("bad-locator-");
  const rawJson = Buffer.from(feedText({ [localSample]: "1" }), "utf8");
  const rawHtml = Buffer.from("<!doctype html><html><body>1</body></html>\n", "utf8");
  const escapedKey = localSample.replace(/~/g, "~0").replace(/\//g, "~1");
  const locManifest = feedText({
    schema: DASHBOARD_SNAPSHOT_SCHEMA,
    subject_label: "synthetic dashboard",
    captured_at_utc: "2026-12-09T00:00:02Z",
    captured_by: "manual-fetch",
    artifacts: [
      {
        file: "raw/01-root.html",
        url: "https://dashboard.example.test/",
        http_status: 200,
        content_type: "text/html; charset=utf-8",
        fetched_at_utc: "2026-12-09T00:00:00Z",
        bytes: rawHtml.length,
        sha256: shaHex(rawHtml),
      },
      {
        file: "raw/02-metrics.json",
        url: "https://dashboard.example.test/api/metrics.json",
        http_status: 200,
        content_type: "application/json",
        fetched_at_utc: "2026-12-09T00:00:01Z",
        bytes: rawJson.length,
        sha256: shaHex(rawJson),
      },
    ],
    figures: [
      {
        figure_id: "fee_multiplier",
        artifact_file: "raw/02-metrics.json",
        locator: `json:/${escapedKey}`,
        raw_text: "1",
        unit: "raw",
        definition: null,
        block_height: 1,
        block_span: null,
        as_of_utc: "2026-12-09T00:00:00Z",
        runtime_spec: null,
        rounding_tolerance_raw: null,
      },
    ],
  });
  writeSealedFolder(badLoc, {
    "raw/01-root.html": rawHtml,
    "raw/02-metrics.json": rawJson,
    "dashboard-snapshot.json": locManifest,
  });
  expect(() => readDashboardSnapshot(badLoc)).toThrow("fee_multiplier.locator must not disclose local machine paths");
});

it("refuses an exported-path snapshot even when reached through a symlink to the repository parent", () => {
  const insideDir = join(PKG_ROOT, "tmp-forbidden-parent-link-snap");
  const aliasBox = makeTmp("repo-alias-");
  const repoAlias = join(aliasBox, "linked-repo");
  symlinkSync(REPO_ROOT, repoAlias);
  const viaParentLink = join(repoAlias, "observatory", "tmp-forbidden-parent-link-snap");
  try {
    expect(isInsideExportedPath(viaParentLink)).toBe(true);
    makeSynthSnapshot(
      [{ figure_id: "fee_multiplier", raw_text: "10", unit: "raw", definition: null, block_height: 1 }],
      { rootDir: insideDir },
    );
    expect(isInsideExportedPath(viaParentLink)).toBe(true);
    expect(() => readDashboardSnapshot(viaParentLink)).toThrow(/outside every exported path/);
  } finally {
    rmSync(insideDir, { recursive: true, force: true });
  }
});
