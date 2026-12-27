// Offline tests for the static public live page builder (src/live-page.ts & dist/live-page-bin.js).
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { blake2b } from "../src/hash/blake2b.js";
import { feedText, writeFeeds } from "../src/feed.js";
import { DEFAULT_MAX_AGE_SECONDS, buildPublicSite, findDeniedAccounts, parseLivePageArgs, renderLivePage } from "../src/live-page.js";
import { RUN_SCHEMA } from "../src/live-run.js";
import { minerBoard, readOurs } from "../src/miner-board.js";
import { TESTNET_GENESIS, TESTNET_RPC_URL } from "../src/network-profile.js";
import { renderPage } from "../src/page.js";
import { PAGE_CSS } from "../src/page-sections.js";
import { EXIT, sumsText } from "../src/run-command.js";
import { hashSnapshot, logLine } from "../src/store.js";
import type { NetworkStatus, Snapshot, UpgradeWatch } from "../src/types.js";

const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const madeSeed = (label: string) => createHash("sha256").update(label).digest();
const madeHex = (label: string, upper = false) => {
  const hex = madeSeed(label).toString("hex");
  return "0x" + (upper ? hex.toUpperCase() : hex);
};
function madeSs58(label: string, prefix = 42): string {
  const pre = prefix < 64 ? [prefix] : [((prefix & 0xfc) >> 2) | 0x40, (prefix >> 8) | ((prefix & 3) << 6)];
  const body = Buffer.concat([Buffer.from(pre), madeSeed(label)]);
  const check = Buffer.from(blake2b(Buffer.concat([Buffer.from("SS58PRE"), body]), 64).slice(0, 2));
  const raw = Buffer.concat([body, check]);
  let n = BigInt("0x" + raw.toString("hex"));
  let out = "";
  while (n > 0n) {
    out = B58[Number(n % 58n)] + out;
    n /= 58n;
  }
  return "1".repeat(raw.length - raw.toString("hex").replace(/^(00)+/, "").length / 2) + out;
}

const OBS_ROOT = new URL("../", import.meta.url).pathname;
const BOARD_FIXTURE = new URL("../fixtures/testnet-1014040-window/", import.meta.url).pathname;
const NOW = "2026-12-04T03:00:00.000Z";
const SHA = "abcdef0123456789abcdef0123456789abcdef01";

let box: string;
beforeEach(() => {
  box = mkdtempSync(join(tmpdir(), "obs-live-page-"));
});
afterEach(() => {
  rmSync(box, { recursive: true, force: true });
});

function makeTestnetSnapshot(over: Partial<Omit<Snapshot, "hash">> = {}, statusOver: Partial<NetworkStatus> = {}): Snapshot {
  const t = "2026-12-04T02:55:00.000Z";
  const status: NetworkStatus = {
    schema: "flop-observatory/network-status@0",
    observed_at: t,
    trust: "trusted RPC",
    genesis: { pinned: TESTNET_GENESIS, faucet: null, rpc: TESTNET_GENESIS },
    reset_detected: null,
    conflicts: [],
    finalized_height: 461430,
    finalized_hash: "0x" + "12".repeat(32),
    best_height: 461432,
    finality_lag: 2,
    runtime_version: 1014042,
    rpc: { health: "ok", http: null, detail: null, observed_at: t, stale: false },
    gateway: { health: "unknown", http: null, detail: "not configured for testnet", observed_at: null },
    faucet: { health: "unknown", http: null, detail: "not configured for testnet", observed_at: null, ready: null, limits: null },
    ...statusOver,
  };
  const upgrade: UpgradeWatch = {
    schema: "flop-observatory/upgrade-watch@0",
    observed_at: t,
    trust: "trusted RPC",
    at: { hash: status.finalized_hash!, number: 461430 },
    executing: { state: "reviewed", spec_name: "flop-testnet", spec_version: 1014042, detail: null },
    authorized: { state: "absent", bytes: null, length: null, sha256: null, detail: null },
    compared_with: null,
    executing_changed: null,
    authorization_appeared: null,
  };
  const base: Omit<Snapshot, "hash"> = {
    schema: "flop-observatory/snapshot@1",
    seq: 0,
    prev_hash: null,
    observed_at: t,
    trust: "trusted RPC",
    pin: {
      source_sha: SHA,
      source: `live:rpc ${TESTNET_RPC_URL}`,
      genesis: status.genesis.rpc,
      finalized_height: 461430,
      finalized_hash: status.finalized_hash,
      node: process.version,
    },
    status,
    escrows: [],
    census: null,
    drift: null,
    upgrade,
    ...over,
  };
  return { ...base, hash: hashSnapshot(base) };
}

function writeRecordingDir(name: string, snap: Snapshot, overRun: Record<string, unknown> = {}): string {
  const dir = join(box, name);
  mkdirSync(dir, { recursive: true });
  writeFeeds(dir, snap);
  writeFileSync(join(dir, "snapshots.jsonl"), logLine(snap));
  writeFileSync(join(dir, "tape.jsonl"), `{"seq":0}\n`);
  const hasConflict = snap.status.reset_detected === true || snap.status.conflicts.length > 0;
  const exitCode = hasConflict ? EXIT.reset : EXIT.ok;
  writeFileSync(
    join(dir, "run.json"),
    feedText({
      schema: RUN_SCHEMA,
      started_at: snap.observed_at,
      ended_at: snap.observed_at,
      source_sha: snap.pin.source_sha,
      exit_code: exitCode,
      exit_reason: hasConflict ? "reset signal" : "a truthful snapshot was written",
      history: { state: "absent", detail: "first run", files: 0, snapshots: 0, last_hash: null },
      snapshot_hash: snap.hash,
      ...overRun,
    }),
  );
  writeFileSync(join(dir, "SHA256SUMS"), sumsText(dir));
  return dir;
}

describe("live-page arguments", () => {
  it("parses flags with testnet default and max-age 3600", () => {
    expect(parseLivePageArgs(["--recording", "r", "--out", "s", "--ours", "o", "--now", NOW])).toEqual({
      recording: "r",
      out: "s",
      ours: "o",
      now: NOW,
      network: "testnet",
      maxAgeSeconds: DEFAULT_MAX_AGE_SECONDS,
      boardRecording: null,
      strictFinality: false,
    });
    expect(parseLivePageArgs(["--recording", "r", "--out", "s", "--ours", "o", "--now", NOW, "--network", "devnet", "--max-age", "60", "--board-recording", "b"])).toEqual({
      recording: "r",
      out: "s",
      ours: "o",
      now: NOW,
      network: "devnet",
      maxAgeSeconds: 60,
      boardRecording: "b",
      strictFinality: false,
    });
    expect(parseLivePageArgs(["--out", "s", "--ours", "o", "--now", NOW])).toBe("missing --recording");
    expect(parseLivePageArgs(["--recording", "r", "--out", "s", "--ours", "o", "--now", "2026-12-04"])).toBe("--now must be an ISO 8601 time with a zone");
    expect(parseLivePageArgs(["--recording", "r", "--out", "s", "--ours", "o", "--now", NOW, "--max-age", "-1"])).toBe("--max-age must be a whole number of seconds");
  });
});

describe("buildPublicSite and renderLivePage", () => {
  it("builds a verified static site on testnet with sources, UNKNOWN states, zero scripts, and SHA256SUMS", () => {
    const snap = makeTestnetSnapshot();
    const rec = writeRecordingDir("rec-ok", snap);
    const out = join(box, "site-ok");
    const res = buildPublicSite({ recording: rec, out, ours: new Set(), now: NOW, network: "testnet" });
    expect(res.code).toBe(EXIT.ok);
    expect(res.files).toEqual(["SHA256SUMS", "index.html", "run.json", "snapshot.json", "status.json", "upgrade.json"]);
    expect(readdirSync(out).sort()).toEqual(res.files);
    expect(readFileSync(join(out, "SHA256SUMS"), "utf8")).toBe(sumsText(out));
    expect(existsSync(join(out, "tape.jsonl"))).toBe(false);

    const html = readFileSync(join(out, "index.html"), "utf8");
    expect(html).toContain(`<style>${PAGE_CSS}</style>`);
    expect(html).not.toMatch(/<script|<link|<!--|https?:\/\//i);
    expect(html).toContain("FLOP testnet");
    expect(html).toContain("status.json");
    expect(html).toContain("upgrade.json");
    expect(html).toContain("UNKNOWN (no miner board recording supplied to this build)");
    expect(html).not.toContain("<h2>Escrows</h2>");
    expect(html).not.toContain("<h2>Census</h2>");
    expect(html).not.toContain("<h2>Spec drift</h2>");
    expect(html).toContain(`data-k="status.faucet.health" data-v="unknown" class="unk"`);
    expect(html).toContain(`data-k="status.gateway.health" data-v="unknown" class="unk"`);

    // renderPage remains unchanged
    expect(renderPage(snap)).toContain("<h2>Escrows</h2>");
  });

  it("refuses via judgeLatest on missing file, tampered sum, stale/future time, wrong trust, or wrong genesis and writes nothing", () => {
    const snap = makeTestnetSnapshot();
    const missing = writeRecordingDir("rec-miss", snap);
    rmSync(join(missing, "status.json"));
    const out1 = join(box, "site-miss");
    expect(buildPublicSite({ recording: missing, out: out1, ours: new Set(), now: NOW }).code).toBe(EXIT.refused);
    expect(existsSync(out1)).toBe(false);

    const tampered = writeRecordingDir("rec-tamper", snap);
    writeFileSync(join(tampered, "SHA256SUMS"), "0".repeat(64) + "  status.json\n");
    const out2 = join(box, "site-tamper");
    expect(buildPublicSite({ recording: tampered, out: out2, ours: new Set(), now: NOW }).code).toBe(EXIT.refused);
    expect(existsSync(out2)).toBe(false);

    const okRec = writeRecordingDir("rec-age", snap);
    const out3 = join(box, "site-stale");
    expect(buildPublicSite({ recording: okRec, out: out3, ours: new Set(), now: NOW, maxAgeSeconds: 10 }).code).toBe(EXIT.refused);
    expect(existsSync(out3)).toBe(false);

    const out4 = join(box, "site-future");
    expect(buildPublicSite({ recording: okRec, out: out4, ours: new Set(), now: "2026-12-04T02:00:00.000Z" }).code).toBe(EXIT.refused);
    expect(existsSync(out4)).toBe(false);

    const fixtureSnap = makeTestnetSnapshot({ trust: "fixture" }, { trust: "fixture" });
    const fixtureRec = writeRecordingDir("rec-fixture", fixtureSnap);
    const out5 = join(box, "site-trust");
    expect(buildPublicSite({ recording: fixtureRec, out: out5, ours: new Set(), now: NOW }).code).toBe(EXIT.refused);
    expect(existsSync(out5)).toBe(false);

    const out6 = join(box, "site-wrong-net");
    const wrongNet = buildPublicSite({ recording: okRec, out: out6, ours: new Set(), now: NOW, network: "devnet" });
    expect(wrongNet.code).toBe(EXIT.refused);
    expect(wrongNet.reason).toContain("does not match devnet");
    expect(existsSync(out6)).toBe(false);
  });

  it("refuses any denied lab or owner account in hex or SS58 across artifacts without leaking raw accounts", () => {
    const ss58Owner = madeSs58("owner secret key", 42);
    const ss58Prefix0 = madeSs58("owner secret key", 0);
    const hexUpper = madeHex("owner secret key", true);
    const hexBare = madeSeed("lab key 2").toString("hex");
    const ss58Lab = madeSs58("lab key 2", 42);
    const ours = new Set([ss58Owner, "0x" + hexBare]);

    // 1. Account as uppercase hex inside RPC detail field
    const leakSnap = makeTestnetSnapshot({}, { rpc: { health: "degraded", http: null, detail: `key ${hexUpper}`, observed_at: "2026-12-04T02:55:00.000Z", stale: false } });
    const leakRec1 = writeRecordingDir("rec-leak-hex", leakSnap);
    const out1 = join(box, "site-leak-1");
    const r1 = buildPublicSite({ recording: leakRec1, out: out1, ours, now: NOW });
    expect(r1.code).toBe(EXIT.refused);
    expect(r1.reason).toContain("withheld account");
    expect(r1.reason).not.toContain(hexUpper);
    expect(r1.reason).not.toContain(ss58Owner);
    expect(existsSync(out1)).toBe(false);

    // 2. Same key encoded under another SS58 prefix (prefix 0) inside run.json
    const leakRec2 = writeRecordingDir("rec-leak-ss58", makeTestnetSnapshot(), { exit_reason: `account ${ss58Prefix0}` });
    const out2 = join(box, "site-leak-2");
    const r2 = buildPublicSite({ recording: leakRec2, out: out2, ours, now: NOW });
    expect(r2.code).toBe(EXIT.refused);
    expect(r2.reason).not.toContain(ss58Prefix0);
    expect(existsSync(out2)).toBe(false);

    // 3. Bare 64-hex detected directly by findDeniedAccounts
    const hits = findDeniedAccounts([["index.html", `<p>${ss58Lab}</p>`]], ours);
    expect(hits).toEqual([{ file: "index.html", count: 1 }]);

    const simulatedHex = madeSeed("offline example alpha").toString("hex");
    const simulatedAddress = madeSs58("offline example beta");
    const syntheticDenied = new Set([simulatedHex, simulatedAddress]);
    const rendered: Array<readonly [string, string]> = [
      ["hex-example.txt", "a" + simulatedHex + "f"],
      ["ss58-example.txt", "x" + simulatedAddress + "x"],
      ["other-example.txt", madeSs58("offline example gamma")],
    ];
    expect(findDeniedAccounts(rendered, syntheticDenied)).toEqual([
      { file: "hex-example.txt", count: 1 },
      { file: "ss58-example.txt", count: 1 },
    ]);
  });

  it("highlights reset_detected and conflicts while returning exit 3", () => {
    const otherGenesis = "0x" + "ee".repeat(32);
    const snap = makeTestnetSnapshot(
      {},
      {
        genesis: { pinned: TESTNET_GENESIS, faucet: null, rpc: otherGenesis },
        reset_detected: true,
        conflicts: [`rpc genesis ${otherGenesis} differs from pinned genesis ${TESTNET_GENESIS}`],
      },
    );
    const rec = writeRecordingDir("rec-reset", snap);
    const out = join(box, "site-reset");
    const res = buildPublicSite({ recording: rec, out, ours: new Set(), now: NOW });
    expect(res.code).toBe(EXIT.reset);
    const html = readFileSync(join(out, "index.html"), "utf8");
    expect(html).toContain("RESET SIGNAL:");
    expect(html).toContain(`data-k="status.reset_detected" data-v="true"`);
  });

  it("renders upgrade states including authorized bytes <=256 and >256, and escapes XSS", () => {
    const evil = `<script>alert(1)</script><img src=x onerror=alert(2)>`;
    const snap = makeTestnetSnapshot({
      pin: {
        source_sha: evil,
        source: `live:rpc ${TESTNET_RPC_URL}`,
        genesis: TESTNET_GENESIS,
        finalized_height: 10,
        finalized_hash: "0x" + "ab".repeat(32),
        node: "v22",
      },
      upgrade: {
        schema: "flop-observatory/upgrade-watch@0",
        observed_at: "2026-12-04T02:55:00.000Z",
        trust: "trusted RPC",
        at: { hash: "0x" + "ab".repeat(32), number: 10 },
        executing: { state: "not reviewed", spec_name: evil, spec_version: 1014043, detail: evil },
        authorized: { state: "present", bytes: null, length: 512, sha256: "f".repeat(64), detail: "too long (>256)" },
        compared_with: 9,
        executing_changed: true,
        authorization_appeared: true,
      },
    });
    const html = renderLivePage({
      snapshot: snap,
      sourceSha: evil,
      reset: null,
      profile: { name: "testnet", label: "FLOP testnet", genesis: TESTNET_GENESIS, rpcUrl: TESTNET_RPC_URL, httpUrls: null },
      maxAgeSeconds: 3600,
      board: null,
    });
    expect(html).not.toContain("<script>");
    expect(html).not.toContain("<img ");
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(html).toContain(`data-k="upgrade.authorized.length" data-v="512"`);
  });

  it("attaches optional sanitized miner board when boardRecording is provided, withholding denied keys", { timeout: 60_000 }, () => {
    const rawBoard = minerBoard(BOARD_FIXTURE, new Set());
    const withheldAccount = rawBoard.rows[0]!.miner;
    const snap = makeTestnetSnapshot();
    const rec = writeRecordingDir("rec-with-board", snap);
    const out = join(box, "site-with-board");
    const res = buildPublicSite({
      recording: rec,
      out,
      ours: new Set([withheldAccount]),
      now: NOW,
      boardRecording: BOARD_FIXTURE,
    });
    expect(res.code).toBe(EXIT.ok);
    expect(res.files).toContain("board.json");
    const html = readFileSync(join(out, "index.html"), "utf8");
    const boardJson = readFileSync(join(out, "board.json"), "utf8");
    expect(html).not.toContain(withheldAccount);
    expect(boardJson).not.toContain(withheldAccount);
    expect(html).toContain(`data-k="board.withheld_ours" data-v="1"`);
    expect(html).toContain("Who is behind an account: UNKNOWN");

    // Nonexistent board recording refuses cleanly and writes nothing
    const outBadBoard = join(box, "site-bad-board");
    expect(buildPublicSite({ recording: rec, out: outBadBoard, ours: new Set(), now: NOW, boardRecording: join(box, "missing") }).code).toBe(EXIT.refused);
    expect(existsSync(outBadBoard)).toBe(false);
  });

  it("reads an --ours account file via readOurs and refuses malformed entries", () => {
    const goodFile = join(box, "ours-good.txt");
    const unusedSs58 = madeSs58("unused lab key");
    writeFileSync(goodFile, `# comment\n\n${unusedSs58}\n`);
    const ours = readOurs(goodFile);
    expect(ours).toEqual(new Set([unusedSs58]));

    const snap = makeTestnetSnapshot();
    const rec = writeRecordingDir("rec-ours", snap);
    const out = join(box, "site-ours");
    const res = buildPublicSite({ recording: rec, out, ours, now: NOW });
    expect(res.code).toBe(EXIT.ok);
    expect(readdirSync(out).sort()).toEqual(["SHA256SUMS", "index.html", "run.json", "snapshot.json", "status.json", "upgrade.json"]);

    const badFile = join(box, "ours-bad.txt");
    writeFileSync(badFile, "not-an-account\n");
    expect(() => readOurs(badFile)).toThrow(/not an account/);
    expect(existsSync(join(OBS_ROOT, "dist", "live-page-bin.js"))).toBe(true);
  });
});
