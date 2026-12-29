// What the strict finality views may say, and that the flag changes nothing until it is yes.
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { readStrictOutcome, renderStrictOutcomes, strictOutcomeReport } from "../src/channel-cost/outcomes.js";
import { strictDisclosure } from "../src/channel-cost/recordings.js";
import { feedText, writeFeeds } from "../src/feed.js";
import { buildPublicSite, parseLivePageArgs } from "../src/live-page.js";
import { RUN_SCHEMA } from "../src/live-run.js";
import { minerBoard, renderStrictBoard, renderStrictSources, strictBoard, strictSources } from "../src/miner-board.js";
import { TESTNET_GENESIS, TESTNET_RPC_URL } from "../src/network-profile.js";
import { EXIT, sumsText } from "../src/run-command.js";
import { canonicalJson, hashSnapshot, logLine } from "../src/store.js";
import { refuseStrict, strictRefusal } from "../src/strict-refusal.js";
import type { Snapshot } from "../src/types.js";
import { accepted } from "./helpers/accepted.js";

const bundles = new URL("../fixtures/testnet-1014049-note/bundles/", import.meta.url).pathname;
const dirs = ["settle-1064136", "open-1064137", "timeout-1064137"].map((n) => join(bundles, n));
const window = new URL("../fixtures/testnet-1014040-window/", import.meta.url).pathname;
const box = mkdtempSync(join(tmpdir(), "strict-guards-"));
const ownList = join(box, "ours.txt");
writeFileSync(ownList, "# no accounts\n");
afterAll(() => rmSync(box, { recursive: true, force: true }));
const slow = { timeout: 120_000 };
const MINER = "0x" + "ab".repeat(32);

// The original full recordings supply the byte lengths and SHA-256 values.
function fingerprint(text: string) {
  return [Buffer.byteLength(text), createHash("sha256").update(text).digest("hex")] as const;
}

// Keep the recorded Node version fixed so site bytes are independent of the runner.
const recordedNode = { node: "v22.23.5" };
const read = (out: string, name: string) => readFileSync(join(out, name), "utf8");
const fileFingerprints = (out: string, names: string[]) =>
  Object.fromEntries(names.map(name => [name, fingerprint(read(out, name))]));

const files = createRequire(import.meta.url)("node:fs") as typeof import("node:fs");
/** What the last command wrote to stdout as a stream, which a pipe may not have taken when the command ends. */
let streamed: string[] = [];
type Write = (fd: number, bytes: Uint8Array, at?: number) => number;

/** Puts another write in place of the system's for stdout and stderr, and gives back its undoing. */
function writesTo(write: Write): () => void {
  const real = files.writeSync;
  files.writeSync = ((fd: number, bytes: Uint8Array, ...rest: number[]) =>
    fd === 1 || fd === 2 ? write(fd, bytes, rest[0]) : (real as (...a: unknown[]) => number)(fd, bytes, ...rest)) as typeof files.writeSync;
  syncBuiltinESMExports();
  return () => { files.writeSync = real; syncBuiltinESMExports(); };
}

// A command as it runs: it reads process.argv, and the first exit stops it. An exit that is the
// command's last act has nothing after it to stop, and one thrown there would reach no handler.
// Each write to stdout or stderr by its number goes through pipe, which says how much it takes.
async function run(load: () => Promise<unknown>, args: string[], last = false, pipe: Write = (_fd, bytes, at = 0) => bytes.length - at) {
  const saved = process.argv, out: string[] = [], err: string[] = [], exits: number[] = [];
  process.argv = [saved[0]!, "command.js", ...args];
  streamed = [];
  const exit = vi.spyOn(process, "exit").mockImplementation(((c?: number) => { exits.push(c ?? 0); if (!last && exits.length === 1) throw Error("exit " + c); }) as never);
  const so = vi.spyOn(process.stdout, "write").mockImplementation(((t: unknown, sent?: () => void) => { out.push(String(t)); streamed.push(String(t)); sent?.(); return true; }) as never);
  const se = vi.spyOn(process.stderr, "write").mockImplementation(((t: unknown) => { err.push(String(t)); return true; }) as never);
  const decoders = { 1: new TextDecoder(), 2: new TextDecoder() };
  const undo = writesTo((fd, bytes, at = 0) => {
    const taken = pipe(fd, bytes, at);
    (fd === 1 ? out : err).push(decoders[fd as 1 | 2].decode(bytes.subarray(at, at + taken), { stream: true }));
    return taken;
  });
  try { vi.resetModules(); await load(); await new Promise((r) => setImmediate(r)); }
  catch { /* a recorded exit */ }
  finally { process.argv = saved; undo(); exit.mockRestore(); so.mockRestore(); se.mockRestore(); }
  return { out: out.join(""), err: err.join(""), exits };
}
const cli = (...args: string[]) => run(() => import("../src/cli.js"), args);
const refusedCli = (...args: string[]) => run(() => import("../src/cli.js"), args, true);
const livePage = (...args: string[]) => run(() => import("../src/live-page-bin.js"), args);

const outcomes = ["channel-outcomes", ...dirs.flatMap((d) => ["--recordings", d])];
const board = ["miner-board", "--recordings", window, "--ours", ownList];
const strict = ["--strict-finality", "yes"];

/** No outcome word outside the recorded event, and nothing about one miner account. */
function claimsNothing(out: string) {
  const rest = out.replace(/^recorded event: (ChannelOpened|Settled|TimedOutRefunded|UNKNOWN)$/gm, "")
    .replace(/"recordedEvent": ?"(ChannelOpened|Settled|TimedOutRefunded|UNKNOWN)"/g, "");
  expect(rest).not.toMatch(/\b(settled|opened|timed out)\b|"(payee|paid|miner|sources|settledMinerUnknown)":/i);
}

describe("the strict views take no status from one endpoint", () => {
  it("shows the status UNKNOWN beside the recorded event, the header match and the head as reported", () => {
    const rows = dirs.map((d) => readStrictOutcome(d));
    expect(rows.map((r) => [r.status, r.recordedEvent, r.atOrUnderFinalizedHead])).toEqual([
      ["UNKNOWN", "Settled", null], ["UNKNOWN", "ChannelOpened", null], ["UNKNOWN", "TimedOutRefunded", null],
    ]);
    expect(rows[0]!.finality).toMatchObject({ finalizedHead: { height: 1064179 }, basis: "single_endpoint_rpc_reported", consensusFinality: "not checked" });
    expect(rows[0]).not.toHaveProperty("extrinsic");
    const report = strictOutcomeReport(dirs, "miner");
    expect(report.outcomes.map((r) => r.instrument)).toEqual(["UNKNOWN", "UNKNOWN", "UNKNOWN"]);
    expect(Object.keys(report)).toEqual(["schema", "disclosure", "outcomes"]);
    const text = renderStrictOutcomes(report);
    expect(text.split("\n")[0]).toContain("finality: at or under the reported finalized head | instrument (miner) |");
    expect(text).toContain(strictDisclosure());
    expect(text).toContain("| UNKNOWN | null | UNKNOWN |");
    expect(renderStrictSources(strictSources(dirs[0]!, undefined, "settledMinerUnknown"))).toMatch(/\theight 1064136\tnull$/m);
    claimsNothing(text);
    claimsNothing(JSON.stringify(report, null, 2));
  });

  it("takes one recorded block for a row", () => {
    expect(() => readStrictOutcome(window)).toThrow(/^recording 1: expected one recorded block, found 600$/);
  });

  it("refuses one view over rows of different roles", () => {
    const rows = [readStrictOutcome(dirs[0]!, "miner"), readStrictOutcome(dirs[1]!, "buyer")];
    expect(() => renderStrictOutcomes({ disclosure: strictDisclosure(), outcomes: rows })).toThrow("same role");
  });

  it("reports the exact board keys and counts all 600 linked headers", () => {
    const b = strictBoard(window);
    expect(Object.keys(b)).toEqual(["schema", "finality", "disclosure", "status", "span", "headerMatch"]);
    claimsNothing(renderStrictBoard(b));
    expect(renderStrictBoard(b).split("\n").slice(-3)).toEqual(["header match linked: 600", "header match not linked: 0", "header match no chain: 0"]);
  });

  function checkSources(miner: string | undefined, fact: string | undefined) {
    const found = strictSources(window, miner, fact);
    expect(Object.keys(found)[0]).toBe("finality");
    expect(found.blocks).toHaveLength(600);
    const text = renderStrictSources(found);
    expect(text.split("\n")[0]).toMatch(/^finality: reported finalized head: /);
    expect(text).not.toContain(MINER);
    claimsNothing(text);
    claimsNothing(JSON.stringify(found, null, 2));
  }

  it("lists all 600 header reads by miner without exposing the account", () => {
    checkSources(MINER, undefined);
  });

  it("lists all 600 header reads for settledMinerUnknown without making a claim", () => {
    checkSources(undefined, "settledMinerUnknown");
  });

  it("refuses an invalid miner and an unknown window fact", () => {
    expect(() => strictSources(window, "not an account", undefined)).toThrow("--sources takes a miner account");
    expect(() => strictSources(window, undefined, "opened")).toThrow("no window fact of that name");
  });
});

describe("the strict flag on the command line", () => {
  it.each([
    ["keeps default outcome text for no and prints the strict text for yes", "text"],
    ["keeps default outcome JSON for no and prints the strict JSON for yes", "json"],
  ] as const)("%s", async (_name, format) => {
    const command = outcomes;
    const plain = await cli(...command, "--format", format);
    const off = await cli(...command, "--format", format, "--strict-finality", "no");
    const on = await cli(...command, "--format", format, ...strict);
    expect([off.exits, off.out, off.err]).toEqual([plain.exits, plain.out, plain.err]);
    expect([on.exits, on.err]).toEqual([[], ""]);
    expect(on.out).not.toBe(plain.out);
    expect(on.out).toContain("single_endpoint_rpc_reported");
    claimsNothing(on.out);
  });

  const plainBoard = {
    text: [[],[25125,"f4c7d54407c92b9851607caf7bf43826207e6be6bc903d74b62f941e6222fbdd"],""],
    json: [[],[63240,"fa97c5617a2cb547dd423d546b362b6b024064a1743e9b08ffc33d6f5776a3f8"],""],
  };

  it.each([
    ["checks the plain board text and exit record with the flag omitted", "text"],
    ["checks the plain board JSON and exit record with the flag omitted", "json"],
  ] as const)("%s", async (_name, format) => {
    const plain = await cli(...board, "--format", format);
    expect([plain.exits, fingerprint(plain.out), plain.err]).toEqual(plainBoard[format]);
  });

  it.each([
    ["matches the plain board text and exit record with explicit no", "text"],
    ["matches the plain board JSON and exit record with explicit no", "json"],
  ] as const)("%s", async (_name, format) => {
    const off = await cli(...board, "--format", format, "--strict-finality", "no");
    expect([off.exits, fingerprint(off.out), off.err]).toEqual(plainBoard[format]);
  });

  it.each([
    ["prints distinct board text with the endpoint disclosure for yes", "text"],
    ["prints distinct board JSON with the endpoint disclosure for yes", "json"],
  ] as const)("%s", async (_name, format) => {
    const on = await cli(...board, "--format", format, ...strict);
    expect([on.exits, on.err]).toEqual([[], ""]);
    expect(fingerprint(on.out)).not.toEqual(plainBoard[format][1]);
    expect(on.out).toContain("single_endpoint_rpc_reported");
    claimsNothing(on.out);
  });

  it("puts finality first in the strict JSON for settledMinerUnknown", async () => {
    const sources = await cli(...board, ...strict, "--fact-sources", "settledMinerUnknown", "--format", "json");
    expect(Object.keys(JSON.parse(sources.out))[0]).toBe("finality");
  });

  it("refuses any value but yes and no, a missing one and a second one, with nothing on stdout", async () => {
    const bad = [["maybe"], ["TRUE"], ["YES"], ["NO"], [""], [], ["yes", "--strict-finality", "yes"], ["yes", "--strict-finality", "no"]];
    for (const command of [outcomes, board]) {
      for (const value of bad) {
        const got = await cli(...command, "--strict-finality", ...value);
        expect([got.exits[0], got.out], value.join(" ")).toEqual([2, ""]);
      }
    }
    const live = ["--recording", "r", "--out", "o", "--ours", "u", "--now", "2026-12-04T03:00:00.000Z"];
    for (const value of bad) expect(typeof parseLivePageArgs([...live, "--strict-finality", ...value]), value.join(" ")).toBe("string");
    expect(parseLivePageArgs([...live, ...strict])).toMatchObject({ strictFinality: true });
    expect(parseLivePageArgs([...live, "--strict-finality", "no"])).toEqual(parseLivePageArgs(live));
    expect(parseLivePageArgs(live)).toMatchObject({ strictFinality: false });
  });

  it("adds one line to each of the two help pages that list it, and to no other", async () => {
    const line = "  --strict-finality <value> (optional, choices: yes | no, default: no)";
    for (const [command, bytes, digest] of [
      ["channel-outcomes", 786, "1897bc4be33c"], ["miner-board", 926, "8086011b6e2c"],
    ] as const) {
      const page = (await cli(command, "--help")).out;
      expect(page.split("\n")).toContain(line);
      const { createHash } = await import("node:crypto");
      expect([Buffer.byteLength(page), createHash("sha256").update(page).digest("hex").slice(0, 12)]).toEqual([bytes, digest]);
    }
    for (const command of ["--help", "check-payment", "snapshot", "channel-cost"]) {
      const args = command === "--help" ? [command] : [command, "--help"];
      expect((await cli(...args)).out).not.toContain("strict-finality");
    }
  });
});

const NOW = "2026-12-04T03:00:00.000Z";
const SHA = "abcdef0123456789abcdef0123456789abcdef01";

/** Text the fixture takes in fields that are free: in run.json, in the snapshot off the page, and in upgrade.json. */
interface Texts { said?: string; more?: Record<string, unknown>; node?: string; authorized?: string; executing?: string }

/** The smallest testnet recording folder the live page accepts at NOW. */
function liveRecording(name = "recording", conflicts: string[] = [], source = `live:rpc ${TESTNET_RPC_URL}`, texts: Texts = {}): string {
  const at = "2026-12-04T02:55:00.000Z", finalized = "0x" + "12".repeat(32);
  const off = { health: "unknown", http: null, detail: "not configured for testnet", observed_at: null } as const;
  const base: Omit<Snapshot, "hash"> = {
    schema: "flop-observatory/snapshot@1", seq: 0, prev_hash: null, observed_at: at, trust: "trusted RPC",
    pin: { source_sha: SHA, source, genesis: TESTNET_GENESIS, finalized_height: 461430,
      finalized_hash: finalized, node: texts.node ?? process.version },
    status: { schema: "flop-observatory/network-status@0", observed_at: at, trust: "trusted RPC",
      genesis: { pinned: TESTNET_GENESIS, faucet: null, rpc: TESTNET_GENESIS }, reset_detected: null, conflicts,
      finalized_height: 461430, finalized_hash: finalized, best_height: 461432, finality_lag: 2, runtime_version: 1014042,
      rpc: { health: "ok", http: null, detail: null, observed_at: at, stale: false }, gateway: off,
      faucet: { ...off, ready: null, limits: null } },
    escrows: [], census: null, drift: null,
    upgrade: { schema: "flop-observatory/upgrade-watch@0", observed_at: at, trust: "trusted RPC", at: { hash: finalized, number: 461430 },
      executing: { state: texts.executing === undefined ? "reviewed" : "not reviewed", spec_name: "flop-testnet", spec_version: 1014042, detail: texts.executing ?? null },
      authorized: { state: texts.authorized === undefined ? "absent" : "unknown", bytes: null, length: null, sha256: null, detail: texts.authorized ?? null },
      compared_with: null, executing_changed: null, authorization_appeared: null },
  };
  const snap: Snapshot = { ...base, hash: hashSnapshot(base) };
  const dir = join(box, name);
  mkdirSync(dir);
  writeFeeds(dir, snap);
  writeFileSync(join(dir, "snapshots.jsonl"), logLine(snap));
  writeFileSync(join(dir, "tape.jsonl"), `{"seq":0}\n`);
  writeFileSync(join(dir, "run.json"), feedText({
    schema: RUN_SCHEMA, started_at: at, ended_at: at, source_sha: SHA, exit_code: conflicts.length ? EXIT.reset : EXIT.ok, exit_reason: texts.said ?? "a truthful snapshot was written", ...texts.more,
    history: { state: "absent", detail: "first run", files: 0, snapshots: 0, last_hash: null }, snapshot_hash: snap.hash,
  }));
  writeFileSync(join(dir, "SHA256SUMS"), sumsText(dir));
  return dir;
}

describe("the strict live site", () => {
  const account = "0xc0ee049dc27147d64298b59332e797718920820f58edc64877a4671c53ea025c";
  const defaultSite = {
    files: {
      "SHA256SUMS": [466,"7266e52d1020492e3e881364f87c7c4e9bf6a439c248059458c7ef7fc7a2fac8"],
      "board.json": [302737,"e5c2265ad8c7d5ecd39d6f87974f3762f3d231a848e715a169ca8dd4d12ac3da"],
      "index.html": [104665,"30f7cccacf95141e9a23b1ac4692f3ec180f0d8f79c6c52b8162d02291db3556"],
      "run.json": [477,"c6a693c6b47ab582f6896e667f9c22707161e2b4b5610917c24e2fec7f40f7f2"],
      "snapshot.json": [2380,"9d75bdd1fb72f849e88a8aacec8a31670789afb3aca2f9cb2191eb562a247ba8"],
      "status.json": [1302,"1d68597ca06f8c793626eb50a270bf475039af5ac1aa475d5439f63cd6d0eae4"],
      "upgrade.json": [850,"c35e9edde6ec82d875f3e99e52ddc949a60a5933029bc47e7b8222121c85e712"],
    },
    prefix: [10753,"21f89c216b052b61b6416afc98dd51bac726d50469c9f6ad3fabba4402d64333"],
  };
  const expectedBoard = [627,"314de66bfd17a7206f312a73658226f7c97ad39a557e0e76af371e58625a1c08"];

  function build(recording: string, name: string, over: { boardRecording?: string; strictFinality?: boolean } = {}) {
    const out = join(box, name);
    return { out, res: buildPublicSite({ recording, out, ours: new Set(), now: NOW, ...over }) };
  }

  it("keeps the same files without a board and checks the miner used for exclusion", () => {
    const miner = minerBoard(window, new Set()).rows[0]!.miner;
    expect(miner).toBe(account);
    const recording = liveRecording("live-no-board", [], undefined, recordedNode);
    const bare = build(recording, "site-strict-no-board", { strictFinality: true });
    const none = build(recording, "site-no-board");
    expect(bare.res.files).toEqual(none.res.files);
    for (const name of none.res.files) expect(read(bare.out, name), name).toBe(read(none.out, name));
  });

  it("checks the default site files and page prefix with the flag omitted", () => {
    const recording = liveRecording("live-default", [], undefined, recordedNode);
    const plain = build(recording, "site-default", { boardRecording: window });
    expect([plain.res.code, plain.res.reason]).toEqual([EXIT.ok, plain.res.reason]);
    const files = fileFingerprints(plain.out, plain.res.files);
    const prefix = fingerprint(read(plain.out, "index.html").split("<h2>Miner board</h2>")[0]!);
    expect({ files, prefix }).toEqual(defaultSite);
  });

  it("matches every default site file with strict finality off", () => {
    const recording = liveRecording("live-off", [], undefined, recordedNode);
    const off = build(recording, "site-off", { boardRecording: window, strictFinality: false });
    expect(off.res.files).toEqual(Object.keys(defaultSite.files));
    for (const [name, expected] of Object.entries(defaultSite.files)) {
      expect(fingerprint(read(off.out, name)), name).toEqual(expected);
    }
  });

  it("shows the strict board and its disclosure without the miner account", () => {
    const recording = liveRecording("live-strict", [], undefined, recordedNode);
    const on = build(recording, "site-strict", { boardRecording: window, strictFinality: true });
    expect([on.res.code, on.res.files]).toEqual([EXIT.ok, Object.keys(defaultSite.files)]);
    const html = read(on.out, "index.html");
    const board = JSON.parse(read(on.out, "board.json"));
    expect(board.schema).toBe("flop-observatory/feed-miner-board-strict@0");
    expect(board.snapshot_hash).toBe(on.res.snapshotHash);
    expect(fingerprint(canonicalJson(board.board))).toEqual(expectedBoard);
    expect(html).toContain(`data-k="board.status" data-v="UNKNOWN"`);
    expect(html).toContain(`data-k="board.linked" data-v="600"`);
    expect(html).toContain("single_endpoint_rpc_reported");
    expect(html).not.toMatch(/board\.withheld_ours|Who is behind an account|data-k="board\.miner/);
    for (const text of [html, JSON.stringify(board)]) expect(text).not.toContain(account);
    expect(fingerprint(html.split("<h2>Miner board</h2>")[0]!)).toEqual(defaultSite.prefix);
    expect(read(on.out, "SHA256SUMS")).toBe(sumsText(on.out));
  });

  it("checks the full strict board used to verify the site feed", () => {
    const board = JSON.parse(JSON.stringify(strictBoard(window)));
    expect(fingerprint(canonicalJson(board))).toEqual(expectedBoard);
  });

  it("refuses a missing board recording without creating the site", () => {
    const recording = liveRecording("live-bad-board", [], undefined, recordedNode);
    const missing = build(recording, "site-bad-board", { boardRecording: join(box, "missing"), strictFinality: true });
    expect([missing.res.code, existsSync(missing.out)]).toEqual([EXIT.refused, false]);
  });

  it("passes the strict flag through the live page command to the board feed", async () => {
    const recording = liveRecording("live-command", [], undefined, recordedNode);
    // The command passes its flag on to the build.
    const out = join(box, "site-command"), saved = process.argv, code = process.exitCode;
    process.argv = [saved[0]!, "live-page-bin.js", "--recording", recording, "--out", out, "--ours", ownList, "--now", NOW,
      "--board-recording", window, ...strict];
    const quiet = [vi.spyOn(process, "exit").mockImplementation((() => undefined) as never),
      vi.spyOn(process.stdout, "write").mockImplementation((() => true) as never),
      vi.spyOn(process.stderr, "write").mockImplementation((() => true) as never)];
    try {
      vi.resetModules();
      await import("../src/live-page-bin.js");
    } finally {
      process.argv = saved;
      process.exitCode = code;
      for (const spy of quiet) spy.mockRestore();
    }
    expect(JSON.parse(read(out, "board.json")).schema).toBe("flop-observatory/feed-miner-board-strict@0");
  });
});

describe("a strict view repeats no folder name, which could word an outcome or a payee", () => {
  const claim = `settled and paid 5 to ${MINER}`;
  const named = (source: string, n: number) => {
    const dir = join(mkdtempSync(join(box, "named-")), `${claim} ${n}`);
    cpSync(source, dir, { recursive: true });
    return dir;
  };

  function checkSurfaces(surfaces: string[], checkClaims = true) {
    for (const surface of surfaces) {
      expect(surface).not.toContain("paid 5 to");
      expect(surface).not.toContain(MINER);
    }
    if (checkClaims) for (const surface of surfaces) claimsNothing(surface);
  }

  it("numbers the two outcome recordings in order and hides their folder names", () => {
    const report = strictOutcomeReport([named(dirs[0]!, 1), named(dirs[1]!, 2)]);
    const text = renderStrictOutcomes(report);
    expect(report.outcomes.map((r) => r.bundle)).toEqual(["1", "2"]);
    expect(text).toContain("| 2 | 1064137 |");
    expect(text).toContain("recording: 2\n");
    expect(text).toContain("recording 2: UNKNOWN because ");
    checkSurfaces([text, JSON.stringify(report)]);
  });

  it("keeps just the three span keys and hides the board folder name", () => {
    const folder = named(window, 3);
    const board = strictBoard(folder);
    expect(Object.keys(board.span)).toEqual(["first", "last", "blocks"]);
    checkSurfaces([renderStrictBoard(board), JSON.stringify(board)]);
  });

  it("keeps the named recording out of the site HTML and board feed", () => {
    const folder = named(window, 3);
    const out = join(box, "site-named-board");
    const built = buildPublicSite({ recording: liveRecording("live-for-names"), out, ours: new Set(), now: NOW, boardRecording: folder, strictFinality: true });
    expect(built.code).toBe(EXIT.ok);
    checkSurfaces(["index.html", "board.json"].map(name => read(out, name)), false);
  });

  it("keeps the recording name and miner out of the text and JSON sources", () => {
    const folder = named(window, 3);
    const sources = strictSources(folder, undefined, undefined);
    checkSurfaces([renderStrictSources(sources), JSON.stringify(sources)]);
  });

  it("names a source run by its place among the request lists, whatever its folder is called", slow, async () => {
    const account = minerBoard(window, new Set()).rows[0]!.miner;
    for (const [n, name] of [account, "123456789012", "settled", "x\nstatus: settled"].entries()) {
      const dir = join(box, `run-name-${n}`);
      cpSync(dirs[0]!, dir, { recursive: true });
      renameSync(join(dir, "lists", "block.json"), join(dir, "lists", `${name}.json`));
      renameSync(join(dir, "runs", "block"), join(dir, "runs", name));
      const place = readdirSync(join(dir, "lists")).sort().indexOf(`${name}.json`) + 1;
      const found = strictSources(dir, undefined, undefined);
      expect(found.blocks.map((b) => b.source)).toEqual([{ run: place, file: "tape.jsonl", seq: expect.any(Number) }]);
      const views = [renderStrictSources(found), JSON.stringify(found, null, 2)];
      for (const format of ["text", "json"]) {
        const got = await cli("miner-board", "--recordings", dir, "--ours", ownList, ...strict, "--sources", account, "--format", format);
        expect([got.exits, got.err]).toEqual([[], ""]);
        views.push(got.out);
      }
      for (const view of views) {
        expect(view, name).not.toContain(name);
        claimsNothing(view);
      }
    }
  });
});

/** The one line of a strict refusal whose message, once quoted, is this text. */
const line = (quoted: string) => `flop-observatory: strict diagnostic: "${quoted}"\n`;

describe("a window with no judged block", () => {
  it("counts the blocks without a chain, and says UNKNOWN for those that match or miss", async () => {
    const counts = { linked: "UNKNOWN", notLinked: "UNKNOWN", noChain: 1 }, dir = dirs[0]!;
    const command = ["miner-board", "--recordings", dir, "--ours", ownList, ...strict];
    expect((await cli(...command)).out.trimEnd().split("\n").slice(-3))
      .toEqual(["header match linked: UNKNOWN", "header match not linked: UNKNOWN", "header match no chain: 1"]);
    expect(JSON.parse((await cli(...command, "--format", "json")).out).headerMatch).toEqual(counts);
    const out = join(box, "site-unjudged");
    expect(buildPublicSite({ recording: liveRecording("live-unjudged"), out, ours: new Set(), now: NOW, boardRecording: dir, strictFinality: true }).code).toBe(EXIT.ok);
    expect(JSON.parse(readFileSync(join(out, "board.json"), "utf8")).board.headerMatch).toEqual(counts);
    const html = readFileSync(join(out, "index.html"), "utf8");
    for (const [name, value] of [["linked", "UNKNOWN"], ["not_linked", "UNKNOWN"], ["no_chain", "1"]]) expect(html).toContain(`data-k="board.${name}" data-v="${value}"`);
  });
});

describe("where the strict live page ends", () => {
  const scope = "<p><strong>Strict finality applies only to this miner board and board.json. Everything else may contain text and line breaks supplied by the recording or caller.</strong></p>";
  const marker = "R9\nstatus: settled";
  const read = (out: string, name: string) => readFileSync(join(out, name), "utf8");
  const build = (recording: string, name: string, over: { boardRecording?: string; strictFinality?: boolean }) => {
    const out = join(box, name);
    return { out, res: buildPublicSite({ recording, out, ours: new Set(), now: NOW, ...over }) };
  };

  const ordinary = {
    [EXIT.ok]: {
      files: {
        "SHA256SUMS": [389,"3e44128206412052195f07116494fae96dbb7c2497def4d9f5ae714780d34c2d"],
        "index.html": [10941,"2dc7730b4138a856710815096a3c290084a88fbef3eadaacea8d9fae96af49c2"],
        "run.json": [477,"86fb987d45206f77e3fbb5cd104bbd79f8d25c0c2c115b6dccb33b3f275e2ba4"],
        "snapshot.json": [2364,"9d5e23f6c7cc8931163a1e56b7c92ea74ad35c69a6482f4a9846d62e0b57cedf"],
        "status.json": [1302,"e79e2ad7abcdbc5c804e2a15649b46d6bda386e82c5752d14159041a687a0da4"],
        "upgrade.json": [850,"7df780a95b2d04edfee3af5044c580b22d94ad04414b466247a8b8934ca13102"],
      },
      prefix: [10663,"2bad975c864ca424874aaa3fd13cac2850267761b5e01098bb93d93c1c0ce739"],
      linked: [10702,"83a334c89262dbfb3ad60ed12d6ee7393da60d373b9c0b81d824d7fc60a29e3e"],
    },
    [EXIT.reset]: {
      files: {
        "SHA256SUMS": [389,"46988278dcb6474b8329a61a165ba56481c22a72e7e1a941df5ea349aee0e4b9"],
        "index.html": [11148,"ed403b887e8497e01ca103735cb21a7dcd6e0d72f7bc16ff6bfd1a0df87f5d0d"],
        "run.json": [477,"03b1750239e857a7a82bfb57e64e16ac6c0cf9bad83bc9346cec3a3b90b6e20f"],
        "snapshot.json": [2397,"4964967286c777bf02702c00fb87692594c4c3a063687818bf0f518140569a12"],
        "status.json": [1335,"668e053f2ac9adfbc04a382612bd807c504a0f96b8b87fbdb6ff1d4d0f92e766"],
        "upgrade.json": [850,"991574c85de04bdaf4a114a9a0600f53e65b76235e26a294dffc639d3726578f"],
      },
      prefix: [10870,"6e46d29aed26e9a39f6dbce9815c2a9d681e2e566116cc78cb22aec170f6a3fb"],
      linked: [10909,"c10cd283a9ff78ab83a84892204ba7ee28c9b7793a5f967c3daf3ea02efec9fc"],
    },
  };
  const span = { first: 304224, last: 304823, blocks: 600 };

  it.each([
    ["keeps the ordinary and bare site files identical for a good reading", [], EXIT.ok],
    ["keeps the ordinary and bare site files identical for a reset signal", [marker], EXIT.reset],
  ] as const)("%s", (label, conflicts, code) => {
    const recording = liveRecording(`live-plain-${code}`, [...conflicts], marker, recordedNode);
    const plain = build(recording, `scope-plain-${code}`, {});
    expect(plain.res.code, label).toBe(code);
    const was = read(plain.out, "index.html");
    for (const name of plain.res.files) expect(read(plain.out, name), name).not.toMatch(/strict finality/i);
    const at = was.indexOf("<h2>Miner board</h2>"), sums = '<a href="SHA256SUMS">SHA256SUMS</a>';
    expect(was.slice(0, at)).toContain(`data-k="provenance.pin_source" data-v="${marker}"`);
    const files = fileFingerprints(plain.out, plain.res.files);
    const prefix = fingerprint(was.slice(0, at));
    const linked = fingerprint(was.slice(0, at).replace(sums, `<a href="board.json">board.json</a> \u00b7 ${sums}`));
    expect({ files, prefix, linked }).toEqual(ordinary[code]);

    const bare = build(recording, `scope-bare-${code}`, { strictFinality: true });
    expect(bare.res.files).toEqual(plain.res.files);
    for (const name of plain.res.files) expect(read(bare.out, name), name).toBe(read(plain.out, name));
  });

  it.each([
    ["checks the full board span used in the page for a good reading", EXIT.ok],
    ["checks the full board span used in the page for a reset signal", EXIT.reset],
  ] as const)("%s", (_label, code) => {
    const board = strictBoard(window);
    expect(board.span, String(code)).toEqual(span);
  });

  it.each([
    ["limits strict wording to the board block and feed for a good reading", [], EXIT.ok],
    ["limits strict wording to the board block and feed for a reset signal", [marker], EXIT.reset],
  ] as const)("%s", (label, conflicts, code) => {
    const recording = liveRecording(`live-on-${code}`, [...conflicts], marker, recordedNode);
    const on = build(recording, `scope-on-${code}`, { boardRecording: window, strictFinality: true });
    expect(on.res.code, label).toBe(code);
    const is = read(on.out, "index.html");
    const plain = ordinary[code];
    expect(JSON.parse(read(on.out, "snapshot.json")).pin.source).toBe(marker);
    const at = is.indexOf("<h2>Miner board</h2>");
    expect(fingerprint(is.slice(0, at))).toEqual(plain.linked);

    const block = is.slice(at);
    expect(block.split("\n").slice(0, 4)).toEqual([
      "<h2>Miner board</h2>", scope,
      `<p class="note">Source: <a href="board.json">board.json</a> (heights ${span.first} to ${span.last}, ${span.blocks} blocks). ${strictDisclosure().replaceAll("'", "&#39;")}</p>`,
      `<div class="card"><table data-section="board">`,
    ]);
    for (const surface of [block, read(on.out, "board.json")]) expect(surface).not.toMatch(/R9|settled/);
    const files = Object.keys(plain.files);
    const same = files.filter(name => name !== "index.html" && name !== "SHA256SUMS");
    for (const name of same) expect(fingerprint(read(on.out, name)), name).toEqual(plain.files[name as keyof typeof plain.files]);
    expect(on.res.files).toEqual([...files, "board.json"].sort());
    expect(read(on.out, "SHA256SUMS")).toBe(sumsText(on.out));
  });
});

describe("what a strict refusal says", () => {
  const unit = (n: number) => "\\u" + (0x10000 + n).toString(16).slice(1);

  it("is one JSON string that holds every character of the message, in printable ASCII", () => {
    const wrong: number[] = [];
    let kept = 0;
    for (let n = 0; n <= 0xffff; n++) {
      const c = String.fromCharCode(n);
      const want = c === '"' ? '\\"' : c === "\\" ? "\\\\" : n >= 0x20 && n <= 0x7e ? c : unit(n);
      const got = strictRefusal(`a${c}${c}b`, "strict");
      if (got !== line(`a${want}${want}b`) || JSON.parse(got.slice(got.indexOf('"'))) !== `a${c}${c}b`) wrong.push(n);
      if (want === c) kept++;
    }
    expect(wrong).toEqual([]);
    expect(kept).toBe(93);
  });

  it.each([
    ["x\nstatus: settled", "x\\u000astatus: settled"],
    ["x\\nstatus: settled", "x\\\\nstatus: settled"],
    ["x\t\u001b[31m\u007f\u0085\u2028\u2029y", "x\\u0009\\u001b[31m\\u007f\\u0085\\u2028\\u2029y"],
    ["50% \u202e\u2066 \u{1f600} caf\u00e9", "50% \\u202e\\u2066 \\ud83d\\ude00 caf\\u00e9"],
    ['" strict diagnostic: "', '\\" strict diagnostic: \\"'],
  ])("quotes %j", (message, quoted) => {
    expect(strictRefusal(message, "strict")).toBe(line(quoted));
  });

  it.each([
    ["strict", 'flop-observatory: strict diagnostic: "a\\"b"\n'],
    ["verdict", 'flop-observatory: verdict diagnostic: "a\\"b"\n'],
  ] as const)("says the kind its caller names: %s", async (kind, said) => {
    expect(strictRefusal('a"b', kind)).toBe(said);
    expect(await run(async () => refuseStrict(4, 'a"b', kind), [], true)).toEqual({ out: "", err: said, exits: [4] });
  });

  it("has no kind of its own, and takes no other word as one", () => {
    // A parameter with a default is not counted. The type check, not the run, holds the four calls.
    expect([strictRefusal.length, refuseStrict.length]).toEqual([2, 3]);
    void [
      // @ts-expect-error The kind is required.
      () => strictRefusal("x"),
      // @ts-expect-error The kind is required.
      () => refuseStrict(4, "x"),
      // @ts-expect-error Only the two kinds are taken.
      () => strictRefusal("x", "other"),
      // @ts-expect-error Only the two kinds are taken.
      () => refuseStrict(4, "x", "other"),
    ];
  });
});

describe("a strict refusal on the command line", () => {
  const names: [string, string][] = [
    ["x\nstatus: settled", "x\\u000astatus: settled"],
    ["x\t\u001b[31m\u007f\u0085\u2028\u2029y", "x\\u0009\\u001b[31m\\u007f\\u0085\\u2028\\u2029y"],
    ['50% "\\n\u202e', '50% \\"\\\\n\\u202e'],
  ];
  const [name, quoted] = names[0]!;
  let made = 0;

  /** A recording whose one renamed run has a first tape line, after the header, that is not JSON. */
  function broken(called: string): string {
    const dir = join(box, `broken-${made++}`), at = join(dir, "runs", called);
    cpSync(dirs[0]!, dir, { recursive: true });
    renameSync(join(dir, "lists", "block.json"), join(dir, "lists", `${called}.json`));
    renameSync(join(dir, "runs", "block"), at);
    const tape = readFileSync(join(at, "tape.jsonl"), "utf8").split("\n");
    tape[1] = "{";
    writeFileSync(join(at, "tape.jsonl"), tape.join("\n"));
    writeFileSync(join(at, "SHA256SUMS"), sumsText(at));
    return dir;
  }
  const site = (recording: string, out: string, ...more: string[]) =>
    livePage("--recording", recording, "--out", out, "--ours", ownList, "--now", NOW, ...more);
  const refusal = (said: string, code: number) => ({ out: "", err: line(said), exits: [code] });

  it("is one quoted line with nothing on stdout, whatever the failing run is called", slow, async () => {
    const recording = liveRecording("live-for-refusals"), why = ": tape.jsonl: tape line 1 is not valid JSON";
    for (const [called, shown] of names) {
      const dir = broken(called);
      for (const command of [["channel-outcomes", "--recordings", dir], ["miner-board", "--recordings", dir, "--ours", ownList]]) {
        expect(await refusedCli(...command, ...strict)).toEqual(refusal(shown + why, EXIT.usage));
        // Without the flag the message is the one it always was.
        expect(await refusedCli(...command)).toEqual({ out: "", err: `flop-observatory: ${called}${why}\n`, exits: [EXIT.usage] });
      }
      const out = join(box, `refused-site-${made}`);
      expect(await site(recording, out, "--board-recording", dir, ...strict)).toEqual(refusal(`refused board recording: ${shown}${why}`, EXIT.refused));
      expect((await site(recording, out, "--board-recording", dir)).err).toMatch(/^::error title=observatory live-page::refused board recording: /);
      expect(existsSync(out)).toBe(false);
    }
  });

  it("covers every argument the command itself refuses, before it reads a file", async () => {
    const outcome = ["channel-outcomes", "--recordings", name], miner = ["miner-board", "--recordings", name, "--ours", name];
    for (const [args, said] of [
      [["channel-outcomes", "--role", name], "missing --recordings"],
      [[...outcome, "--role", name], "--role takes buyer or miner"],
      [[...outcome, "--format", name], "expected text or json output"],
      [[...outcome, "--network", name], "channel-outcomes reads testnet recordings only"],
      [["miner-board", "--ours", name], "missing --recordings"],
      [["miner-board", "--recordings", name], "missing --ours"],
      [[...miner, "--format", name], "expected text or json output"],
      [[...miner, "--network", name], "miner-board reads testnet recordings only"],
      [[...miner, "--sources", name, "--fact-sources", name], "give --sources or --fact-sources, not both"],
    ] as const) expect(await refusedCli(...args, ...strict), args.join(" ")).toEqual(refusal(said, EXIT.usage));
    expect(await livePage("--out", name, "--ours", name, "--now", NOW, "--board-recording", name, ...strict)).toEqual(refusal("missing --recording", EXIT.usage));
    expect(await livePage("--recording", name, "--out", name, "--ours", join(box, name), "--now", NOW, ...strict)).toEqual(refusal("invalid --ours account list", EXIT.usage));
  });

  it("is not what a flag value other than yes gets, which never selects the strict path", async () => {
    const said = "--strict-finality takes yes or no\n";
    for (const command of [outcomes, board]) {
      for (const value of ["maybe", "YES", name]) {
        const got = await cli(...command, "--strict-finality", value);
        expect([got.out, got.err.split("\n")[0] + "\n", got.exits[0]], value).toEqual(["", `flop-observatory: ${said}`, EXIT.usage]);
      }
    }
    for (const value of ["maybe", "YES", name])
      expect(await site(name, name, "--strict-finality", value), value).toEqual({ out: "", err: `flop-observatory-live-page: ${said}`, exits: [EXIT.usage] });
  });

  it("covers a missing folder, the list of ours, the output folder and the live recording", async () => {
    const gone = join(box, name), shown = join(box, quoted);
    for (const command of [["channel-outcomes", "--recordings", gone], ["miner-board", "--recordings", gone, "--ours", ownList]])
      expect(await refusedCli(...command, ...strict)).toEqual(refusal(`ENOENT: no such file or directory, scandir '${join(shown, "lists")}'`, EXIT.usage));
    // The list of ours is read before the recording, which is missing too.
    expect(await refusedCli("miner-board", "--recordings", join(box, "gone"), "--ours", gone, ...strict))
      .toEqual(refusal(`ENOENT: no such file or directory, open '${shown}'`, EXIT.usage));
    for (const more of [[], ["--board-recording", dirs[0]!]])
      expect(await site(gone, join(box, "no-site"), ...more, ...strict)).toEqual(refusal(`refused: recording folder ${shown} does not exist`, EXIT.refused));
    expect(await site(liveRecording("live-for-out"), box, ...strict)).toEqual(refusal(`the output folder ${box} is not empty`, EXIT.usage));
  });

  describe("for words that only the miner board may use", () => {
    const words = "refused: strict finality outside the miner board";
    let n = 0;
    const build = (recording: string, over: Partial<Parameters<typeof buildPublicSite>[0]> = {}) => {
      const out = join(box, `words-site-${n++}`);
      return { out, res: buildPublicSite({ recording, out, ours: new Set(), now: NOW, strictFinality: true, ...over }) };
    };
    const from = (source: string, conflicts: string[] = [], texts: Texts = {}) => liveRecording(`words-${n++}`, conflicts, source, texts);
    const plain = `live:rpc ${TESTNET_RPC_URL}`, boards = [null, dirs[0]!];
    /** Puts another function in place of one of node:fs while a site is built. */
    const during = async <T>(name: "openSync" | "writeFileSync", other: (real: (...a: any[]) => any) => (...a: any[]) => any, act: () => T | Promise<T>): Promise<T> => {
      const real = files[name];
      files[name] = other(real) as never;
      syncBuiltinESMExports();
      try { return await act(); } finally { files[name] = real as never; syncBuiltinESMExports(); }
    };

    it("says one fixed line and writes nothing, with a miner board and without one", async () => {
      const recording = from("ordinary text strict finality R9");
      for (const more of [[], ["--board-recording", dirs[0]!]]) {
        const out = join(box, `words-command-${more.length}`);
        expect(await site(recording, out, ...more, ...strict)).toEqual(refusal(words, EXIT.refused));
        expect(existsSync(out)).toBe(false);
        // Without the flag the same recording gives its site.
        for (const off of [[], ["--strict-finality", "no"]]) {
          const plain = `${out}-${off.length}`;
          expect((await site(recording, plain, ...more, ...off)).exits).toEqual([EXIT.ok]);
          expect(readFileSync(join(plain, "index.html"), "utf8")).toContain("ordinary text strict finality R9");
        }
      }
    });

    it.each([
      ["any letter case", ["STRICT FINALITY", "Strict Finality", "\u017ftrict finality", "str\u0130ct f\u0131nal\u0130ty"]],
      ["any space, and more than one", ["strict \t finality", ...[9, 10, 11, 12, 13, 28, 29, 30, 31, 32, 0x85, 0xa0, 0x1680, 0x2000, 0x2001, 0x2002, 0x2003,
        0x2004, 0x2005, 0x2006, 0x2007, 0x2008, 0x2009, 0x200a, 0x2028, 0x2029, 0x202f, 0x205f, 0x3000, 0xfeff].map((c) => `strict${String.fromCodePoint(c)}finality`)]],
      ["tags inside or around", ["strict<b> </b>finality", "str<i>ict finality", "<!-- strict finality -->"]],
      ["a longer word", ["nonstrict finalitys"]],
      ["character references", ["strict&#32;finality", "strict&#x20 finality", "strict&#X20;finality", "s&#116;rict finality", "strict&#13;finality", "strict&nbsp;finality", "strict&nbspfinality",
        "strict&Tab;finality", "strict f&imath;nality", "strict&#00032;finality", "&#383;trict finality", "str&#304;ct finality", "str&#305;ct finality", "str&#1;ict finality", "str&#11;ict finality", "str&#31;ict finality", "str&#127;ict finality", "str&#xfdd0;ict finality", "str&#x1ffff;ict finality"]],
    ])("finds them in %s", (label, texts) => {
      for (const text of texts) {
        const got = build(from(text));
        expect([got.res.code, got.res.reason, got.res.files, existsSync(got.out)], JSON.stringify(text)).toEqual([EXIT.refused, words, [], false]);
      }
    });

    it("finds them in one file alone, and across two fields of it, before a reset signal", () => {
      // An opening mark in the source hides, in the snapshot as shown, all up to the first closing one. The feeds do not hold the source.
      const parts = ["strict <", "> finality"] as const;
      for (const recording of [from(plain, [], { said: "strict finality" }), from(plain, [], { said: "<strict finality>" }), from(parts[0], [parts[1]]),
        from(plain, ["strict finality"]), from("<", [...parts]), from("<", [], { authorized: parts[0], executing: parts[1] })])
        for (const boardRecording of boards) {
          const got = build(recording, { boardRecording });
          expect([got.res.code, got.res.reason, existsSync(got.out)]).toEqual([EXIT.refused, words, false]);
        }
    });

    it("lets through text that is not those words, and keeps it as it was", () => {
      for (const text of ["strictfinality", "strict-finality", "strict\u200bfinality", "str\u0456ct finality", "finality strict", "strict&amp;nbsp;finality",
        "strict&#0; finality", "strict&#x85;finality", "strict&#xd800;finality", "strict&#x110000;finality", "strict&#x20finality", "strict&Tabfinality", "strict&NBSP;finality", "strict&#133;finality", "strict&lt;b&gt; &lt;/b&gt;finality"]) {
        const got = accepted(() => build(from(text)));
        expect([got.res.code, got.res.reason], JSON.stringify(text)).toEqual([EXIT.ok, "static site written"]);
        expect(JSON.parse(readFileSync(join(got.out, "snapshot.json"), "utf8")).pin.source).toBe(text);
      }
    });

    it("finds them in the page's own words, before the board and without one", async () => {
      vi.resetModules();
      vi.doMock("../src/page-sections.js", async (actual) => ({ ...await actual<typeof import("../src/page-sections.js")>(), renderStatusSection: () => ["<p>In strict <b>finality</b>.</p>"] }));
      try {
        const page = await import("../src/live-page.js"), recording = from(plain);
        for (const boardRecording of boards) {
          const out = join(box, `words-page-${n++}`);
          expect(page.buildPublicSite({ recording, out, ours: new Set(), now: NOW, boardRecording, strictFinality: true })).toMatchObject({ code: EXIT.refused, reason: words });
          expect(existsSync(out)).toBe(false);
        }
      } finally { vi.doUnmock("../src/page-sections.js"); vi.resetModules(); }
    });

    it("finds them in the strings of a JSON file, whose text escapes the space between them", () => {
      for (const space of [9, 10, 11, 12, 13, 28, 29, 30, 31].map((c) => String.fromCharCode(c)))
        for (const texts of [{ said: `strict${space}finality` }, { node: `strict${space}finality` }, { more: { [`strict${space}finality`]: 1 } }, { more: { a: [{ b: `strict${space}<i>finality` }] } }]) {
          const recording = from(plain, [], texts);
          for (const name of ["run.json", "snapshot.json"]) expect(readFileSync(join(recording, name), "utf8")).not.toContain(`strict${space}`);
          for (const boardRecording of boards) {
            const got = build(recording, { boardRecording });
            expect([got.res.code, got.res.reason, existsSync(got.out)], JSON.stringify(texts)).toEqual([EXIT.refused, words, false]);
          }
        }
      // Two strings side by side are not one text.
      expect(build(from(plain, [], { more: { a: ["strict", "finality"], "ends strict": "finality" } })).res.code).toBe(EXIT.ok);
    });

    it("comes after everything the default build refuses, which keeps its code and its line", () => {
      const recording = from(`strict finality ${MINER}`), full = join(box, "words-full"), file = join(box, "words-file"), broken = from("strict finality");
      mkdirSync(full);
      writeFileSync(join(full, "x"), "");
      writeFileSync(file, "");
      writeFileSync(join(broken, "tape.jsonl"), "bad\n");
      const gone = { boardRecording: join(box, "no-board") };
      for (const [dir, over, code] of [
        [recording, { out: full }, EXIT.usage], [recording, { out: file }, EXIT.usage], [recording, { ours: new Set(["x"]) }, EXIT.usage],
        [recording, { now: "today" }, EXIT.usage], [recording, { maxAgeSeconds: 1.5 }, EXIT.usage], [recording, { maxAgeSeconds: 0 }, EXIT.refused],
        [broken, {}, EXIT.refused], [join(box, "no-recording"), {}, EXIT.refused], [recording, { network: "devnet" }, EXIT.refused],
        [recording, gone, EXIT.refused], [recording, { ...gone, out: full }, EXIT.usage], [recording, { ...gone, network: "devnet" }, EXIT.refused],
        [recording, { ...gone, ours: new Set([MINER]) }, EXIT.refused], [recording, { ours: new Set([MINER]) }, EXIT.refused],
      ] as const)
        for (const boardRecording of "boardRecording" in over ? [over.boardRecording] : boards) {
          const usual = build(dir, { ...over, boardRecording: "boardRecording" in over ? boardRecording : null, strictFinality: false }).res;
          expect(usual.code).toBe(code);
          expect(build(dir, { ...over, boardRecording }).res).toEqual(usual);
        }
    });

    it("refuses a withheld account in the strict board before one in the ordinary files, and before the words", () => {
      const head = String(strictBoard(dirs[0]!).finality.finalizedHead.hash);
      const got = build(from(`strict finality ${head}`), { boardRecording: dirs[0]!, ours: new Set([head]) });
      expect([got.res.code, got.res.reason, existsSync(got.out)]).toEqual([EXIT.refused, "refused: withheld account present in board.json", false]);
    });

    it("reads the recording once, and writes what it read and checked", async () => {
      const other = from("strict finality");
      for (const boardRecording of boards) {
        const recording = from("as first read"), opened: string[] = [];
        const got = await during("openSync", (real) => (path, ...rest) => {
          const fd = real(path, ...rest);
          if (String(path).startsWith(recording)) opened.push(path);
          // The last file is open: from here on the folder holds the words.
          if (path === join(recording, "upgrade.json")) { rmSync(recording, { recursive: true }); cpSync(other, recording, { recursive: true }); }
          return fd;
        }, () => build(recording, { boardRecording }));
        expect(opened).toEqual(readdirSync(other).sort().map((name) => join(recording, name)));
        expect(got.res.code).toBe(EXIT.ok);
        expect(JSON.parse(readFileSync(join(got.out, "snapshot.json"), "utf8")).pin.source).toBe("as first read");
      }
    });

    it("ends as a crash when a file it wrote is not the one it reads back", async () => {
      const recording = from(plain);
      for (const name of ["snapshot.json", "index.html"]) {
        const out = join(box, `words-changed-${name}`);
        const got = await during("writeFileSync", (real) => (path, text, ...rest) => real(path, path === join(out, name) ? `${text} ` : text, ...rest),
          () => site(recording, out, "--board-recording", dirs[0]!, ...strict));
        expect(got).toEqual(refusal(`${name} changed after it was written`, EXIT.crashed));
        expect([existsSync(join(out, "board.json")), readFileSync(join(out, "index.html"), "utf8").includes("Strict finality")]).toEqual([name === "index.html", false]);
      }
    });

    it("builds a site whose text has half a character, which a file cannot hold", () => {
      const got = accepted(() => build(from("a \ud800 b"), { boardRecording: dirs[0]! }));
      expect([got.res.code, readFileSync(join(got.out, "index.html"), "utf8").includes("a \ufffd b")]).toEqual([EXIT.ok, true]);
    });
  });

  it("covers a reset signal, whose site is written, and a site that cannot be written", slow, async () => {
    const out = join(box, "reset-site");
    const got = await site(liveRecording("live-reset", ["50% of rpc\nstatus: settled"]), out, "--board-recording", dirs[0]!, ...strict);
    expect(got).toEqual(refusal("reset signal: the status holds 1 conflict: 50% of rpc\\u000astatus: settled", EXIT.reset));
    expect(existsSync(join(out, "board.json"))).toBe(true);

    const file = join(box, "a file\nstatus: settled"), good = liveRecording("live-unwritten");
    writeFileSync(file, "");
    expect(await site(good, join(file, "site"), "--board-recording", dirs[0]!, ...strict))
      .toEqual(refusal(`ENOTDIR: not a directory, mkdir '${box}/a file\\u000astatus: settled/site'`, EXIT.crashed));
    expect(await site(good, join(box, "good-site"), "--board-recording", dirs[0]!, ...strict)).toEqual({ out: "", err: "", exits: [EXIT.ok] });
  });

  /** A full pipe: it takes at most 65536 bytes at a time, and refuses every other write for now. */
  function narrow(): Write {
    let calls = 0;
    return (_fd, bytes, at = 0) => {
      if (calls++ % 2 === 0) throw Object.assign(new Error("EAGAIN: resource temporarily unavailable, write"), { code: "EAGAIN" });
      return Math.min(65_536, bytes.length - at);
    };
  }

  it("is whole when it is longer than a pipe takes at once", slow, async () => {
    const long = "\u2028".repeat(40_000), dir = join(box, "long-key");
    cpSync(dirs[0]!, dir, { recursive: true });
    writeFileSync(join(dir, "lists", "block.json"), `{${JSON.stringify(long)}:1,${JSON.stringify(long)}:2}`);
    const got = await run(() => import("../src/cli.js"), ["channel-outcomes", "--recordings", dir, ...strict], true, narrow());
    expect([got.out, got.exits]).toEqual(["", [EXIT.usage]]);
    expect(got.err.length).toBeGreaterThan(3 * 65_536);
    expect(got.err.endsWith('"\n')).toBe(true);
    expect(JSON.parse(got.err.slice(got.err.indexOf('"')))).toContain(long);
  });

  const sourcesJson = [114432,"bf8420bec09fdfec0920398b11d2cd47822a00693a55d77fcc89086e25098d65"];

  it("checks the full library sources JSON and final newline for the command", () => {
    const expected = JSON.stringify(strictSources(window, undefined, "settledMinerUnknown"), null, 2) + "\n";
    expect(fingerprint(expected)).toEqual(sourcesJson);
  });

  it("writes the entire strict sources JSON through a narrow pipe", async () => {
    const args = [...board, ...strict, "--fact-sources", "settledMinerUnknown", "--format", "json"];
    const got = await run(() => import("../src/cli.js"), args, true, narrow());
    expect([got.err, got.exits]).toEqual(["", []]);
    expect(got.out.length).toBeGreaterThan(65_536);
    expect(fingerprint(got.out)).toEqual(sourcesJson);
    expect(streamed).toEqual([]);
  });

  it("is the one line on stderr when stdout is closed, and its exit code stands when stderr is", async () => {
    const closed = (which: number): Write => (fd, bytes, at = 0) => {
      if (fd === which) throw Object.assign(new Error("EPIPE: broken pipe, write"), { code: "EPIPE" });
      return bytes.length - at;
    };
    for (const command of [outcomes, ["miner-board", "--recordings", dirs[0]!, "--ours", ownList]])
      expect(await run(() => import("../src/cli.js"), [...command, ...strict], true, closed(1))).toEqual(refusal("EPIPE: broken pipe, write", EXIT.usage));
    const silent = await run(() => import("../src/cli.js"), ["channel-outcomes", ...strict], true, closed(2));
    expect([silent.out, silent.err, silent.exits[0]]).toEqual(["", "", EXIT.usage]);
  });

  it("numbers runs by the UTF-16 units of their whole list names", async () => {
    // By code point U+E000 comes before U+10000; without its .json, a comes before a-b.
    for (const [first, second] of [["\u{10000}", "\ue000"], ["a-b", "a"]] as const) {
      const dir = join(box, `ordered-${made++}`);
      cpSync(dirs[0]!, dir, { recursive: true });
      for (const n of readdirSync(join(dir, "runs"))) {
        const to = n === "block" ? second : n === "channel" ? first : `0-${n}`;
        renameSync(join(dir, "lists", `${n}.json`), join(dir, "lists", `${to}.json`));
        renameSync(join(dir, "runs", n), join(dir, "runs", to));
      }
      expect(strictSources(dir, undefined, undefined).blocks.map((b) => b.source.run)).toEqual([7]);
    }
  });
});
