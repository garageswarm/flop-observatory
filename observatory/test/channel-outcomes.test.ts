import { test, onTestFinished, vi } from "vitest";
import assert from "node:assert/strict";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readBlocks } from "../src/channel-cost/index.js";
import { blake2b } from "../src/hash/blake2b.js";
import { twox128 } from "../src/scale/storage-key.js";
import { CHANNELS_PREFIX, channelOfKey, outcomeOf, readChannelOutcome, renderOutcomes } from "../src/channel-cost/outcomes.js";

// Three saved recordings of one runtime: a settlement at block 1064136, and an opening and a timeout that share block 1064137.
const bundles = new URL("../fixtures/testnet-1014049-note/bundles/", import.meta.url).pathname;
const settle = join(bundles, "settle-1064136");
const open = join(bundles, "open-1064137");
const timeout = join(bundles, "timeout-1064137");
// Each folder's channel, from the key its channel list asks for (the last 32 bytes of a Blake2_128Concat key).
const channelOf = (dir: string): string =>
  "0x" + JSON.parse(readFileSync(join(dir, "lists", "channel.json"), "utf8")).calls[0].params[0].slice(-64);
const ids = { settle: channelOf(settle), open: channelOf(open), timeout: channelOf(timeout) };

function copyBundle(source: string) {
  const dir = mkdtempSync(join(tmpdir(), "channel-outcomes-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  cpSync(source, dir, { recursive: true });
  return dir;
}

function setAnswer(dir: string, name: string, seq: number, value: unknown) {
  const run = join(dir, "runs", name);
  const file = join(run, "tape.jsonl");
  const lines = readFileSync(file, "utf8").trimEnd().split("\n");
  const row = JSON.parse(lines[seq + 1]!);
  row.answer.result = value;
  lines[seq + 1] = JSON.stringify(row);
  writeFileSync(file, lines.join("\n") + "\n");
  writeFileSync(join(run, "SHA256SUMS"), ["run.json", "tape.jsonl"].map((n) =>
    createHash("sha256").update(readFileSync(join(run, n))).digest("hex") + "  " + n + "\n").join(""));
}

test("the channel key prefix is twox128 of ComputeChannel then of Channels, and a key names its channel only when its hash part matches", () => {
  const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");
  assert.equal(CHANNELS_PREFIX, "0x" + hex(twox128(Buffer.from("ComputeChannel"))) + hex(twox128(Buffer.from("Channels"))));
  const id = ids.open.slice(2);
  const key = CHANNELS_PREFIX + hex(blake2b(Buffer.from(id, "hex"), 16)) + id;
  assert.equal(channelOfKey(key), ids.open);
  assert.equal(channelOfKey(key.slice(0, 66) + "00".repeat(16) + id), null);
  assert.equal(channelOfKey("0x" + "00".repeat(32) + key.slice(66)), null);
  assert.equal(channelOfKey(key.slice(0, -2)), null);
});

test("an opening and a timeout in the same block each keep their own channel's outcome", () => {
  const o = readChannelOutcome(open), t = readChannelOutcome(timeout);
  assert.deepEqual([o.bundle, o.height, o.runtime, o.channelStorage, o.status, o.extrinsic],
    ["open-1064137", 1064137, "flop-testnet 1014049", "present", "opened", 3]);
  assert.deepEqual([t.bundle, t.height, t.runtime, t.channelStorage, t.status, t.extrinsic],
    ["timeout-1064137", 1064137, "flop-testnet 1014049", "present", "timed out", 8]);
  // The shared block holds both outcomes, so a block level test would hide the opening.
  const [block] = readBlocks(open);
  const kinds = block!.events.filter((e) => e.pallet === "ComputeChannel").map((e) => e.event);
  assert.ok(kinds.includes("ChannelOpened") && kinds.includes("TimedOutRefunded"));
});

test("the settled row is its own channel's settlement, not the other settlements in its block", () => {
  const s = readChannelOutcome(settle);
  assert.deepEqual([s.bundle, s.height, s.runtime, s.channelStorage, s.status, s.extrinsic],
    ["settle-1064136", 1064136, "flop-testnet 1014049", "present", "settled", 3]);
  const [block] = readBlocks(settle);
  const others = block!.events.filter((e) => e.event === "Settled" && e.fields.channel_id !== ids.settle)
    .map((e) => (e.phase.fields as number));
  assert.deepEqual(others, [8, 9, 11]);
});

test("a channel with no outcome event in the block stays UNKNOWN", () => {
  const [block] = readBlocks(open);
  const none = outcomeOf(block!.events, "0x" + "11".repeat(32));
  assert.deepEqual([none.status, none.extrinsic], ["UNKNOWN", null]);
  assert.match(none.reason!, /no opened, settled or timed out event/);
  // An event that names the channel but is no outcome (the opening's calibration snapshot) gives no status of its own.
  const events = block!.events.filter((e) => !(e.event === "ChannelOpened" && e.fields.channel_id === ids.open));
  assert.equal(outcomeOf(events, ids.open).status, "UNKNOWN");
  assert.equal(outcomeOf(block!.events, ids.open).status, "opened");
});

test("a null channel storage answer is UNKNOWN, never 0, and invents no status", () => {
  const copy = copyBundle(open);
  setAnswer(copy, "channel", 1, null);
  const row = readChannelOutcome(copy);
  assert.equal(row.channelStorage, "UNKNOWN");
  assert.ok(row.reasons.some((r) => /channel tape seq 1 answered null/.test(r)));
  // The status still comes from the opening event alone.
  assert.deepEqual([row.status, row.extrinsic], ["opened", 3]);
  const text = renderOutcomes([row]);
  assert.match(text, /\| UNKNOWN \|/);
  assert.doesNotMatch(text, /\| 0 \|/);
});

test("the side by side view prints no channel id and sends the miners online question to the explorer", () => {
  const rows = [settle, open, timeout].map((d) => readChannelOutcome(d));
  const text = renderOutcomes(rows), json = JSON.stringify(rows);
  for (const id of Object.values(ids)) {
    for (const out of [text, json]) {
      assert.ok(!out.includes(id.slice(2, 10)), "channel id prefix printed");
    }
  }
  assert.ok(!/[0-9a-f]{64}/.test(text + json));
  assert.deepEqual(text.split("\n").slice(2, 5), [
    "| settle-1064136 | 1064136 | flop-testnet 1014049 | present | settled at extrinsic 3 |",
    "| open-1064137 | 1064137 | flop-testnet 1014049 | present | opened at extrinsic 3 |",
    "| timeout-1064137 | 1064137 | flop-testnet 1014049 | present | timed out at extrinsic 8 |",
  ]);
  assert.match(text, /https:\/\/testnet\.flopscan\.io\//);
  // The README shows the same three rows under its own example command.
  const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");
  const section = readme.slice(readme.indexOf("## Channel outcomes side by side"));
  for (const row of text.split("\n").slice(0, 5)) assert.ok(section.includes(row), row);
  assert.ok(section.includes("node dist/cli.js channel-outcomes --recordings fixtures/testnet-1014049-note/bundles/settle-1064136 " +
    "--recordings fixtures/testnet-1014049-note/bundles/open-1064137 --recordings fixtures/testnet-1014049-note/bundles/timeout-1064137"));
  assert.doesNotMatch(text, /official total|cutoff|voucher price|owed|refund|eligib/i);
});

// The command line, run in this process: src/cli.ts runs as it loads, so each run loads it fresh with the
// arguments set, and process.exit, stdout and stderr are recorded, not acted on. No child process.
async function cli(...args: string[]) {
  const saved = process.argv, out: string[] = [], err: string[] = [], exits: number[] = [];
  process.argv = [saved[0]!, "cli.js", ...args];
  const exit = vi.spyOn(process, "exit").mockImplementation(((c?: number) => { exits.push(c ?? 0); }) as never);
  const so = vi.spyOn(process.stdout, "write").mockImplementation(((t: unknown) => { out.push(String(t)); return true; }) as never);
  const se = vi.spyOn(process.stderr, "write").mockImplementation(((t: unknown) => { err.push(String(t)); return true; }) as never);
  try { vi.resetModules(); await import("../src/cli.js"); await new Promise((r) => setImmediate(r)); }
  finally { process.argv = saved; exit.mockRestore(); so.mockRestore(); se.mockRestore(); }
  return { out: out.join(""), err: err.join(""), exits };
}

test("channel-outcomes reads each recording folder given, in order, as text or JSON", async () => {
  const args = ["channel-outcomes", "--recordings", settle, "--recordings", open, "--recordings", timeout];
  const rows = [settle, open, timeout].map((d) => readChannelOutcome(d));
  const text = await cli(...args), json = await cli(...args, "--format", "json");
  assert.deepEqual([text.exits, json.exits], [[], []], text.err + json.err);
  assert.equal(text.out, renderOutcomes(rows) + "\n");
  assert.deepEqual(JSON.parse(json.out), JSON.parse(JSON.stringify(rows)));
  const other = await cli(...args, "--network", "devnet");
  assert.equal(other.exits[0], 2);
  assert.match(other.err, /channel-outcomes reads testnet recordings only/);
});

test("the instrument cell is the descriptor source for the one role asked, at the recorded block", () => {
  assert.deepEqual([readChannelOutcome(settle, "buyer").instrument, readChannelOutcome(settle, "miner").instrument],
    ["Agent", "MinerInferenceFee"]);
  // No role asked: no instrument cell at all.
  assert.equal(Object.hasOwn(readChannelOutcome(settle), "instrument"), false);
  // Only the two parties of a channel are roles.
  assert.throws(() => readChannelOutcome(settle, 0 as never), /role must be buyer or miner/);
  // An opening has no settlement, so no issuance to label.
  const o = readChannelOutcome(open, "buyer");
  assert.equal(o.instrument, "UNKNOWN");
  assert.ok(o.reasons.some((r) => /instrument: no settlement of the recorded channel in this block/.test(r)), o.reasons.join("; "));
});

test("a descriptor for another instrument is not the label, and a missing target read leaves the cell UNKNOWN", () => {
  const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");
  const prefix = "0x" + hex(twox128(Buffer.from("Ledger"))) + hex(twox128(Buffer.from("Instruments")));
  const [block] = readBlocks(settle);
  // The settlement extrinsic issues two instruments, one to each party of the recorded channel.
  const issued = block!.events.filter((e) => e.pallet === "Ledger" && e.event === "Issued" && e.phase.fields === 3)
    .map((e) => String(e.fields.instrument).slice(2));
  assert.equal(new Set(issued).size, 2);
  const labels = { buyer: "Agent", miner: "MinerInferenceFee" };
  const lost: string[] = [];
  for (const asset of issued) {
    const copy = copyBundle(settle);
    const tape = readFileSync(join(copy, "runs", "voucher-instruments", "tape.jsonl"), "utf8").trimEnd().split("\n").slice(1).map((l) => JSON.parse(l));
    const reads = tape.filter((r) => r.request.params[0].startsWith(prefix) && r.request.params[1] === block!.hash);
    const target = reads.filter((r) => r.request.params[0].endsWith(asset));
    assert.equal(target.length, 1);
    assert.ok(reads.some((r) => !r.request.params[0].endsWith(asset) && typeof r.answer.result === "string"),
      "the tape also holds a descriptor for another instrument");
    setAnswer(copy, "voucher-instruments", target[0].seq, null);
    for (const role of ["buyer", "miner"] as const) {
      const row = readChannelOutcome(copy, role);
      assert.deepEqual([row.status, row.extrinsic], ["settled", 3]);
      if (row.instrument === "UNKNOWN") {
        lost.push(role);
        assert.ok(row.reasons.some((r) => /^instrument: /.test(r)), row.reasons.join("; "));
      } else assert.equal(row.instrument, labels[role]);
    }
  }
  // Each missing target read loses exactly its own role's label.
  assert.deepEqual(lost.sort(), ["buyer", "miner"]);
});

test("channel-outcomes --role adds the instrument column for that role and refuses any other role", async () => {
  const args = ["channel-outcomes", "--recordings", settle, "--recordings", open, "--recordings", timeout];
  const rows = [settle, open, timeout].map((d) => readChannelOutcome(d, "buyer"));
  const text = await cli(...args, "--role", "buyer");
  assert.deepEqual(text.exits, [], text.err);
  assert.equal(text.out, renderOutcomes(rows) + "\n");
  assert.deepEqual(text.out.split("\n").slice(0, 5), [
    "| recording | height | runtime | channel storage | status | instrument (buyer) |",
    "|---|---|---|---|---|---|",
    "| settle-1064136 | 1064136 | flop-testnet 1014049 | present | settled at extrinsic 3 | Agent |",
    "| open-1064137 | 1064137 | flop-testnet 1014049 | present | opened at extrinsic 3 | UNKNOWN |",
    "| timeout-1064137 | 1064137 | flop-testnet 1014049 | present | timed out at extrinsic 8 | UNKNOWN |",
  ]);
  const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");
  const section = readme.slice(readme.indexOf("## Channel outcomes side by side"));
  for (const row of text.out.split("\n").slice(0, 5)) assert.ok(section.includes(row), row);
  const bad = await cli(...args, "--role", "validator");
  assert.equal(bad.exits[0], 2);
  assert.match(bad.err, /--role takes buyer or miner/);
});
