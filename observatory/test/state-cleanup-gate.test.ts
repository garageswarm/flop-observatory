// Testnet 1014058 is read in two steps, each from a list in the source: a reviewed runtime line, and then a review
// of its channel decoder. Without the first nothing is decoded, and without the second no channel value is shown.
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { resetAttempts } from "../src/guard.js";
import { TESTNET_RPC_URL, runRecordStuckEscrow } from "../src/record-stuck-escrow.js";
import { EXIT } from "../src/run-command.js";
import * as block from "../src/scale/block.js";
import { REVIEWED_CHANNEL_DECODERS, channelDecoderApproved, classifyReadCandidate, decodeStorageValue, escrowAccountOf, runtimeOfBlock, sourceEntry, storageKeyOf } from "../src/scale/block.js";
import { REVIEWED, type ReviewedShape } from "../src/scale/shape.js";
import { REVIEWED_POPULATIONS, checkStuckEscrow, renderStuckEscrow } from "../src/stuck-escrow.js";
import { network } from "./helpers/answering.js";
import { GENESIS, base1014049Pin, encodeAccountInfo, encodeSyntheticChannel, hexBytes, id32, setupMockResponder, stateBytes, toHex } from "./helpers/escrow-bundle.js";
import { markerOf } from "./helpers/scale-write.js";
import { STAGED, stage1014058, stagedApproval, stagedLine } from "./helpers/staged-1014058.js";
import { blockWithout1014058 } from "./helpers/without-1014058-line.js";

const roots: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  resetAttempts();
});
afterAll(() => {
  for (const dir of roots) rmSync(dir, { recursive: true, force: true });
});

const DEVNET = "0x99c172c095340ace980631f9123544c6bebd4839f3437e463533422d8be2d631";
const testnetLine = (version: number): ReviewedShape => REVIEWED.find((r) => r.specName === "flop-testnet" && r.specVersion === version)!;

describe("the runtime decision for 1014058", () => {
  it("is admitted for the exact name, version and genesis, pending without the line, and refuses every other value and type", async () => {
    const before = await blockWithout1014058();
    const deciders = [[classifyReadCandidate, "ADMITTED"], [before.classifyReadCandidate, "PENDING_REVIEW"]] as const;
    const any = [null, undefined, NaN, Infinity, -Infinity, true, "", 0, {}, []];
    const names = ["flop-testnet ", "FLOP-TESTNET", "Flop-testnet", "fl0p-testnet", "flp-testnet", "lfop-testnet", "tzkv-runtime", new String("flop-testnet"), ["flop-testnet"], ...any];
    const versions = ["1014058", " 1014058", 1014058.5, 1014058n, new Number(1014058), [1014058], 1014057, 1014059, -1014058, ...any];
    const chains = [GENESIS.toUpperCase(), GENESIS.replace("abd", "ABD"), "0X" + GENESIS.slice(2), GENESIS.slice(2), GENESIS + "00", GENESIS.slice(0, -2) + "01", DEVNET, new String(GENESIS), [GENESIS], ...any];
    for (const [decide, exact] of deciders) {
      for (const version of [1014058, 1014058.0, 1.014058e6]) expect(decide("flop-testnet", version, GENESIS)).toBe(exact);
      for (const name of names) expect(decide(name, 1014058, GENESIS), String(name)).toBe("REFUSED_IDENTITY");
      for (const version of versions) expect(decide("flop-testnet", version, GENESIS), String(version)).toBe("REFUSED_IDENTITY");
      for (const chain of chains) expect(decide("flop-testnet", 1014058, chain), String(chain)).toBe("REFUSED_IDENTITY");
    }
  });

  it("answers for that one runtime, not for another that is reviewed", () => {
    for (const line of REVIEWED) expect(classifyReadCandidate(line.specName, line.specVersion, line.genesisHash)).toBe(line.specVersion === 1014058 ? "ADMITTED" : "REFUSED_IDENTITY");
  });

  it("is what the block lookup refuses with while there is no line, before any other lookup", async () => {
    expect(runtimeOfBlock(hexBytes(markerOf(1014058)), GENESIS)).toEqual({ found: true, reviewed: testnetLine(1014058) });
    const { runtimeOfBlock: lookup } = await blockWithout1014058();
    expect(lookup(hexBytes(markerOf(1014058)), GENESIS)).toEqual({
      found: false,
      refused: "no reviewed runtime: flop-testnet 1014058 metadata audit pending",
      named: { specName: "flop-testnet", specVersion: 1014058 },
    });
    const generic = (name: string, version: number) =>
      `no reviewed runtime: the block's LastRuntimeUpgrade names spec ${JSON.stringify(name)} ${version}, which no reviewed line names`;
    for (const [name, version, genesis] of [["flop-testnet", 1014050, GENESIS], ["flop-testnet", 1014059, GENESIS], ["Flop-testnet", 1014058, GENESIS], ["flop-testnet", 1014058, DEVNET]] as const) {
      expect(lookup(hexBytes(markerOf(version, name)), genesis)).toEqual({ found: false, refused: generic(name, version), named: { specName: name, specVersion: version } });
    }
    for (const read of [runtimeOfBlock, lookup]) expect(read(hexBytes(markerOf(1014058) + "00"), GENESIS)).toMatchObject({ found: false, named: null });
    expect(runtimeOfBlock(hexBytes(markerOf(1014058)), DEVNET)).toMatchObject({ found: false, named: { specName: "flop-testnet", specVersion: 1014058 } });
  });

  it("has one reviewed line at most for a name, version and genesis", () => {
    const identities = REVIEWED.map((r) => JSON.stringify([r.specName, r.specVersion, r.genesisHash]));
    expect(new Set(identities).size).toBe(identities.length);
  });
});

describe("the channel decoder approval", () => {
  const line = stagedLine;
  const good = stagedApproval;

  it("is not needed before 1014058, and nothing approves 1014058 or a later runtime today", () => {
    expect(REVIEWED_CHANNEL_DECODERS).toEqual([]);
    expect(Object.isFrozen(REVIEWED_CHANNEL_DECODERS)).toBe(true);
    for (const r of REVIEWED.filter((r) => r.specName === "flop-testnet")) {
      expect(channelDecoderApproved(r, REVIEWED_CHANNEL_DECODERS)).toBe(r.genesisHash === GENESIS && r.specVersion < 1014058);
    }
    expect(channelDecoderApproved({ ...line, specVersion: 1014057 }, [])).toBe(true);
    for (const specVersion of [1014058, 1014059, 2_000_000, 0xffffffff]) expect(channelDecoderApproved({ ...line, specVersion }, REVIEWED_CHANNEL_DECODERS)).toBe(false);
  });

  it("holds for one entry that names exactly this runtime, its metadata and its shape", () => {
    expect(channelDecoderApproved(line, [good])).toBe(true);
    expect(channelDecoderApproved({ ...line, specVersion: 1014059 }, [{ ...good, specVersion: 1014059 }])).toBe(true);
    for (const elsewhere of [{ ...good, specName: "FLOP-TESTNET" }, { ...good, specVersion: 1014057 }, { ...good, genesisHash: DEVNET }]) {
      expect(channelDecoderApproved(line, [elsewhere])).toBe(false);
      expect(channelDecoderApproved(line, [elsewhere, good])).toBe(true);
      expect(channelDecoderApproved(line, [good, elsewhere])).toBe(true);
    }
  });

  it("fails for a second entry and for a digest of something else", () => {
    const other = "0".repeat(64);
    for (const entry of [{ ...good, metadataSha256: other }, { ...good, shapeSha256: other }]) {
      for (const list of [[entry], [good, entry], [entry, good]]) expect(channelDecoderApproved(line, list)).toBe(false);
    }
    expect(channelDecoderApproved(line, [good, good])).toBe(false);
    expect(channelDecoderApproved(line, [{ ...good, reviewSha256: other }])).toBe(true);
  });

  it("fails for one malformed entry anywhere in the list, also one of another runtime", () => {
    // Well formed, this entry would be passed over, so only its form can spoil the list.
    const elsewhere = { ...good, specVersion: 1014059 };
    expect(channelDecoderApproved(line, [good, elsewhere])).toBe(true);
    const { reviewSha256: _, ...short } = elsewhere;
    const spoiled: unknown[] = [
      short, { ...elsewhere, note: "" }, Object.assign([], elsewhere), null, "x", 7, [elsewhere],
      ...["metadataSha256", "shapeSha256", "reviewSha256"].flatMap((k) => {
        const digest = Object.entries(good).find(([key]) => key === k)![1] as string;
        return [digest.toUpperCase(), `0x${digest}`, digest.slice(1), digest + "0", ` ${digest}`, new String(digest), null].map((v) => ({ ...elsewhere, [k]: v }));
      }),
      ...[GENESIS.toUpperCase(), GENESIS.slice(2), "0X" + GENESIS.slice(2), new String(GENESIS), null].map((genesisHash) => ({ ...elsewhere, genesisHash })),
      ...["", null, new String("flop-testnet"), 7].map((specName) => ({ ...elsewhere, specName })),
      ...["1014058", 1014058.5, -1, 2 ** 32, NaN, 1014058n, new Number(1014058), true, null].map((specVersion) => ({ ...good, specVersion })),
    ];
    for (const bad of spoiled) {
      expect(channelDecoderApproved(line, [good, bad] as never)).toBe(false);
      expect(channelDecoderApproved(line, [bad, good] as never)).toBe(false);
    }
    for (const list of [undefined, null, good, { 0: good, length: 1 }, "x"]) expect(channelDecoderApproved(line, list as never)).toBe(false);
  });

  it("fails for a malformed list before 1014058 too, where no approval is needed", () => {
    const earlier = testnetLine(1014049);
    const { reviewSha256: _, ...short } = good;
    for (const list of [[], [good], [good, good], [{ ...good, specVersion: 1014049 }]]) expect(channelDecoderApproved(earlier, list)).toBe(true);
    for (const bad of [null, short, { ...good, reviewSha256: "" }]) {
      for (const list of [[bad], [good, bad], [bad, good]]) expect(channelDecoderApproved(earlier, list as never)).toBe(false);
    }
    for (const list of [undefined, null, good, "x"]) expect(channelDecoderApproved(earlier, list as never)).toBe(false);
  });

  it("fails for an entry that inherits another field, though its own fields are right", () => {
    const elsewhere = { ...good, specVersion: 1014059 };
    class Approval {}
    Object.assign(Approval.prototype, { note: "" });
    for (const parent of [{ note: "" }, { note: undefined }, Object.create({ note: "" }), Approval.prototype]) {
      const bad = Object.assign(Object.create(parent), elsewhere);
      expect(Object.keys(bad)).toEqual(Object.keys(elsewhere));
      expect(channelDecoderApproved(line, [good, bad])).toBe(false);
      expect(channelDecoderApproved(line, [bad, good])).toBe(false);
    }
    expect(channelDecoderApproved(line, [good, Object.assign(Object.create({ specVersion: 7 }), elsewhere)])).toBe(true);
  });

  it("reads an entry of a source list only with exactly the fields it needs", () => {
    const keys = Object.keys(good);
    expect([...sourceEntry(good, keys)!]).toEqual(Object.entries(good));
    const { reviewSha256: _, ...short } = good;
    for (const bad of [short, { ...short, reviewSha: "" }, { ...good, note: "" }, Object.assign([], good), null, "x"]) expect(sourceEntry(bad, keys)).toBeNull();
  });

  it("fails for a line of another chain, name or version form, whatever the list holds", () => {
    for (const change of [{ genesisHash: DEVNET }, { specName: "Flop-testnet" }, { specName: "tzkv-runtime" }, { specVersion: 1014057.5 }, { specVersion: -1 }, { specVersion: "1014057" }]) {
      const bad = { ...line, ...change } as ReviewedShape;
      expect(channelDecoderApproved(bad, [good])).toBe(false);
      expect(channelDecoderApproved(bad, [{ ...good, ...change } as never])).toBe(false);
    }
  });
});

describe("a channel listing at an admitted 1014058", () => {
  const pin = base1014049Pin();
  const keyOf = (pallet: string, entry: string, key: Uint8Array): string => {
    const r = storageKeyOf({ ...pin, pallet, entry, keys: [key] });
    if (!r.derived) throw new Error(r.refused);
    return toHex(r.key);
  };
  const row = (escrow: bigint) => encodeSyntheticChannel({
    agentByte: 0x31, minerByte: 0x41, escrow, maxDuration: 0, reattestEvery: 0, openedAt: 1, lastAttestedAt: 1, stateBytes: stateBytes.open(),
  });
  const accountKey = keyOf("System", "Account", hexBytes(escrowAccountOf(pin)!));
  async function record(values: readonly (string | null)[]) {
    const channels = new Map(values.map((v, i) => [keyOf("ComputeChannel", "Channels", id32(i + 1)), v]));
    const root = mkdtempSync(join(tmpdir(), "staged-"));
    roots.push(root);
    const { reply } = setupMockResponder(channels, accountKey, encodeAccountInfo(7n, 0n, 0n), { markerHex: markerOf(STAGED) });
    const result = await runRecordStuckEscrow((rpcUrl) => network(reply, { rpcUrl }).t, {
      out: join(root, "bundle"), rpc: TESTNET_RPC_URL, count: 20, chunkSize: 4, events: false, sourceSha: null, clock: () => "2026-12-09T00:00:00.000Z",
    });
    return { dir: join(root, "bundle"), result };
  }
  const read = (dir: string) => checkStuckEscrow(dir, REVIEWED_POPULATIONS, { listExpiredIds: true });

  it("is neither recorded nor read while the runtime is pending", async () => {
    const pending = "no reviewed runtime: flop-testnet 1014058 metadata audit pending";
    const before = await blockWithout1014058();
    const unreviewed = () => vi.spyOn(block, "runtimeOfBlock").mockImplementation(before.runtimeOfBlock);
    unreviewed();
    expect((await record([row(0n)])).result).toMatchObject({ code: EXIT.crashed, reason: pending });
    vi.restoreAllMocks();
    stage1014058();
    const { dir, result } = await record([row(0n)]);
    expect(result.code).toBe(EXIT.ok);
    vi.restoreAllMocks();
    unreviewed();
    expect(() => read(dir)).toThrow(pending);
  });

  it("keeps the listed size and withholds every value while its decoder is not approved", async () => {
    stage1014058();
    const { dir } = await record([row(0n), row(5n), null]);
    const report = read(dir);
    expect(report.scan).toMatchObject({ complete: false, keys_listed: 3, keys_decoded: 0, keys_absent: 1, keys_undecodable: 2,
      truncation_reason: "2 channel record(s) withheld: unsupported record shape" });
    expect(new Set(JSON.stringify(report.listing_observations).match(/"(?:keys_listed|opening_deposits_sum_raw|expired_open_ids)":[^,}]+/g)))
      .toEqual(new Set(['"keys_listed":null', '"opening_deposits_sum_raw":null', '"expired_open_ids":null']));
    expect(report.retention).toBe("unresolved");
    expect(report.expired_channels).toBeUndefined();
    expect(renderStuckEscrow(report)).toContain("Open: listed keys UNKNOWN, sum of opening deposits UNKNOWN\n");
  });

  it("proves an empty page empty and still gives no observation", async () => {
    stage1014058();
    const report = read((await record([])).dir);
    expect(report.scan).toMatchObject({ complete: true, truncation_reason: null, keys_listed: 0, keys_decoded: 0, keys_absent: 0, keys_undecodable: 0 });
    expect(report.listing_observations.open).toEqual({ keys_listed: null, opening_deposits_sum_raw: null });
    expect(report.listing_observations.expired_open_ids).toBeNull();
    expect(report).not.toHaveProperty("expired_channels");
  });

  it("hands its rows to the decoder once that is approved, observes an empty listing, and gives no total", async () => {
    stage1014058([stagedApproval]);
    const report = read((await record([row(0n), row(5n)])).dir);
    expect(report.scan).toMatchObject({ complete: false, keys_decoded: 0, keys_undecodable: 2, truncation_reason: "2 channel record(s) failed decode" });
    expect(report.listing_observations.open).toEqual({ keys_listed: null, opening_deposits_sum_raw: null });
    expect(report.by_state.open).toEqual({ count: null, opening_deposit_raw: null });
    expect(read((await record([])).dir)).toMatchObject({ expired_channels: [], listing_observations: { expired_open_ids: [], closed: { keys_listed: 0 } } });
  });

  it("is refused at the shared storage reader too, which reads the shipped list", () => {
    const line = testnetLine(1014049);
    const id = id32(1);
    const input = { ...pin, pallet: "ComputeChannel", entry: "Channels", keys: [id], key: hexBytes(keyOf("ComputeChannel", "Channels", id)), answer: hexBytes(row(5n)) };
    expect(decodeStorageValue(input)).toMatchObject({ decoded: true, stored: true });
    expect(channelDecoderApproved(line, REVIEWED_CHANNEL_DECODERS)).toBe(true);
    const source = readFileSync(new URL("../src/scale/block.ts", import.meta.url), "utf8");
    expect(source.match(/channelDecoderApproved\(pin\.reviewed, REVIEWED_CHANNEL_DECODERS\)/g)).toHaveLength(1);
  });
});
