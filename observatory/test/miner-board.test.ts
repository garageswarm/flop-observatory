// The miner board: one row per miner account, from recorded ComputeChannel events only. Synthetic blocks
// use made sha256 keys or short strings, never a real account. The recorded window is read with main's own reader.
import { beforeAll, describe, expect, it, vi } from "vitest";
import type { CostBlock, CostEvent } from "../src/channel-cost/recordings.js";
import { readBlocks } from "../src/channel-cost/recordings.js";
import { basename } from "node:path";
import { boardOf, factSourcesFor, minerBoard, readOurs, renderBoard, renderSources, sourcesFor, FACTS, QUALITY, UNDECODABLE, UNIT } from "../src/miner-board.js";
import { blake2b } from "../src/hash/blake2b.js";
import { createHash } from "node:crypto";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const madeKey = (seed: string) => createHash("sha256").update(seed).digest();
const hexOf = (seed: string) => "0x" + madeKey(seed).toString("hex");
function ss58Of(seed: string, prefix = 42) {
  // One prefix byte below 64; two bytes from 64 on, packed as the SS58 format packs them.
  const pre = prefix < 64 ? [prefix] : [((prefix & 0xfc) >> 2) | 0x40, (prefix >> 8) | ((prefix & 3) << 6)];
  const body = Buffer.concat([Buffer.from(pre), madeKey(seed)]);
  const raw = Buffer.concat([body, Buffer.from(blake2b(Buffer.concat([Buffer.from("SS58PRE"), body]), 64).slice(0, 2))]);
  let n = BigInt("0x" + raw.toString("hex")), out = "";
  while (n > 0n) { out = B58[Number(n % 58n)] + out; n /= 58n; }
  return "1".repeat(raw.length - raw.toString("hex").replace(/^(00)+/, "").length / 2) + out;
}
const upper = (h: string) => "0x" + h.slice(2).toUpperCase();
const [M1, M2, M3, M4, M5, M9] = ["made m1", "made m2", "made m3", "made m4", "made m5", "made m9"].map(hexOf) as [string, string, string, string, string, string];

const ev = (event: string, fields: Record<string, unknown>): CostEvent =>
  ({ index: -1, pallet: "ComputeChannel", event, phase: { variant: "ApplyExtrinsic", fields: 0 }, fields });
const block = (height: number, ...events: CostEvent[]): CostBlock =>
  ({ height, hash: "h" + height, run: "run-" + height, seq: height * 10, exactParent: true, events: events.map((e, index) => ({ ...e, index })) });
const open = (c: string, miner: string, agent: string, escrow = "100") => ev("ChannelOpened", { channel_id: c, agent, miner, escrow, measured_root: "r" });
const ask = (c: string, miner: string, agent: string, ack_deadline = 99) => ev("ForceOpenRequested", { channel_id: c, agent, miner, escrow: "5", ack_deadline });
const expired = (c: string, miner: string) => ev("ForceOpenExpired", { channel_id: c, miner, refunded: "5", failed_acks: 1 });
const settled = (c: string, cooperative: boolean) => ev("Settled", { channel_id: c, miner_paid: "1", burned: "0", aggregate_gn: "1", cooperative });
const timedOut = (c: string) => ev("TimedOutRefunded", { channel_id: c, refunded: "1" });
const rate = (miner: string) => ev("CapacityReservationRateSet", { miner, rate_gn_per_sec: { a: 1 } });
const row = (b: ReturnType<typeof boardOf>, miner: string) => b.rows.find((r) => r.miner === miner)!;
const NONE: ReadonlySet<string> = new Set();

describe("one row per miner account, in order of first appearance", () => {
  it("keys rows by the miner field of opens, asks, expiries and capacity rates", () => {
    const b = boardOf([block(1, rate(M3), open("c1", M1, "a1")), block(2, ask("c2", M2, "a1"), expired("c9", M4))], "rec", NONE);
    expect(b.rows.map((r) => r.miner)).toEqual([M3, M1, M2, M4]);
    expect(row(b, M3)).toMatchObject({ opened: 0, asked: 0, capacityRateSet: 1 });
  });
  it("ignores events of other pallets", () => {
    const other = { ...open("c1", M1, "a1"), pallet: "Balances" };
    expect(boardOf([block(1, other)], "rec", NONE).rows).toEqual([]);
  });
});

describe("force opens are joined to their outcome by channel_id", () => {
  it("splits asks in the window into opened, expired and no outcome by its end", () => {
    const b = boardOf([block(1, ask("c1", M1, "a1"), ask("c2", M1, "a1"), ask("c3", M1, "a1")),
      block(2, open("c1", M1, "a1"), expired("c2", M1))], "rec", NONE);
    expect(row(b, M1)).toMatchObject({ asked: 3, askedOpened: 1, askedExpired: 1, askedPending: 1, expiredAskedBefore: 0, opened: 1, openedFromAsk: 1 });
  });
  it("counts an expiry whose ask is not in the window apart", () => {
    const b = boardOf([block(1, expired("c1", M1))], "rec", NONE);
    expect(row(b, M1)).toMatchObject({ asked: 0, askedExpired: 0, expiredAskedBefore: 1 });
  });
  it("counts an open with no ask in the window as opened, not as acknowledging one", () => {
    expect(row(boardOf([block(1, open("c1", M1, "a1"))], "rec", NONE), M1)).toMatchObject({ opened: 1, openedFromAsk: 0 });
  });
  it("counts asks whose deadline passed with no outcome in the window facts", () => {
    const b = boardOf([block(1, ask("c1", M1, "a1", 2), ask("c2", M1, "a1", 9)), block(2)], "rec", NONE);
    expect(b.facts.askedNoOutcomeDeadlinePassed).toBe(1);
    expect(b.facts.sources.askedNoOutcomeDeadlinePassed).toEqual([
      { file: "run-1/tape.jsonl", seq: 10, height: 1, event: 0, field: "ComputeChannel.ForceOpenRequested.ack_deadline 2, at or before the last height 2" },
    ]);
  });
  it("refuses an ask with no outcome whose ack_deadline is not a recorded height", () => {
    expect(() => boardOf([block(1, ask("c1", M1, "a1", "9" as never))], "rec", NONE)).toThrow(/ack_deadline/);
  });
});

describe("closes are joined to the open of the same channel", () => {
  it("gives a settlement to the miner of the channel's open, and counts cooperative only when true", () => {
    const b = boardOf([block(1, open("c1", M1, "a1"), open("c2", M1, "a1")), block(2, settled("c1", true), settled("c2", false))], "rec", NONE);
    expect(row(b, M1)).toMatchObject({ settled: 2, cooperative: 1, openAtEnd: 0 });
  });
  it("refuses a settlement whose cooperative is not recorded as true or false, joined to an open or not", () => {
    const bare = (c: string) => ev("Settled", { channel_id: c, miner_paid: "1", burned: "0", aggregate_gn: "1" });
    const opened = block(1, open("c1", M1, "a1"));
    expect(() => boardOf([opened, block(2, bare("c1"))], "rec", NONE)).toThrow(/cooperative/);
    expect(() => boardOf([opened, block(2, settled("c1", "true" as never))], "rec", NONE)).toThrow(/cooperative/);
    expect(() => boardOf([opened, block(2, settled("c1", 1 as never))], "rec", NONE)).toThrow(/cooperative/);
    expect(() => boardOf([opened, block(2, bare("c9"))], "rec", NONE)).toThrow(/cooperative/);
  });
  it("gives a timeout to the miner of the channel's open", () => {
    const b = boardOf([block(1, open("c1", M1, "a1")), block(2, timedOut("c1"))], "rec", NONE);
    expect(row(b, M1)).toMatchObject({ timedOutRefunded: 1, openAtEnd: 0 });
  });
  it("gives no one a close whose open is not in the window, and counts it in the facts", () => {
    const b = boardOf([block(1, open("c1", M1, "a1")), block(2, settled("c9", true), timedOut("c8"))], "rec", NONE);
    expect(row(b, M1)).toMatchObject({ settled: 0, timedOutRefunded: 0, openAtEnd: 1 });
    expect([b.facts.settledMinerUnknown, b.facts.timedOutMinerUnknown]).toEqual([1, 1]);
  });
});

describe("payers and escrow", () => {
  it("counts distinct payers over opens and asks", () => {
    const b = boardOf([block(1, ask("c1", M1, "a3"), ask("c2", M1, "a1")), block(2, open("c1", M1, "a3"), open("c3", M1, "a2"))], "rec", NONE);
    expect(row(b, M1)).toMatchObject({ distinctPayers: 3, selfPaidChannels: 0 });
    expect(row(b, M1).sources.distinctPayers).toHaveLength(4);
  });
  it("withholds a miner that pays its own channel: it is a buyer", () => {
    const b = boardOf([block(1, ask("c1", M1, M1), ask("c2", M1, "a1")), block(2, open("c1", M1, M1), open("c3", M2, "a2"))], "rec", NONE);
    expect(b.rows.map((r) => r.miner)).toEqual([M2]);
    expect(b.withheld).toEqual({ ours: 0, buyers: 1, undecodable: 0 });
  });
  it("gives the smallest and largest escrow of the opens, raw, by value not by text", () => {
    const b = boardOf([block(1, open("c1", M1, "a1", "900"), open("c2", M1, "a1", "1000"), open("c3", M1, "a1", "95"))], "rec", NONE);
    expect(row(b, M1)).toMatchObject({ smallestEscrowRaw: "95", largestEscrowRaw: "1000" });
  });
  it("leaves the escrow range null when nothing opened", () => {
    expect(row(boardOf([block(1, ask("c1", M1, "a1"))], "rec", NONE), M1)).toMatchObject({ smallestEscrowRaw: null, largestEscrowRaw: null });
  });
  it("refuses an escrow that is not a canonical integer, and a miner, payer or channel that is not text", () => {
    expect(() => boardOf([block(1, open("c1", M1, "a1", "01"))], "rec", NONE)).toThrow(/escrow/);
    expect(() => boardOf([block(1, open("c1", 7 as never, "a1"))], "rec", NONE)).toThrow(/miner/);
    expect(() => boardOf([block(1, open("c1", M1, null as never))], "rec", NONE)).toThrow(/agent/);
    expect(() => boardOf([block(1, open(5 as never, M1, "a1"))], "rec", NONE)).toThrow(/channel_id/);
  });
});

// Account visibility: the board may show miner accounts, which are public on chain; never an account
// of ours; never a buyer's account, buyers print as counts. A buyer is never listed: payers are counted. A miner that
// also paid in the window is a buyer, so its row is withheld too. Withheld rows are
// counted, never named.
describe("accounts: miners may show, never ours, never a buyer's", () => {
  const [A1, A2, A3] = ["made a1", "made a2", "made a3"].map(hexOf) as [string, string, string];
  const blocks = () => [block(1, open("c1", M1, A1), open("c2", M2, A2), ask("c3", M3, A1), open("c4", M4, A3), rate(M5))];
  it("shows each miner's account on its row", () => {
    expect(boardOf(blocks(), "rec", NONE).rows.map((r) => r.miner)).toEqual([M1, M2, M3, M4, M5]);
  });
  it("never prints a buyer's account anywhere: rows, facts, sources or text; buyers are counts", () => {
    const b = boardOf(blocks(), "rec", NONE), all = (JSON.stringify(b) + renderBoard(b) + b.rows.map((r) => renderSources(r.sources)).join("")).toLowerCase();
    for (const buyer of [A1, A2, A3]) expect(all.includes(buyer.slice(2)), buyer).toBe(false);
    expect(row(b, M3).distinctPayers).toBe(1);
  });
  it("withholds every account of ours, counted once, and names none", () => {
    const b = boardOf(blocks(), "rec", new Set([M2, M1]));
    expect(b.rows.map((r) => r.miner)).toEqual([M3, M4, M5]);
    expect(b.withheld).toEqual({ ours: 2, buyers: 0, undecodable: 0 });
    for (const m of [M1.slice(2), M2.slice(2)]) expect(JSON.stringify(b).includes(m), m).toBe(false);
    expect(boardOf(blocks(), "rec", NONE).withheld).toEqual({ ours: 0, buyers: 0, undecodable: 0 });
    expect(renderBoard(boardOf(blocks(), "rec", NONE))).toContain("Rows withheld, accounts of ours: 0");
    expect(renderBoard(b)).toContain("Rows withheld, accounts of ours: 2");
    expect(() => sourcesFor(b, M2)).toThrow("no row for that miner");
  });
  it("reads the accounts of ours one per line, blank lines left out, and never prints them", () => {
    const d = mkdtempSync(join(tmpdir(), "ours-")), f = join(d, "ours.txt");
    const [k1, k2] = [hexOf("made k1"), hexOf("made k2")];
    try { writeFileSync(f, " " + k1 + " \n\n" + k2 + "\n"); expect([...readOurs(f)]).toEqual([k1, k2]); } finally { rmSync(d, { recursive: true, force: true }); }
  });
});

// Key comparison: accounts compare by their decoded public key, never as strings; a miner that also paid in
// the window is withheld; the list of ours is required. The accounts here are made: a sha256 as the key, never real.
describe("one account, however it is written; buyers that mine; the list required", () => {
  const [K1, K2, K3, K4] = ["made k1", "made k2", "made k3", "made k4"].map(hexOf) as [string, string, string, string];
  const blocks = () => [block(1, open("c1", K1, "a1"), open("c2", K2, "a2"), open("c3", K3, "a3"), rate(K4))];
  it("withholds an account of ours written in another case", () => {
    const b = boardOf(blocks(), "rec", new Set([upper(K1)]));
    expect(b.rows.map((r) => r.miner)).toEqual([K2, K3, K4]);
    expect(b.withheld).toEqual({ ours: 1, buyers: 0, undecodable: 0 });
  });
  it("withholds an account of ours written in SS58, under any network prefix", () => {
    const b = boardOf(blocks(), "rec", new Set([ss58Of("made k1"), ss58Of("made k3", 0), ss58Of("made k4", 1000)]));
    expect(b.rows.map((r) => r.miner)).toEqual([K2]);
    expect(b.withheld).toEqual({ ours: 3, buyers: 0, undecodable: 0 });
  });
  it("withholds an account of ours written as bare hex, with no 0x, in any case", () => {
    const b = boardOf(blocks(), "rec", new Set([K1.slice(2), upper(K3).slice(2)]));
    expect(b.rows.map((r) => r.miner)).toEqual([K2, K4]);
    expect(b.withheld).toEqual({ ours: 2, buyers: 0, undecodable: 0 });
  });
  it("withholds a miner that also paid in the window, in any form, counted apart and named nowhere", () => {
    const b = boardOf([...blocks(), block(2, open("c4", K2, upper(K1)), ask("c5", K4, K4))], "rec", NONE);
    expect(b.rows.map((r) => r.miner)).toEqual([K2, K3]);
    expect(b.withheld).toEqual({ ours: 0, buyers: 2, undecodable: 0 });
    const all = JSON.stringify(b) + renderBoard(b);
    for (const k of [K1, K4]) expect(all.toLowerCase().includes(k.slice(2)), k).toBe(false);
    expect(renderBoard(b)).toContain("Rows withheld, miners that also paid in the window: 2");
    const both = boardOf([...blocks(), block(2, open("c4", K2, K1))], "rec", new Set([K1]));
    expect(both.withheld).toEqual({ ours: 1, buyers: 0, undecodable: 0 });
  });
  it("needs the list of ours: there is no default", () => {
    const loose = boardOf as unknown as (b: CostBlock[], r: string) => unknown;
    expect(() => loose(blocks(), "rec")).toThrow("the board needs the list of ours");
    const looseDir = minerBoard as unknown as (d: string) => unknown;
    expect(() => looseDir(join(tmpdir(), "no-such-recording"))).toThrow("the board needs the list of ours");
  });
  it("reads the list with comment lines left out, and refuses a broken SS58 line by its number, never its text", () => {
    const d = mkdtempSync(join(tmpdir(), "ours-")), f = join(d, "ours.txt");
    try {
      writeFileSync(f, "# made list\n" + ss58Of("made k1") + "\n\n" + upper(K2) + "\n");
      expect([...readOurs(f)]).toEqual([ss58Of("made k1"), upper(K2)]);
      const b = boardOf(blocks(), "rec", readOurs(f));
      expect(b.rows.map((r) => r.miner)).toEqual([K3, K4]);
      const good = ss58Of("made k1"), broken = good.slice(0, -1) + (good.endsWith("2") ? "3" : "2");
      writeFileSync(f, "# made\n" + broken + "\n");
      let message = "";
      try { readOurs(f); } catch (e) { message = String(e); }
      expect(message).toContain("line 2 of the list of ours is not an account");
      expect(message.includes(broken)).toBe(false);
    } finally { rmSync(d, { recursive: true, force: true }); }
  });
});

describe("what prints UNKNOWN, and the window", () => {
  it("prints result quality as UNKNOWN on every row, and the unit's value in FLOP as UNKNOWN", () => {
    const b = boardOf([block(1, open("c1", M1, "a1"), rate(M2))], "rec", NONE);
    expect(b.rows.map((r) => r.resultQuality)).toEqual([QUALITY, QUALITY]);
    expect(QUALITY).toMatch(/^UNKNOWN \(/);
    expect(UNIT).toContain("Raw units per FLOP: UNKNOWN");
    const lines = renderBoard(b).split("\n"), head = lines.find((l) => l.startsWith("recording\t"))!.split("\t");
    const rows = lines.filter((l) => l.startsWith("rec\t")).map((l) => l.split("\t"));
    expect(rows.map((r) => r[head.indexOf("result quality")])).toEqual([QUALITY, QUALITY]);
    expect(lines[0]).toContain("Raw units per FLOP: UNKNOWN");
    expect(lines[1]).toBe("Result quality: " + QUALITY);
  });
  it("names the recording and span on the board and on every row of the text", () => {
    const b = boardOf([block(7, open("c1", M1, "a1")), block(8, rate(M2))], "rec", NONE);
    expect(b.span).toEqual({ recording: "rec", first: 7, last: 8, blocks: 2 });
    const rows = renderBoard(b).split("\n").filter((l) => l.startsWith("rec\t"));
    expect(rows).toHaveLength(2);
    for (const l of rows) expect(l.startsWith("rec\theights 7 to 8\t")).toBe(true);
    expect(renderBoard(b)).toContain(UNIT);
  });
  it("prints the window's UNKNOWN facts in the text", () => {
    const b = boardOf([block(1, ask("c1", M1, "a1", 1)), block(2, settled("c9", true), settled("c8", true), timedOut("c7"))], "rec", NONE);
    expect(renderBoard(b).split("\n").slice(1, 6)).toEqual([
      "Result quality: " + QUALITY,
      "Settled, channel opened before the window, miner UNKNOWN: 2",
      "Timed out, channel opened before the window, miner UNKNOWN: 1",
      "Asked in the window, no outcome, ack_deadline at or before the last height: 1",
      "Who is behind an account: UNKNOWN. Whether this window is typical: UNKNOWN. Anything outside the window: UNKNOWN.",
    ]);
  });
  it("refuses an empty recording, a gap in the heights and a height read twice", () => {
    expect(() => boardOf([], "rec", NONE)).toThrow(/no recorded block/);
    expect(() => boardOf([block(1), block(3)], "rec", NONE)).toThrow(/contiguous/);
    expect(() => boardOf([block(1), block(1)], "rec", NONE)).toThrow(/contiguous/);
  });
});

describe("the file and field behind each number", () => {
  const b = boardOf([block(1, ask("c1", M1, "a1"), ask("c2", M1, "a1")), block(2, open("c1", M1, "a1"), settled("c1", true), expired("c7", M1), rate(M1))], "rec", NONE);
  const r = row(b, M1);
  it("gives one source per counted event, with its tape file, seq, event index and field", () => {
    for (const k of ["opened", "openedFromAsk", "asked", "askedOpened", "askedPending", "expiredAskedBefore", "settled", "cooperative", "capacityRateSet"] as const)
      expect(r.sources[k], k).toHaveLength(r[k]);
    expect(r.sources.settled[0]).toEqual({ file: "run-2/tape.jsonl", seq: 20, height: 2, event: 1,
      field: "ComputeChannel.Settled.channel_id, joined to ComputeChannel.ChannelOpened.channel_id at height 2 event 0" });
    expect(r.sources.expiredAskedBefore[0]!.field).toBe("ComputeChannel.ForceOpenExpired.miner, with no ForceOpenRequested of its channel_id in the window");
  });
  it("finds a row's sources by its miner, and refuses a miner with no row", () => {
    expect(sourcesFor(b, M1)).toBe(r.sources);
    expect(() => sourcesFor(b, M9)).toThrow("no row for that miner in the recording");
    expect(renderSources(r.sources).split("\n")).toContain("settled\trun-2/tape.jsonl seq 20\theight 2 event 1\t" + r.sources.settled[0]!.field);
  });
  it("gives the sources of the payer count and the escrow range", () => {
    expect(r.sources.distinctPayers.map((s) => s.field)).toEqual(["ComputeChannel.ForceOpenRequested.agent", "ComputeChannel.ForceOpenRequested.agent", "ComputeChannel.ChannelOpened.agent"]);
    expect(r.sources.escrow.map((s) => s.field)).toEqual(["ComputeChannel.ChannelOpened.escrow"]);
  });
});

const fixture = new URL("../fixtures/testnet-1014040-window/", import.meta.url).pathname;
// The window is read once, and only by the tests that need it: one read takes seconds.
let cache: { blocks: CostBlock[]; board: ReturnType<typeof boardOf> } | undefined;
const fx = () => (cache ??= (() => { const blocks = readBlocks(fixture); return { blocks, board: boardOf(blocks, basename(fixture), NONE) }; })());
const slow = { timeout: 60_000 };
const listDir = mkdtempSync(join(tmpdir(), "ours-")), none = join(listDir, "none.txt");
writeFileSync(none, "");

describe("on the recorded window that ships with the tree", () => {
  let blocks: CostBlock[] = [], b: ReturnType<typeof boardOf>;
  beforeAll(() => { ({ blocks, board: b } = fx()); }, 60_000);
  const count = (e: string) => blocks.reduce((s, x) => s + x.events.filter((y) => y.pallet === "ComputeChannel" && y.event === e).length, 0);
  const sum = (k: "opened" | "asked" | "askedExpired" | "expiredAskedBefore" | "settled" | "timedOutRefunded" | "capacityRateSet") => b.rows.reduce((s, r) => s + r[k], 0);
  it("accounts for every ComputeChannel event of the window: six kinds counted, and the other kinds named", () => {
    const counted = ["CapacityReservationRateSet", "ChannelOpened", "ForceOpenExpired", "ForceOpenRequested", "Settled", "TimedOutRefunded"];
    const notRead = ["AssuranceClassPinned", "AuditFeeEarmarked", "CalibrationSnapshotted", "ChannelFeeProfilePinned", "SessionEvidenceRegistered",
      "ToplocEvidenceSubmitted", "ValidatorFeeAccrued"];
    const kinds = new Set(blocks.flatMap((x) => x.events.filter((y) => y.pallet === "ComputeChannel").map((y) => y.event)));
    expect([...kinds].sort()).toEqual([...counted, ...notRead].sort());
    for (const k of counted) expect(count(k), k).toBeGreaterThan(0);
    expect(sum("opened")).toBe(count("ChannelOpened"));
    expect(sum("asked")).toBe(count("ForceOpenRequested"));
    expect(sum("askedExpired") + sum("expiredAskedBefore")).toBe(count("ForceOpenExpired"));
    expect(sum("settled") + b.facts.settledMinerUnknown).toBe(count("Settled"));
    expect(sum("timedOutRefunded") + b.facts.timedOutMinerUnknown).toBe(count("TimedOutRefunded"));
    expect(sum("capacityRateSet")).toBe(count("CapacityReservationRateSet"));
    for (const r of b.rows) expect(r.askedOpened + r.askedExpired + r.askedPending).toBe(r.asked);
  });
  it("withholds no row today: no account of ours is listed, and no miner of the window also paid in it", () => {
    expect(b.withheld).toEqual({ ours: 0, buyers: 0, undecodable: 0 });
  });
  it("names the folder and its first and last heights", () => {
    expect(b.span).toEqual({ recording: "testnet-1014040-window", first: blocks[0]!.height, last: blocks.at(-1)!.height, blocks: blocks.length });
  });
  it("points every source at a run the recording holds", () => {
    const runs = new Set(blocks.map((x) => x.run + "/tape.jsonl"));
    for (const r of b.rows) for (const list of Object.values(r.sources)) for (const s of list) expect(runs.has(s.file)).toBe(true);
  });
});


// The command line, in this process: src/cli.ts runs as it loads, so it is loaded fresh with the arguments set, and
// process.exit, stdout and stderr are recorded, not acted on. No child process. The first exit throws, to stop the
// command where a real exit would; main's catch then calls fail again, and that second exit is only recorded.
async function cli(...args: string[]) {
  const saved = process.argv, out: string[] = [], err: string[] = [], exits: number[] = [];
  process.argv = [saved[0]!, "cli.js", ...args];
  const exit = vi.spyOn(process, "exit").mockImplementation(((c?: number) => { exits.push(c ?? 0); if (exits.length === 1) throw Error("exit " + c); }) as never);
  const so = vi.spyOn(process.stdout, "write").mockImplementation(((t: unknown) => { out.push(String(t)); return true; }) as never);
  const se = vi.spyOn(process.stderr, "write").mockImplementation(((t: unknown) => { err.push(String(t)); return true; }) as never);
  try { vi.resetModules(); await import("../src/cli.js"); await new Promise((r) => setImmediate(r)); }
  catch { /* a recorded exit */ }
  finally { process.argv = saved; exit.mockRestore(); so.mockRestore(); se.mockRestore(); }
  return { out: out.join(""), err: err.join(""), exits };
}

describe("miner-board on the command line", () => {
  it("prints the text board with --network testnet", slow, async () => {
    const text = await cli("miner-board", "--recordings", fixture, "--ours", none, "--network", "testnet");
    expect([text.exits, text.out]).toEqual([[], renderBoard(fx().board) + "\n"]);
  });
  it("prints the JSON board without sources", slow, async () => {
    const json = await cli("miner-board", "--recordings", fixture, "--ours", none, "--format", "json");
    const parsed = JSON.parse(json.out);
    expect(json.exits).toEqual([]);
    expect(parsed.rows).toEqual(JSON.parse(JSON.stringify(fx().board.rows.map(({ sources: omitted, ...r }) => r))));
    expect(parsed.facts.sources).toBeUndefined();
    expect(parsed.span).toEqual(fx().board.span);
  });
  it("prints the sources of one miner's row on request", slow, async () => {
    const first = fx().board.rows[0]!;
    const run = await cli("miner-board", "--recordings", fixture, "--ours", none, "--sources", first.miner, "--format", "json");
    expect(JSON.parse(run.out)).toEqual(JSON.parse(JSON.stringify(first.sources)));
  });
  it("prints one miner's sources as text", slow, async () => {
    const first = fx().board.rows[0]!;
    const run = await cli("miner-board", "--recordings", fixture, "--ours", none, "--sources", first.miner);
    expect([run.exits, run.out]).toEqual([[], renderSources(first.sources) + "\n"]);
  });
  it("prints the sources of one window fact on request, as JSON and as text", { timeout: 120_000 }, async () => {
    for (const fact of FACTS) expect(factSourcesFor(fx().board, fact)).toEqual({ [fact]: fx().board.facts.sources[fact] });
    const json = await cli("miner-board", "--recordings", fixture, "--ours", none, "--fact-sources", FACTS[2], "--format", "json");
    expect([json.exits, JSON.parse(json.out)]).toEqual([[], JSON.parse(JSON.stringify({ [FACTS[2]]: fx().board.facts.sources[FACTS[2]] }))]);
    const text = await cli("miner-board", "--recordings", fixture, "--ours", none, "--fact-sources", FACTS[0]);
    expect([text.exits, text.out]).toEqual([[], renderSources(factSourcesFor(fx().board, FACTS[0])) + "\n"]);
    expect(FACTS).toEqual(["settledMinerUnknown", "timedOutMinerUnknown", "askedNoOutcomeDeadlinePassed"]);
    expect(fx().board.facts.sources.settledMinerUnknown.length).toBe(fx().board.facts.settledMinerUnknown);
    expect(fx().board.facts.sources.timedOutMinerUnknown.length).toBe(fx().board.facts.timedOutMinerUnknown);
    expect(fx().board.facts.sources.askedNoOutcomeDeadlinePassed.length).toBe(fx().board.facts.askedNoOutcomeDeadlinePassed);
  });
  it("refuses a window fact it does not have, and both kinds of sources at once", slow, async () => {
    expect(() => factSourcesFor(fx().board, "opened")).toThrow("no window fact of that name");
    const both = await cli("miner-board", "--recordings", fixture, "--ours", none, "--sources", "m1", "--fact-sources", FACTS[0]);
    expect([both.exits[0], both.err.split("\n")[0]]).toEqual([2, "flop-observatory: give --sources or --fact-sources, not both"]);
  });
  it("withholds an account of ours from the board on the command line, and prints the count only", { timeout: 120_000 }, async () => {
    const first = fx().board.rows[0]!.miner, f = join(listDir, "ours.txt");
    writeFileSync(f, first + "\n");
    const run = await cli("miner-board", "--recordings", fixture, "--ours", f, "--format", "json");
    expect(run.exits).toEqual([]);
    expect(run.out.includes(first)).toBe(false);
    expect(JSON.parse(run.out).withheld).toEqual({ ours: 1, buyers: 0, undecodable: 0 });
    expect(JSON.parse(run.out).rows.length).toBe(fx().board.rows.length - 1);
  });
  it("needs a list of the accounts of ours", async () => {
    const run = await cli("miner-board", "--recordings", fixture);
    expect([run.exits[0], run.err.split("\n")[0]]).toEqual([2, "flop-observatory: missing --ours"]);
  });
  it("needs --recordings, reads only testnet, and takes text or json", async () => {
    for (const [args, why] of [[[], "missing --recordings"], [["--recordings", fixture, "--network", "mainnet"], "miner-board reads testnet recordings only"],
      [["--recordings", fixture, "--format", "csv"], "expected text or json output"]] as const) {
      const run = await cli("miner-board", ...args);
      expect([run.exits[0], run.err.split("\n")[0]]).toEqual([2, "flop-observatory: " + why]);
    }
  });
});

// Rules this board already has that no test above held, one test each: each fails when its rule is taken out.
describe("rules held one test each", () => {
  it("points the sources of an answered ask, a timeout and an open channel at their own event and field", () => {
    const b = boardOf([block(1, ask("c1", M1, "a1"), open("c2", M1, "a1"), open("c3", M1, "a1")), block(2, expired("c1", M1), timedOut("c2"))], "rec", NONE);
    const r = row(b, M1);
    expect(r.sources.askedExpired).toEqual([{ file: "run-1/tape.jsonl", seq: 10, height: 1, event: 0, field: "ComputeChannel.ForceOpenRequested.channel_id, expired at height 2 event 0" }]);
    expect(r.sources.timedOutRefunded).toEqual([{ file: "run-2/tape.jsonl", seq: 20, height: 2, event: 1,
      field: "ComputeChannel.TimedOutRefunded.channel_id, joined to ComputeChannel.ChannelOpened.channel_id at height 1 event 1" }]);
    expect(r.sources.openAtEnd).toEqual([{ file: "run-1/tape.jsonl", seq: 10, height: 1, event: 2,
      field: "ComputeChannel.ChannelOpened.channel_id, with no Settled or TimedOutRefunded of it in the window" }]);
  });
  it("refuses an ask with no channel_id, miner or agent", () => {
    for (const k of ["channel_id", "miner", "agent"]) {
      const bare = ask("c1", M1, "a1"); delete bare.fields[k];
      expect(() => boardOf([block(1, bare)], "rec", NONE), k).toThrow(new RegExp("ForceOpenRequested\\." + k));
    }
  });
  it("refuses an expiry with no channel_id or miner, a close with no channel_id, and a capacity rate with no miner", () => {
    const without = (e: CostEvent, k: string) => { const c = { ...e, fields: { ...e.fields } }; delete c.fields[k]; return c; };
    for (const [e, k] of [[expired("c1", M1), "channel_id"], [expired("c1", M1), "miner"], [settled("c1", true), "channel_id"],
      [timedOut("c1"), "channel_id"], [rate(M1), "miner"]] as const)
      expect(() => boardOf([block(1, without(e, k))], "rec", NONE), e.event + " " + k).toThrow(new RegExp(e.event + "\\." + k));
  });
  it("refuses an ack_deadline that is a number but not a whole one", () => {
    expect(() => boardOf([block(1, ask("c1", M1, "a1", 2.5))], "rec", NONE)).toThrow(/ack_deadline/);
  });
  it("does not count an ack_deadline one past the last height as passed", () => {
    expect(boardOf([block(1, ask("c1", M1, "a1", 3)), block(2)], "rec", NONE).facts.askedNoOutcomeDeadlinePassed).toBe(0);
  });
  it("refuses blocks given out of height order", () => {
    expect(() => boardOf([block(2), block(1)], "rec", NONE)).toThrow(/contiguous/);
  });
  it("refuses on the command line a flag given twice, a value after =, and a flag it does not read", async () => {
    for (const [args, why] of [[["--format", "json", "--format", "text"], "--format is given twice"],
      [["--format=json"], '"--format=json": give a flag\'s value as the next argument, not after ='],
      [["--evidence", "x"], "--evidence is not a flag miner-board reads"]] as const) {
      const run = await cli("miner-board", "--recordings", fixture, "--ours", none, ...args);
      expect([run.exits[0], run.err.split("\n")[0]]).toEqual([2, "flop-observatory: " + why]);
    }
  });
  it("refuses a recording with a gap in its heights, and one whose tape was changed, as the command reads them", slow, () => {
    expect(() => minerBoard(new URL("../fixtures/issue-1987-first/", import.meta.url).pathname, NONE)).toThrow(/contiguous window/);
    const dir = mkdtempSync(join(tmpdir(), "board-tape-"));
    try {
      for (const name of ["anchor", "hashes-304223", "meta-304224", "scan-304224"]) {
        cpSync(join(fixture, "lists", `${name}.json`), join(dir, "lists", `${name}.json`));
        cpSync(join(fixture, "runs", name), join(dir, "runs", name), { recursive: true });
      }
      expect(minerBoard(dir, NONE).span.blocks).toBeGreaterThan(0);
      const tape = join(dir, "runs", "scan-304224", "tape.jsonl");
      writeFileSync(tape, readFileSync(tape, "utf8").replace('"result":"0x', '"result":"0xff'));
      expect(() => minerBoard(dir, NONE)).toThrow(/tape\.jsonl differs from/);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

// Ways the board could print what it should not, or count what the chain cannot give: each is refused or withheld.
describe("accounts in every form the board reads, and channels the chain cannot give", () => {
  const [K1, K2, K3] = ["made k1", "made k2", "made k3"].map(hexOf) as [string, string, string];
  const capital = (h: string) => "0X" + h.slice(2);
  const listOf = (text: string) => {
    const d = mkdtempSync(join(tmpdir(), "ours-")), f = join(d, "ours.txt");
    writeFileSync(f, text);
    try { return readOurs(f); } finally { rmSync(d, { recursive: true, force: true }); }
  };
  it("withholds an account of ours written with a capital 0X prefix, from the list file or given directly", () => {
    const blocks = [block(1, open("c1", K1, "a1"), open("c2", K2, "a2"))];
    expect(boardOf(blocks, "rec", listOf(capital(K1) + "\n")).rows.map((r) => r.miner)).toEqual([K2]);
    expect(boardOf(blocks, "rec", new Set([capital(K1)])).withheld).toEqual({ ours: 1, buyers: 0, undecodable: 0 });
  });
  it("refuses a list line that is not an account the board reads, by its number and never its text", () => {
    for (const bad of ["made words here", K1.slice(0, 42), K1 + "0", "0y" + K1.slice(2)]) {
      let message = "";
      try { listOf("# made\n" + K2 + "\n" + bad + "\n"); } catch (e) { message = String(e); }
      expect(message, bad).toContain("line 3 of the list of ours is not an account");
      expect(message.includes(bad), bad).toBe(false);
    }
  });
  it("withholds a miner that paid under a capital 0X prefix, so no row of it prints a counted 0 of channels it paid", () => {
    const b = boardOf([block(1, open("c1", K1, "a1"), open("c2", K2, "a2"), open("c3", K1, capital(K1)), open("c4", K3, capital(K2)))], "rec", NONE);
    expect(b.rows.map((r) => r.miner)).toEqual([K3]);
    expect(b.withheld).toEqual({ ours: 0, buyers: 2, undecodable: 0 });
  });
  it("counts one payer once, however its account is written", () => {
    const b = boardOf([block(1, open("c1", K3, K1), open("c2", K3, capital(K1)), open("c3", K3, K1.slice(2).toUpperCase()), open("c4", K3, K2))], "rec", NONE);
    expect(b.rows[0]).toMatchObject({ miner: K3, distinctPayers: 2 });
  });
  it("refuses an ask whose ack_deadline is below 0", () => {
    expect(() => boardOf([block(1, ask("c1", M1, "a1", -1))], "rec", NONE)).toThrow(/ack_deadline/);
    expect(boardOf([block(1, ask("c1", M1, "a1", 0))], "rec", NONE).facts.askedNoOutcomeDeadlinePassed).toBe(1);
  });
  it("refuses a window that closes one channel twice with no open between", () => {
    for (const second of [settled("c1", false), timedOut("c1")])
      expect(() => boardOf([block(1, open("c1", M1, "a1")), block(2, settled("c1", true)), block(3, second)], "rec", NONE)).toThrow(/closed twice/);
    expect(() => boardOf([block(1, settled("c9", true)), block(2, timedOut("c9"))], "rec", NONE)).toThrow(/closed twice/);
  });
  it("refuses a window that opens one channel twice with no close between, by one miner or two", () => {
    for (const miner of [M1, M2])
      expect(() => boardOf([block(1, open("c1", M1, "a1")), block(2, open("c1", miner, "a2")), block(3, timedOut("c1"))], "rec", NONE)).toThrow(/opened twice/);
  });
  it("joins each close to the open before it: a reopened channel is counted again, and a close before any open is the window's fact", () => {
    const b = boardOf([block(1, settled("c1", true)), block(2, open("c1", M1, "a1")), block(3, timedOut("c1")), block(4, open("c1", M2, "a2"))], "rec", NONE);
    expect(row(b, M1)).toMatchObject({ opened: 1, settled: 0, timedOutRefunded: 1, openAtEnd: 0 });
    expect(row(b, M2)).toMatchObject({ opened: 1, settled: 0, timedOutRefunded: 0, openAtEnd: 1 });
    expect([b.facts.settledMinerUnknown, b.facts.timedOutMinerUnknown]).toEqual([1, 0]);
    expect(row(b, M1).sources.timedOutRefunded[0]!.field).toBe("ComputeChannel.TimedOutRefunded.channel_id, joined to ComputeChannel.ChannelOpened.channel_id at height 2 event 0");
  });
});

// Fail closed on account fields: only a field that decodes to one account (trimmed, exact length) shows; anything else
// shows WITHHELD (undecodable) and is counted, while ours and a buyer's stay withheld in every writing.
describe("fail closed on undecodable or spaced account fields", () => {
  const K0 = "0x00" + madeKey("made k0").toString("hex").slice(2), D64 = K0.slice(2);
  const [K1, K2, K3] = ["made k1", "made k2", "made k3"].map(hexOf) as [string, string, string];
  const listOf = (text: string) => {
    const d = mkdtempSync(join(tmpdir(), "ours-")), f = join(d, "ours.txt");
    writeFileSync(f, text);
    try { return readOurs(f); } finally { rmSync(d, { recursive: true, force: true }); }
  };
  it("withholds an account of ours whose miner field has surrounding whitespace, and raises the withheld count of ours", () => {
    for (const writing of [D64 + " ", " " + D64 + "\t", K0 + " ", "0X" + D64.toUpperCase() + " "]) {
      for (const ours of [listOf(D64 + "\n"), new Set([D64]), new Set([D64 + " "])]) {
        const b = boardOf([block(1, open("c1", writing, K3))], "rec", ours);
        expect(b.rows, writing).toEqual([]);
        expect(b.withheld, writing).toEqual({ ours: 1, buyers: 0, undecodable: 0 });
        const all = JSON.stringify(b) + renderBoard(b);
        expect(all.toLowerCase().includes(D64), writing).toBe(false);
      }
    }
    const ss58 = ss58Of("made k1");
    const b = boardOf([block(1, open("c1", " " + ss58 + " ", K3))], "rec", new Set([K1.slice(2)]));
    expect([b.rows, b.withheld]).toEqual([[], { ours: 1, buyers: 0, undecodable: 0 }]);
  });
  it("never prints a 63 or 66 hex digit or other undecodable miner field raw: shows WITHHELD (undecodable) and counts it", () => {
    const goodSs58 = ss58Of("made k1"), brokenSs58 = goodSs58.slice(0, -1) + (goodSs58.endsWith("2") ? "3" : "2");
    const cases = [
      D64.slice(1),
      "0x" + D64.slice(1),
      "00" + D64,
      "0x00" + D64,
      D64.slice(0, 32) + " " + D64.slice(32),
      brokenSs58,
      "made-miner-name",
    ];
    const ours = new Set([D64]);
    for (const bad of cases) {
      const b = boardOf([block(1, open("c1", bad, K3))], "rec", ours);
      expect(b.rows.map((r) => ({ miner: r.miner, opened: r.opened })), bad).toEqual([{ miner: UNDECODABLE, opened: 1 }]);
      expect(b.withheld, bad).toEqual({ ours: 0, buyers: 0, undecodable: 1 });
      const text = renderBoard(b), all = JSON.stringify(b) + text;
      expect(text, bad).toContain("Accounts withheld, undecodable: 1");
      expect(text, bad).toContain("\t" + UNDECODABLE + "\t");
      expect(all.toLowerCase().includes(D64.slice(2)), bad).toBe(false);
      expect(all.includes(bad.trim()), bad).toBe(false);
      let err1 = "", err2 = "";
      try { sourcesFor(b, bad); } catch (e) { err1 = String(e); }
      try { sourcesFor(b, UNDECODABLE); } catch (e) { err2 = String(e); }
      expect(err1, bad).toContain("no row for that miner in the recording");
      expect(err1.includes(bad.trim()), bad).toBe(false);
      expect(err2, bad).toContain("no row for that miner in the recording");
    }
  });
  it("withholds a spaced miner field whose buyer paid under the 64 hex digits, and vice versa, raising the buyer withheld count", () => {
    const b1 = boardOf([block(1, open("c1", D64 + " ", D64), open("c2", K2, K3))], "rec", NONE);
    expect(b1.rows.map((r) => r.miner)).toEqual([K2]);
    expect(b1.withheld).toEqual({ ours: 0, buyers: 1, undecodable: 0 });
    expect((JSON.stringify(b1) + renderBoard(b1)).toLowerCase().includes(D64)).toBe(false);

    const b2 = boardOf([block(1, open("c1", D64 + " ", K3), open("c2", K2, D64))], "rec", NONE);
    expect([b2.rows.map((r) => r.miner), b2.withheld]).toEqual([[K2], { ours: 0, buyers: 1, undecodable: 0 }]);
    expect((JSON.stringify(b2) + renderBoard(b2)).toLowerCase().includes(D64)).toBe(false);

    const b3 = boardOf([block(1, open("c1", D64, K3), open("c2", K2, " " + D64 + " "))], "rec", NONE);
    expect([b3.rows.map((r) => r.miner), b3.withheld]).toEqual([[K2], { ours: 0, buyers: 1, undecodable: 0 }]);
    expect((JSON.stringify(b3) + renderBoard(b3)).toLowerCase().includes(D64)).toBe(false);
  });
  it("merges every valid writing of one account into one row, trimmed when shown, and finds its sources under any writing", () => {
    const b = boardOf([
      block(1, open("c1", " " + K1 + " ", K3, "50"), open("c2", upper(K1).slice(2), K3, "200")),
      block(2, ask("c3", ss58Of("made k1"), K3), settled("c1", true), rate("0X" + K1.slice(2) + " ")),
    ], "rec", NONE);
    expect(b.rows).toHaveLength(1);
    expect(b.rows[0]).toMatchObject({
      miner: K1, opened: 2, asked: 1, settled: 1, cooperative: 1, openAtEnd: 1,
      capacityRateSet: 1, distinctPayers: 1, smallestEscrowRaw: "50", largestEscrowRaw: "200",
    });
    expect(b.withheld).toEqual({ ours: 0, buyers: 0, undecodable: 0 });
    for (const q of [K1, K1 + " ", upper(K1).slice(2), ss58Of("made k1")]) expect(sourcesFor(b, q), q).toBe(b.rows[0]!.sources);
  });
  it("refuses an undecodable entry in the set of ours without printing it, and withholds an undecodable buyer that also mined", () => {
    const bad63 = D64.slice(1);
    for (const call of [
      () => boardOf([block(1, open("c1", K1, K2))], "rec", new Set([bad63])),
      () => minerBoard(fixture, new Set([bad63])),
    ]) {
      let msg = "";
      try { call(); } catch (e) { msg = String(e); }
      expect(msg).toContain("the list of ours holds a value that is not an account the board reads");
      expect(msg.includes(bad63)).toBe(false);
    }
    const b = boardOf([block(1, open("c1", bad63, K3), open("c2", K2, bad63 + " "), open("c3", K2, bad63))], "rec", NONE);
    expect([b.rows.map((r) => ({ miner: r.miner, distinctPayers: r.distinctPayers })), b.withheld]).toEqual([
      [{ miner: K2, distinctPayers: 1 }],
      { ours: 0, buyers: 1, undecodable: 0 },
    ]);
    expect((JSON.stringify(b) + renderBoard(b)).toLowerCase().includes(bad63)).toBe(false);
  });
});
