import { NEXT_FEE_MULTIPLIER_KEY } from "../src/channel-cost/recordings.js";
import { createHash } from "node:crypto";
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { feedText } from "../src/feed.js";
import { resetAttempts } from "../src/guard.js";
import { checkPayment, renderPayment } from "../src/payment-check.js";
import { TESTNET_RPC_URL, runRecordPayment } from "../src/record-payment.js";
import { EXIT } from "../src/run-command.js";
import * as block from "../src/scale/block.js";
import type { BlockEvent } from "../src/scale/events.js";
import type { Transport } from "../src/transport.js";
import { UPGRADE_KEYS } from "../src/upgrade-watch.js";
import { network, type Reply } from "./helpers/answering.js";
import { sample } from "./helpers/payment-sample.js";

const FIXTURES_DIR = new URL("../fixtures/", import.meta.url).pathname;
const CH396572 = "0x8ac17ccf172a18e70cf47e93b5885acfb48f21233b9fbbcef8f39b623ea414d9";
const CH456258 = "0xb9cf90c5cbe33c93aa50e8d97bb270efb78a38e130cfa8ff4095f572aea7f6ba";
const CH461430 = "0x39a494d0f666f033ab8f2a067b9e9791f930406d6db4d37e053a341c23416456";
const CLOCK = () => "2026-12-02T07:50:00.000Z";
const FINALITY_CLAIM = "at or under the finalized head, by this endpoint's answers";

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.restoreAllMocks();
  resetAttempts();
});

afterAll(() => {
  for (const d of tempDirs) rmSync(d, { recursive: true, force: true });
});

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function encodeU128LE(value: bigint): string {
  const buf = Buffer.alloc(16);
  let v = value;
  for (let i = 0; i < 16; i++) {
    buf[i] = Number(v & 0xffn);
    v >>= 8n;
  }
  return buf.toString("hex");
}

// Channel record bytes: agent(0..32), miner(32..64), ..., escrow(193..209), ..., state(237)
function mutateChannelBytes(
  originalHex: string,
  opts: { agent?: string; miner?: string; escrow?: bigint; stateByte?: "00" | "02" },
): string {
  const raw = originalHex.slice(2);
  const agent = opts.agent ? opts.agent.slice(2) : raw.slice(0, 64);
  const miner = opts.miner ? opts.miner.slice(2) : raw.slice(64, 128);
  const mid = raw.slice(128, 386);
  const escrow = opts.escrow !== undefined ? encodeU128LE(opts.escrow) : raw.slice(386, 418);
  const between = raw.slice(418, 474);
  const state = opts.stateByte ?? raw.slice(474, 476);
  const tail = raw.slice(476);
  return "0x" + agent + miner + mid + escrow + between + state + tail;
}

function copyFixture(name: string): string {
  const dir = makeTempDir("obs-after-");
  cpSync(join(FIXTURES_DIR, name), dir, { recursive: true });
  return dir;
}

function rewriteRun(
  runDir: string,
  listPath: string,
  transformCalls: (rows: Record<string, unknown>[]) => void,
  opts: { endpoint?: string } = {},
): void {
  const list = JSON.parse(readFileSync(listPath, "utf8")) as {
    schema: string;
    calls: { method: string; params: unknown[]; why: string }[];
  };
  const rows = readFileSync(join(runDir, "tape.jsonl"), "utf8")
    .trimEnd()
    .split("\n")
    .map((line) => JSON.parse(line) as Record<string, unknown>);
  const run = JSON.parse(readFileSync(join(runDir, "run.json"), "utf8")) as Record<string, unknown>;
  transformCalls(rows);
  list.calls = rows.slice(1).map((r, i) => {
    const req = r.request as { method: string; params: unknown[] };
    return { method: req.method, params: req.params, why: list.calls[i]?.why ?? "synthetic state after call" };
  });
  const newListText = feedText(list);
  const newTapeText = rows.map((r) => JSON.stringify(r)).join("\n") + "\n";
  if (opts.endpoint) run.endpoint = opts.endpoint;
  run.calls = { asked: list.calls.length, answered: list.calls.length, failed: 0 };
  run.request_list_sha256 = sha256(newListText);
  run.exit_reason = `every call was made and recorded: ${list.calls.length} answered, 0 failed on the way`;
  const newRunText = feedText(run);
  const newSums = `${sha256(newRunText)}  run.json\n${sha256(newTapeText)}  tape.jsonl\n`;
  writeFileSync(listPath, newListText);
  writeFileSync(join(runDir, "run.json"), newRunText);
  writeFileSync(join(runDir, "tape.jsonl"), newTapeText);
  writeFileSync(join(runDir, "SHA256SUMS"), newSums);
}

function writeSealedRun(
  bundleDir: string,
  runName: string,
  calls: { method: string; params: unknown[]; why: string }[],
  results: unknown[],
): void {
  const listPath = join(bundleDir, "lists", `${runName}.json`);
  const runDir = join(bundleDir, "runs", runName);
  mkdirSync(runDir, { recursive: true });
  const listText = feedText({ schema: "flop-observatory/requests@0", calls });
  const tapeRows: string[] = [JSON.stringify({ schema: "flop-observatory/tape@0" })];
  for (let i = 0; i < calls.length; i++) {
    tapeRows.push(
      JSON.stringify({
        answer: { result: results[i] },
        request: { kind: "rpc", method: calls[i]!.method, params: calls[i]!.params },
        seq: i,
      }),
    );
  }
  const tapeText = tapeRows.join("\n") + "\n";
  const runText = feedText({
    schema: "flop-observatory/record-run@0",
    started_at: CLOCK(),
    ended_at: CLOCK(),
    source_sha: null,
    endpoint: `rpc ${TESTNET_RPC_URL}`,
    request_list_sha256: sha256(listText),
    calls: { asked: calls.length, answered: calls.length, failed: 0 },
    exit_code: 0,
    exit_reason: `every call was made and recorded: ${calls.length} answered, 0 failed on the way`,
  });
  const sumsText = `${sha256(runText)}  run.json\n${sha256(tapeText)}  tape.jsonl\n`;
  writeFileSync(listPath, listText);
  writeFileSync(join(runDir, "run.json"), runText);
  writeFileSync(join(runDir, "tape.jsonl"), tapeText);
  writeFileSync(join(runDir, "SHA256SUMS"), sumsText);
}

function channelParts(bundleDir: string, suffix: string) {
  const rows = readFileSync(join(bundleDir, `runs/channel-${suffix}/tape.jsonl`), "utf8")
    .trimEnd()
    .split("\n")
    .slice(1)
    .map((l) => JSON.parse(l) as { request: { method: string; params: [string, string] }; answer: { result: string | null } });
  const parentRow = rows[0]!;
  const afterRow = rows[1]!;
  return {
    key: parentRow.request.params[0],
    parentHash: parentRow.request.params[1],
    parentHex: parentRow.answer.result!,
    blockHash: afterRow.request.params[1],
    afterHex: afterRow.answer.result!,
  };
}

function loadWorld(fixtureName: string, height: number) {
  const dir = join(FIXTURES_DIR, fixtureName);
  const runs = readdirSync(join(dir, "runs")).sort();
  const answers = new Map<string, unknown>();
  for (const r of runs) {
    const rows = readFileSync(join(dir, "runs", r, "tape.jsonl"), "utf8")
      .trimEnd()
      .split("\n")
      .slice(1)
      .map((l) => JSON.parse(l) as { request: { method: string; params: unknown[] }; answer: { result: unknown } });
    for (const row of rows) {
      answers.set(JSON.stringify([row.request.method, row.request.params]), row.answer.result);
    }
  }
  const blockHash = answers.get(JSON.stringify(["chain_getBlockHash", [height]])) as string;
  const header = answers.get(JSON.stringify(["chain_getHeader", [blockHash]])) as { parentHash: string };
  const finalizedHead = answers.get(JSON.stringify(["chain_getFinalizedHead", []])) as string;
  answers.set(JSON.stringify(["chain_getBlockHash", [height - 1]]), header.parentHash);
  answers.set(JSON.stringify(["state_getStorage", [NEXT_FEE_MULTIPLIER_KEY, header.parentHash]]), null);
  answers.set(
    JSON.stringify(["state_getStorage", [UPGRADE_KEYS.lastRuntimeUpgrade, header.parentHash]]),
    answers.get(JSON.stringify(["state_getStorage", [UPGRADE_KEYS.lastRuntimeUpgrade, blockHash]])),
  );
  answers.set(JSON.stringify(["chain_getHeader", [finalizedHead]]), {
    number: `0x${(height + 1000).toString(16)}`,
    parentHash: "0x" + "1".repeat(64),
  });
  return { answers, blockHash, parentHash: header.parentHash, finalizedHead };
}

function makeRecorderTransport(
  answers: Map<string, unknown>,
  override?: (method: string, params: unknown[]) => Reply | undefined,
) {
  const asked: { method: string; params: unknown[] }[] = [];
  const factory = (rpcUrl: string): Transport => {
    const { t } = network(
      (method, params): Reply => {
        asked.push({ method, params });
        if (override) {
          const custom = override(method, params);
          if (custom !== undefined) return custom;
        }
        const key = JSON.stringify([method, params]);
        if (answers.has(key)) return { result: answers.get(key) };
        return { error: { code: -32000, message: `unexpected rpc call ${method}` } };
      },
      { rpcUrl },
    );
    return t;
  };
  return { factory, asked };
}

const OPENING_DEPOSIT_REASON = "the record's escrow field is the opening deposit and does not fall on settle";

describe("payment state after settlement: block-hash channel record", () => {
  it("decodes post-block ComputeChannel.Channels state and opening deposit on all three joined real fixtures", () => {
    for (const [fixture, suffix, channel] of [
      ["payment-396572-with-channel", "396572", CH396572],
      ["payment-456258-with-channel", "456258", CH456258],
      ["payment-461430-with-channel", "461430", CH461430],
    ] as const) {
      const res = checkPayment(join(FIXTURES_DIR, fixture), channel, "2.975");
      const parts = channelParts(join(FIXTURES_DIR, fixture), suffix);
      const after = (res as unknown as { channelAfter?: Record<string, unknown> }).channelAfter;
      expect(after).toEqual({
        recordPresent: true,
        state: "Closed",
        openingDepositRaw: "3500000000000000000",
        stillReserved: null,
        stillReservedReason: OPENING_DEPOSIT_REASON,
        summary: `record present; state Closed; opening deposit 3500000000000000000 raw; remaining reserved UNKNOWN (${OPENING_DEPOSIT_REASON})`,
        evidence: `ComputeChannel.Channels seq 1 at ${parts.blockHash}, state and escrow`,
      });
      const text = renderPayment(res);
      expect(text).toContain(
        `Channel after block: record present; state Closed; opening deposit 3500000000000000000 raw; remaining reserved UNKNOWN (${OPENING_DEPOSIT_REASON}) (ComputeChannel.Channels seq 1 at ${parts.blockHash}, state and escrow)`,
      );
      expect(text).not.toMatch(/still reserved/);
      expect(text).not.toMatch(/\bfree\b|nothing reserved|may spend|next worker/i);
    }
  });

  for (const [fixture, channel, heightLabel] of [
    ["payment-396572-with-channel", CH396572, "396572"],
    ["payment-456258-with-channel", CH456258, "456258"],
    ["payment-461430-with-channel", CH461430, "461430"],
  ] as const) {
    it(`settled block ${heightLabel} that paid gross equal to opening deposit leaves remaining reserved UNKNOWN and not still reserved`, () => {
      const p = checkPayment(join(FIXTURES_DIR, fixture), channel, "2.975") as ReturnType<typeof checkPayment> & {
        channelAfter?: { state: string | null; openingDepositRaw: string | null; stillReserved: boolean | null; stillReservedReason?: string };
      };
      expect(p.status).toBe("settled");
      expect(p.grossSettlementRaw).toBe(p.escrowRaw);
      expect(p.channelAfter?.state).toBe("Closed");
      expect(p.channelAfter?.openingDepositRaw).toBe(p.escrowRaw);
      expect(p.channelAfter?.stillReserved).toBeNull();
      expect(p.channelAfter?.stillReservedReason).toBe(OPENING_DEPOSIT_REASON);
      const rendered = renderPayment(p);
      expect(rendered).toContain("state Closed");
      expect(rendered).toContain("opening deposit");
      expect(rendered).toContain("UNKNOWN");
      expect(rendered).not.toMatch(/still reserved/);
      expect(rendered).not.toMatch(/\bfree\b|nothing reserved/i);
    });

    it(`settled block ${heightLabel}: the JSON names the after record's deposit as the opening deposit, and no after field reads as escrow`, () => {
      const p = checkPayment(join(FIXTURES_DIR, fixture), channel, "2.975");
      const after = (p as unknown as { channelAfter: Record<string, unknown> }).channelAfter;
      expect(after.state).toBe("Closed");
      expect(after.stillReserved).toBeNull();
      expect(Object.keys(after).filter((k) => /escrow/i.test(k))).toEqual([]);
      expect(after.openingDepositRaw).toBe(p.escrowRaw);
    });
  }

  it("parent-only channel bundle leaves channelAfter UNKNOWN with missing block-hash reason and never copies parent escrow or says nothing reserved", () => {
    for (const parentVariant of ["positive", "zero", "null"] as const) {
      const dir = copyFixture("payment-456258-with-channel");
      const parts = channelParts(dir, "456258");
      rewriteRun(join(dir, "runs/channel-456258"), join(dir, "lists/channel-456258.json"), (rows) => {
        rows.splice(2, 1); // Keep only parent read (seq 0)
        if (parentVariant === "zero") {
          rows[1]!.answer = { result: mutateChannelBytes(parts.parentHex, { escrow: 0n }) };
        } else if (parentVariant === "null") {
          rows[1]!.answer = { result: null };
        }
      });

      const res = checkPayment(dir, CH456258, "2.975");
      const text = renderPayment(res);
      const after = (res as unknown as { channelAfter?: Record<string, unknown> }).channelAfter;
      expect(after).toEqual({
        recordPresent: null,
        state: null,
        openingDepositRaw: null,
        stillReserved: null,
        stillReservedReason: `Missing ComputeChannel.Channels read at block hash ${parts.blockHash}.`,
        summary: "UNKNOWN",
        evidence: `Missing ComputeChannel.Channels read at block hash ${parts.blockHash}.`,
      });
      expect(text).toContain(`Channel after block: UNKNOWN (Missing ComputeChannel.Channels read at block hash ${parts.blockHash}.)`);
      expect(text).not.toContain("nothing reserved");
      if (parentVariant === "positive") {
        expect(text).toContain(`Escrow (raw) 3500000000000000000 (ComputeChannel.Channels seq 0 at ${parts.parentHash}, escrow)`);
      } else if (parentVariant === "zero") {
        expect(text).toContain(`Escrow (raw) 0 (ComputeChannel.Channels seq 0 at ${parts.parentHash}, escrow)`);
      } else {
        expect(text).toContain("returned null");
      }
    }
  });

  it("reads state after only at the events block hash and ignores calls at any third hash", () => {
    const dir = copyFixture("payment-396572-with-channel");
    const parts = channelParts(dir, "396572");
    const thirdHash = "0x" + "33".repeat(32);

    rewriteRun(join(dir, "runs/channel-396572"), join(dir, "lists/channel-396572.json"), (rows) => {
      rows[2]!.answer = { result: mutateChannelBytes(parts.afterHex, { escrow: 123n, stateByte: "02" }) };
      rows.push({
        answer: { result: mutateChannelBytes(parts.afterHex, { escrow: 999n, stateByte: "00" }) },
        request: { kind: "rpc", method: "state_getStorage", params: [parts.key, thirdHash] },
        seq: 2,
      });
    });

    const res = checkPayment(dir, CH396572, "2.975");
    const after = (res as unknown as { channelAfter?: Record<string, unknown> }).channelAfter;
    expect(after?.openingDepositRaw).toBe("123");
    expect(after?.evidence).toContain(parts.blockHash);
    expect(after?.evidence).not.toContain(parts.parentHash);
    expect(after?.evidence).not.toContain(thirdHash);

    // Removing blockHash read and leaving only parentHash + thirdHash leaves channelAfter UNKNOWN
    const dirNoBlock = copyFixture("payment-396572-with-channel");
    rewriteRun(join(dirNoBlock, "runs/channel-396572"), join(dirNoBlock, "lists/channel-396572.json"), (rows) => {
      rows[2] = {
        answer: { result: mutateChannelBytes(parts.afterHex, { escrow: 999n }) },
        request: { kind: "rpc", method: "state_getStorage", params: [parts.key, thirdHash] },
        seq: 1,
      };
    });
    const noBlockRes = checkPayment(dirNoBlock, CH396572, "2.975");
    expect((noBlockRes as unknown as { channelAfter?: Record<string, unknown> }).channelAfter?.openingDepositRaw).toBeNull();
    expect(noBlockRes.escrowRaw).toBe("3500000000000000000");
    expect(noBlockRes.fieldEvidence.escrowRaw).toContain(parts.parentHash);
  });

  it("skips keys refused for this channel at block hash and leaves ambiguous block-hash reads UNKNOWN while preserving parent", () => {
    const dir = copyFixture("payment-396572-with-channel");
    const parts = channelParts(dir, "396572");
    const otherKey = "0x130ba67ef498736437f36679a246a7547759ccc18de172078306ca5973251a7b" + "ab".repeat(48);

    // Other key + derived key at blockHash -> skips other key, decodes derived key
    rewriteRun(join(dir, "runs/channel-396572"), join(dir, "lists/channel-396572.json"), (rows) => {
      const derivedRow = rows[2]!;
      rows[2] = {
        answer: { result: mutateChannelBytes(parts.afterHex, { escrow: 999999n }) },
        request: { kind: "rpc", method: "state_getStorage", params: [otherKey, parts.blockHash] },
        seq: 1,
      };
      rows.push({ ...derivedRow, seq: 2 });
    });
    const skippedRes = checkPayment(dir, CH396572, "2.975");
    expect((skippedRes as unknown as { channelAfter?: Record<string, unknown> }).channelAfter).toMatchObject({
      openingDepositRaw: "3500000000000000000",
      evidence: `ComputeChannel.Channels seq 2 at ${parts.blockHash}, state and escrow`,
    });

    // Wrong key only at blockHash -> UNKNOWN
    const dirWrongOnly = copyFixture("payment-396572-with-channel");
    rewriteRun(join(dirWrongOnly, "runs/channel-396572"), join(dirWrongOnly, "lists/channel-396572.json"), (rows) => {
      rows[2] = {
        answer: { result: mutateChannelBytes(parts.afterHex, { escrow: 999999n }) },
        request: { kind: "rpc", method: "state_getStorage", params: [otherKey, parts.blockHash] },
        seq: 1,
      };
    });
    const wrongOnlyRes = checkPayment(dirWrongOnly, CH396572, "2.975");
    expect((wrongOnlyRes as unknown as { channelAfter?: Record<string, unknown> }).channelAfter?.openingDepositRaw).toBeNull();
    expect(wrongOnlyRes.buyer).not.toBeNull();

    // Two derived-key reads at blockHash -> channelAfter UNKNOWN (ambiguous), parent read still intact
    const dirDup = copyFixture("payment-396572-with-channel");
    rewriteRun(join(dirDup, "runs/channel-396572"), join(dirDup, "lists/channel-396572.json"), (rows) => {
      rows.push({
        answer: { result: mutateChannelBytes(parts.afterHex, { escrow: 5n }) },
        request: { kind: "rpc", method: "state_getStorage", params: [parts.key, parts.blockHash] },
        seq: 2,
      });
    });
    const dupRes = checkPayment(dirDup, CH396572, "2.975");
    const dupAfter = (dupRes as unknown as { channelAfter?: Record<string, unknown> }).channelAfter;
    expect(dupRes.buyer).not.toBeNull();
    expect(dupRes.escrowRaw).toBe("3500000000000000000");
    expect(dupAfter?.openingDepositRaw).toBeNull();
    expect(dupAfter?.evidence).toContain("Ambiguous");
  });

  it("distinguishes absent null record, Closed with positive deposit, and Open with 0 deposit via decodeStorageValue while keeping remaining reserved UNKNOWN", () => {
    // 1. Null answer -> recordPresent false, absent reason, no state variant, never 0
    const nullDir = copyFixture("payment-456258-with-channel");
    const parts = channelParts(nullDir, "456258");
    rewriteRun(join(nullDir, "runs/channel-456258"), join(nullDir, "lists/channel-456258.json"), (rows) => {
      rows[2]!.answer = { result: null };
    });
    const nullRes = checkPayment(nullDir, CH456258, "2.975");
    const nullAfter = (nullRes as unknown as { channelAfter?: Record<string, unknown> }).channelAfter;
    expect(nullAfter).toEqual({
      recordPresent: false,
      state: null,
      openingDepositRaw: null,
      stillReserved: null,
      stillReservedReason: `ComputeChannel.Channels seq 1 at ${parts.blockHash} returned null`,
      summary: "UNKNOWN (record absent at block hash)",
      evidence: `ComputeChannel.Channels seq 1 at ${parts.blockHash} returned null`,
    });
    const nullText = renderPayment(nullRes);
    expect(nullText).toContain(`Channel after block: UNKNOWN (record absent at block hash; ComputeChannel.Channels seq 1 at ${parts.blockHash} returned null)`);
    expect(nullText).not.toContain("Closed");
    expect(nullText).not.toContain("Open");
    expect(nullText).not.toContain("nothing reserved");

    // 2. Closed + positive opening deposit
    const closedDir = copyFixture("payment-456258-with-channel");
    rewriteRun(join(closedDir, "runs/channel-456258"), join(closedDir, "lists/channel-456258.json"), (rows) => {
      rows[2]!.answer = { result: mutateChannelBytes(parts.afterHex, { escrow: 42n, stateByte: "02" }) };
    });
    const closedRes = checkPayment(closedDir, CH456258, "2.975");
    expect((closedRes as unknown as { channelAfter?: Record<string, unknown> }).channelAfter).toMatchObject({
      recordPresent: true,
      state: "Closed",
      openingDepositRaw: "42",
      stillReserved: null,
      stillReservedReason: OPENING_DEPOSIT_REASON,
    });
    const closedText = renderPayment(closedRes);
    expect(closedText).toContain(
      `Channel after block: record present; state Closed; opening deposit 42 raw; remaining reserved UNKNOWN (${OPENING_DEPOSIT_REASON})`,
    );
    expect(closedText).not.toMatch(/still reserved/);

    // 3. Open + 0 opening deposit
    const openZeroDir = copyFixture("payment-456258-with-channel");
    rewriteRun(join(openZeroDir, "runs/channel-456258"), join(openZeroDir, "lists/channel-456258.json"), (rows) => {
      rows[2]!.answer = { result: mutateChannelBytes(parts.afterHex, { escrow: 0n, stateByte: "00" }) };
    });
    const openZeroRes = checkPayment(openZeroDir, CH456258, "2.975");
    expect((openZeroRes as unknown as { channelAfter?: Record<string, unknown> }).channelAfter).toMatchObject({
      recordPresent: true,
      state: "Open",
      openingDepositRaw: "0",
      stillReserved: null,
      stillReservedReason: OPENING_DEPOSIT_REASON,
    });
    const openZeroText = renderPayment(openZeroRes);
    expect(openZeroText).toContain(
      `Channel after block: record present; state Open; opening deposit 0 raw; remaining reserved UNKNOWN (${OPENING_DEPOSIT_REASON})`,
    );
    expect(openZeroText).not.toContain("Closed");
    expect(openZeroText).not.toContain("record absent");
    expect(openZeroText).not.toContain("nothing reserved");
    expect(openZeroText).not.toMatch(/\bfree\b/i);
  });

  it("missing, ambiguous, wrong-key, bad hex bytes, and malformed after record keep channelAfter UNKNOWN while parent fields remain valid", () => {
    // Missing after call
    const missingDir = copyFixture("payment-396572-with-channel");
    rewriteRun(join(missingDir, "runs/channel-396572"), join(missingDir, "lists/channel-396572.json"), (rows) => {
      rows.splice(2, 1);
    });
    const missingRes = checkPayment(missingDir, CH396572, "2.975");
    expect(missingRes.buyer).not.toBeNull();
    expect(missingRes.escrowRaw).toBe("3500000000000000000");
    expect((missingRes as unknown as { channelAfter?: Record<string, unknown> }).channelAfter?.openingDepositRaw).toBeNull();

    // Bad hex bytes ("0xzz") at block hash
    const badHexDir = copyFixture("payment-396572-with-channel");
    rewriteRun(join(badHexDir, "runs/channel-396572"), join(badHexDir, "lists/channel-396572.json"), (rows) => {
      rows[2]!.answer = { result: "0xzz" };
    });
    const badHexRes = checkPayment(badHexDir, CH396572, "2.975");
    expect(badHexRes.buyer).not.toBeNull();
    expect(badHexRes.escrowRaw).toBe("3500000000000000000");
    const badHexAfter = (badHexRes as unknown as { channelAfter?: Record<string, unknown> }).channelAfter;
    expect(badHexAfter?.openingDepositRaw).toBeNull();
    expect(badHexAfter?.stillReserved).toBeNull();
    expect(badHexAfter?.evidence).toContain("Invalid recorded bytes");
    expect(renderPayment(badHexRes)).toContain("Channel after block: UNKNOWN (Invalid recorded bytes");
    expect(renderPayment(badHexRes)).not.toContain("escrow 0");

    // Bad decoded after record (non-decimal escrow) -> still returns valid parent fields, channelAfter UNKNOWN
    const origDecodeStorage = block.decodeStorageValue;
    let callCount = 0;
    vi.spyOn(block, "decodeStorageValue").mockImplementation((...args: Parameters<typeof origDecodeStorage>) => {
      const out = origDecodeStorage(...args);
      if (args[0].answer === null) return out;
      callCount += 1;
      if (callCount === 2 && out.decoded && out.stored) {
        return { ...out, value: { ...(out.value as Record<string, unknown>), escrow: "1e5" } } as typeof out;
      }
      return out;
    });
    const badEscrowRes = checkPayment(join(FIXTURES_DIR, "payment-396572-with-channel"), CH396572, "2.975");
    expect(badEscrowRes.buyer).not.toBeNull();
    expect(badEscrowRes.escrowRaw).toBe("3500000000000000000");
    const badEscrowAfter = (badEscrowRes as unknown as { channelAfter?: Record<string, unknown> }).channelAfter;
    expect(badEscrowAfter?.openingDepositRaw).toBeNull();
    expect(badEscrowAfter?.stillReserved).toBeNull();
    expect(badEscrowAfter?.evidence).toContain("Invalid ComputeChannel.Channels record");
  });

  it("isolates parent hash read from block hash read so swapping records swaps parent and after fields", () => {
    const dirA = copyFixture("payment-396572-with-channel");
    const parts = channelParts(dirA, "396572");
    const blockHexDiff = mutateChannelBytes(parts.afterHex, {
      agent: "0x" + "55".repeat(32),
      miner: "0x" + "66".repeat(32),
      escrow: 777n,
    });
    rewriteRun(join(dirA, "runs/channel-396572"), join(dirA, "lists/channel-396572.json"), (rows) => {
      rows[2]!.answer = { result: blockHexDiff };
    });
    const resA = checkPayment(dirA, CH396572, "2.975");
    expect(resA.escrowRaw).toBe("3500000000000000000");
    expect(resA.fieldEvidence.escrowRaw).toContain(parts.parentHash);
    expect((resA as unknown as { channelAfter?: Record<string, unknown> }).channelAfter).toMatchObject({
      openingDepositRaw: "777",
      evidence: `ComputeChannel.Channels seq 1 at ${parts.blockHash}, state and escrow`,
    });

    // Swapping the two records makes parent escrow 777 and after escrow 3500000000000000000
    const dirSwapped = copyFixture("payment-396572-with-channel");
    rewriteRun(join(dirSwapped, "runs/channel-396572"), join(dirSwapped, "lists/channel-396572.json"), (rows) => {
      rows[1]!.answer = { result: blockHexDiff };
      rows[2]!.answer = { result: parts.parentHex };
    });
    const resSwapped = checkPayment(dirSwapped, CH396572, "2.975");
    expect(resSwapped.buyer).toBe("0x" + "55".repeat(32));
    expect(resSwapped.miner).toBe("0x" + "66".repeat(32));
    expect(resSwapped.escrowRaw).toBe("777");
    expect((resSwapped as unknown as { channelAfter?: Record<string, unknown> }).channelAfter).toMatchObject({
      openingDepositRaw: "3500000000000000000",
    });

    // ChannelOpened check still compares against parent record, never block hash record
    const origDecodeEvents = block.decodeBlockEvents;
    vi.spyOn(block, "decodeBlockEvents").mockImplementation((input) => {
      const out = origDecodeEvents(input);
      if (!out.decoded) return out;
      const settled = out.events.find((e) => e.event === "Settled")!;
      const syntheticOpen: BlockEvent = {
        ...settled,
        index: 400,
        event: "ChannelOpened",
        fields: { channel_id: CH396572, agent: "0x" + "55".repeat(32), miner: "0x" + "66".repeat(32), escrow: "777" },
      };
      return { ...out, events: [...out.events, syntheticOpen] };
    });
    expect(() => checkPayment(dirA, CH396572, "2.975")).toThrow(/ChannelOpened disagrees with ComputeChannel\.Channels parent record/);
  });

  it("block hash record differing on agent and miner never changes buyer, miner, fee payerRole, or issuance beneficiaryRole", () => {
    const dir = copyFixture("payment-456258-with-channel");
    const parts = channelParts(dir, "456258");
    const parentAgent = "0x" + parts.parentHex.slice(2, 66);
    const parentMiner = "0x" + parts.parentHex.slice(66, 130);

    // Swap agent and miner ONLY on blockHash record and set distinct escrow
    rewriteRun(join(dir, "runs/channel-456258"), join(dir, "lists/channel-456258.json"), (rows) => {
      rows[2]!.answer = {
        result: mutateChannelBytes(parts.afterHex, {
          agent: parentMiner,
          miner: parentAgent,
          escrow: 888n,
          stateByte: "02",
        }),
      };
    });

    const baseRes = checkPayment(join(FIXTURES_DIR, "payment-456258-with-channel"), CH456258, "2.975");
    const mutatedRes = checkPayment(dir, CH456258, "2.975");

    expect(mutatedRes.buyer).toBe(baseRes.buyer);
    expect(mutatedRes.miner).toBe(baseRes.miner);
    expect(mutatedRes.fieldEvidence.buyer).toContain(parts.parentHash);
    expect(mutatedRes.fieldEvidence.miner).toContain(parts.parentHash);
    expect(mutatedRes.fees.map((f) => f.payerRole)).toEqual(baseRes.fees.map((f) => f.payerRole));
    expect((mutatedRes.issuances ?? []).map((i) => i.beneficiaryRole)).toEqual(
      (baseRes.issuances ?? []).map((i) => i.beneficiaryRole),
    );
    expect((mutatedRes as unknown as { channelAfter?: Record<string, unknown> }).channelAfter).toMatchObject({
      recordPresent: true,
      state: "Closed",
      openingDepositRaw: "888",
      stillReserved: null,
      stillReservedReason: OPENING_DEPOSIT_REASON,
    });
  });

  it("Settled event leaves remaining reserved UNKNOWN with opening deposit facts and never subtracts or claims amount is free", () => {
    const posRes = checkPayment(join(FIXTURES_DIR, "payment-456258-with-channel"), CH456258, "2.975");
    const posText = renderPayment(posRes);
    expect(posRes.status).toBe("settled");
    expect(posRes.grossSettlementRaw).toBe("3500000000000000000");
    expect((posRes as unknown as { channelAfter?: Record<string, unknown> }).channelAfter?.stillReserved).toBeNull();
    expect(posText).toContain("remaining reserved UNKNOWN");
    expect(posText).toContain("opening deposit 3500000000000000000 raw");
    expect(posText).not.toContain("still reserved");
    expect(posText).not.toContain("nothing reserved");
    expect(posText).not.toMatch(/\bfree\b|may spend|next worker/i);

    const zeroDir = copyFixture("payment-456258-with-channel");
    const parts = channelParts(zeroDir, "456258");
    rewriteRun(join(zeroDir, "runs/channel-456258"), join(zeroDir, "lists/channel-456258.json"), (rows) => {
      rows[2]!.answer = { result: mutateChannelBytes(parts.afterHex, { escrow: 0n, stateByte: "02" }) };
    });
    const zeroRes = checkPayment(zeroDir, CH456258, "2.975");
    const zeroText = renderPayment(zeroRes);
    expect(zeroRes.status).toBe("settled");
    expect(zeroRes.grossSettlementRaw).toBe("3500000000000000000");
    expect((zeroRes as unknown as { channelAfter?: Record<string, unknown> }).channelAfter?.stillReserved).toBeNull();
    expect(zeroText).toContain("remaining reserved UNKNOWN");
    expect(zeroText).toContain("opening deposit 0 raw");
    expect(zeroText).not.toContain("nothing reserved");
    expect(zeroText).not.toMatch(/\bfree\b|may spend|next worker/i);
  });

  it("old bundles omit channelAfter completely and remain separated from finality sentence", () => {
    const p318 = checkPayment(
      join(FIXTURES_DIR, "payment-318078"),
      "0xf7baf1ba6dbcedc32cf3a67e370c2260d295bc2a59539487811065c52f638179",
      "0.085",
    );
    expect(Object.hasOwn(p318, "channelAfter")).toBe(false);
    expect(renderPayment(p318).split("\n")).toHaveLength(25);

    for (const [fixture, suffix, channel] of [
      ["payment-396572-with-channel", "396572", CH396572],
      ["payment-456258-with-channel", "456258", CH456258],
      ["payment-461430-with-channel", "461430", CH461430],
    ] as const) {
      const unjoined = copyFixture(fixture);
      rmSync(join(unjoined, `lists/channel-${suffix}.json`), { force: true });
      rmSync(join(unjoined, `runs/channel-${suffix}`), { recursive: true, force: true });
      const uRes = checkPayment(unjoined, channel, "2.975");
      expect(Object.hasOwn(uRes, "channelAfter")).toBe(false);
      expect(renderPayment(uRes).split("\n")).toHaveLength(25);
    }

    for (const sKind of ["complete", "child", "null-header"] as const) {
      const sRes = checkPayment(sample(sKind), CH396572, "2.975");
      expect(Object.hasOwn(sRes, "channelAfter")).toBe(false);
    }

    // Bundle qualifying for finality sentence without block-hash channel read keeps finality and UNKNOWN channelAfter
    const finOnlyDir = copyFixture("payment-456258-with-channel");
    const ancRows = readFileSync(join(finOnlyDir, "runs/anchor-456258/tape.jsonl"), "utf8")
      .trimEnd()
      .split("\n")
      .slice(1)
      .map((l) => JSON.parse(l) as { request: { method: string; params: unknown[] }; answer: { result: unknown } });
    const head = ancRows.find((r) => r.request.method === "chain_getFinalizedHead")!.answer.result as string;
    writeSealedRun(
      finOnlyDir,
      "head-header-456258",
      [{ method: "chain_getHeader", params: [head], why: "Read finalized head header by hash." }],
      [{ number: "0x8a8ef", parentHash: "0x" + "11".repeat(32) }],
    );
    rewriteRun(join(finOnlyDir, "runs/channel-456258"), join(finOnlyDir, "lists/channel-456258.json"), (rows) => {
      rows.splice(2, 1);
    });
    const finOnlyRes = checkPayment(finOnlyDir, CH456258, "2.975");
    expect(finOnlyRes.ancestryDetail).toContain(FINALITY_CLAIM);
    expect((finOnlyRes as unknown as { channelAfter?: Record<string, unknown> }).channelAfter?.openingDepositRaw).toBeNull();
  });

  it("record-payment writes both parent and block hash reads inside channel run only, and refuses extra-run or duplicate block-hash reads", async () => {
    const world = loadWorld("payment-456258-with-channel", 456258);
    const out = join(makeTempDir("obs-after-rec-"), "out");
    const rec = makeRecorderTransport(world.answers);
    const res = await runRecordPayment(rec.factory, {
      height: 456258,
      out,
      channel: CH456258,
      rpc: TESTNET_RPC_URL,
      sourceSha: null,
      clock: CLOCK,
    });
    expect(res.code, res.reason).toBe(EXIT.ok);

    const anchorCalls = JSON.parse(readFileSync(join(out, "lists/anchor.json"), "utf8")).calls as { method: string }[];
    const chanCalls = JSON.parse(readFileSync(join(out, "lists/channel.json"), "utf8")).calls as {
      method: string;
      params: [string, string];
    }[];
    expect(anchorCalls.some((c) => c.method === "state_getStorage")).toBe(false);
    expect(chanCalls).toHaveLength(2);
    expect(chanCalls[0]!.method).toBe("state_getStorage");
    expect(chanCalls[1]!.method).toBe("state_getStorage");
    expect(chanCalls[0]!.params[0]).toBe(chanCalls[1]!.params[0]);
    expect(chanCalls[0]!.params[1]).toBe(world.parentHash);
    expect(chanCalls[1]!.params[1]).toBe(world.blockHash);

    const checked = checkPayment(out, CH456258, "2.975");
    expect((checked as unknown as { channelAfter?: Record<string, unknown> }).channelAfter).toMatchObject({
      recordPresent: true,
      state: "Closed",
      openingDepositRaw: "3500000000000000000",
      stillReserved: null,
      stillReservedReason: OPENING_DEPOSIT_REASON,
    });

    // Null parent + valid block-hash answer still succeeds and records valid channelAfter
    const parts = channelParts(join(FIXTURES_DIR, "payment-456258-with-channel"), "456258");
    const outNullParent = join(makeTempDir("obs-after-nullp-"), "out");
    const recNullParent = makeRecorderTransport(world.answers, (method, params) =>
      method === "state_getStorage" && params[0] === parts.key && params[1] === world.parentHash
        ? { result: null }
        : undefined,
    );
    const resNullParent = await runRecordPayment(recNullParent.factory, {
      height: 456258,
      out: outNullParent,
      channel: CH456258,
      rpc: TESTNET_RPC_URL,
      sourceSha: null,
      clock: CLOCK,
    });
    expect(resNullParent.code).toBe(EXIT.ok);
    const nullParentChecked = checkPayment(outNullParent, CH456258, "2.975");
    expect(nullParentChecked.buyer).toBeNull();
    expect((nullParentChecked as unknown as { channelAfter?: Record<string, unknown> }).channelAfter).toMatchObject({
      recordPresent: true,
      state: "Closed",
      openingDepositRaw: "3500000000000000000",
    });

    // Moving block-hash read into another run leaves channelAfter UNKNOWN while keeping parent fields
    const otherRunDir = copyFixture("payment-456258-with-channel");
    rewriteRun(join(otherRunDir, "runs/channel-456258"), join(otherRunDir, "lists/channel-456258.json"), (rows) => {
      rows.splice(2, 1);
    });
    writeSealedRun(
      otherRunDir,
      "channel-after-extra",
      [{ method: "state_getStorage", params: [parts.key, parts.blockHash], why: "After read in wrong run." }],
      [parts.afterHex],
    );
    const otherRunRes = checkPayment(otherRunDir, CH456258, "2.975");
    expect(otherRunRes.buyer).not.toBeNull();
    const otherAfter = (otherRunRes as unknown as { channelAfter?: Record<string, unknown> }).channelAfter;
    expect(otherAfter?.openingDepositRaw).toBeNull();
    expect(otherAfter?.evidence).toContain("not in the parent channel run");
  });
});
