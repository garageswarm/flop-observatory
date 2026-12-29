// Strict finality matches a recorded block only through parent links walked down from the reported
// finalized head. These recordings are copies of the shipped ones with synthetic heads and headers.
import { createHash } from "node:crypto";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import { readStrictOutcome, recordedEventOf } from "../src/channel-cost/outcomes.js";
import { type CostEvent, readBlocks, readFinalityWindow } from "../src/channel-cost/recordings.js";
import { feedText } from "../src/feed.js";
import { strictBoard } from "../src/miner-board.js";
import { requestListText } from "../src/recording-reader.js";
import { canonicalJson } from "../src/store.js";
import { UPGRADE_KEYS } from "../src/upgrade-watch.js";
import { DEVNET_GENESIS } from "../src/status.js";
import { accepted } from "./helpers/accepted.js";

const SETTLE = new URL("../fixtures/testnet-1014049-note/bundles/settle-1064136/", import.meta.url).pathname;
const WINDOW = new URL("../fixtures/testnet-1014040-window/", import.meta.url).pathname;
const HEIGHT = 1064136;
const hashOf = (label: string) => "0x" + createHash("sha256").update(label).digest("hex");
const BLOCK = readFinalityWindow(SETTLE).blocks[0]!.hash;
const sha = (text: string) => createHash("sha256").update(text).digest("hex");

interface Call { method: string; params: unknown[]; result: unknown }

function copy(source: string): string {
  const dir = mkdtempSync(join(tmpdir(), "strict-window-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  cpSync(source, dir, { recursive: true });
  return dir;
}

function writeRun(dir: string, name: string, calls: readonly Call[]) {
  const list = requestListText(calls.map(({ method, params }) => ({ method, params, why: "A synthetic read." })));
  const tape = [{ schema: "flop-observatory/tape@0" }, ...calls.map((c, seq) =>
    ({ answer: { result: c.result }, request: { kind: "rpc", method: c.method, params: c.params }, seq }))]
    .map((row) => canonicalJson(row) + "\n").join("");
  const run = feedText({
    schema: "flop-observatory/record-run@0", started_at: "2026-12-08T04:00:00.000Z", ended_at: "2026-12-08T04:00:01.000Z",
    source_sha: null, endpoint: "rpc wss://testnet.flop.network", request_list_sha256: sha(list),
    calls: { asked: calls.length, answered: calls.length, failed: 0 }, exit_code: 0, exit_reason: "synthetic",
  });
  const folder = join(dir, "runs", name);
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(dir, "lists", name + ".json"), list);
  writeFileSync(join(folder, "run.json"), run);
  writeFileSync(join(folder, "tape.jsonl"), tape);
  writeFileSync(join(folder, "SHA256SUMS"), `${sha(run)}  run.json\n${sha(tape)}  tape.jsonl\n`);
}

/** Change the recorded answers in place, keeping each run's sums true. */
function rewrite(dir: string, change: (method: string, params: unknown[], result: unknown) => unknown) {
  for (const name of readdirSync(join(dir, "runs"))) {
    const folder = join(dir, "runs", name);
    const before = readFileSync(join(folder, "tape.jsonl"), "utf8");
    const rows = before.trimEnd().split("\n").map((line, i) => {
      if (i === 0) return line;
      const row = JSON.parse(line);
      row.answer.result = change(row.request.method, row.request.params, row.answer.result);
      return canonicalJson(row);
    });
    const tape = rows.join("\n") + "\n";
    if (tape === before) continue;
    writeFileSync(join(folder, "tape.jsonl"), tape);
    writeFileSync(join(folder, "SHA256SUMS"), `${sha(readFileSync(join(folder, "run.json"), "utf8"))}  run.json\n${sha(tape)}  tape.jsonl\n`);
  }
}

const header = (height: number, parentHash: string) => ({ number: "0x" + height.toString(16), parentHash });

interface Chain {
  /** The reported finalized head, or null for a recording that reports none. */
  head: string | null;
  headers: Record<string, unknown>;
  /** A height for the recorded block in place of its own. */
  blockHeight?: number;
  /** What the recorded header of the block answers in place of itself. */
  blockHeader?: (real: Record<string, unknown>) => unknown;
}

/** The settlement block under a synthetic head, with only the headers given recorded for the walk. */
function matched({ head, headers, blockHeight, blockHeader }: Chain) {
  const dir = copy(SETTLE);
  const genesis = JSON.parse(readFileSync(join(dir, "runs", "anchor", "tape.jsonl"), "utf8").split("\n")[1]!).answer.result;
  for (const name of ["anchor", "head-header"]) {
    rmSync(join(dir, "runs", name), { recursive: true });
    rmSync(join(dir, "lists", name + ".json"));
  }
  writeRun(dir, "anchor", [{ method: "chain_getBlockHash", params: [0], result: genesis },
    ...(head === null ? [] : [{ method: "chain_getFinalizedHead", params: [], result: head }])]);
  const walk = Object.entries(headers).map(([hash, result]) => ({ method: "chain_getHeader", params: [hash], result }));
  if (walk.length > 0) writeRun(dir, "walk", walk);
  if (blockHeight !== undefined) {
    rewrite(dir, (method, params, result) => method === "chain_getHeader" && params[0] === BLOCK
      ? { ...(result as object), number: "0x" + blockHeight.toString(16) } : result);
  }
  if (blockHeader !== undefined) {
    rewrite(dir, (method, params, result) => method === "chain_getHeader" && params[0] === BLOCK
      ? blockHeader(result as Record<string, unknown>) : result);
  }
  const window = readFinalityWindow(dir);
  return { match: window.blocks[0]!.atOrUnderFinalizedHead, reason: window.blocks[0]!.reason, observation: window.observation };
}

const one = hashOf("one");
const two = hashOf("two");
/** A head three above the block, through two recorded headers. */
const three = (mid: unknown = header(HEIGHT + 2, one), low: unknown = header(HEIGHT + 1, BLOCK)): Chain =>
  ({ head: two, headers: { [two]: header(HEIGHT + 3, hashOf("mid")), [hashOf("mid")]: mid, [one]: low } });

describe("a block is matched only by the header chain from the reported finalized head", () => {
  it("matches the head itself, a direct child's parent and a longer chain", () => {
    expect(matched({ head: BLOCK, headers: {} }).match).toBe(true);
    expect(matched({ head: two, headers: { [two]: header(HEIGHT + 1, BLOCK) } }).match).toBe(true);
    expect(matched(three()).match).toBe(true);
  });

  it("says no when the chain passes through another block, or the head is below it", () => {
    const fork = matched(three(undefined, header(HEIGHT + 1, hashOf("sibling"))));
    const off = `recorded header chain from the reported finalized head does not pass through block ${HEIGHT}`;
    expect([fork.match, fork.reason]).toEqual([false, off]);
    const below = matched({ head: two, headers: { [two]: header(HEIGHT - 1, one) } });
    expect([below.match, below.reason]).toEqual([false, off]);
  });

  it("knows nothing below a header that is absent or does not read", () => {
    const broken = [
      null, "header", [header(HEIGHT + 2, one)], {}, { number: "0x103cca" }, { parentHash: one },
      { number: "0x0103cca", parentHash: one }, { number: "1064138", parentHash: one }, { number: 1064138, parentHash: one },
      header(HEIGHT + 1, one), header(HEIGHT + 2, "0x" + one.slice(2).toUpperCase()), header(HEIGHT + 2, "0X" + one.slice(2)), header(HEIGHT + 2, one.slice(0, 40)),
    ];
    for (const mid of broken) {
      const got = matched(three(mid));
      expect([got.match, got.reason], JSON.stringify(mid)).toEqual([null, `no recorded header chain from the reported finalized head down to block ${HEIGHT}`]);
    }
    const absent = matched({ head: two, headers: { [two]: header(HEIGHT + 3, one) } });
    expect(absent.match).toBe(null);
  });

  it("takes no parent link that is not a lowercase block hash, even to the block itself", () => {
    expect(matched(three(undefined, header(HEIGHT + 1, "0x" + BLOCK.slice(2).toUpperCase()))).match).toBe(null);
  });

  it("knows nothing without a reported head whose own header reads", () => {
    const none = matched({ head: null, headers: {} });
    const down = `no recorded header chain from the reported finalized head down to block ${HEIGHT}`;
    expect([none.match, none.reason, none.observation.finalizedHead]).toEqual([null, down, { height: "UNKNOWN", hash: "UNKNOWN" }]);
    const badParents = ["0x" + "AB".repeat(32), "short", "0X" + one.slice(2), 7, null].map((p) => ({ number: "0x103cc9", parentHash: p }));
    for (const own of [undefined, null, "header", { number: "0x103cc8" }, ...badParents]) {
      const got = matched({ head: two, headers: own === undefined ? {} : { [two]: own } });
      expect([got.match, got.reason, got.observation.finalizedHead], JSON.stringify(own)).toEqual([null, down, { height: "UNKNOWN", hash: two }]);
    }
    expect(matched({ head: "not a hash <b>", headers: {} }).observation.finalizedHead.hash).toBe("UNKNOWN");
  });

  it("does not match the head itself when its own header does not read", () => {
    for (const parentHash of ["0x" + "AB".repeat(32), "short", undefined]) {
      const got = matched({ head: BLOCK, headers: {}, blockHeader: (real) => ({ ...real, parentHash }) });
      expect([got.match, got.observation.finalizedHead], String(parentHash)).toEqual([null, { height: "UNKNOWN", hash: BLOCK }]);
    }
  });

  it("reads the block's place from the recorded block when its header does not give one", () => {
    const unreadable = [
      () => "not an object", () => [], () => ({ parentHash: one }), () => ({ number: "1064136", parentHash: one }),
      () => ({ number: HEIGHT, parentHash: one }), () => ({ number: "0x0103cc8", parentHash: one }),
    ];
    for (const blockHeader of unreadable) {
      const itself = accepted(() => matched({ head: BLOCK, headers: {}, blockHeader }));
      expect([itself.match, itself.observation.finalizedHead.height], String(blockHeader)).toEqual([null, "UNKNOWN"]);
      expect(matched({ head: two, headers: { [two]: header(HEIGHT + 1, BLOCK) }, blockHeader }).match, String(blockHeader)).toBe(true);
    }
  });

  it("gives height 0 a match only under a head at height 0", () => {
    const zero = "0x" + "00".repeat(32);
    expect(matched({ head: BLOCK, headers: {}, blockHeight: 0 }).match).toBe(true);
    expect(matched({ head: two, headers: { [two]: header(1, BLOCK) }, blockHeight: 0 }).match).toBe(null);
    expect(matched({ head: two, headers: { [two]: header(2, one), [one]: header(1, zero) }, blockHeight: 0 }).match).toBe(null);
    expect(matched({ head: two, headers: { [two]: header(2, BLOCK) }, blockHeight: 1 }).match).toBe(true);
  });
});

describe("the strict reader takes no recording it cannot trust", () => {
  const PARENT = "0x515df9510db3a2e22083c6b8be530ca12cee49d67ee6096805339f8f6f";
  const events = readFileSync(join(SETTLE, "runs", "block", "tape.jsonl"), "utf8").trimEnd().split("\n").slice(1)
    .map((line) => JSON.parse(line).request).find((r) => r.method === "state_getStorage").params[0] as string;
  const changed = (method: string, when: (params: unknown[]) => boolean, to: (result: unknown) => unknown) => {
    const dir = copy(SETTLE);
    rewrite(dir, (m, params, result) => m === method && when(params) ? to(result) : result);
    return () => readFinalityWindow(dir);
  };
  const added = (...calls: Call[]) => {
    const dir = copy(SETTLE);
    writeRun(dir, "extra", calls);
    return () => readFinalityWindow(dir);
  };
  const text = (s: string) => Buffer.from([s.length << 2, ...Buffer.from(s)]).toString("hex");
  const upgrade = (version: number, name: string) => {
    const compact = Buffer.alloc(4);
    compact.writeUInt32LE(version * 4 + 2);
    return "0x" + compact.toString("hex") + text(name);
  };
  const other = hashOf("elsewhere");

  it("refuses a runtime that is not the testnet's, or one the parent's record disagrees with", () => {
    // A reviewed runtime of another network, under that network's genesis.
    const dir = copy(SETTLE);
    rewrite(dir, (m, params, result) => m === "chain_getBlockHash" && params[0] === 0 ? DEVNET_GENESIS
      : m === "state_getStorage" && params[0] === UPGRADE_KEYS.lastRuntimeUpgrade && params[1] === BLOCK ? upgrade(1014038, "tzkv-runtime")
      : result);
    expect(() => readFinalityWindow(dir)).toThrow("strict finality requires a testnet recording");
    expect(changed("state_getRuntimeVersion", (p) => String(p[0]).startsWith(PARENT.slice(0, 20)),
      (r) => ({ ...(r as object), specVersion: 1 }))).toThrow("recorded parent runtime version disagrees with LastRuntimeUpgrade");
  });

  it("refuses metadata that conflicts, and a read that does not name its block", () => {
    const version = { specName: "flop-testnet", specVersion: 1014049 };
    expect(added({ method: "state_getMetadata", params: [other], result: "0x00" },
      { method: "state_getRuntimeVersion", params: [other], result: version })).toThrow("conflicting runtime metadata");
    expect(added({ method: "state_getMetadata", params: [other], result: "0x00" })).toThrow("conflicting runtime metadata");
    expect(added({ method: "state_getMetadata", params: [], result: "0x00" })).toThrow("a metadata read takes one block hash");
    expect(added({ method: "state_getStorage", params: [events], result: "0x00" })).toThrow("an event read takes a key and a block hash");
    expect(added({ method: "state_getStorage", params: [events, "0xAB"], result: "0x00" })).toThrow("invalid recorded block hash");
  });

  it("refuses a folder with no recorded events", () => {
    const dir = copy(SETTLE);
    rmSync(join(dir, "runs", "block"), { recursive: true });
    rmSync(join(dir, "lists", "block.json"));
    expect(() => readFinalityWindow(dir)).toThrow("no recorded event vectors");
  });
});

describe("the recorded event needs the channel read at the recorded block", () => {
  it("is UNKNOWN when the channel was read only at another block", () => {
    const dir = copy(SETTLE);
    const reads = readFileSync(join(dir, "runs", "channel", "tape.jsonl"), "utf8").trimEnd().split("\n").slice(1)
      .map((line) => JSON.parse(line)).map((r) => ({ method: r.request.method, params: r.request.params, result: r.answer.result }));
    const elsewhere = reads.filter((c) => c.params[1] !== BLOCK);
    expect(elsewhere).toHaveLength(1);
    expect(readStrictOutcome(dir).recordedEvent).toBe("Settled");
    writeRun(dir, "channel", elsewhere);
    const row = readStrictOutcome(dir);
    expect(row.recordedEvent).toBe("UNKNOWN");
    expect(row.reasons).toContain("the channel was not read at the recorded block");
  });
});

describe("a window the default view refuses is still counted block by block", () => {
  const thirdHash = "0xb68d34333495538a5b7d16092dcd760a205973f7eff92539484831cca379ada0";

  function forkWindow() {
    const forked = copy(WINDOW);
    rewrite(forked, (method, params, result) => method === "chain_getHeader" && params[0] === thirdHash
      ? { ...(result as object), parentHash: hashOf("fork") } : result);
    return forked;
  }

  it("counts 600 linked blocks with the original head", () => {
    const whole = strictBoard(WINDOW);
    expect(whole.headerMatch).toEqual({ linked: 600, notLinked: 0, noChain: 0 });
  });

  it("checks the third block hash at height 304226 against the recording", () => {
    const third = readFinalityWindow(WINDOW).blocks[2]!.hash;
    expect(third).toBe(thirdHash);
  });

  it("refuses the recorded parent hash mismatch at the fork", () => {
    const forked = forkWindow();
    expect(() => readBlocks(forked)).toThrow("recorded parent hash mismatch");
  });

  it("counts 598 linked blocks, one mismatch and one unchained block at the fork", () => {
    const forked = forkWindow();
    expect(strictBoard(forked).headerMatch).toEqual({ linked: 598, notLinked: 1, noChain: 1 });
  });

  it("counts 600 unchained blocks and reports unknown matches without a readable head", () => {
    const forked = forkWindow();
    rewrite(forked, (method, _params, result) => method === "chain_getFinalizedHead" ? "0x" : result);
    expect(strictBoard(forked).headerMatch).toEqual({ linked: "UNKNOWN", notLinked: "UNKNOWN", noChain: 600 });
  });

  it("counts every recorded read of a block", () => {
    const dir = copy(SETTLE);
    const read = readFileSync(join(dir, "runs", "block", "tape.jsonl"), "utf8").trimEnd().split("\n").slice(1)
      .map((line) => JSON.parse(line)).find((r) => r.request.method === "state_getStorage");
    writeRun(dir, "again", [{ method: read.request.method, params: read.request.params, result: read.answer.result }]);
    const board = strictBoard(dir);
    expect([board.span.blocks, board.headerMatch]).toEqual([2, { linked: "UNKNOWN", notLinked: "UNKNOWN", noChain: 2 }]);
    expect(() => readStrictOutcome(dir)).toThrow("expected one recorded block, found 2");
  });

  it("counts exactly, a 0 too, once one block is judged", () => {
    const dir = copy(SETTLE), head = strictBoard(dir).finality.finalizedHead.hash;
    rewrite(dir, (method, params, result) => method === "chain_getHeader" && params[0] === head
      ? { ...(result as object), number: "0x1" } : result);
    expect(strictBoard(dir).headerMatch).toEqual({ linked: 0, notLinked: 1, noChain: 0 });
  });
});

describe("the recorded event is the block's one outcome event for the channel", () => {
  const channel = hashOf("channel");
  const event = (name: string, channelId = channel, pallet = "ComputeChannel"): CostEvent =>
    ({ index: 0, pallet, event: name, phase: { variant: "ApplyExtrinsic", fields: 1 }, fields: { channel_id: channelId } });

  it("names it when there is exactly one, and is UNKNOWN for none or several", () => {
    for (const name of ["ChannelOpened", "Settled", "TimedOutRefunded"]) {
      expect(recordedEventOf([event("CapacityReservationRateSet"), event(name), event("Settled", hashOf("other"))], channel)).toBe(name);
    }
    for (const events of [
      [], [event("Settled", hashOf("other"))], [event("Settled", channel, "Balances")],
      [event("Settled"), event("Settled")], [event("ChannelOpened"), event("TimedOutRefunded")],
    ]) expect(recordedEventOf(events, channel)).toBe("UNKNOWN");
  });
});
