import { view, type CostBlock } from "../src/channel-cost/index.js";
import { boardOf } from "../src/miner-board.js";
import { readFileSync } from "node:fs";
import { TESTNET_GENESIS } from "../src/network-profile.js";
import { NATIVE_TOKEN_DECIMALS } from "../src/units.js";
import { REVIEWED } from "../src/scale/shape.js";
import { afterEach, expect, it, vi } from "vitest";
import { NEXT_FEE_MULTIPLIER_KEY } from "../src/channel-cost/recordings.js";
import { feeLevel, feeRows, multiplierRead, renderFeeLevel, units } from "../src/fee-level.js";
import { eventsInBlock } from "../src/extrinsic-events.js";
import * as bundles from "../src/payment-check.js";
import * as scale from "../src/scale/block.js";
import { twox128 } from "../src/scale/storage-key.js";
import { defaultPlanner } from "../src/record-payment.js";
import type { AnsweredCall } from "../src/recording-reader.js";
import { UPGRADE_KEYS } from "../src/upgrade-watch.js";

const fixture = new URL("../fixtures/payment-456258-with-channel", import.meta.url).pathname;
const source = bundles.paymentCalls(fixture);
const meta = source.calls.find(c => c.method === "state_getMetadata")!;
const parent = String(meta.params[0]);
const child = String(source.calls.find(c => c.method === "chain_getBlockHash" && c.params[0] === 456258)!.result);
const key = NEXT_FEE_MULTIPLIER_KEY;
function read(value: unknown, at = parent): AnsweredCall {
  return { ...meta, method: "state_getStorage", params: [key, at], why: "NextFeeMultiplier", result: value, seq: 2 };
}
function use(calls: AnsweredCall[]) {
  vi.spyOn(bundles, "paymentCalls").mockReturnValue({ ...source, calls });
}
afterEach(() => vi.restoreAllMocks());

it("derives the plain storage key and asks for the parent's metadata, version, multiplier and marker", () => {
  const derived = Buffer.concat(["TransactionPayment", "NextFeeMultiplier"].map(s => twox128(Buffer.from(s))));
  expect(key).toBe("0x" + derived.toString("hex"));
  expect(defaultPlanner.parentMetadata(parent).map(c => [c.method, ...c.params])).toEqual([
    ["state_getMetadata", parent], ["state_getRuntimeVersion", parent], ["state_getStorage", key, parent],
    ["state_getStorage", UPGRADE_KEYS.lastRuntimeUpgrade, parent],
  ]);
});
it("replays a legacy bundle with observed fees and an unknown multiplier", () => {
  const text = renderFeeLevel(feeLevel(fixture));
  expect(text).toContain("Fee multiplier: UNKNOWN (no exact-parent read)");
  expect(text).toContain("fee including tip 0.022330119995775788 FLOP");
  expect(text).toContain("ComputeChannel.settle: UNKNOWN");
  expect(text).toContain("block-456258 seq 2");
  const older = new URL("../fixtures/payment-318078", import.meta.url).pathname;
  expect(feeLevel(older).multiplier).toBe("UNKNOWN (no exact-parent read)");
});
it("keeps a recorded null unknown without applying the storage default", () => {
  use([...source.calls, read(null)]);
  const decoder = vi.spyOn(scale, "decodeStorageValue");
  expect(feeLevel(fixture).multiplier).toContain("UNKNOWN (null");
  expect(decoder).not.toHaveBeenCalled();
});
it("decodes 16 recorded zero bytes at the exact parent through the reviewed storage door", () => {
  use([...source.calls, read("0x" + "00".repeat(16))]);
  expect(feeLevel(fixture).multiplier).toBe("0 (raw 0, " + meta.attemptName + " seq 2)");
});
it.each([0n, 1n, 1000000000000000000n, 123456789012345678910n])("formats an admitted FixedU128 exactly (%s)", value => {
  const buf = Buffer.alloc(16);
  buf.writeBigUInt64LE(value & ((1n << 64n) - 1n));
  buf.writeBigUInt64LE(value >> 64n, 8);
  use([...source.calls, read("0x" + buf.toString("hex"))]);
  // T2 contract double. The preceding test exercises the unmodified production admission rule.
  const decode = vi.spyOn(scale, "decodeStorageValue").mockImplementation(input => {
    expect(Buffer.from(input.answer!)).toEqual(buf);
    expect(input).toMatchObject({ pallet: "TransactionPayment", entry: "NextFeeMultiplier", keys: [] });
    return { decoded: true, stored: true, value: value.toString(), reviewed: { ...sourceShape } };
  });
  const report = feeLevel(fixture);
  const expected = new Map([[0n, "0"], [1n, "0.000000000000000001"], [1000000000000000000n, "1"], [123456789012345678910n, "123.45678901234567891"]]);
  expect(report.multiplier).toBe(expected.get(value) + " (raw " + value + ", " + meta.attemptName + " seq 2)");
  expect(report.rows.length).toBeGreaterThan(0);
  expect(decode).toHaveBeenCalledOnce();
});
const sourceShape = REVIEWED.find(r => r.specVersion === 1014042 && r.specName === "flop-testnet")!;
it("refuses a child read even alongside a different exact parent value", () => {
  const childRead = read("0x" + "02".repeat(16), child);
  expect(() => multiplierRead([childRead], parent)).toThrow(/exact storage key/);
  expect(() => multiplierRead([childRead, read("0x" + "01".repeat(16))], parent)).toThrow(/ambiguous/);
});
it("refuses duplicate, conflicting, substituted, truncated and trailing answers", () => {
  expect(() => multiplierRead([read(null), read(null)], parent)).toThrow(/ambiguous/);
  expect(() => multiplierRead([read(null), read("0x" + "01".repeat(16))], parent)).toThrow(/ambiguous/);
  expect(() => multiplierRead([{ ...read(null), params: [child, parent] }], parent)).toThrow(/exact storage key/);
  for (const size of [0, 15, 17]) expect(() => multiplierRead([read("0x" + "01".repeat(size))], parent)).toThrow(/16 recorded bytes/);
});
it("rejects a foreign genesis and a disagreement between marker and parent runtime", () => {
  use(source.calls.map(c => c.method === "chain_getBlockHash" && c.params[0] === 0 ? { ...c, result: parent } : c));
  expect(() => feeLevel(fixture)).toThrow(/testnet genesis/);
  use(source.calls.map(c => c.method === "state_getRuntimeVersion" && c.params[0] === parent ? { ...c, result: { specName: "flop-testnet", specVersion: 1 } } : c));
  expect(() => feeLevel(fixture)).toThrow(/parent runtime/);
});
it("retains independently observed fees when the block body is missing", () => {
  use(source.calls.filter(c => c.method !== "chain_getBlock"));
  const report = feeLevel(fixture);
  expect(report.rows.length).toBeGreaterThan(0);
  expect(renderFeeLevel(report)).toContain("ComputeChannel.force_open: UNKNOWN (missing block body)");
});

const signer = "0x" + "ab".repeat(32);
const phase = { variant: "ApplyExtrinsic", fields: 0 };
const fee = { index: 4, phase, pallet: "TransactionPayment", event: "TransactionFeePaid", fields: { who: signer, actual_fee: "12000000000000000001", tip: "11" } };
const outcome = { index: 5, phase, pallet: "System", event: "ExtrinsicFailed", fields: {} };
const outer = { pallet: "ComputeChannel", name: "force_open", signer };
it("keeps failed call fees, excludes escrow and provides the range and event locations", () => {
  const events = [fee, outcome];
  const second = events.map(e => ({ ...e, phase: { ...phase, fields: 1 }, index: e.index + 2 }));
  const observed = feeRows([...events, ...second], [outer, outer]);
  expect(observed.issues).toEqual([]);
  expect(observed.rows.map(r => r.outcome)).toEqual(["failed", "failed"]);
  const text = renderFeeLevel({ ...feeLevel(fixture), ...observed });
  expect(text).toContain("12.000000000000000001 to 12.000000000000000001 FLOP");
  expect(text).toContain("excluding tip 11.99999999999999999");
  expect(units(observed.rows[0]!.tip)).toBe("0.000000000000000011");
  const transfer = { ...fee, pallet: "Balances", event: "Transfer", fields: { amount: "9999" } };
  expect(feeRows([...events, transfer, ...second], [outer, outer])).toEqual(observed);
});
it("excludes a settle on another pallet even when the signer and fee match", () => {
  const sameName = { ...outer, name: "settle" };
  const observed = feeRows([fee, outcome], [sameName]);
  expect(observed.rows.map(row => row.name)).toEqual(["settle"]);
  expect(feeRows([fee, outcome], [{ ...sameName, pallet: "OtherPallet" }])).toEqual({ rows: [], issues: [] });
});
it("excludes wrapped calls and keeps an absent call unknown", () => {
  expect(feeRows([fee, outcome], [{ ...outer, pallet: "Utility", name: "batch" }]).rows).toEqual([]);
  expect(feeRows([], [outer]).issues[0]).toContain("UNKNOWN");
});
it("refuses ambiguous fees, ambiguous outcomes, mixed indices and a payer mismatch", () => {
  for (const events of [[fee, fee, outcome], [fee, outcome, outcome], [fee], [fee, { ...outcome, phase: { ...phase, fields: 1 } }]]) {
    const observed = feeRows(events, [outer, outer]);
    expect(observed.rows).toEqual([]);
    expect(observed.issues.length).toBeGreaterThan(0);
  }
  expect(feeRows([fee, outcome], [{ ...outer, signer: child }]).issues[0]).toContain("mismatch");
});

it("uses the FLOP decimals advertised in the recorded testnet anchor", () => {
  const tape = new URL("../fixtures/testnet-1014039-run1/runs/anchor/tape.jsonl", import.meta.url);
  const calls = readFileSync(tape, "utf8").trimEnd().split("\n").slice(1).map(line => JSON.parse(line));
  const results = (method: string) => calls.filter(row => row.request.method === method);
  expect(results("chain_getBlockHash")).toMatchObject([{
    request: { kind: "rpc", params: [0] }, answer: { result: TESTNET_GENESIS },
  }]);
  const properties = results("system_properties");
  expect(properties).toMatchObject([{
    request: { kind: "rpc", params: [] }, answer: { result: { tokenSymbol: "FLOP" } },
  }]);
  expect(NATIVE_TOKEN_DECIMALS).toBe(properties[0].answer.result.tokenDecimals);
});

const channelId = "0x" + "08".repeat(32);
const opened = { index: 0, phase, pallet: "ComputeChannel", event: "ChannelOpened",
  fields: { channel_id: channelId, miner: "0x" + "10".repeat(32), agent: signer, escrow: "1", refunded: "1" } };
const costBlock = (events: CostBlock["events"]): CostBlock => ({
  height: 417, hash: "block", run: "run", seq: 1, exactParent: true, events,
});

it.each([
  ["fee-level", (events: typeof opened[]) => feeRows(events, null, 417)],
  ["channel-cost", (events: typeof opened[]) => view([costBlock(events)], channelId)],
  ["miner-board", (events: typeof opened[]) => boardOf([costBlock(events)], "window", new Set())],
] as const)("%s refuses malformed indices before event selection", (_name, read) => {
  for (const [index, shown] of [
    ["0", '"0"'], [-1, "-1"], [0.5, "0.5"], [NaN, "NaN"], [Infinity, "Infinity"],
    [Number.MAX_SAFE_INTEGER + 1, "9007199254740992"], [null, "null"], [undefined, "<missing>"],
  ] as const) {
    for (const [pallet, event] of [
      ["Balances", "Transfer"], ["ComputeChannel", "ChannelOpened"], ["TransactionPayment", "TransactionFeePaid"],
    ] as const) {
      const badPhase = index === undefined ? { variant: "ApplyExtrinsic" } : { variant: "ApplyExtrinsic", fields: index };
      // Inject a malformed decoder result at the reader boundary.
      const bad = { ...opened, phase: badPhase, pallet, event } as typeof opened;
      expect(() => read([opened, bad])).toThrowError(new Error(`block 417: invalid ApplyExtrinsic index ${shown}`));
    }
  }
});

it("checks the recorded call count and preserves interleaved fee group order", () => {
  const at = (i: number) => ({ variant: "ApplyExtrinsic", fields: i });
  expect(() => feeRows([{ ...outcome, phase: at(1) }], [outer], 417))
    .toThrowError(new Error("block 417: invalid ApplyExtrinsic index 1"));
  const events = [{ ...fee, phase: at(2) }, { ...fee, phase: at(1) },
    { ...outcome, phase: at(2) }, { ...outcome, phase: at(1) }];
  expect(feeRows(events, null, 417).rows.map(r => r.index)).toEqual([2, 1]);
});

it("keeps interleaved miner lifecycle events in tape order across all phases", () => {
  for (const middle of [{ variant: "ApplyExtrinsic", fields: 1 },
    { variant: "Initialization", fields: null }, { variant: "Finalization", fields: null }]) {
    const open = { ...opened, phase: { variant: "ApplyExtrinsic", fields: 4 } };
    const refund = { ...opened, index: 1, phase: middle, event: "TimedOutRefunded" };
    const row = boardOf([costBlock([open, refund, { ...open, index: 2 }])], "window", new Set()).rows[0]!;
    expect([row.opened, row.timedOutRefunded, row.openAtEnd]).toEqual([2, 1, 1]);
    expect(row.sources.opened.map(s => s.event)).toEqual([0, 2]);
  }
});

it("ignores array phases and inherited variant properties when reading applied extrinsic indices", () => {
  expect(Array.from(eventsInBlock([{ phase: { variant: "ApplyExtrinsic", fields: 0 } }], 417))[0]!.index).toBe(0);
  for (const phase of [
    Object.assign([], { variant: "ApplyExtrinsic", fields: 0 }),
    Object.create({ variant: "ApplyExtrinsic", fields: 0 }),
    Object.assign(Object.create({ variant: "ApplyExtrinsic" }), { fields: 0 }),
  ]) {
    expect(Array.from(eventsInBlock([{ phase }], 417))[0]!.index).toBeNull();
  }
});

it("names the recorded block height when feeLevel rejects a malformed extrinsic index", () => {
  const decode = scale.decodeBlockEvents;
  vi.spyOn(scale, "decodeBlockEvents").mockImplementationOnce(input => {
    const result = decode(input);
    if (!result.decoded) throw Error(result.refused);
    return {
      ...result,
      events: result.events.map((e, i) => i === 0 ? { ...e, phase: { variant: "ApplyExtrinsic", fields: -1 } } : e),
    };
  });
  expect(() => feeLevel(fixture)).toThrow(/block 456258: invalid ApplyExtrinsic index -1/);
});
