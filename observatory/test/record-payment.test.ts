import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { NEXT_FEE_MULTIPLIER_KEY, SYSTEM_EVENTS_KEY, readBlocks } from "../src/channel-cost/recordings.js";
import { feeLevel } from "../src/fee-level.js";
import { READ_ONLY_RPC_METHODS, attemptLog, resetAttempts } from "../src/guard.js";
import { checkPayment } from "../src/payment-check.js";
import {
  type PaymentPlanner,
  TESTNET_RPC_URL,
  defaultPlanner,
  parseRecordPaymentArgs,
  runRecordPayment,
} from "../src/record-payment.js";
import { readAnsweredRecording } from "../src/recording-reader.js";
import { EXIT } from "../src/run-command.js";
import { storageKeyOf } from "../src/scale/block.js";
import * as scaleBlock from "../src/scale/block.js";
import { parseMetadata } from "../src/scale/metadata.js";
import { toHex } from "../src/scale/reader.js";
import { REVIEWED } from "../src/scale/shape.js";
import { storageKey } from "../src/scale/storage-key.js";
import { DEVNET_RPC_URL } from "../src/rpc-address.js";
import type { Transport } from "../src/transport.js";
import { UPGRADE_KEYS } from "../src/upgrade-watch.js";
import { network, type Reply } from "./helpers/answering.js";
import { type SavedRun, readRuns, writeRuns } from "./helpers/payment-bundle.js";
import { hexOf, markerOf } from "./helpers/scale-write.js";
import { STAGED, stage1014058 } from "./helpers/staged-1014058.js";

const OBS_ROOT = new URL("../", import.meta.url).pathname;
const FIXTURES_DIR = join(OBS_ROOT, "fixtures");
const SRC_RECORD_PAYMENT = join(OBS_ROOT, "src/record-payment.ts");
const CH396572 = "0x8ac17ccf172a18e70cf47e93b5885acfb48f21233b9fbbcef8f39b623ea414d9";
const CH456258 = "0xb9cf90c5cbe33c93aa50e8d97bb270efb78a38e130cfa8ff4095f572aea7f6ba";

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  resetAttempts();
});

afterAll(() => {
  for (const d of tempDirs) rmSync(d, { recursive: true, force: true });
});

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function hexBytes(hex: string): Uint8Array {
  return Uint8Array.from(Buffer.from(hex.slice(2), "hex"));
}

interface RecordedPaymentWorld {
  height: number;
  channel: string;
  blockHash: string;
  parentHash: string;
  finalizedHead: string;
  genesis: string;
  metadataHex: string;
  lastRuntimeUpgradeHex: string;
  specVersion: number;
  answers: Map<string, unknown>;
}

function loadFixtureWorld(fixtureName: string, height: number, channel: string): RecordedPaymentWorld {
  const dir = join(FIXTURES_DIR, fixtureName);
  const runs = readdirSync(join(dir, "runs")).sort();
  const answers = new Map<string, unknown>();
  for (const run of runs) {
    const rows = readFileSync(join(dir, "runs", run, "tape.jsonl"), "utf8")
      .trimEnd()
      .split("\n")
      .slice(1)
      .map((l) => JSON.parse(l) as { request: { method: string; params: unknown[] }; answer: { result: unknown } });
    for (const r of rows) {
      answers.set(JSON.stringify([r.request.method, r.request.params]), r.answer.result);
    }
  }
  const genesis = answers.get(JSON.stringify(["chain_getBlockHash", [0]])) as string;
  const blockHash = answers.get(JSON.stringify(["chain_getBlockHash", [height]])) as string;
  const header = answers.get(JSON.stringify(["chain_getHeader", [blockHash]])) as { parentHash: string };
  const parentHash = header.parentHash;
  const finalizedHead = answers.get(JSON.stringify(["chain_getFinalizedHead", []])) as string;
  answers.set(JSON.stringify(["state_getStorage", [NEXT_FEE_MULTIPLIER_KEY, parentHash]]), null);
  // The fixtures were recorded before the parent's marker was asked for. Parent and block ran one runtime.
  answers.set(
    JSON.stringify(["state_getStorage", [UPGRADE_KEYS.lastRuntimeUpgrade, parentHash]]),
    answers.get(JSON.stringify(["state_getStorage", [UPGRADE_KEYS.lastRuntimeUpgrade, blockHash]])),
  );
  answers.set(JSON.stringify(["chain_getBlockHash", [height - 1]]), parentHash);
  if (!answers.has(JSON.stringify(["chain_getHeader", [finalizedHead]]))) {
    answers.set(JSON.stringify(["chain_getHeader", [finalizedHead]]), {
      number: `0x${(height + 1000).toString(16)}`,
      parentHash: "0x" + "1".repeat(64),
    });
  }
  const metadataHex = answers.get(JSON.stringify(["state_getMetadata", [parentHash]])) as string;
  const lastRuntimeUpgradeHex = answers.get(
    JSON.stringify(["state_getStorage", [UPGRADE_KEYS.lastRuntimeUpgrade, blockHash]]),
  ) as string;
  const rv = answers.get(JSON.stringify(["state_getRuntimeVersion", [parentHash]])) as { specVersion: number };
  return {
    height,
    channel,
    blockHash,
    parentHash,
    finalizedHead,
    genesis,
    metadataHex,
    lastRuntimeUpgradeHex,
    specVersion: rv.specVersion,
    answers,
  };
}

function makeScriptedFactory(
  world: RecordedPaymentWorld,
  override?: (method: string, params: unknown[]) => Reply | undefined,
) {
  const sockets: string[][] = [];
  const urlsUsed: string[] = [];
  const asked: { method: string; params: unknown[] }[] = [];
  const httpCalls: string[] = [];

  const factory = (rpcUrl: string): Transport => {
    urlsUsed.push(rpcUrl);
    const { t: inner, made } = network(
      (method, params): Reply => {
        asked.push({ method, params });
        if (override) {
          const custom = override(method, params);
          if (custom !== undefined) return custom;
        }
        const key = JSON.stringify([method, params]);
        if (world.answers.has(key)) return { result: world.answers.get(key) };
        return { error: { code: -32000, message: `unexpected call ${method}` } };
      },
      { rpcUrl },
    );
    return {
      trust: inner.trust,
      label: inner.label,
      rpc: (m, p) => inner.rpc(m, p),
      httpGet: (u) => {
        httpCalls.push(u);
        return inner.httpGet(u);
      },
      now: () => inner.now(),
      close: () => {
        for (const s of made) sockets.push(s);
        inner.close();
      },
    };
  };

  return { factory, sockets, urlsUsed, asked, httpCalls };
}

function walkFiles(dir: string): string[] {
  const out: string[] = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) out.push(...walkFiles(p));
    else out.push(p);
  }
  return out.sort();
}

describe("flop-observatory record-payment", () => {
  const CLOCK = () => "2026-12-02T00:00:00.000Z";

  it("B1: refuses wrong block height or mismatched parent hash and leaves no usable bundle", async () => {
    const world = loadFixtureWorld("payment-396572-with-channel", 396572, CH396572);

    // Scripted header with wrong block number
    const wrongNumOut = join(makeTempDir("obs-rp-b1-num-"), "out");
    const wrongNum = makeScriptedFactory(world, (method, params) => {
      if (method === "chain_getHeader" && params[0] === world.blockHash) {
        const hdr = world.answers.get(JSON.stringify([method, params])) as Record<string, unknown>;
        return { result: { ...hdr, number: "0x1" } };
      }
      return undefined;
    });
    const resNum = await runRecordPayment(wrongNum.factory, {
      height: world.height,
      out: wrongNumOut,
      channel: world.channel,
      rpc: TESTNET_RPC_URL,
      sourceSha: null,
      clock: CLOCK,
    });
    expect(resNum.code).not.toBe(EXIT.ok);
    expect(existsSync(join(wrongNumOut, "lists"))).toBe(false);
    expect(existsSync(join(wrongNumOut, "runs"))).toBe(false);
    expect(() => checkPayment(wrongNumOut, world.channel, "2.975")).toThrow();

    // Scripted header whose parentHash disagrees with chain_getBlockHash(height - 1)
    const wrongParentOut = join(makeTempDir("obs-rp-b1-par-"), "out");
    const wrongParent = makeScriptedFactory(world, (method, params) => {
      if (method === "chain_getBlockHash" && params[0] === world.height - 1) {
        return { result: "0x" + "99".repeat(32) };
      }
      return undefined;
    });
    const resPar = await runRecordPayment(wrongParent.factory, {
      height: world.height,
      out: wrongParentOut,
      channel: world.channel,
      rpc: TESTNET_RPC_URL,
      sourceSha: null,
      clock: CLOCK,
    });
    expect(resPar.code).not.toBe(EXIT.ok);
    expect(existsSync(join(wrongParentOut, "lists"))).toBe(false);
    expect(existsSync(join(wrongParentOut, "runs"))).toBe(false);
    expect(() => checkPayment(wrongParentOut, world.channel, "2.975")).toThrow();

    // Height is the only selector and bad height inputs fail with usage before opening any socket
    for (const badHeight of ["0", "-1", "01", "1.5", "0x10", "../1"]) {
      const parsed = parseRecordPaymentArgs(["--height", badHeight, "--out", join(makeTempDir("obs-rp-b1-badh-"), "out")]);
      expect(typeof parsed).toBe("string");
    }
    const zeroHeightOut = join(makeTempDir("obs-rp-b1-zero-"), "out");
    const untouched = makeScriptedFactory(world);
    const resBadH = await runRecordPayment(untouched.factory, {
      height: 0,
      out: zeroHeightOut,
      channel: null,
      rpc: TESTNET_RPC_URL,
      sourceSha: null,
      clock: CLOCK,
    });
    expect(resBadH.code).toBe(EXIT.usage);
    expect(untouched.urlsUsed).toHaveLength(0);
    expect(untouched.asked).toHaveLength(0);
  });

  it("B2: reads metadata and channel record at parent hash and events at block hash", async () => {
    for (const [fixture, height, channel] of [
      ["payment-396572-with-channel", 396572, CH396572],
      ["payment-456258-with-channel", 456258, CH456258],
    ] as const) {
      const world = loadFixtureWorld(fixture, height, channel);
      expect(world.blockHash).not.toBe(world.parentHash);
      const out = join(makeTempDir("obs-rp-b2-"), "out");

      const parentValue = "0x" + "01".repeat(16);
      const childValue = "0x" + "02".repeat(16);
      const strict = makeScriptedFactory(world, (method, params) => {
        if (method === "state_getStorage" && params[0] === NEXT_FEE_MULTIPLIER_KEY) {
          return { result: params[1] === world.parentHash ? parentValue : childValue };
        }
        if (method === "state_getMetadata" && params[0] !== world.parentHash) {
          return { error: { code: -32000, message: "metadata must be at parentHash" } };
        }
        if (method === "state_getStorage" && params[0] === SYSTEM_EVENTS_KEY && params[1] !== world.blockHash) {
          return { error: { code: -32000, message: "events must be at blockHash" } };
        }
        if (
          method === "state_getStorage" &&
          params[0] !== SYSTEM_EVENTS_KEY &&
          params[0] !== UPGRADE_KEYS.lastRuntimeUpgrade &&
          params[1] !== world.parentHash &&
          params[1] !== world.blockHash
        ) {
          return { error: { code: -32000, message: "channel must be at parentHash or blockHash" } };
        }
        return undefined;
      });

      const res = await runRecordPayment(strict.factory, {
        height,
        out,
        channel,
        rpc: TESTNET_RPC_URL,
        sourceSha: null,
        clock: CLOCK,
      });
      expect(res.code).toBe(EXIT.ok);

      const metaList = JSON.parse(readFileSync(join(out, "lists/parent-metadata.json"), "utf8")) as {
        calls: { method: string; params: unknown[] }[];
      };
      expect(metaList.calls.map(({ method, params }) => [method, params])).toEqual([
        ["state_getMetadata", [world.parentHash]],
        ["state_getRuntimeVersion", [world.parentHash]],
        ["state_getStorage", [NEXT_FEE_MULTIPLIER_KEY, world.parentHash]],
        ["state_getStorage", [UPGRADE_KEYS.lastRuntimeUpgrade, world.parentHash]],
      ]);

      const tape = readFileSync(join(out, "runs/parent-metadata/tape.jsonl"), "utf8").trimEnd().split("\n");
      expect(JSON.parse(tape.at(-2)!)).toMatchObject({ seq: 2, answer: { result: parentValue },
        request: { method: "state_getStorage", params: [NEXT_FEE_MULTIPLIER_KEY, world.parentHash] } });
      expect(JSON.parse(tape.at(-1)!)).toMatchObject({ seq: 3, answer: { result: world.lastRuntimeUpgradeHex },
        request: { method: "state_getStorage", params: [UPGRADE_KEYS.lastRuntimeUpgrade, world.parentHash] } });
      const chanList = JSON.parse(readFileSync(join(out, "lists/channel.json"), "utf8")) as {
        calls: { method: string; params: unknown[] }[];
      };
      expect(chanList.calls[0]!.params[1]).toBe(world.parentHash);

      const blockList = JSON.parse(readFileSync(join(out, "lists/block.json"), "utf8")) as {
        calls: { method: string; params: unknown[] }[];
      };
      expect(blockList.calls.find((c) => c.method === "state_getStorage" && c.params[0] === SYSTEM_EVENTS_KEY)!.params[1]).toBe(
        world.blockHash,
      );

      const checked = checkPayment(out, channel, "2.975");
      expect(checked.status).toBe("settled");
      expect(checked.matchesExpected).toBe(true);
      expect(checked.buyer).not.toBeNull();
      expect(checked.miner).not.toBeNull();
    }
  });

  it("B2 on a slow machine: answers that come after the transport's time limit still record every stage, so no clock decides the run", async () => {
    const world = loadFixtureWorld("payment-456258-with-channel", 456258, CH456258);
    const out = join(makeTempDir("obs-rp-slow-"), "out");
    // Before each answer the one thread is held for 80 ms, past the helper's 50 ms limit, as a loaded machine holds it.
    let held = 0;
    let spins = 0;
    const slow = makeScriptedFactory(world, () => {
      held++;
      const until = performance.now() + 80;
      while (performance.now() < until) spins++;
      return undefined;
    });

    const res = await runRecordPayment(slow.factory, {
      height: 456258,
      out,
      channel: CH456258,
      rpc: TESTNET_RPC_URL,
      sourceSha: null,
      clock: CLOCK,
    });
    expect(res.code, res.reason).toBe(EXIT.ok);
    expect(res.summary).not.toBeNull();
    expect(held).toBeGreaterThan(0);
    expect(held).toBe(slow.asked.length);
    expect(spins).toBeGreaterThan(0);
  });

  it("B3: refuses hash, parent, storage-key and metadata-path flags without opening a socket, and derives every hash from earlier answers", async () => {
    const out = join(makeTempDir("obs-rp-b3-flags-"), "out");
    for (const badFlag of [
      "--block-hash",
      "--hash",
      "--parent",
      "--parent-hash",
      "--storage-key",
      "--key",
      "--metadata",
      "--metadata-path",
    ]) {
      const parsed = parseRecordPaymentArgs(["--height", "396572", "--out", out, badFlag, "0x" + "11".repeat(32)]);
      expect(typeof parsed).toBe("string");
      expect(parsed).toContain("is not a flag the record-payment command reads");
    }

    const srcText = readFileSync(SRC_RECORD_PAYMENT, "utf8");
    expect(srcText).not.toMatch(/0x[0-9a-fA-F]{64}/);
    const cliText = readFileSync(join(OBS_ROOT, "src/cli.ts"), "utf8");
    expect(cliText).toContain('["record-payment",');

    const world = loadFixtureWorld("payment-396572-with-channel", 396572, CH396572);
    const outSuccess = join(makeTempDir("obs-rp-b3-ok-"), "out");
    const rec = makeScriptedFactory(world);
    const res = await runRecordPayment(rec.factory, {
      height: world.height,
      out: outSuccess,
      channel: world.channel,
      rpc: TESTNET_RPC_URL,
      sourceSha: null,
      clock: CLOCK,
    });
    expect(res.code).toBe(EXIT.ok);

    const anchorText = readFileSync(join(outSuccess, "lists/anchor.json"), "utf8");
    expect(anchorText).not.toMatch(/0x[0-9a-fA-F]{64}/);
    const headHeaderList = JSON.parse(readFileSync(join(outSuccess, "lists/head-header.json"), "utf8")) as {
      calls: { method: string; params: unknown[] }[];
    };
    expect(headHeaderList.calls).toHaveLength(1);
    expect(headHeaderList.calls[0]).toMatchObject({ method: "chain_getHeader", params: [world.finalizedHead] });

    const blockList = JSON.parse(readFileSync(join(outSuccess, "lists/block.json"), "utf8")) as {
      calls: { method: string; params: unknown[] }[];
    };
    for (const c of blockList.calls) {
      if (c.method === "state_getStorage") expect(c.params[1]).toBe(world.blockHash);
      else expect(c.params[0]).toBe(world.blockHash);
    }
    const metaList = JSON.parse(readFileSync(join(outSuccess, "lists/parent-metadata.json"), "utf8")) as {
      calls: { method: string; params: unknown[] }[];
    };
    for (const c of metaList.calls) expect(c.params.at(-1)).toBe(world.parentHash);
    const chanList = JSON.parse(readFileSync(join(outSuccess, "lists/channel.json"), "utf8")) as {
      calls: { method: string; params: unknown[] }[];
    };
    expect(chanList.calls).toHaveLength(2);
    expect(chanList.calls[0]!.params[1]).toBe(world.parentHash);
    expect(chanList.calls[1]!.params[1]).toBe(world.blockHash);
  });

  it("parses --source-sha into sourceSha on record-payment arguments", () => {
    const out = join(makeTempDir("obs-rp-source-sha-"), "out");
    expect(parseRecordPaymentArgs(["--height", "396572", "--out", out, "--source-sha", "abc123"])).toMatchObject({
      sourceSha: "abc123",
    });
  });

  it("B4: derives channel storage key from parent metadata via storageKeyOf and refuses malformed channel ids", async () => {
    const world = loadFixtureWorld("payment-396572-with-channel", 396572, CH396572);
    const otherChannel = "0x" + "ab".repeat(32);
    const md = parseMetadata(hexBytes(world.metadataHex));
    const expectedKey1 = toHex(storageKey(md, "ComputeChannel", "Channels", [hexBytes(world.channel)]));
    const expectedKey2 = toHex(storageKey(md, "ComputeChannel", "Channels", [hexBytes(otherChannel)]));
    expect(expectedKey1).not.toBe(expectedKey2);

    const out1 = join(makeTempDir("obs-rp-b4-1-"), "out");
    const rec1 = makeScriptedFactory(world);
    expect(
      (
        await runRecordPayment(rec1.factory, {
          height: world.height,
          out: out1,
          channel: world.channel,
          rpc: TESTNET_RPC_URL,
          sourceSha: null,
          clock: CLOCK,
        })
      ).code,
    ).toBe(EXIT.ok);
    const chanList1 = JSON.parse(readFileSync(join(out1, "lists/channel.json"), "utf8")) as {
      calls: { params: unknown[] }[];
    };
    expect(chanList1.calls[0]!.params[0]).toBe(expectedKey1);

    const out2 = join(makeTempDir("obs-rp-b4-2-"), "out");
    const rec2 = makeScriptedFactory(world, (method, params) =>
      method === "state_getStorage" && params[0] === expectedKey2 ? { result: null } : undefined,
    );
    expect(
      (
        await runRecordPayment(rec2.factory, {
          height: world.height,
          out: out2,
          channel: otherChannel,
          rpc: TESTNET_RPC_URL,
          sourceSha: null,
          clock: CLOCK,
        })
      ).code,
    ).toBe(EXIT.ok);
    const chanList2 = JSON.parse(readFileSync(join(out2, "lists/channel.json"), "utf8")) as {
      calls: { params: unknown[] }[];
    };
    expect(chanList2.calls[0]!.params[0]).toBe(expectedKey2);

    // Direct storageKeyOf contract and error refusals
    const row1040 = REVIEWED.find((r) => r.specName === "flop-testnet" && r.specVersion === 1014040)!;
    const shape1040 = readFileSync(join(OBS_ROOT, row1040.shapeFile), "utf8");
    const derived = storageKeyOf({
      specName: "flop-testnet",
      specVersion: 1014040,
      genesisHash: world.genesis,
      metadata: hexBytes(world.metadataHex),
      lastRuntimeUpgrade: hexBytes(world.lastRuntimeUpgradeHex),
      shapeText: shape1040,
      pallet: "ComputeChannel",
      entry: "Channels",
      keys: [hexBytes(world.channel)],
    });
    expect(derived.derived).toBe(true);
    if (derived.derived) expect(toHex(derived.key)).toBe(expectedKey1);

    const badDerived = storageKeyOf({
      specName: "flop-testnet",
      specVersion: 1014040,
      genesisHash: world.genesis,
      metadata: hexBytes(world.metadataHex),
      lastRuntimeUpgrade: hexBytes(world.lastRuntimeUpgradeHex),
      shapeText: shape1040,
      pallet: "ComputeChannel",
      entry: "Channels",
      keys: [hexBytes(world.channel).slice(1)],
    });
    expect(badDerived.derived).toBe(false);

    const wrongCountDerived = storageKeyOf({
      specName: "flop-testnet",
      specVersion: 1014040,
      genesisHash: world.genesis,
      metadata: hexBytes(world.metadataHex),
      lastRuntimeUpgrade: hexBytes(world.lastRuntimeUpgradeHex),
      shapeText: shape1040,
      pallet: "ComputeChannel",
      entry: "Channels",
      keys: [],
    });
    expect(wrongCountDerived.derived).toBe(false);
    if (!wrongCountDerived.derived) expect(wrongCountDerived.refused).toContain("takes 1 map keys, not 0");

    // Refuses malformed channel IDs with zero socket opens
    for (const badId of ["0x1234", "0x" + "aa".repeat(31), "0x" + "aa".repeat(33), "0x" + "AA".repeat(32), "not-hex", "../evil"]) {
      const p = parseRecordPaymentArgs(["--height", "396572", "--out", join(makeTempDir("obs-rp-b4-bad-"), "out"), "--channel", badId]);
      expect(typeof p).toBe("string");
      const recBad = makeScriptedFactory(world);
      const resBad = await runRecordPayment(recBad.factory, {
        height: world.height,
        out: join(makeTempDir("obs-rp-b4-bad2-"), "out"),
        channel: badId,
        rpc: TESTNET_RPC_URL,
        sourceSha: null,
        clock: CLOCK,
      });
      expect(resBad.code).toBe(EXIT.usage);
      expect(recBad.asked).toHaveLength(0);
    }
  });

  it("B5: reuses record-run folder checks, never follows symlinks or writes outside out, and never uses height or channel as path segments", async () => {
    const world = loadFixtureWorld("payment-396572-with-channel", 396572, CH396572);
    const fixturesBefore = walkFiles(FIXTURES_DIR);

    // 1. symlink at out
    const box1 = makeTempDir("obs-rp-b5-sym-");
    const target1 = join(box1, "target");
    mkdirSync(target1);
    const linkOut = join(box1, "link-out");
    symlinkSync(target1, linkOut);
    const rec1 = makeScriptedFactory(world);
    expect(
      (await runRecordPayment(rec1.factory, { height: world.height, out: linkOut, channel: world.channel, rpc: TESTNET_RPC_URL, sourceSha: null, clock: CLOCK }))
        .code,
    ).toBe(EXIT.usage);
    expect(rec1.asked).toHaveLength(0);
    expect(readdirSync(target1)).toEqual([]);

    // 2. symlink at out's parent
    const box2 = makeTempDir("obs-rp-b5-psym-");
    const target2 = join(box2, "target");
    mkdirSync(target2);
    const linkParent = join(box2, "link-parent");
    symlinkSync(target2, linkParent);
    const rec2 = makeScriptedFactory(world);
    expect(
      (
        await runRecordPayment(rec2.factory, {
          height: world.height,
          out: join(linkParent, "out"),
          channel: world.channel,
          rpc: TESTNET_RPC_URL,
          sourceSha: null,
          clock: CLOCK,
        })
      ).code,
    ).toBe(EXIT.usage);
    expect(rec2.asked).toHaveLength(0);
    expect(readdirSync(target2)).toEqual([]);

    // 3. regular file at out
    const box3 = makeTempDir("obs-rp-b5-file-");
    const fileOut = join(box3, "out");
    writeFileSync(fileOut, "keep");
    const rec3 = makeScriptedFactory(world);
    expect(
      (await runRecordPayment(rec3.factory, { height: world.height, out: fileOut, channel: world.channel, rpc: TESTNET_RPC_URL, sourceSha: null, clock: CLOCK }))
        .code,
    ).toBe(EXIT.usage);
    expect(readFileSync(fileOut, "utf8")).toBe("keep");

    // 4. non-empty directory at out
    const box4 = makeTempDir("obs-rp-b5-nonempty-");
    mkdirSync(join(box4, "out"));
    writeFileSync(join(box4, "out", "keep"), "x");
    const rec4 = makeScriptedFactory(world);
    expect(
      (
        await runRecordPayment(rec4.factory, {
          height: world.height,
          out: join(box4, "out"),
          channel: world.channel,
          rpc: TESTNET_RPC_URL,
          sourceSha: null,
          clock: CLOCK,
        })
      ).code,
    ).toBe(EXIT.usage);
    expect(readdirSync(join(box4, "out"))).toEqual(["keep"]);

    // 5. missing intermediate parents
    const box5 = makeTempDir("obs-rp-b5-missing-");
    const rec5 = makeScriptedFactory(world);
    expect(
      (
        await runRecordPayment(rec5.factory, {
          height: world.height,
          out: join(box5, "a", "b", "c"),
          channel: world.channel,
          rpc: TESTNET_RPC_URL,
          sourceSha: null,
          clock: CLOCK,
        })
      ).code,
    ).toBe(EXIT.usage);
    expect(readdirSync(box5)).toEqual([]);

    // 6. scripted success keeps all files strictly under out and omits height/channel from filenames
    const boxOk = makeTempDir("obs-rp-b5-ok-");
    const outOk = join(boxOk, "bundle");
    const recOk = makeScriptedFactory(world);
    const resOk = await runRecordPayment(recOk.factory, {
      height: world.height,
      out: outOk,
      channel: world.channel,
      rpc: TESTNET_RPC_URL,
      sourceSha: null,
      clock: CLOCK,
    });
    expect(resOk.code).toBe(EXIT.ok);
    const written = walkFiles(boxOk).map((p) => p.slice(boxOk.length + 1));
    expect(written).toEqual([
      "bundle/lists/anchor.json",
      "bundle/lists/block.json",
      "bundle/lists/channel.json",
      "bundle/lists/head-header.json",
      "bundle/lists/parent-metadata.json",
      "bundle/runs/anchor/SHA256SUMS",
      "bundle/runs/anchor/run.json",
      "bundle/runs/anchor/tape.jsonl",
      "bundle/runs/block/SHA256SUMS",
      "bundle/runs/block/run.json",
      "bundle/runs/block/tape.jsonl",
      "bundle/runs/channel/SHA256SUMS",
      "bundle/runs/channel/run.json",
      "bundle/runs/channel/tape.jsonl",
      "bundle/runs/head-header/SHA256SUMS",
      "bundle/runs/head-header/run.json",
      "bundle/runs/head-header/tape.jsonl",
      "bundle/runs/parent-metadata/SHA256SUMS",
      "bundle/runs/parent-metadata/run.json",
      "bundle/runs/parent-metadata/tape.jsonl",
    ]);
    for (const rel of written) {
      expect(rel).not.toContain(String(world.height));
      expect(rel).not.toContain(world.channel.slice(2));
    }
    expect(walkFiles(FIXTURES_DIR)).toEqual(fixturesBefore);
  });

  it("B6: keeps READ_ONLY_RPC_METHODS unchanged, stops on disallowed planner method with rpc-write attempt and zero socket sends, and makes no https calls", async () => {
    expect([...READ_ONLY_RPC_METHODS].sort()).toEqual([
      "chain_getBlock",
      "chain_getBlockHash",
      "chain_getFinalizedHead",
      "chain_getHeader",
      "rpc_methods",
      "state_getKeysPaged",
      "state_getMetadata",
      "state_getRuntimeVersion",
      "state_getStorage",
      "state_queryStorageAt",
      "system_chain",
      "system_health",
      "system_properties",
    ]);

    const world = loadFixtureWorld("payment-396572-with-channel", 396572, CH396572);
    for (const badMethod of ["author_submitExtrinsic", "system_dryRun", "chain_subscribeNewHeads"]) {
      resetAttempts();
      const out = join(makeTempDir("obs-rp-b6-guard-"), "out");
      const rec = makeScriptedFactory(world);
      const res = await runRecordPayment(rec.factory, {
        height: world.height,
        out,
        channel: world.channel,
        rpc: TESTNET_RPC_URL,
        sourceSha: null,
        clock: CLOCK,
        planner: {
          ...defaultPlanner,
          anchor: () => [{ method: badMethod, params: [], why: "test guard refusal" }],
        },
      });
      expect(res.code).toBe(EXIT.refused);
      expect(rec.asked).toHaveLength(0);
      expect(rec.sockets.every((s) => s.length === 0)).toBe(true);
      expect(attemptLog().some((a) => a.kind === "rpc-write" && a.what.includes(badMethod))).toBe(true);
      expect(existsSync(join(out, "lists"))).toBe(false);
      expect(existsSync(join(out, "runs"))).toBe(false);
      expect(() => checkPayment(out, world.channel, "2.975")).toThrow();
      resetAttempts();
    }

    const okOut = join(makeTempDir("obs-rp-b6-ok-"), "out");
    const recOk = makeScriptedFactory(world);
    const resOk = await runRecordPayment(recOk.factory, {
      height: world.height,
      out: okOut,
      channel: world.channel,
      rpc: TESTNET_RPC_URL,
      sourceSha: null,
      clock: CLOCK,
    });
    expect(resOk.code).toBe(EXIT.ok);
    expect(recOk.httpCalls).toEqual([]);
  });

  it("B7: defaults to testnet RPC endpoint, refuses devnet and unlisted hosts without opening a socket, and writes testnet endpoint into run.json", async () => {
    const world = loadFixtureWorld("payment-396572-with-channel", 396572, CH396572);
    const out = join(makeTempDir("obs-rp-b7-"), "out");

    const parsedDefault = parseRecordPaymentArgs(["--height", "396572", "--out", out]);
    expect(typeof parsedDefault).toBe("object");
    if (typeof parsedDefault === "object") {
      expect(parsedDefault.rpc).toBe("wss://testnet.flop.network");
      expect(parsedDefault.rpc).not.toBe(DEVNET_RPC_URL);
    }

    for (const badRpc of [DEVNET_RPC_URL, "wss://rpc.example.com", "https://api.flop.network", "ws://testnet.flop.network"]) {
      const p = parseRecordPaymentArgs(["--height", "396572", "--out", out, "--rpc", badRpc]);
      expect(typeof p).toBe("string");
      const recBad = makeScriptedFactory(world);
      const resBad = await runRecordPayment(recBad.factory, {
        height: world.height,
        out: join(makeTempDir("obs-rp-b7-bad-"), "out"),
        channel: null,
        rpc: badRpc,
        sourceSha: null,
        clock: CLOCK,
      });
      expect(resBad.code).toBe(EXIT.usage);
      expect(recBad.urlsUsed).toHaveLength(0);
    }

    const rec = makeScriptedFactory(world);
    const res = await runRecordPayment(rec.factory, {
      height: world.height,
      out,
      channel: world.channel,
      rpc: TESTNET_RPC_URL,
      sourceSha: null,
      clock: CLOCK,
    });
    expect(res.code).toBe(EXIT.ok);
    expect(rec.urlsUsed.every((u) => u === "wss://testnet.flop.network")).toBe(true);
    for (const runName of ["anchor", "head-header", "block", "parent-metadata", "channel"]) {
      const runJson = JSON.parse(readFileSync(join(out, "runs", runName, "run.json"), "utf8")) as { endpoint: string };
      expect(runJson.endpoint).toBe("rpc wss://testnet.flop.network");
    }
  });

  it("B8: fails and leaves no usable bundle on metadata or channel RPC error, while preserving a null channel answer", async () => {
    const world = loadFixtureWorld("payment-396572-with-channel", 396572, CH396572);

    // 1. Metadata call error
    const metaErrOut = join(makeTempDir("obs-rp-b8-meta-"), "out");
    const recMetaErr = makeScriptedFactory(world, (method) =>
      method === "state_getMetadata" ? { error: { code: -32000, message: "state discarded" } } : undefined,
    );
    const resMetaErr = await runRecordPayment(recMetaErr.factory, {
      height: world.height,
      out: metaErrOut,
      channel: world.channel,
      rpc: TESTNET_RPC_URL,
      sourceSha: null,
      clock: CLOCK,
    });
    expect(resMetaErr.code).not.toBe(EXIT.ok);
    expect(resMetaErr.reason).toContain("tape.jsonl call 0 failed");
    expect(existsSync(join(metaErrOut, "lists"))).toBe(false);
    expect(existsSync(join(metaErrOut, "runs"))).toBe(false);
    expect(() => checkPayment(metaErrOut, world.channel, "2.975")).toThrow();

    // 2. Channel read error
    const md = parseMetadata(hexBytes(world.metadataHex));
    const chKey = toHex(storageKey(md, "ComputeChannel", "Channels", [hexBytes(world.channel)]));
    const chanErrOut = join(makeTempDir("obs-rp-b8-chan-"), "out");
    const recChanErr = makeScriptedFactory(world, (method, params) =>
      method === "state_getStorage" && params[0] === chKey
        ? { error: { code: -32000, message: "channel read failed" } }
        : undefined,
    );
    const resChanErr = await runRecordPayment(recChanErr.factory, {
      height: world.height,
      out: chanErrOut,
      channel: world.channel,
      rpc: TESTNET_RPC_URL,
      sourceSha: null,
      clock: CLOCK,
    });
    expect(resChanErr.code).not.toBe(EXIT.ok);
    expect(resChanErr.reason).toContain("tape.jsonl call 0 failed");
    expect(existsSync(join(chanErrOut, "lists"))).toBe(false);
    expect(existsSync(join(chanErrOut, "runs"))).toBe(false);
    expect(() => checkPayment(chanErrOut, world.channel, "2.975")).toThrow();

    // 3. Null channel storage answer stays null
    const nullOut = join(makeTempDir("obs-rp-b8-null-"), "out");
    const recNull = makeScriptedFactory(world, (method, params) =>
      method === "state_getStorage" && params[0] === chKey ? { result: null } : undefined,
    );
    const resNull = await runRecordPayment(recNull.factory, {
      height: world.height,
      out: nullOut,
      channel: world.channel,
      rpc: TESTNET_RPC_URL,
      sourceSha: null,
      clock: CLOCK,
    });
    expect(resNull.code).toBe(EXIT.ok);
    const chanTape = readFileSync(join(nullOut, "runs/channel/tape.jsonl"), "utf8");
    expect(chanTape).toContain('"result":null');
    const checkedNull = checkPayment(nullOut, world.channel, "2.975");
    expect(checkedNull.buyer).toBeNull();
    expect(checkedNull.miner).toBeNull();
    expect(checkedNull.escrowRaw).toBeNull();
  });

  it("B9: omits channel run when --channel is omitted and emits exactly one parent-hash channel read when --channel is given", async () => {
    const world = loadFixtureWorld("payment-456258-with-channel", 456258, CH456258);

    // Without --channel
    const noChOut = join(makeTempDir("obs-rp-b9-noch-"), "out");
    const recNoCh = makeScriptedFactory(world);
    const resNoCh = await runRecordPayment(recNoCh.factory, {
      height: world.height,
      out: noChOut,
      channel: null,
      rpc: TESTNET_RPC_URL,
      sourceSha: null,
      clock: CLOCK,
    });
    expect(resNoCh.code).toBe(EXIT.ok);
    expect(readdirSync(join(noChOut, "lists")).sort()).toEqual([
      "anchor.json",
      "block.json",
      "head-header.json",
      "parent-metadata.json",
    ]);
    expect(readdirSync(join(noChOut, "runs")).sort()).toEqual(["anchor", "block", "head-header", "parent-metadata"]);
    expect(
      recNoCh.asked.filter(
        (c) => c.method === "state_getStorage" && c.params[0] !== NEXT_FEE_MULTIPLIER_KEY && c.params[0] !== SYSTEM_EVENTS_KEY && c.params[0] !== UPGRADE_KEYS.lastRuntimeUpgrade,
      ),
    ).toEqual([]);
    const checkedNoCh = checkPayment(noChOut, world.channel, "2.975");
    expect(checkedNoCh.buyer).toBeNull();
    expect(Object.hasOwn(checkedNoCh, "grossSettlementRaw")).toBe(false);

    // With --channel
    const withChOut = join(makeTempDir("obs-rp-b9-withch-"), "out");
    const recWithCh = makeScriptedFactory(world);
    const resWithCh = await runRecordPayment(recWithCh.factory, {
      height: world.height,
      out: withChOut,
      channel: world.channel,
      rpc: TESTNET_RPC_URL,
      sourceSha: null,
      clock: CLOCK,
    });
    expect(resWithCh.code).toBe(EXIT.ok);
    const chanList = JSON.parse(readFileSync(join(withChOut, "lists/channel.json"), "utf8")) as {
      calls: { method: string; params: unknown[] }[];
    };
    expect(chanList.calls).toHaveLength(2);
    expect(chanList.calls[0]!.params[1]).toBe(world.parentHash);
    expect(chanList.calls[1]!.params[1]).toBe(world.blockHash);
    const checkedWithCh = checkPayment(withChOut, world.channel, "2.975");
    expect(checkedWithCh.buyer).not.toBeNull();
    expect(checkedWithCh.miner).not.toBeNull();
    expect(checkedWithCh.matchesExpected).toBe(true);
    expect(checkedWithCh.grossSettlementRaw).toBe("3500000000000000000");
    expect(checkedWithCh.issuances).toHaveLength(2);
    expect(checkedWithCh.channelAfter).toMatchObject({
      recordPresent: true,
      state: "Closed",
      openingDepositRaw: "3500000000000000000",
      stillReserved: null,
    });
  });

  it("B10: writes every run through runRecord with valid SHA256SUMS and request_list_sha256, refusing post-run list edits", async () => {
    const world = loadFixtureWorld("payment-396572-with-channel", 396572, CH396572);
    const fixturesBefore = walkFiles(FIXTURES_DIR);
    const out = join(makeTempDir("obs-rp-b10-"), "out");
    const rec = makeScriptedFactory(world);
    const res = await runRecordPayment(rec.factory, {
      height: world.height,
      out,
      channel: world.channel,
      rpc: TESTNET_RPC_URL,
      sourceSha: null,
      clock: CLOCK,
    });
    expect(res.code).toBe(EXIT.ok);

    for (const name of ["anchor", "head-header", "block", "parent-metadata", "channel"]) {
      const listText = readFileSync(join(out, "lists", `${name}.json`), "utf8");
      const runDir = join(out, "runs", name);
      const files = Object.fromEntries(
        ["SHA256SUMS", "run.json", "tape.jsonl"].map((f) => [f, readFileSync(join(runDir, f), "utf8")]),
      );
      const runManifest = JSON.parse(files["run.json"]!) as { request_list_sha256: string };
      expect(runManifest.request_list_sha256).toBe(sha256(listText));
      const judged = readAnsweredRecording(files, listText, "rpc wss://testnet.flop.network", name);
      expect(judged.usable).toBe(true);
    }

    // Mutating list after run causes both readAnsweredRecording and checkPayment to refuse
    const editedChannelList = readFileSync(join(out, "lists/channel.json"), "utf8").replace(
      "Read ComputeChannel.Channels",
      "Edited ComputeChannel.Channels",
    );
    writeFileSync(join(out, "lists/channel.json"), editedChannelList);
    const chanFiles = Object.fromEntries(
      ["SHA256SUMS", "run.json", "tape.jsonl"].map((f) => [f, readFileSync(join(out, "runs/channel", f), "utf8")]),
    );
    expect(readAnsweredRecording(chanFiles, editedChannelList, "rpc wss://testnet.flop.network", "channel").usable).toBe(
      false,
    );
    expect(() => checkPayment(out, world.channel, "2.975")).toThrow();
    expect(walkFiles(FIXTURES_DIR)).toEqual(fixturesBefore);
  });

  it("refuses reviewed non-testnet runtime before asking parent metadata and leaves empty output folder", async () => {
    const devRows = readFileSync(join(FIXTURES_DIR, "recording-20261111160917-3c228907aa129a01/tape.jsonl"), "utf8")
      .trimEnd()
      .split("\n")
      .slice(1)
      .map((line) => JSON.parse(line) as { request: { method: string; params: unknown[] }; answer: { result: unknown } });
    const devGenesis = devRows.find((r) => r.request.method === "chain_getBlockHash" && r.request.params[0] === 0)!.answer.result;
    const devUpgrade = devRows.find(
      (r) => r.request.method === "state_getStorage" && r.request.params[0] === UPGRADE_KEYS.lastRuntimeUpgrade,
    )!.answer.result;

    const world = loadFixtureWorld("payment-456258-with-channel", 456258, CH456258);
    const out = join(makeTempDir("obs-rp-devnet-"), "out");
    const rec = makeScriptedFactory(world, (method, params) => {
      if (method === "chain_getBlockHash" && params[0] === 0) return { result: devGenesis };
      if (method === "state_getStorage" && params[0] === UPGRADE_KEYS.lastRuntimeUpgrade) return { result: devUpgrade };
      return undefined;
    });
    const res = await runRecordPayment(rec.factory, {
      height: world.height,
      out,
      channel: world.channel,
      rpc: TESTNET_RPC_URL,
      sourceSha: null,
      clock: CLOCK,
    });
    expect(res.code).toBe(EXIT.crashed);
    expect(res.reason).toContain("not reviewed for testnet");
    expect(rec.asked.some((call) => call.method === "state_getMetadata")).toBe(false);
    expect(readdirSync(out)).toEqual([]);
  });

  it("refuses unreviewed runtime with decoder refusal before asking parent metadata", async () => {
    const world = loadFixtureWorld("payment-456258-with-channel", 456258, CH456258);
    const out = join(makeTempDir("obs-rp-unrev-"), "out");
    const unknownGenesis = "0x" + "cd".repeat(32);
    const rec = makeScriptedFactory(world, (method, params) =>
      method === "chain_getBlockHash" && params[0] === 0 ? { result: unknownGenesis } : undefined,
    );
    const res = await runRecordPayment(rec.factory, {
      height: world.height,
      out,
      channel: world.channel,
      rpc: TESTNET_RPC_URL,
      sourceSha: null,
      clock: CLOCK,
    });
    expect(res.code).toBe(EXIT.crashed);
    expect(res.reason).not.toMatch(/TypeError|Cannot read/i);
    expect(res.reason).toContain("reviewed");
    expect(rec.asked.some((call) => call.method === "state_getMetadata")).toBe(false);
    expect(readdirSync(out)).toEqual([]);
  });

  it("refuses parent channel storage answer that is neither 0x hex bytes nor null and leaves empty output folder", async () => {
    const world = loadFixtureWorld("payment-456258-with-channel", 456258, CH456258);

    for (const badValue of ["0xzz", 123] as const) {
      const out = join(makeTempDir("obs-rp-badch-"), "out");
      const rec = makeScriptedFactory(world, (method, params) =>
        method === "state_getStorage" && params[1] === world.parentHash ? { result: badValue } : undefined,
      );
      const res = await runRecordPayment(rec.factory, {
        height: world.height,
        out,
        channel: world.channel,
        rpc: TESTNET_RPC_URL,
        sourceSha: null,
        clock: CLOCK,
      });
      expect(res.code).toBe(EXIT.crashed);
      expect(res.reason).toContain("invalid storage bytes");
      expect(readdirSync(out)).toEqual([]);
    }
  });

  it("refuses non-hex parent metadata bytes even when --channel is omitted", async () => {
    const world = loadFixtureWorld("payment-456258-with-channel", 456258, CH456258);
    const out = join(makeTempDir("obs-rp-badmeta-"), "out");
    const rec = makeScriptedFactory(world, (method) => (method === "state_getMetadata" ? { result: "0xzz" } : undefined));
    const res = await runRecordPayment(rec.factory, {
      height: world.height,
      out,
      channel: null,
      rpc: TESTNET_RPC_URL,
      sourceSha: null,
      clock: CLOCK,
    });
    expect(res.code).toBe(EXIT.crashed);
    expect(res.reason).toContain("did not return valid metadata bytes");
    expect(readdirSync(out)).toEqual([]);
  });

  it("limits discovered voucher context to the target channel settlement extrinsic", async () => {
    const world = loadFixtureWorld("payment-456258-with-channel", 456258, CH456258);
    const foreignAsset = "0x" + "aa".repeat(32);
    const foreignOwner = "0x" + "bb".repeat(32);
    const realDecode = scaleBlock.decodeBlockEvents;
    let settledExt = -1;

    async function runWithExtraPhase(choosePhase: (ext: number) => number) {
      const spy = vi.spyOn(scaleBlock, "decodeBlockEvents").mockImplementationOnce((input) => {
        const res = realDecode(input);
        if (!res.decoded) throw Error(res.refused);
        const settled = res.events.find(
          (e) =>
            e.pallet === "ComputeChannel" &&
            e.event === "Settled" &&
            (e.fields as Record<string, unknown>)?.channel_id === world.channel,
        )!;
        settledExt = (settled.phase as { variant: string; fields: number }).fields;
        const extra = {
          ...settled,
          index: 999,
          phase: { variant: "ApplyExtrinsic", fields: choosePhase(settledExt) },
          pallet: "Assets",
          event: "Issued",
          fields: { asset_id: foreignAsset, owner: foreignOwner },
        };
        return { ...res, events: [...res.events, extra] };
      });
      const out = join(makeTempDir("obs-rp-vctx-"), "out");
      const rec = makeScriptedFactory(world, (method, params) => {
        if (world.answers.has(JSON.stringify([method, params]))) return undefined;
        if (method === "state_getStorage") return { result: null };
        return undefined;
      });
      try {
        const res = await runRecordPayment(rec.factory, {
          height: world.height,
          out,
          channel: world.channel,
          rpc: TESTNET_RPC_URL,
          sourceSha: null,
          voucher: true,
          clock: CLOCK,
        });
        expect(res.code).toBe(EXIT.ok);
        return rec.asked.filter((c) => c.method === "state_getStorage").map((c) => String(c.params[0]));
      } finally {
        spy.mockRestore();
      }
    }

    const otherKeys = await runWithExtraPhase((ext) => ext + 100);
    const sameKeys = await runWithExtraPhase((ext) => ext);
    expect(settledExt).toBeGreaterThanOrEqual(0);
    expect(sameKeys.length).toBeGreaterThan(otherKeys.length);
  });
});

describe("flop-observatory record-payment in the first block after an upgrade", () => {
  type Call = [method: string, ...params: unknown[]];
  interface Options {
    answer?: (method: string, params: unknown[]) => Reply | undefined;
    channel?: string | null;
    voucher?: boolean;
    planner?: PaymentPlanner;
    /** The stage, counted from 1, whose socket does not open. */
    unopened?: number;
  }
  const SAVED = join(FIXTURES_DIR, "testnet-1014049-note/bundles/settle-1064136");
  const CHANNEL = "0xc4272da136f0381041cde93368f905a60902efa312189963546daa656adaac4e";
  const AMOUNT = "8.4461530901499";
  const MARKER = UPGRADE_KEYS.lastRuntimeUpgrade;
  const GRANDPARENT = "0x" + "6a".repeat(32);
  const STAGES = ["anchor", "head-header", "block", "parent-metadata", "channel"];
  const EXTRA = ["grandparent-hash", "grandparent-metadata"];
  const BAD_HASH = "grandparent-hash stage did not return a valid block hash";
  const BAD_VERSION = "grandparent-metadata stage did not return a valid runtime version";
  const BAD_METADATA = "grandparent-metadata stage did not return valid metadata bytes";

  const saved = loadFixtureWorld("testnet-1014049-note/bundles/settle-1064136", 1064136, CHANNEL);
  const { blockHash: BLOCK, parentHash: PARENT } = saved;
  const CHANNEL_KEY = readRuns(SAVED).get("channel")!.calls[0]!.params[0] as string;
  const base = checkPayment(SAVED, CHANNEL, AMOUNT);

  afterEach(() => {
    vi.restoreAllMocks();
    for (const d of tempDirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  const key = (method: string, ...params: unknown[]): string => JSON.stringify([method, params]);
  const version = (specVersion: number) => ({ ...(saved.answers.get(key("state_getRuntimeVersion", PARENT)) as object), specVersion });
  const metadataOf = (specVersion: number): string =>
    specVersion === 1014049 ? saved.metadataHex : hexOf(readFileSync(join(FIXTURES_DIR, `testnet-${specVersion}-candidate/metadata.scale`)));
  /** A long answer as its digest, so a failing test prints a short line. */
  const brief = (value: unknown): unknown => (typeof value === "string" && value.length > 200 ? sha256(value) : value);

  function changed(world: RecordedPaymentWorld, ...changes: [at: string, answer: unknown][]): RecordedPaymentWorld {
    return { ...world, answers: new Map([...world.answers, ...changes]) };
  }
  /** The saved payment in the first block that ran one runtime, after a parent that ran another. */
  function upgrade(parent: number, own: number): RecordedPaymentWorld {
    return changed(
      saved,
      [key("state_getStorage", MARKER, PARENT), markerOf(parent)],
      [key("state_getStorage", MARKER, BLOCK), markerOf(own)],
      [key("state_getRuntimeVersion", BLOCK), version(own)],
      [key("state_getRuntimeVersion", PARENT), version(own)],
      [key("state_getMetadata", PARENT), metadataOf(own)],
      [key("chain_getBlockHash", saved.height - 2), GRANDPARENT],
      [key("state_getRuntimeVersion", GRANDPARENT), version(parent)],
      [key("state_getMetadata", GRANDPARENT), metadataOf(parent)],
    );
  }
  /** The same payment at height 1, where block 0 is the parent, or at height 2, where it is the grandparent. */
  function lowered(world: RecordedPaymentWorld, height: 1 | 2): RecordedPaymentWorld {
    const first = height === 1 ? PARENT : GRANDPARENT;
    const parentHash = height === 1 ? world.genesis : PARENT;
    const answers = new Map([...world.answers].filter(([at]) => !at.startsWith('["chain_getBlockHash"')).map(([at, answer]) => [at.replace(first, world.genesis), answer] as const));
    const header = { ...(answers.get(key("chain_getHeader", BLOCK)) as object), number: `0x${height}`, parentHash };
    const body = answers.get(key("chain_getBlock", BLOCK)) as { block: object };
    return changed(
      { ...world, height, parentHash, answers },
      [key("chain_getBlockHash", height - 1), parentHash],
      [key("chain_getBlockHash", height), BLOCK],
      [key("chain_getBlockHash", 0), world.genesis],
      [key("chain_getHeader", BLOCK), header],
      [key("chain_getBlock", BLOCK), { ...body, block: { ...body.block, header } }],
    );
  }

  const up = upgrade(1014047, 1014049);
  const parentMarker = (answer: unknown) => changed(up, [key("state_getStorage", MARKER, PARENT), answer]);
  /** The finalized head is the parent, which the block stage and the head's own stage then both name. */
  const headAtParent = {
    ...changed(up, [key("chain_getFinalizedHead"), PARENT], [key("chain_getHeader", PARENT), { number: `0x${(up.height - 1).toString(16)}`, parentHash: GRANDPARENT }]),
    finalizedHead: PARENT,
  };

  /** What the recorder asks without the two extra stages, in order. */
  function usual({ height, blockHash, parentHash, finalizedHead }: RecordedPaymentWorld, channel = true): Call[] {
    const reads: Call[] = [
      ["chain_getBlockHash", 0],
      ["chain_getFinalizedHead"],
      ["chain_getBlockHash", height],
      ["chain_getBlockHash", height - 1],
      ["chain_getHeader", finalizedHead],
      ["chain_getHeader", blockHash],
      ["chain_getBlock", blockHash],
      ["state_getStorage", SYSTEM_EVENTS_KEY, blockHash],
      ["state_getStorage", MARKER, blockHash],
      ["state_getRuntimeVersion", blockHash],
      ["state_getMetadata", parentHash],
      ["state_getRuntimeVersion", parentHash],
      ["state_getStorage", NEXT_FEE_MULTIPLIER_KEY, parentHash],
      ["state_getStorage", MARKER, parentHash],
    ];
    return channel ? [...reads, ["state_getStorage", CHANNEL_KEY, parentHash], ["state_getStorage", CHANNEL_KEY, blockHash]] : reads;
  }
  const extra = ({ height }: RecordedPaymentWorld, grandparent = GRANDPARENT): Call[] => [
    ["chain_getBlockHash", height - 2],
    ["state_getRuntimeVersion", grandparent],
    ["state_getMetadata", grandparent],
  ];

  async function record(world: RecordedPaymentWorld, o: Options = {}) {
    const out = join(makeTempDir("obs-rp-upgrade-"), "out");
    const node = makeScriptedFactory(world, o.answer);
    let stage = 0;
    const result = await runRecordPayment(
      (rpcUrl) => (++stage === o.unopened ? network(() => "silent", { rpcUrl, failOpen: true }).t : node.factory(rpcUrl)),
      {
        height: world.height,
        out,
        channel: o.channel === undefined ? CHANNEL : o.channel,
        rpc: TESTNET_RPC_URL,
        sourceSha: null,
        voucher: o.voucher,
        planner: o.planner,
        clock: () => "2026-12-02T00:00:00.000Z",
      },
    );
    return { out, result, asked: node.asked.map(({ method, params }): Call => [method, ...params]) };
  }
  type Recorded = Awaited<ReturnType<typeof record>>;
  function expectKept({ out, result }: Recorded, stages: readonly string[]): void {
    expect(result.code, result.reason).toBe(EXIT.ok);
    expect(result.summary!.runs).toEqual(stages);
    expect(readdirSync(join(out, "runs")).sort()).toEqual([...stages].sort());
    expect(readdirSync(join(out, "lists")).sort()).toEqual(stages.map((name) => `${name}.json`).sort());
  }
  function expectDropped({ out, result }: Recorded, reason: string): void {
    expect(result).toEqual({ code: EXIT.crashed, reason, summary: null });
    expect(readdirSync(out)).toEqual([]);
  }
  const reply = (method: string, param: unknown, answer: Reply): Options => ({
    answer: (m, params) => (m === method && params[0] === param ? answer : undefined),
  });
  const hashReply = (answer: Reply) => reply("chain_getBlockHash", up.height - 2, answer);
  const versionReply = (answer: Reply) => reply("state_getRuntimeVersion", GRANDPARENT, answer);
  const metadataReply = (answer: Reply) => reply("state_getMetadata", GRANDPARENT, answer);
  /** A copy of a recording with its runs changed and every checksum made again. */
  function savedAgain(out: string, change: (runs: Map<string, SavedRun>) => void): string {
    const runs = readRuns(out);
    change(runs);
    return writeRuns(makeTempDir("obs-rp-again-"), runs);
  }
  const parentFacts = (p: typeof base) => [p.buyer, p.miner, p.escrowRaw, p.minerPaidRaw, p.matchesExpected];

  it.each([
    [1014047, 1014049],
    [1014049, 1014057],
  ])("records the grandparent's hash, version and metadata after the channel: %i, then %i", async (parent, own) => {
    const world = upgrade(parent, own);
    const r = await record(world);
    expectKept(r, [...STAGES, ...EXTRA]);
    expect(r.asked).toEqual([...usual(world), ...extra(world)]);
    const runs = readRuns(r.out);
    expect(EXTRA.map((name) => runs.get(name)!.calls.map((c) => brief(c.result)))).toEqual([[GRANDPARENT], [version(parent), sha256(metadataOf(parent))]]);
  });

  it("asks for the finalized head's header as before when that head is the parent", async () => {
    const r = await record(headAtParent);
    expectKept(r, [...STAGES, ...EXTRA]);
    expect(r.asked).toEqual([...usual(headAtParent), ...extra(headAtParent)]);
    expect(r.asked.filter(([method, at]) => method === "chain_getHeader" && at === PARENT)).toHaveLength(1);
  });

  it("asks for block 0 again at height 2 and keeps the recording", async () => {
    const world = lowered(up, 2);
    const r = await record(world);
    expectKept(r, [...STAGES, ...EXTRA]);
    expect(r.asked).toEqual([...usual(world), ...extra(world, world.genesis)]);
    expect(r.asked.filter(([method, at]) => method === "chain_getBlockHash" && at === 0)).toHaveLength(2);
    expect(checkPayment(r.out, CHANNEL, AMOUNT)).toMatchObject({ height: 2, buyer: base.buyer, miner: base.miner });
    expect(() => feeLevel(r.out)).toThrow("ambiguous recorded answer for chain_getBlockHash");
    expect(feeLevel(savedAgain(r.out, (runs) => runs.delete("grandparent-hash")))).toMatchObject({ height: 2, block: BLOCK });
  });

  it.each([
    ["a later reviewed runtime at the parent", upgrade(1014057, 1014049)],
    ["a channel whose record is gone after the block", changed(up, [key("state_getStorage", CHANNEL_KEY, BLOCK), null])],
  ])("runs both stages for %s", async (_name, world) => {
    const r = await record(world);
    expectKept(r, [...STAGES, ...EXTRA]);
    expect(r.asked).toEqual([...usual(world), ...extra(world)]);
  });

  it("keeps the recording when the node gives the parent's own hash for the grandparent", async () => {
    const world = changed(up, [key("chain_getBlockHash", up.height - 2), PARENT]);
    const r = await record(world);
    expectKept(r, [...STAGES, ...EXTRA]);
    expect(r.asked).toEqual([...usual(world), ...extra(world, PARENT)]);
  });

  const silentPlan: PaymentPlanner = { ...defaultPlanner, parentMetadata: (at) => defaultPlanner.parentMetadata(at).filter((c) => c.params[0] !== MARKER) };
  it.each<[name: string, world: RecordedPaymentWorld, options?: Options, requests?: Call[]]>([
    ["no channel is given", up, { channel: null }, usual(up, false)],
    ["the parent ran the block's own runtime", parentMarker(markerOf(1014049))],
    ["the parent ran a runtime that is not reviewed", parentMarker(markerOf(1014050))],
    ["the parent ran 1014058, whose review is open", parentMarker(markerOf(STAGED))],
    ["the parent ran 1014058 with a made up review", parentMarker(markerOf(STAGED))],
    ["the parent's marker gives another name and version", parentMarker(markerOf(1014047, "Flop-testnet"))],
    ["the parent's marker gives another name only", parentMarker(markerOf(1014049, "Flop-testnet"))],
    ["the parent has no marker", parentMarker(null)],
    ["the parent's marker is no hex bytes", parentMarker("0x123")],
    ["the plan does not ask for the parent's marker", up, { planner: silentPlan }, usual(up).filter(([, at, block]) => at !== MARKER || block !== PARENT)],
    ["the channel has no record at the parent", changed(up, [key("state_getStorage", CHANNEL_KEY, PARENT), null])],
    ["the block is block 1", lowered(up, 1)],
  ])("asks only the earlier requests when %s", async (name, world, options = {}, requests = usual(world)) => {
    if (name.endsWith("a made up review")) stage1014058();
    const r = await record(world, options);
    expectKept(r, options.channel === null ? STAGES.slice(0, -1) : STAGES);
    expect(r.asked).toEqual(requests);
  });

  it("stops before the parent's metadata when the block's marker has another name", async () => {
    const world = changed(up, [key("state_getStorage", MARKER, BLOCK), markerOf(1014049, "Flop-testnet")]);
    const r = await record(world);
    expectDropped(r, "no reviewed runtime: the block's LastRuntimeUpgrade names spec \"Flop-testnet\" 1014049, which no reviewed line names");
    expect(r.asked).toEqual(usual(world).slice(0, 10));
  });

  it.each([
    ["block", "without an upgrade", BLOCK, parentMarker(markerOf(1014049)), STAGES, []],
    ["parent", "without an upgrade", PARENT, parentMarker(markerOf(1014049)), STAGES, []],
    ["block", "after an upgrade", BLOCK, up, [...STAGES, ...EXTRA], extra(up)],
    ["parent", "after an upgrade", PARENT, up, [...STAGES, ...EXTRA], extra(up)],
  ])("keeps a version answer at the %s, %s, that it refuses at the grandparent", async (stage, _when, at, world, stages, more) => {
    for (const bad of [{ ...version(1014049), specName: "" }, version(-1)]) {
      const r = await record(changed(world, [key("state_getRuntimeVersion", at), bad]));
      expectKept(r, stages);
      expect(r.asked).toEqual([...usual(world), ...more]);
      const run = readRuns(r.out).get(stage === "block" ? "block" : "parent-metadata")!;
      expect(run.calls.find((c) => c.method === "state_getRuntimeVersion")!.result).toEqual(bad);
    }
  });

  it.each<[string, unknown]>([
    ["null", null],
    ["in upper case digits", GRANDPARENT.replaceAll("a", "A")],
    ["without 0x", GRANDPARENT.slice(2)],
    ["behind a blank", ` ${GRANDPARENT}`],
    ["one digit short", GRANDPARENT.slice(0, -1)],
    ["one digit long", `${GRANDPARENT}a`],
    ["a number", 1064134],
    ["a list that holds the hash", [GRANDPARENT]],
  ])("refuses a grandparent hash that is %s", async (_name, result) => {
    const r = await record(up, hashReply({ result }));
    expectDropped(r, BAD_HASH);
    expect(r.asked).toEqual([...usual(up), ...extra(up).slice(0, 1)]);
  });

  it.each<[string, unknown]>([
    ["null", null],
    ["a list", ["flop-testnet", 1014047]],
    ["no name", { specVersion: 1014047 }],
    ["an empty name", { specName: "", specVersion: 1014047 }],
    ["a name of spaces", { specName: "   ", specVersion: 1014047 }],
    ["a name of a tab and a line feed", { specName: "\t\n", specVersion: 1014047 }],
    ["a name of a no-break space", { specName: "\u00a0", specVersion: 1014047 }],
    ["a number as the name", { specName: 1014047, specVersion: 1014047 }],
    ["no version", { specName: "flop-testnet" }],
    ["text as the version", { specName: "flop-testnet", specVersion: "1014047" }],
    ["version -1", { specName: "flop-testnet", specVersion: -1 }],
    ["version 1.5", { specName: "flop-testnet", specVersion: 1.5 }],
    ["a version one above 32 bits", { specName: "flop-testnet", specVersion: 4294967296 }],
  ])("refuses a grandparent version answer with %s", async (_name, result) => {
    const r = await record(up, versionReply({ result }));
    expectDropped(r, BAD_VERSION);
    expect(r.asked).toEqual([...usual(up), ...extra(up)]);
  });

  it.each<[string, unknown]>([
    ["version 0", { specName: "flop-testnet", specVersion: 0 }],
    ["the largest version of 32 bits", { specName: "flop-testnet", specVersion: 4294967295 }],
    ["blanks around the name", { specName: " flop-testnet ", specVersion: 1014047 }],
    ["an unknown member", { specName: "flop-testnet", specVersion: 1014047, note: null }],
    ["the block's own version", { specName: "flop-testnet", specVersion: 1014049 }],
  ])("keeps a grandparent version answer with %s", async (_name, result) => {
    const r = await record(up, versionReply({ result }));
    expectKept(r, [...STAGES, ...EXTRA]);
    expect(readRuns(r.out).get("grandparent-metadata")!.calls[0]!.result).toEqual(result);
  });

  it.each<[string, unknown]>([
    ["null", null],
    ["empty text", ""],
    ["0x alone", "0x"],
    ["text that is no hex", "not-hex"],
    ["an odd number of digits", "0x123"],
    ["in upper case digits", "0xAB"],
    ["a number", 123],
    ["true", true],
    ["an empty list", []],
    ["a list that holds bytes", ["0x00"]],
    ["an empty object", {}],
  ])("refuses grandparent metadata that is %s", async (_name, result) => {
    const r = await record(up, metadataReply({ result }));
    expectDropped(r, BAD_METADATA);
    expect(r.asked).toEqual([...usual(up), ...extra(up)]);
  });

  it("names the version answer first when it refuses both", async () => {
    const r = await record(changed(up, [key("state_getRuntimeVersion", GRANDPARENT), null], [key("state_getMetadata", GRANDPARENT), null]));
    expectDropped(r, BAD_VERSION);
  });

  // The transport's time limit here is 50 ms. No right answer ever follows a bad one, so the clock decides nothing.
  const nodeError: Reply = { error: { code: -32000, message: "the node gives no answer" } };
  it.each<[name: string, options: Options, stage: string, call: number, requests: number]>([
    ["the hash request gets an error", hashReply(nodeError), "grandparent-hash", 0, 1],
    ["the hash request gets bytes that are not JSON", hashReply({ raw: () => "not JSON" }), "grandparent-hash", 0, 1],
    ["the hash request gets an answer without an id", hashReply({ raw: () => JSON.stringify({ jsonrpc: "2.0", result: GRANDPARENT }) }), "grandparent-hash", 0, 1],
    ["the hash request gets the answer to another id", hashReply({ raw: (id) => JSON.stringify({ jsonrpc: "2.0", id: id + 1, result: GRANDPARENT }) }), "grandparent-hash", 0, 1],
    ["the hash request gets neither result nor error", hashReply({ raw: (id) => JSON.stringify({ jsonrpc: "2.0", id }) }), "grandparent-hash", 0, 1],
    ["the hash request gets no answer", hashReply("silent"), "grandparent-hash", 0, 1],
    ["the version request gets an error", versionReply(nodeError), "grandparent-metadata", 0, 3],
    ["the version request gets no answer", versionReply("silent"), "grandparent-metadata", 0, 3],
    ["the metadata request gets an error", metadataReply(nodeError), "grandparent-metadata", 1, 3],
    ["the metadata request gets no answer", metadataReply("silent"), "grandparent-metadata", 1, 3],
  ])("drops the recording when %s", async (_name, options, stage, call, requests) => {
    const r = await record(up, options);
    expectDropped(r, `${stage}: tape.jsonl call ${call} failed`);
    expect(r.asked).toEqual([...usual(up), ...extra(up).slice(0, requests)]);
  });

  it.each([
    ["grandparent-hash", 6, 0],
    ["grandparent-metadata", 7, 1],
  ])("drops the recording when the socket of the %s stage does not open", async (stage, unopened, requests) => {
    const r = await record(up, { unopened });
    expectDropped(r, `${stage}: tape.jsonl call 0 failed`);
    expect(r.asked).toEqual([...usual(up), ...extra(up).slice(0, requests)]);
  });

  it.each([
    ["1014047, then 1014049", up],
    ["1014049, then 1014057", upgrade(1014049, 1014057)],
    ["1014047, then 1014049, with the parent as the finalized head", headAtParent],
  ])("gives the payment check the parent's channel record: %s", async (_name, world) => {
    expect(parentFacts(base)).not.toContain(null);
    expect(base.matchesExpected).toBe(true);
    const r = await record(world);
    expect(parentFacts(checkPayment(r.out, CHANNEL, AMOUNT))).toEqual(parentFacts(base));
    const without = checkPayment(savedAgain(r.out, (runs) => runs.delete("grandparent-metadata")), CHANNEL, AMOUNT);
    expect(parentFacts(without)).toEqual([null, null, null, null, null]);
  });

  it("leaves the parent's record unknown when the metadata is another one", async () => {
    const r = await record(up, metadataReply({ result: "0x00" }));
    expectKept(r, [...STAGES, ...EXTRA]);
    const read = checkPayment(r.out, CHANNEL, AMOUNT);
    expect(parentFacts(read)).toEqual([null, null, null, null, null]);
    for (const evidence of [read.fieldEvidence.buyer, read.fieldEvidence.miner, read.fieldEvidence.escrowRaw]) {
      expect(evidence).toContain(`ComputeChannel.Channels seq 0 at ${PARENT} withheld: read not recorded`);
    }
    const others = (p: typeof base) => [p.status, p.hash, p.height, p.reportedMinerRaw, p.grossSettlementRaw, p.fees.map((f) => [f.kind, f.raw, f.event, f.payer]), p.channelAfter];
    expect(others(read)).toEqual(others(base));
  });

  it("lets channel-cost pair the metadata with its own version", async () => {
    const good = await record(up);
    const other = await record(up, metadataReply({ result: "0x00" }));
    for (const r of [good, other]) expect(readBlocks(r.out).map((b) => [b.hash, b.specVersion])).toEqual([[BLOCK, 1014049]]);
    const contradicting = await record(changed(up, [key("state_getRuntimeVersion", GRANDPARENT), version(1014049)], [key("state_getMetadata", GRANDPARENT), "0x00"]));
    expectKept(contradicting, [...STAGES, ...EXTRA]);
    expect(() => readBlocks(contradicting.out)).toThrow("conflicting runtime metadata");
    expect(readBlocks(savedAgain(good.out, () => {}))).toHaveLength(1);
    expect(() => readBlocks(savedAgain(good.out, (runs) => runs.get("grandparent-metadata")!.calls.shift()))).toThrow("conflicting runtime metadata");
  });

  it("runs both stages before the voucher stages, whose requests stay the same", async () => {
    const VOUCHER = ["voucher-state", "voucher-instruments"];
    const decode = vi.spyOn(scaleBlock, "decodeStorageValue");
    const answer: Options["answer"] = (method, params) => (method === "state_getStorage" && !up.answers.has(key(method, ...params)) ? { result: null } : undefined);
    const r = await record(up, { voucher: true, answer });
    expectKept(r, [...STAGES, ...EXTRA, ...VOUCHER]);
    expect(r.asked.slice(0, 19)).toEqual([...usual(up), ...extra(up)]);
    const unreviewed = await record(parentMarker(markerOf(1014050)), { voucher: true, answer });
    expectKept(unreviewed, [...STAGES, ...VOUCHER]);
    for (const name of VOUCHER) {
      expect(readFileSync(join(r.out, "lists", `${name}.json`), "utf8")).toBe(readFileSync(join(unreviewed.out, "lists", `${name}.json`), "utf8"));
    }
    expect(decode.mock.calls.filter(([input]) => input.pallet === "ComputeChannel")).toHaveLength(0);
  });
});
