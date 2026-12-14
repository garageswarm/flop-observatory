// Offline static site builder over one judgeLatest-verified recording folder (and optional miner board).
// Reads local files only (zero network access, zero keys, zero signing) and refuses any withheld account.
import { existsSync, mkdirSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { accountKey } from "./account-key.js";
import { feedText, statusFeed, upgradeFeed } from "./feed.js";
import { NotARegularFile, readRegularFile } from "./files.js";
import { minerBoard } from "./miner-board.js";
import { DEFAULT_LIVE_PAGE_NETWORK, type NetworkName, type NetworkProfile, networkProfile, parseNetworkName } from "./network-profile.js";
import { PAGE_CSS, cell, esc, listCell, renderStatusSection, renderUpgradeSection, row } from "./page-sections.js";
import { judgeLatest } from "./published.js";
import { EXIT, readFlags, sumsText } from "./run-command.js";
import { isSafeInt, parseZoned } from "./strict.js";
import type { Snapshot } from "./types.js";

export const LIVE_PAGE_SCHEMA = "flop-observatory/live-page@1";
export const BOARD_FEED_SCHEMA = "flop-observatory/feed-miner-board@0";
export const DEFAULT_MAX_AGE_SECONDS = 3600;

export type MinerBoardData = ReturnType<typeof minerBoard>;

export interface LivePageArgs {
  recording: string;
  out: string;
  ours: string;
  now: string;
  network: NetworkName;
  maxAgeSeconds: number;
  boardRecording: string | null;
}

export interface PublicSiteOptions {
  recording: string;
  out: string;
  ours: ReadonlySet<string>;
  now: string;
  network?: NetworkName;
  maxAgeSeconds?: number;
  boardRecording?: string | null;
}

export interface PublicSiteResult {
  code: number;
  reason: string;
  files: string[];
  snapshotHash: string | null;
  reset: string | null;
}

const HEX_RUN = /[0-9a-fA-F]{64,}/g;
const SS58_RUN = /[1-9A-HJ-NP-Za-km-z]{46,}/g;

/** Parses CLI flags for the offline static page builder. */
export function parseLivePageArgs(argv: readonly string[]): LivePageArgs | string {
  const got = readFlags(argv, ["--recording", "--out", "--ours", "--now", "--network", "--max-age", "--board-recording"], "live-page");
  if (typeof got === "string") return got;
  const recording = got.get("--recording");
  if (recording === undefined) return "missing --recording";
  const out = got.get("--out");
  if (out === undefined) return "missing --out";
  const ours = got.get("--ours");
  if (ours === undefined) return "missing --ours";
  const now = got.get("--now");
  if (now === undefined) return "missing --now";
  if (parseZoned(now) === null) return "--now must be an ISO 8601 time with a zone";
  const rawNetwork = got.get("--network") ?? DEFAULT_LIVE_PAGE_NETWORK;
  const network = parseNetworkName(rawNetwork);
  if (network === null) return "--network must be devnet or testnet";
  const rawMaxAge = got.get("--max-age");
  let maxAgeSeconds = DEFAULT_MAX_AGE_SECONDS;
  if (rawMaxAge !== undefined) {
    if (!/^(?:0|[1-9]\d*)$/.test(rawMaxAge)) return "--max-age must be a whole number of seconds";
    const parsed = Number(rawMaxAge);
    if (!isSafeInt(parsed)) return "--max-age is too large";
    maxAgeSeconds = parsed;
  }
  return {
    recording,
    out,
    ours,
    now,
    network,
    maxAgeSeconds,
    boardRecording: got.get("--board-recording") ?? null,
  };
}

/**
 * Scans emitted site files for any account in `ours` (matching 64-hex and SS58 encodings by public key).
 * Never echoes raw accounts or keys in its return value.
 */
export function findDeniedAccounts(artifacts: readonly (readonly [string, string])[], ours: ReadonlySet<string>): { file: string; count: number }[] {
  const deniedKeys = new Set<string>();
  for (const a of ours) {
    const key = accountKey(a);
    if (key === null) throw new Error("findDeniedAccounts: invalid account in deny set");
    deniedKeys.add(key);
  }
  if (deniedKeys.size === 0) return [];
  const hits: { file: string; count: number }[] = [];
  for (const [file, text] of artifacts) {
    let count = 0;
    for (const [run] of text.matchAll(HEX_RUN)) {
      const hex = run.toLowerCase();
      for (let start = 0; start + 64 <= hex.length; start++) {
        if (deniedKeys.has(hex.slice(start, start + 64))) count++;
      }
    }
    for (const [run] of text.matchAll(SS58_RUN)) {
      for (let start = 0; start + 46 <= run.length; start++) {
        for (let size = Math.min(49, run.length - start); size >= 46; size--) {
          const key = accountKey(run.slice(start, start + size));
          if (key !== null && deniedKeys.has(key)) {
            count++;
            break;
          }
        }
      }
    }
    if (count > 0) hits.push({ file, count });
  }
  return hits;
}

export interface RenderLivePageInput {
  snapshot: Snapshot;
  sourceSha: string | null;
  reset: string | null;
  profile: NetworkProfile;
  maxAgeSeconds: number;
  board: MinerBoardData | null;
}

/** Renders the self-contained public HTML page over verified feeds only (status, upgrade, optional board). */
export function renderLivePage(input: RenderLivePageInput): string {
  const { snapshot: s, sourceSha, reset, profile, maxAgeSeconds, board } = input;
  const out: string[] = [];
  out.push(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light dark"><title>FLOP Observatory — ${esc(profile.label)}</title><style>${PAGE_CSS}</style></head><body>`);
  out.push(`<h1>FLOP Observatory — ${esc(profile.label)}</h1>`);
  out.push(`<p class="note">Read only. Blank grey cells mean unknown; none means known empty. Settlement says nothing about output quality. Trust is ${esc(s.trust)} (one endpoint, not consensus proof).</p>`);
  if (reset !== null) {
    out.push(`<p class="banner partial" data-k="reset_signal" data-v="${esc(reset)}">RESET SIGNAL: ${esc(reset)}.</p>`);
  } else {
    out.push(`<p class="banner">Escrow state is settlement only. It says nothing about output quality.</p>`);
  }

  // Block 0: Provenance & Freshness Header
  out.push(`<h2>Provenance and freshness</h2>`);
  out.push(`<div class="card"><table data-section="provenance">`);
  out.push(row("provenance.network", cell("provenance.network", profile.name), "provenance."));
  out.push(row("provenance.snapshot_hash", `<td data-k="provenance.snapshot_hash" data-v="${esc(s.hash)}"><code>${esc(s.hash)}</code></td>`, "provenance."));
  out.push(row("provenance.seq", cell("provenance.seq", s.seq), "provenance."));
  out.push(row("provenance.observed_at", cell("provenance.observed_at", s.observed_at), "provenance."));
  out.push(row("provenance.trust", cell("provenance.trust", s.trust), "provenance."));
  out.push(row("provenance.source_sha", cell("provenance.source_sha", sourceSha), "provenance."));
  out.push(row("provenance.pin_source", cell("provenance.pin_source", s.pin.source), "provenance."));
  out.push(row("provenance.max_age_seconds", cell("provenance.max_age_seconds", maxAgeSeconds), "provenance."));
  out.push(row("provenance.reset_signal", cell("provenance.reset_signal", reset ?? "none"), "provenance."));
  out.push(`</table></div>`);
  const feedLinks = [`<a href="status.json">status.json</a>`, `<a href="upgrade.json">upgrade.json</a>`, `<a href="snapshot.json">snapshot.json</a>`, `<a href="run.json">run.json</a>`];
  if (board !== null) feedLinks.push(`<a href="board.json">board.json</a>`);
  feedLinks.push(`<a href="SHA256SUMS">SHA256SUMS</a>`);
  out.push(`<p class="note">Verified artifacts (${esc(LIVE_PAGE_SCHEMA)}): ${feedLinks.join(" · ")}</p>`);

  // Block 1: Network status
  out.push(`<h2>Network status</h2>`);
  const testnetNote = profile.httpUrls === null ? " On testnet, faucet and gateway endpoints are not configured and remain unknown." : "";
  out.push(`<p class="note">Source: <code>status.json</code> (${esc(s.pin.source)}). Unknown or unconfigured reads stay blank grey (unknown), never ok.${testnetNote}</p>`);
  out.push(...renderStatusSection(s.status));

  // Block 2: Runtime upgrade watch
  out.push(`<h2>Runtime upgrade</h2>`);
  out.push(`<p class="note">Source: <code>upgrade.json</code> (<code>System.LastRuntimeUpgrade</code> and <code>System.AuthorizedUpgrade</code> at finalized head). Unreadable storage stays unknown, never absent.</p>`);
  out.push(...renderUpgradeSection(s.upgrade ?? null));

  // Block 3: Optional miner board
  out.push(`<h2>Miner board</h2>`);
  if (board === null) {
    out.push(`<p class="note">UNKNOWN (no miner board recording supplied to this build). Source: none.</p>`);
    out.push(`<div class="card"><table data-section="board">${row("board", cell("board", null))}</table></div>`);
  } else {
    out.push(`<p class="note">Source: <code>board.json</code> (recording ${esc(board.span.recording)}, heights ${esc(board.span.first)} to ${esc(board.span.last)}, ${esc(board.span.blocks)} blocks). ${esc(board.unit)} Who is behind an account: UNKNOWN. Whether this window is typical: UNKNOWN. Anything outside the window: UNKNOWN.</p>`);
    out.push(`<div class="card"><table data-section="board">`);
    out.push(row("board.recording", cell("board.recording", board.span.recording), "board."));
    out.push(row("board.heights", cell("board.heights", `${board.span.first} to ${board.span.last}`), "board."));
    out.push(row("board.result_quality", cell("board.result_quality", board.resultQuality), "board."));
    out.push(row("board.settled_miner_unknown", cell("board.settled_miner_unknown", board.facts.settledMinerUnknown), "board."));
    out.push(row("board.timed_out_miner_unknown", cell("board.timed_out_miner_unknown", board.facts.timedOutMinerUnknown), "board."));
    out.push(row("board.asked_no_outcome_deadline_passed", cell("board.asked_no_outcome_deadline_passed", board.facts.askedNoOutcomeDeadlinePassed), "board."));
    out.push(row("board.withheld_ours", cell("board.withheld_ours", board.withheld.ours), "board."));
    out.push(row("board.withheld_buyers", cell("board.withheld_buyers", board.withheld.buyers), "board."));
    out.push(row("board.withheld_undecodable", cell("board.withheld_undecodable", board.withheld.undecodable), "board."));
    out.push(row("board.shown_rows", cell("board.shown_rows", board.rows.length), "board."));
    out.push(`</table></div>`);
    if (board.rows.length === 0) {
      out.push(`<div class="card"><table data-section="board">${row("board.rows", listCell("board.rows", []), "board.")}</table></div>`);
    } else {
      out.push(`<div class="card"><table data-section="board"><tr><th data-col="miner">miner</th><th data-col="opened">opened</th><th data-col="settled">settled</th><th data-col="cooperative">cooperative</th><th data-col="timed_out_refunded">timed out refunded</th><th data-col="open_at_end">open at end</th><th data-col="distinct_payers">distinct payers</th><th data-col="self_paid_channels">self paid</th><th data-col="smallest_escrow_raw">min escrow raw</th><th data-col="largest_escrow_raw">max escrow raw</th><th data-col="result_quality">result quality</th></tr>`);
      board.rows.forEach((r, i) => {
        out.push(`<tr data-row="board.${i}">${cell(`board.${i}.miner`, r.miner)}${cell(`board.${i}.opened`, r.opened)}${cell(`board.${i}.settled`, r.settled)}${cell(`board.${i}.cooperative`, r.cooperative)}${cell(`board.${i}.timed_out_refunded`, r.timedOutRefunded)}${cell(`board.${i}.open_at_end`, r.openAtEnd)}${cell(`board.${i}.distinct_payers`, r.distinctPayers)}${cell(`board.${i}.self_paid_channels`, r.selfPaidChannels)}${cell(`board.${i}.smallest_escrow_raw`, r.smallestEscrowRaw)}${cell(`board.${i}.largest_escrow_raw`, r.largestEscrowRaw)}${cell(`board.${i}.result_quality`, r.resultQuality)}</tr>`);
      });
      out.push(`</table></div>`);
    }
  }
  out.push(`</body></html>`);
  return out.join("\n") + "\n";
}

function readRecordingFolder(dir: string): Readonly<Record<string, string>> | string {
  if (!existsSync(dir)) return `recording folder ${dir} does not exist`;
  let isDir = false;
  try {
    isDir = statSync(dir).isDirectory();
  } catch (e) {
    return `cannot stat recording folder: ${e instanceof Error ? e.message : String(e)}`;
  }
  if (!isDir) return `recording path ${dir} is not a folder`;
  const strict = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  const entries: [string, string][] = [];
  for (const name of readdirSync(dir).sort()) {
    const full = join(dir, name);
    let raw: Buffer;
    try {
      raw = readRegularFile(full);
    } catch (e) {
      if (e instanceof NotARegularFile) return `recording entry ${name} is not a regular file`;
      return `cannot read ${name}: ${e instanceof Error ? e.message : String(e)}`;
    }
    try {
      entries.push([name, strict.decode(raw)]);
    } catch {
      return `recording file ${name} is not valid UTF-8`;
    }
  }
  return Object.fromEntries(entries);
}

/** Verifies one recording with judgeLatest, builds the static site, refuses withheld accounts, and writes site/. */
export function buildPublicSite(o: PublicSiteOptions): PublicSiteResult {
  const fail = (code: number, reason: string): PublicSiteResult => ({ code, reason, files: [], snapshotHash: null, reset: null });
  if (existsSync(o.out)) {
    try {
      if (!statSync(o.out).isDirectory()) return fail(EXIT.usage, `output path ${o.out} exists and is not a folder`);
      if (readdirSync(o.out).length > 0) return fail(EXIT.usage, `the output folder ${o.out} is not empty`);
    } catch (e) {
      return fail(EXIT.usage, `cannot check output folder: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  if (!(o.ours instanceof Set)) return fail(EXIT.usage, "ours must be a Set of accounts");
  for (const a of o.ours) {
    if (typeof a !== "string" || accountKey(a) === null) return fail(EXIT.usage, "ours contains a value that is not a valid account");
  }
  if (parseZoned(o.now) === null) return fail(EXIT.usage, "now must be an ISO 8601 time with a zone");
  const maxAgeSeconds = o.maxAgeSeconds ?? DEFAULT_MAX_AGE_SECONDS;
  if (!isSafeInt(maxAgeSeconds) || maxAgeSeconds < 0) return fail(EXIT.usage, "maxAgeSeconds must be a non-negative integer");

  const files = readRecordingFolder(o.recording);
  if (typeof files === "string") return fail(EXIT.refused, `refused: ${files}`);

  const judged = judgeLatest(files, { now: o.now, maxAgeSeconds });
  if (!judged.usable) return fail(EXIT.refused, `refused: ${judged.refused.join("; ")}`);

  const profile = networkProfile(o.network ?? DEFAULT_LIVE_PAGE_NETWORK);
  if (judged.snapshot.status.genesis.pinned !== profile.genesis) {
    return fail(EXIT.refused, `refused: recording genesis does not match ${profile.name} (${profile.genesis})`);
  }

  let board: MinerBoardData | null = null;
  if (o.boardRecording !== undefined && o.boardRecording !== null) {
    try {
      board = minerBoard(o.boardRecording, o.ours);
    } catch (e) {
      return fail(EXIT.refused, `refused board recording: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  const runObj = JSON.parse(files["run.json"] as string) as { source_sha?: unknown };
  const sourceSha = typeof runObj.source_sha === "string" ? runObj.source_sha : null;
  const html = renderLivePage({ snapshot: judged.snapshot, sourceSha, reset: judged.reset, profile, maxAgeSeconds, board });

  const artifacts: [string, string][] = [
    ["index.html", html],
    ["run.json", files["run.json"] as string],
    ["snapshot.json", files["snapshot.json"] as string],
    ["status.json", feedText(statusFeed(judged.snapshot))],
    ["upgrade.json", feedText(upgradeFeed(judged.snapshot))],
  ];
  if (board !== null) {
    artifacts.push([
      "board.json",
      feedText({
        schema: BOARD_FEED_SCHEMA,
        snapshot_hash: judged.snapshot.hash,
        observed_at: judged.snapshot.observed_at,
        trust: judged.snapshot.trust,
        board,
      }),
    ]);
  }

  // Fail closed on any denied account BEFORE creating or writing the output folder.
  const denied = findDeniedAccounts(artifacts, o.ours);
  if (denied.length > 0) {
    const summary = denied.map((d) => `${d.file} (${d.count})`).join(", ");
    return fail(EXIT.refused, `refused: withheld account present in ${summary}`);
  }

  mkdirSync(o.out, { recursive: true });
  for (const [name, content] of artifacts) {
    writeFileSync(join(o.out, name), content);
  }
  writeFileSync(join(o.out, "SHA256SUMS"), sumsText(o.out));

  const code = judged.reset === null ? EXIT.ok : EXIT.reset;
  const reason = judged.reset === null ? "static site written" : `reset signal: ${judged.reset}`;
  return {
    code,
    reason,
    files: [...artifacts.map(([n]) => n), "SHA256SUMS"].sort(),
    snapshotHash: judged.snapshot.hash,
    reset: judged.reset,
  };
}
