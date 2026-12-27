import { createHash } from "node:crypto";
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { escrowStates } from "../src/escrow.js";
import { feedText } from "../src/feed.js";
import { resetAttempts } from "../src/guard.js";
import { checkPayment, renderPayment } from "../src/payment-check.js";
import * as block from "../src/scale/block.js";
import { UPGRADE_KEYS } from "../src/upgrade-watch.js";
import { sample } from "./helpers/payment-sample.js";

const FIXTURES_DIR = new URL("../fixtures/", import.meta.url).pathname;
const SRC_RECEIPT_PATH = new URL("../src/payment-receipt.ts", import.meta.url).pathname;

const TESTNET_GENESIS = "0x918abd58fb16306b30ef3886514cfaebffecb4de43e82b6f8ec4795c43cfd800";
const OTHER_GENESIS = "0x" + "11".repeat(32);
const OTHER_CHANNEL = "0x" + "22".repeat(32);
const CH396572 = "0x8ac17ccf172a18e70cf47e93b5885acfb48f21233b9fbbcef8f39b623ea414d9";
const CH456258 = "0xb9cf90c5cbe33c93aa50e8d97bb270efb78a38e130cfa8ff4095f572aea7f6ba";
const CH461430 = "0x39a494d0f666f033ab8f2a067b9e9791f930406d6db4d37e053a341c23416456";
const CLOCK = () => "2026-12-02T08:15:00.000Z";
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

function copyFixture(name: string): string {
  const dir = makeTempDir("obs-rcpt-");
  cpSync(join(FIXTURES_DIR, name), dir, { recursive: true });
  return dir;
}

function writeReceipt(obj: unknown, name = "receipt.json"): string {
  const dir = makeTempDir("obs-rcpt-file-");
  const file = join(dir, name);
  writeFileSync(file, typeof obj === "string" ? obj : JSON.stringify(obj, null, 2));
  return file;
}

function makeReceipt(overrides: {
  root?: Record<string, unknown>;
  request?: Record<string, unknown> | null;
  caps?: Record<string, unknown> | null;
  route?: Record<string, unknown> | null;
  cost?: Record<string, unknown> | null;
  settlement?: Record<string, unknown>;
} = {}): Record<string, unknown> {
  const settlement: Record<string, unknown> = {
    genesis: TESTNET_GENESIS,
    channelId: CH396572,
    settledBlock: null,
    settledBlockHash: null,
    eventIndex: null,
    agent: "0xe42f8438437204b77a4c426bbe5a2f4d04cfb3fcfae532bcfe2f9888f09ace6b",
    miner: "0xa0c6f0fda293fcd7fa6367ac5637a25a48bf1f268fda811faec5f2a7582a514f",
    modelHash: null,
    aggregateGn: "688",
    minerPaid: "2975000000000000000",
    burned: "0",
    escrow: "3500000000000000000",
    settleTx: null,
    cooperative: true,
    complete: false,
    completeWith: "settlement-root-build",
    ...overrides.settlement,
  };
  const base: Record<string, unknown> = {
    v: "justweight-receipt/1",
    id: "rcpt-001",
    ts: CLOCK(),
    mode: "live",
    request:
      overrides.request === null
        ? null
        : {
            tier: null,
            model: "test-model",
            privacy: "any",
            budget: 512,
            maxUsd: "0",
            promptSha256: "a".repeat(64),
            inputTokensEst: 12,
            ...overrides.request,
          },
    caps:
      overrides.caps === null
        ? null
        : {
            callCapUsd: "0",
            dailyCapUsd: "0",
            spentTodayUsd: "0",
            ...overrides.caps,
          },
    snapshot: { generatedAt: null },
    status: "completed",
    route: overrides.route ?? null,
    cost:
      overrides.cost === null
        ? null
        : {
            quotedUsd: null,
            chargedUsd: "0",
            chargedFlop: "3500000000000000000",
            escrowFlop: "3500000000000000000",
            usage: null,
            note: "made fixture receipt",
            ...overrides.cost,
          },
    outputSha256: "b".repeat(64),
    flopSettlement: settlement,
    prev: null,
    hash: "c".repeat(64),
    ...overrides.root,
  };
  return base;
}

function claimOf(result: ReturnType<typeof checkPayment>, field: string) {
  return result.receipt?.claims.find((c) => c.field === field);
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
    return { method: req.method, params: req.params, why: list.calls[i]?.why ?? "synthetic receipt test call" };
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
  endpoint = "rpc wss://testnet.flop.network",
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
    endpoint,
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

async function runCli(...args: string[]) {
  const saved = process.argv;
  const out: string[] = [];
  const err: string[] = [];
  const exits: number[] = [];
  process.argv = [saved[0]!, "cli.js", ...args];
  const exit = vi.spyOn(process, "exit").mockImplementation(((c?: number) => {
    exits.push(c ?? 0);
  }) as never);
  const so = vi.spyOn(process.stdout, "write").mockImplementation(((t: unknown) => {
    out.push(String(t));
    return true;
  }) as never);
  const se = vi.spyOn(process.stderr, "write").mockImplementation(((t: unknown) => {
    err.push(String(t));
    return true;
  }) as never);
  try {
    vi.resetModules();
    await import("../src/cli.js");
    await new Promise((r) => setImmediate(r));
  } finally {
    process.argv = saved;
    exit.mockRestore();
    so.mockRestore();
    se.mockRestore();
  }
  return { out: out.join(""), err: err.join(""), exits };
}

function makeQualifyingFinalizedBundle(): string {
  const dir = copyFixture("payment-456258-with-channel");
  const rows = readFileSync(join(dir, "runs/anchor-456258/tape.jsonl"), "utf8")
    .trimEnd()
    .split("\n")
    .slice(1)
    .map((l) => JSON.parse(l) as { request: { method: string; params: unknown[] }; answer: { result: unknown } });
  const genesis = rows.find((r) => r.request.method === "chain_getBlockHash" && r.request.params[0] === 0)!.answer.result as string;
  const head = rows.find((r) => r.request.method === "chain_getFinalizedHead")!.answer.result as string;
  const heightHash = rows.find((r) => r.request.method === "chain_getBlockHash" && r.request.params[0] === 456258)!.answer.result as string;
  writeSealedRun(
    dir,
    "anchor-456258",
    [
      { method: "chain_getBlockHash", params: [0], why: "Read genesis." },
      { method: "chain_getFinalizedHead", params: [], why: "Read finalized head." },
      { method: "chain_getBlockHash", params: [456258], why: "Read block hash at payment height." },
    ],
    [genesis, head, heightHash],
  );
  writeSealedRun(
    dir,
    "head-header-456258",
    [{ method: "chain_getHeader", params: [head], why: "Read header of finalized head by hash." }],
    [
      {
        extrinsicsRoot: "0x" + "00".repeat(32),
        number: "0x8a8ef",
        parentHash: "0x" + "00".repeat(32),
        stateRoot: "0x" + "00".repeat(32),
      },
    ],
  );
  return dir;
}

describe("check-payment external session receipt checking", () => {
  it("field the receipt states and the recording does not show stays unchecked", () => {
    const dir = join(FIXTURES_DIR, "payment-396572-with-channel");
    const chainOnly = checkPayment(dir, CH396572, "2.975");
    const receiptPath = writeReceipt(
      makeReceipt({
        route: { provider: "local", model: "test-model", unit: "tok", quotedUsd: "0", latencyP50Ms: 10, source: "made" },
        settlement: {
          modelHash: "0x" + "aa".repeat(32),
          cooperative: true,
          settleTx: "0x" + "bb".repeat(32),
        },
      }),
    );

    const withReceipt = checkPayment(dir, CH396572, "2.975", receiptPath);

    expect(withReceipt.reportedMinerRaw).toBe(chainOnly.reportedMinerRaw);
    expect(withReceipt.minerPaidRaw).toBe(chainOnly.minerPaidRaw);
    expect(withReceipt.escrowRaw).toBe(chainOnly.escrowRaw);
    expect(withReceipt.buyer).toBe(chainOnly.buyer);
    expect(withReceipt.miner).toBe(chainOnly.miner);

    const minerPaid = claimOf(withReceipt, "flopSettlement.minerPaid");
    expect(minerPaid?.status).toBe("match");
    expect(minerPaid?.evidence).toContain("event 11");
    expect(minerPaid?.evidence).toContain("seq 2");

    expect(claimOf(withReceipt, "flopSettlement.burned")?.status).toBe("match");
    expect(claimOf(withReceipt, "flopSettlement.aggregateGn")?.status).toBe("match");
    expect(claimOf(withReceipt, "flopSettlement.escrow")?.status).toBe("match");
    expect(claimOf(withReceipt, "flopSettlement.agent")?.status).toBe("match");
    expect(claimOf(withReceipt, "flopSettlement.miner")?.status).toBe("match");
    expect(claimOf(withReceipt, "flopSettlement.modelHash")?.status).toBe("mismatch");
    expect(claimOf(withReceipt, "flopSettlement.cooperative")?.status).toBe("match");

    for (const uncheckedField of [
      "flopSettlement.settleTx",
      "cost.chargedFlop",
      "cost.escrowFlop",
      "request",
      "caps",
      "route",
      "outputSha256",
      "flopSettlement.completeWith",
    ]) {
      const claim = claimOf(withReceipt, uncheckedField);
      expect(claim?.status, uncheckedField).toBe("not_checked");
      expect(claim?.evidence.toLowerCase(), uncheckedField).not.toContain("verified");
    }
  });

  it("three null settlement block fields stay null and do not assert chain facts or finality", () => {
    const dir = join(FIXTURES_DIR, "payment-396572-with-channel");
    const nullReceiptPath = writeReceipt(makeReceipt());
    const withNulls = checkPayment(dir, CH396572, "2.975", nullReceiptPath);

    expect(withNulls.receipt?.threeBlockFieldsLeftNull).toBe(true);
    expect(withNulls.receipt?.complete).toBe(false);
    expect(withNulls.height).toBe(396572);
    expect(withNulls.hash).toBe("0x22f85019bd7233ff879c5661bd899b3170ce7939c7df95f6c536b81835fd4fe3");
    for (const f of ["flopSettlement.settledBlock", "flopSettlement.settledBlockHash", "flopSettlement.eventIndex"]) {
      const claim = claimOf(withNulls, f);
      expect(claim?.status).toBe("unknown");
      expect(claim?.receiptValue).toBeNull();
    }
    const nullRendered = renderPayment(withNulls);
    expect(nullRendered).toContain("left null");
    expect(nullRendered).toContain("Receipt claim flopSettlement.settledBlock UNKNOWN");

    const wrongReceiptPath = writeReceipt(
      makeReceipt({
        settlement: {
          settledBlock: 999999,
          settledBlockHash: "0x" + "ee".repeat(32),
          eventIndex: 42,
        },
      }),
    );
    const withWrong = checkPayment(dir, CH396572, "2.975", wrongReceiptPath);
    expect(withWrong.receipt?.threeBlockFieldsLeftNull).toBe(false);
    expect(withWrong.height).toBe(396572);
    expect(withWrong.hash).toBe("0x22f85019bd7233ff879c5661bd899b3170ce7939c7df95f6c536b81835fd4fe3");
    expect(claimOf(withWrong, "flopSettlement.settledBlock")?.status).toBe("mismatch");
    expect(claimOf(withWrong, "flopSettlement.settledBlockHash")?.status).toBe("mismatch");
    expect(claimOf(withWrong, "flopSettlement.eventIndex")?.status).toBe("mismatch");

    const filledReceiptPath = writeReceipt(
      makeReceipt({
        settlement: {
          settledBlock: 396572,
          settledBlockHash: "0x22f85019bd7233ff879c5661bd899b3170ce7939c7df95f6c536b81835fd4fe3",
          eventIndex: 11,
          complete: true,
        },
      }),
    );
    const withFilled = checkPayment(dir, CH396572, "2.975", filledReceiptPath);
    expect(withFilled.receipt?.threeBlockFieldsLeftNull).toBe(false);
    expect(withFilled.receipt?.complete).toBe(false);
    expect(withFilled.ancestryDetail).toBeNull();
    expect(renderPayment(withFilled)).not.toContain(FINALITY_CLAIM);
    expect(claimOf(withFilled, "flopSettlement.settledBlock")?.status).toBe("match");
    expect(claimOf(withFilled, "flopSettlement.settledBlockHash")?.status).toBe("match");
    expect(claimOf(withFilled, "flopSettlement.eventIndex")?.status).toBe("match");
  });

  it("receipt for another network genesis is refused and does not alter chain facts", () => {
    const dir = join(FIXTURES_DIR, "payment-396572-with-channel");
    const chainOnly = checkPayment(dir, CH396572, "2.975");
    const wrongGenesisPath = writeReceipt(makeReceipt({ settlement: { genesis: OTHER_GENESIS } }));

    expect(() => checkPayment(dir, CH396572, "2.975", wrongGenesisPath)).toThrow(
      /receipt genesis does not match recorded chain genesis/,
    );
    expect(chainOnly.buyer).toBe("0xe42f8438437204b77a4c426bbe5a2f4d04cfb3fcfae532bcfe2f9888f09ace6b");

    // Non-reviewed chain genesis still refuses even when receipt matches the wrong genesis.
    const foreignDir = copyFixture("payment-396572-with-channel");
    rewriteRun(
      join(foreignDir, "runs/anchor-396572"),
      join(foreignDir, "lists/anchor-396572.json"),
      (rows) => {
        const gRow = rows.find((r) => (r.request as { method: string; params: unknown[] } | undefined)?.method === "chain_getBlockHash" && (r.request as { params: unknown[] }).params[0] === 0)!;
        gRow.answer = { result: OTHER_GENESIS };
      },
    );
    expect(() => checkPayment(foreignDir, CH396572, "2.975", wrongGenesisPath)).toThrow();

    // Matching genesis permits comparison, yet mismatched fields still mismatch.
    const mismatchAmountPath = writeReceipt(makeReceipt({ settlement: { minerPaid: "1" } }));
    const res = checkPayment(dir, CH396572, "2.975", mismatchAmountPath);
    expect(claimOf(res, "flopSettlement.genesis")?.status).toBe("match");
    expect(claimOf(res, "flopSettlement.genesis")?.evidence).toContain("seq 0");
    expect(claimOf(res, "flopSettlement.minerPaid")?.status).toBe("mismatch");
  });

  it("receipt for another channel is refused and ambiguous settlements still throw", () => {
    const dir = join(FIXTURES_DIR, "payment-396572-with-channel");
    const wrongChannelPath = writeReceipt(makeReceipt({ settlement: { channelId: OTHER_CHANNEL } }));
    expect(() => checkPayment(dir, CH396572, "2.975", wrongChannelPath)).toThrow(
      /receipt channelId does not match asked channel/,
    );

    const matchingPath = writeReceipt(makeReceipt());
    const matched = checkPayment(dir, CH396572, "2.975", matchingPath);
    expect(matched.channel).toBe(CH396572);
    expect(claimOf(matched, "flopSettlement.channelId")?.status).toBe("match");

    // Confirm duplicate Settled records for the channel throw "ambiguous settlements" before trusting any receipt claim.
    const origDecode = block.decodeBlockEvents;
    vi.spyOn(block, "decodeBlockEvents").mockImplementation((input) => {
      const res = origDecode(input);
      if (!res.decoded) return res;
      const settledEv = res.events.find((e) => e.pallet === "ComputeChannel" && e.event === "Settled")!;
      return { ...res, events: [...res.events, { ...settledEv, index: res.events.length }] };
    });
    expect(() => checkPayment(dir, CH396572, "2.975", matchingPath)).toThrow(/ambiguous settlements/);
  });

  it("receipt amounts that disagree with the chain do not replace recorded amounts or USD zero", () => {
    const dir = join(FIXTURES_DIR, "payment-396572-with-channel");
    const chainOnly = checkPayment(dir, CH396572, "2.975");
    const chainRendered = renderPayment(chainOnly);
    const badAmountsPath = writeReceipt(
      makeReceipt({
        request: { maxUsd: "0" },
        cost: { chargedUsd: "0", chargedFlop: "123", escrowFlop: "456" },
        settlement: {
          minerPaid: "100",
          escrow: "999",
          burned: "77",
          aggregateGn: "42",
        },
      }),
    );

    const res = checkPayment(dir, CH396572, "2.975", badAmountsPath);
    expect(res.reportedMinerRaw).toBe(chainOnly.reportedMinerRaw);
    expect(res.minerPaidRaw).toBe(chainOnly.minerPaidRaw);
    expect(res.escrowRaw).toBe(chainOnly.escrowRaw);
    expect(res.measuredCompute).toBe(chainOnly.measuredCompute);
    expect(res.grossSettlementRaw).toBe(chainOnly.grossSettlementRaw);

    const rendered = renderPayment(res);
    expect(rendered).toContain("Reported miner amount 2975000000000000000 (ComputeChannel.Settled.miner_paid)");
    expect(rendered).toContain("Miner payout (raw) 2975000000000000000");
    expect(rendered).toContain("Escrow (raw) 3500000000000000000");
    expect(rendered).toContain("Gross settlement (raw) 3500000000000000000");
    expect(rendered.startsWith(chainRendered)).toBe(true);

    for (const f of ["flopSettlement.minerPaid", "flopSettlement.escrow", "flopSettlement.burned", "flopSettlement.aggregateGn"]) {
      expect(claimOf(res, f)?.status).toBe("mismatch");
    }
    expect(claimOf(res, "cost.chargedUsd")?.status).toBe("not_checked");
    expect(claimOf(res, "request.maxUsd")?.status).toBe("not_checked");
  });

  it("receipt reader stays local with no outside code, URLs, or process spawns and leaves hash chain unchecked", () => {
    const source = readFileSync(SRC_RECEIPT_PATH, "utf8");
    const importMatches = [...source.matchAll(/^\s*import\s+[^;]*?\s+from\s+["']([^"']+)["'];?/gm)].map((m) => m[1]);
    expect(importMatches.length).toBeGreaterThan(0);
    for (const mod of importMatches) {
      expect(["./files.js", "./height.js", "./json-number.js", "./own.js", "./transport.js"]).toContain(mod);
    }
    expect(source).not.toMatch(/https?:\/\/|wss?:\/\//i);
    expect(source).not.toMatch(/\b(child_process|spawn|exec|fetch|WebSocket)\b/);

    const dir = join(FIXTURES_DIR, "payment-396572-with-channel");
    const receiptPath = writeReceipt(
      makeReceipt({
        root: { prev: "d".repeat(64), hash: "e".repeat(64) },
        settlement: { complete: true },
      }),
    );
    const res = checkPayment(dir, CH396572, "2.975", receiptPath);
    expect(res.receipt?.complete).toBe(false);
    expect(claimOf(res, "prev")?.status).toBe("not_checked");
    expect(claimOf(res, "hash")?.status).toBe("not_checked");
    expect(claimOf(res, "flopSettlement.complete")?.status).toBe("not_checked");
    expect(claimOf(res, "prev")?.evidence.toLowerCase()).not.toContain("verified");
    expect(claimOf(res, "hash")?.evidence.toLowerCase()).not.toContain("verified");
  });

  it("every receipt claim cites evidence or stays unchecked with no unbacked verified wording in JSON and text", async () => {
    const dir = join(FIXTURES_DIR, "payment-396572-with-channel");
    const receiptPath = writeReceipt(makeReceipt());

    const jsonCli = await runCli("check-payment", "--recording", dir, "--channel", CH396572, "--amount", "2.975", "--receipt", receiptPath);
    expect(jsonCli.exits).toEqual([]);
    const parsed = JSON.parse(jsonCli.out) as ReturnType<typeof checkPayment>;
    expect(parsed.receipt).toBeDefined();
    expect(parsed.evidence).toContain("Consensus finality was not checked.");

    for (const claim of parsed.receipt!.claims) {
      if (claim.status === "match" || claim.status === "mismatch") {
        expect(claim.evidence).toContain(claim.field);
        expect(claim.evidence).toMatch(/seq \d+|asked channel/);
      } else {
        expect(claim.evidence.toLowerCase()).not.toContain("verified");
      }
    }

    const textCli = await runCli(
      "check-payment",
      "--recording",
      dir,
      "--channel",
      CH396572,
      "--amount",
      "2.975",
      "--receipt",
      receiptPath,
      "--format",
      "text",
    );
    expect(textCli.exits).toEqual([]);
    expect(textCli.out).toContain("Receipt schema justweight-receipt/1");
    expect(textCli.out).toContain("Consensus finality was not checked.");
    expect(textCli.out).not.toMatch(/Receipt claim .*(?:prev|hash|settledBlock|settledBlockHash|eventIndex|complete) .*verified/i);
  });

  it("null or empty receipt fields and USD zero never become chain zero and print UNKNOWN", () => {
    const dir = join(FIXTURES_DIR, "payment-396572-with-channel");
    const nullReceiptPath = writeReceipt(
      makeReceipt({
        request: { maxUsd: "0" },
        cost: { chargedUsd: "0", chargedFlop: null, escrowFlop: null },
        route: null,
        settlement: {
          settledBlock: null,
          settledBlockHash: null,
          eventIndex: null,
          agent: null,
          miner: null,
          modelHash: null,
          aggregateGn: "",
          minerPaid: null,
          burned: null,
          escrow: null,
          settleTx: null,
          cooperative: null,
        },
      }),
    );

    const res = checkPayment(dir, CH396572, "2.975", nullReceiptPath);
    for (const unknownField of [
      "flopSettlement.settledBlock",
      "flopSettlement.settledBlockHash",
      "flopSettlement.eventIndex",
      "flopSettlement.agent",
      "flopSettlement.miner",
      "flopSettlement.aggregateGn",
      "flopSettlement.minerPaid",
      "flopSettlement.burned",
      "flopSettlement.escrow",
      "flopSettlement.cooperative",
      "flopSettlement.modelHash",
      "flopSettlement.settleTx",
    ]) {
      const c = claimOf(res, unknownField);
      expect(c?.status, unknownField).toBe("unknown");
      expect(c?.receiptValue, unknownField).toBeNull();
    }
    expect(res.height).toBe(396572);
    expect(res.refundRaw).toBeNull();

    const text = renderPayment(res);
    expect(text).toContain("Refund (raw) UNKNOWN");
    expect(text).toContain("Receipt claim flopSettlement.aggregateGn UNKNOWN");
    expect(text).toContain("Receipt claim flopSettlement.minerPaid UNKNOWN");
    expect(claimOf(res, "cost.chargedUsd")?.status).toBe("not_checked");
    expect(claimOf(res, "request.maxUsd")?.status).toBe("not_checked");

    // Zero escrow recorded on chain remains chain zero and matches a receipt claiming "0".
    const zeroEscrowDir = copyFixture("payment-396572-with-channel");
    rewriteRun(
      join(zeroEscrowDir, "runs/channel-396572"),
      join(zeroEscrowDir, "lists/channel-396572.json"),
      (rows) => {
        const parentRow = rows[1]!;
        const afterRow = rows[2]!;
        const zeroBytes = mutateChannelBytes((parentRow.answer as { result: string }).result, { escrow: 0n });
        parentRow.answer = { result: zeroBytes };
        afterRow.answer = { result: zeroBytes };
      },
    );
    const zeroReceiptPath = writeReceipt(makeReceipt({ settlement: { escrow: "0" } }));
    const zeroRes = checkPayment(zeroEscrowDir, CH396572, "2.975", zeroReceiptPath);
    expect(zeroRes.escrowRaw).toBe("0");
    expect(claimOf(zeroRes, "flopSettlement.escrow")?.status).toBe("match");
    expect(claimOf(zeroRes, "flopSettlement.escrow")?.chainValue).toBe("0");
  });

  it("bundles without a receipt file render identically and omit receipt output", () => {
    const unjoined396 = copyFixture("payment-396572-with-channel");
    rmSync(join(unjoined396, "lists/channel-396572.json"), { force: true });
    rmSync(join(unjoined396, "runs/channel-396572"), { recursive: true, force: true });

    const cases: [string, string, string][] = [
      [join(FIXTURES_DIR, "payment-318078"), "0xf7baf1ba6dbcedc32cf3a67e370c2260d295bc2a59539487811065c52f638179", "0.085"],
      [sample("complete"), CH396572, "2.975"],
      [sample("child"), CH396572, "2.975"],
      [sample("null-header"), CH396572, "2.975"],
      [unjoined396, CH396572, "2.975"],
      [join(FIXTURES_DIR, "payment-396572-with-channel"), CH396572, "2.975"],
      [join(FIXTURES_DIR, "payment-456258-with-channel"), CH456258, "2.975"],
      [join(FIXTURES_DIR, "payment-461430-with-channel"), CH461430, "2.975"],
    ];
    for (const [dir, ch, amt] of cases) {
      const res = checkPayment(dir, ch, amt);
      expect(Object.hasOwn(res, "receipt"), dir).toBe(false);
      const rendered = renderPayment(res);
      expect(rendered, dir).not.toContain("Receipt ");
      expect(rendered, dir).not.toContain(FINALITY_CLAIM);
    }

    // Old single-run bundle without channel read does not gain channelAfter when receipt is passed.
    const oldReceipt = writeReceipt(makeReceipt());
    const oldWithReceipt = checkPayment(unjoined396, CH396572, "2.975", oldReceipt);
    expect(Object.hasOwn(oldWithReceipt, "channelAfter")).toBe(false);
    expect(oldWithReceipt.receipt).toBeDefined();

    // Qualifying one-endpoint finalized bundle retains finality sentence with or without receipt.
    const finDir = makeQualifyingFinalizedBundle();
    const finNoReceipt = checkPayment(finDir, CH456258, "2.975");
    expect(finNoReceipt.ancestryDetail).toContain(FINALITY_CLAIM);
    const finRenderedNoReceipt = renderPayment(finNoReceipt);
    const finReceiptPath = writeReceipt(makeReceipt({ settlement: { channelId: CH456258 } }));
    const finWithReceipt = checkPayment(finDir, CH456258, "2.975", finReceiptPath);
    expect(finWithReceipt.ancestryDetail).toBe(finNoReceipt.ancestryDetail);
    expect(renderPayment(finWithReceipt).startsWith(finRenderedNoReceipt)).toBe(true);
  });

  it("receipt never overrides buyer, miner, fee role, issuance role, finality, or escrowState", () => {
    const dir = join(FIXTURES_DIR, "payment-456258-with-channel");
    const chainOnly = checkPayment(dir, CH456258, "2.975");
    const fakeBuyer = "0x" + "77".repeat(32);
    const fakeMiner = "0x" + "88".repeat(32);
    const receiptPath = writeReceipt(
      makeReceipt({
        settlement: {
          channelId: CH456258,
          agent: fakeBuyer,
          miner: fakeMiner,
          complete: true,
        },
      }),
    );

    const withReceipt = checkPayment(dir, CH456258, "2.975", receiptPath);
    expect(withReceipt.buyer).toBe(chainOnly.buyer);
    expect(withReceipt.miner).toBe(chainOnly.miner);
    expect(withReceipt.fees).toEqual(chainOnly.fees);
    expect(withReceipt.issuances).toEqual(chainOnly.issuances);
    expect(withReceipt.atOrUnderFinalizedHead).toBe(chainOnly.atOrUnderFinalizedHead);
    expect(withReceipt.ancestryDetail).toBe(chainOnly.ancestryDetail);
    expect(claimOf(withReceipt, "flopSettlement.agent")?.status).toBe("mismatch");
    expect(claimOf(withReceipt, "flopSettlement.miner")?.status).toBe("mismatch");

    const escrowsBefore = escrowStates([CH456258], [], {
      pinnedGenesis: TESTNET_GENESIS,
      finalizedHeight: null,
      observedAt: CLOCK(),
      trust: "fixture",
    });
    expect(escrowStates.length).toBe(3);
    expect(escrowsBefore[0]?.state).toBe("unverified");
  });

  it.each(["settledBlock", "eventIndex"])("receipt refuses a noncanonical or unsafe %s before comparing it", (field) => {
    const dir = join(FIXTURES_DIR, "payment-396572-with-channel");
    const template = JSON.stringify(makeReceipt());
    for (const token of ["1.00000000000000001", "1e0", "9007199254740992"]) {
      const json = template.replace(`"${field}":null`, `"${field}":${token}`);
      const file = writeReceipt(json);
      expect(() => checkPayment(dir, CH396572, "2.975", file), token).toThrow(
        `receipt refused: invalid flopSettlement.${field}`,
      );
    }
  });

  it("receipt refuses number tokens where it expects objects", () => {
    const dir = join(FIXTURES_DIR, "payment-396572-with-channel");
    for (const [field, error] of [
      ["request", "invalid request"],
      ["flopSettlement", "missing flopSettlement object"],
    ] as const) {
      const file = writeReceipt(makeReceipt({ root: { [field]: 0 } }));
      expect(() => checkPayment(dir, CH396572, "2.975", file)).toThrow(`receipt refused: ${error}`);
    }
  });

  it("receipt reader refuses invalid files, malformed JSON, duplicate keys, wrong schema, and invalid field types", async () => {
    const dir = join(FIXTURES_DIR, "payment-396572-with-channel");
    expect(() => checkPayment(dir, CH396572, "2.975", join(dir, "missing-receipt.json"))).toThrow(
      /receipt refused: cannot read regular file/,
    );
    expect(() => checkPayment(dir, CH396572, "2.975", dir)).toThrow(/receipt refused: cannot read regular file/);
    expect(() => checkPayment(dir, CH396572, "2.975", writeReceipt("[]"))).toThrow(
      /receipt refused: expected a JSON object/,
    );
    expect(() =>
      checkPayment(dir, CH396572, "2.975", writeReceipt(makeReceipt({ root: { v: "justweight-receipt/2" } }))),
    ).toThrow(/receipt refused: expected schema justweight-receipt\/1/);
    expect(() => checkPayment(dir, CH396572, "2.975", writeReceipt({ v: "justweight-receipt/1" }))).toThrow(
      /receipt refused: missing flopSettlement object/,
    );

    const badTexts = [
      "{",
      '{"v":"justweight-receipt/1","v":"justweight-receipt/1","flopSettlement":{}}',
      "[]",
      JSON.stringify({ v: "justweight-receipt/2", flopSettlement: {} }),
      JSON.stringify({ v: null, flopSettlement: {} }),
      JSON.stringify({ v: "justweight-receipt/1" }),
      JSON.stringify(makeReceipt({ settlement: { genesis: null } })),
      JSON.stringify(makeReceipt({ settlement: { genesis: "not-hex" } })),
      JSON.stringify(makeReceipt({ settlement: { channelId: null } })),
      JSON.stringify(makeReceipt({ settlement: { channelId: "not-hex" } })),
      JSON.stringify(makeReceipt({ settlement: { settledBlock: -1 } })),
      JSON.stringify(makeReceipt({ settlement: { settledBlock: "396572" } })),
      JSON.stringify(makeReceipt({ settlement: { settledBlockHash: "0x1234" } })),
      JSON.stringify(makeReceipt({ settlement: { eventIndex: 1.5 } })),
      JSON.stringify(makeReceipt({ settlement: { agent: "bad" } })),
      JSON.stringify(makeReceipt({ settlement: { miner: "bad" } })),
      JSON.stringify(makeReceipt({ settlement: { escrow: "1.5" } })),
      JSON.stringify(makeReceipt({ settlement: { minerPaid: "-5" } })),
      JSON.stringify(makeReceipt({ settlement: { burned: "abc" } })),
      JSON.stringify(makeReceipt({ settlement: { aggregateGn: "12.3" } })),
      JSON.stringify(makeReceipt({ settlement: { cooperative: "true" } })),
      JSON.stringify(makeReceipt({ settlement: { complete: "false" } })),
      JSON.stringify(makeReceipt({ settlement: { modelHash: 42 } })),
      JSON.stringify(makeReceipt({ settlement: { settleTx: [] } })),
      JSON.stringify(makeReceipt({ settlement: { completeWith: 99 } })),
      JSON.stringify(makeReceipt({ root: { prev: 123 } })),
      JSON.stringify(makeReceipt({ root: { hash: {} } })),
      JSON.stringify(makeReceipt({ root: { outputSha256: 7 } })),
      JSON.stringify(makeReceipt({ root: { cost: [] } })),
      JSON.stringify(makeReceipt({ root: { request: [] } })),
      JSON.stringify(makeReceipt({ cost: { chargedFlop: 100 } })),
      JSON.stringify(makeReceipt({ request: { maxUsd: 0 } })),
    ];
    for (const raw of badTexts) {
      const f = writeReceipt(raw);
      expect(() => checkPayment(dir, CH396572, "2.975", f), raw.slice(0, 80)).toThrow(/receipt refused/);
    }

    const wrongChanReceipt = writeReceipt(makeReceipt({ settlement: { channelId: OTHER_CHANNEL } }));
    const cliFail = await runCli("check-payment", "--recording", dir, "--channel", CH396572, "--amount", "2.975", "--receipt", wrongChanReceipt);
    expect(cliFail.exits[0]).toBe(2);
    expect(cliFail.out).toBe("");
    expect(cliFail.err).toContain("receipt refused");

    const dupFlag = await runCli("check-payment", "--recording", dir, "--channel", CH396572, "--amount", "2.975", "--receipt", wrongChanReceipt, "--receipt", wrongChanReceipt);
    expect(dupFlag.exits[0]).toBe(2);
    expect(dupFlag.err).toContain("--receipt is given twice");
  });

  it("receipt compared against a block with no Settled event marks event-dependent claims unchecked", () => {
    const dir = join(FIXTURES_DIR, "payment-318078");
    const receiptPath = writeReceipt(
      makeReceipt({
        settlement: {
          channelId: OTHER_CHANNEL,
          eventIndex: 5,
          settledBlock: 318078,
          settledBlockHash: "0x5157e6285d1ea28ea523ea49cdfc8248a1e1214c4c68c1ad9e503f8b013b048d",
          minerPaid: "100",
          burned: "0",
          aggregateGn: "10",
          escrow: "200",
          agent: "0x" + "33".repeat(32),
          miner: "0x" + "44".repeat(32),
        },
      }),
    );

    const res = checkPayment(dir, OTHER_CHANNEL, "0.085", receiptPath);
    expect(res.status).toBe("not seen");
    expect(claimOf(res, "flopSettlement.settledBlock")?.status).toBe("match");
    expect(claimOf(res, "flopSettlement.settledBlockHash")?.status).toBe("match");
    for (const f of [
      "flopSettlement.eventIndex",
      "flopSettlement.minerPaid",
      "flopSettlement.burned",
      "flopSettlement.aggregateGn",
      "flopSettlement.escrow",
      "flopSettlement.agent",
      "flopSettlement.miner",
    ]) {
      expect(claimOf(res, f)?.status, f).toBe("not_checked");
    }
  });

  describe("each claim says where its word comes from", () => {
    it("a claim that disagrees with the chain names the recorded call it disagrees with", () => {
      const bundle = join(FIXTURES_DIR, "payment-456258-with-channel");
      const base = checkPayment(bundle, CH456258, "2.975");
      const seed = checkPayment(
        bundle,
        CH456258,
        "2.975",
        writeReceipt(
          makeReceipt({
            settlement: {
              channelId: CH456258,
              agent: base.buyer,
              miner: base.miner,
              aggregateGn: base.measuredCompute,
              minerPaid: base.reportedMinerRaw,
              escrow: base.escrowRaw,
            },
          }),
        ),
      );
      const settledIdx = Number(claimOf(seed, "flopSettlement.eventIndex")!.chainValue);
      const bad = checkPayment(
        bundle,
        CH456258,
        "2.975",
        writeReceipt(
          makeReceipt({
            settlement: {
              channelId: CH456258,
              agent: base.miner,
              miner: base.buyer,
              escrow: "1",
              minerPaid: "2",
              burned: "3",
              aggregateGn: "4",
              settledBlock: base.height + 1,
              settledBlockHash: "0x" + "ab".repeat(32),
              eventIndex: settledIdx + 1,
            },
          }),
        ),
      );
      const mism = bad.receipt!.claims.filter((c) => c.status === "mismatch");
      expect(mism.length).toBe(9);
      for (const c of mism) {
        expect(c.evidence.startsWith(c.field + " disagrees with "), c.field).toBe(true);
        expect(c.evidence, c.field).toMatch(/seq \d+/);
      }
    });

    it("every receipt claim row in the text carries the claim's evidence", () => {
      const bundle = join(FIXTURES_DIR, "payment-456258-with-channel");
      const base = checkPayment(bundle, CH456258, "2.975");
      const seed = checkPayment(
        bundle,
        CH456258,
        "2.975",
        writeReceipt(
          makeReceipt({
            settlement: {
              channelId: CH456258,
              agent: base.buyer,
              miner: base.miner,
              aggregateGn: base.measuredCompute,
              minerPaid: base.reportedMinerRaw,
              escrow: base.escrowRaw,
            },
          }),
        ),
      );
      const settledIdx = Number(claimOf(seed, "flopSettlement.eventIndex")!.chainValue);
      const bad = checkPayment(
        bundle,
        CH456258,
        "2.975",
        writeReceipt(
          makeReceipt({
            settlement: {
              channelId: CH456258,
              agent: base.miner,
              miner: base.buyer,
              escrow: "1",
              minerPaid: "2",
              burned: "3",
              aggregateGn: "4",
              settledBlock: base.height + 1,
              settledBlockHash: "0x" + "ab".repeat(32),
              eventIndex: settledIdx + 1,
            },
          }),
        ),
      );
      const rows = renderPayment(bad)
        .split("\n")
        .filter((r) => r.startsWith("Receipt claim "));
      expect(rows.length).toBe(bad.receipt!.claims.length);
      for (const c of bad.receipt!.claims) {
        const row = rows.find((r) => r.startsWith("Receipt claim " + c.field + " "));
        expect(row, c.field).toBeDefined();
        expect(row!.endsWith("(" + c.evidence + ")"), c.field).toBe(true);
      }
    });

    it("a field the receipt left null says the receipt left it null, not the chain's evidence", () => {
      const bundle = join(FIXTURES_DIR, "payment-456258-with-channel");
      const base = checkPayment(bundle, CH456258, "2.975");
      const left = checkPayment(
        bundle,
        CH456258,
        "2.975",
        writeReceipt(
          makeReceipt({
            settlement: {
              channelId: CH456258,
              settledBlock: null,
              settledBlockHash: null,
              eventIndex: null,
              agent: null,
              miner: base.miner,
              aggregateGn: base.measuredCompute,
              minerPaid: null,
              escrow: base.escrowRaw,
            },
          }),
        ),
      );
      for (const f of ["settledBlock", "settledBlockHash", "eventIndex", "agent", "minerPaid"]) {
        const c = left.receipt!.claims.find((x) => x.field === "flopSettlement." + f)!;
        expect(c.status, f).toBe("unknown");
        expect(c.evidence.startsWith("receipt left flopSettlement." + f + " "), f).toBe(true);
        expect(c.evidence, f).not.toMatch(/seq \d+/);
      }
    });

    it("a compared claim the recording cannot check is called the receipt's word only", () => {
      const donor = checkPayment(join(FIXTURES_DIR, "payment-396572-with-channel"), CH396572, "2.975");
      const bundle = join(FIXTURES_DIR, "payment-318078");
      const found: string[] = [];
      const walkTape = (dir: string) => {
        for (const name of readdirSync(dir)) {
          const full = join(dir, name);
          if (statSync(full).isDirectory()) walkTape(full);
          else if (name === "tape.jsonl") {
            for (const line of readFileSync(full, "utf8").split("\n")) {
              if (!line.includes("chain_getBlockHash")) continue;
              const parsed = JSON.parse(line) as {
                request?: { method?: string; params?: unknown[] };
                answer?: { result?: unknown };
              };
              if (parsed.request?.method === "chain_getBlockHash" && JSON.stringify(parsed.request.params) === "[0]") {
                found.push(String(parsed.answer?.result));
              }
            }
          }
        }
      };
      walkTape(bundle);
      expect(new Set(found).size).toBe(1);
      const bundleGenesis = found[0]!;
      const p = checkPayment(
        bundle,
        CH396572,
        "2.975",
        writeReceipt(
          makeReceipt({
            settlement: {
              genesis: bundleGenesis,
              channelId: CH396572,
              agent: donor.buyer,
              miner: donor.miner,
              escrow: donor.escrowRaw,
              minerPaid: donor.reportedMinerRaw,
              aggregateGn: donor.measuredCompute,
            },
          }),
        ),
      );
      expect(p.buyer).toBeNull();
      for (const f of ["agent", "miner", "escrow", "minerPaid", "aggregateGn"]) {
        const c = p.receipt!.claims.find((x) => x.field === "flopSettlement." + f)!;
        expect(c.status, f).toBe("not_checked");
        expect(c.chainValue, f).toBeNull();
        expect(c.evidence.startsWith("receipt's word only; "), f).toBe(true);
      }
    });
  });
});


const receipt396572Dir = join(FIXTURES_DIR, "payment-396572-with-channel");
const receipt318078Dir = join(FIXTURES_DIR, "payment-318078");
// This absent-channel receipt fixture is made data, not a recorded channel.
const ABSENT_RECEIPT_CHANNEL = `0x${Buffer.from("fixture:ABSENT-RECEIPT-CHANNEL").toString("hex").padEnd(64, "0")}`;
const maxSafeIntegerToken = "9007199254740991";
type ReceiptFields = Record<string, string | undefined>;
function receiptSettlement(over: ReceiptFields, gen = TESTNET_GENESIS, ch = CH396572): string {
  const f: ReceiptFields = { genesis: '"' + gen + '"', channelId: '"' + ch + '"', settledBlock: "396572", settledBlockHash: '"' + "0x22f85019bd7233ff879c5661bd899b3170ce7939c7df95f6c536b81835fd4fe3" + '"',
    eventIndex: "11", agent: "null", miner: "null", modelHash: "null", aggregateGn: '"688"', minerPaid: "null", burned: '"0"',
    escrow: "null", settleTx: "null", cooperative: "true", complete: "false", completeWith: '"x"', ...over };
  return "{" + Object.entries(f).filter(([, v]) => v !== undefined).map(([k, v]) => '"' + k + '":' + v).join(",") + "}";
}
function receiptDocument(s: string, top = ""): string { return '{"v":"justweight-receipt/1","flopSettlement":' + s + top + "}"; }
const full = ',"request":{"maxUsd":"0","budget":512},"caps":{"a":1},"route":{"b":2},"cost":{"chargedUsd":"0","chargedFlop":"1","escrowFlop":"2"},"outputSha256":"o","prev":"p","hash":"h"';
const nulls = ',"request":null,"caps":null,"route":null,"cost":null,"outputSha256":null';
const receiptContractCases: [string, string, string, string][] = [
  ["null doc", receipt396572Dir, CH396572, "null"],
  ["malformed", receipt396572Dir, CH396572, "{"],
  ["array doc", receipt396572Dir, CH396572, "[1]"],
  ["settlement null", receipt396572Dir, CH396572, '{"v":"justweight-receipt/1","flopSettlement":null}'],
  ["settlement number", receipt396572Dir, CH396572, '{"v":"justweight-receipt/1","flopSettlement":5}'],
  ["exact full", receipt396572Dir, CH396572, receiptDocument(receiptSettlement({}), full)],
  ["exact nulls", receipt396572Dir, CH396572, receiptDocument(receiptSettlement({}), nulls)],
  ["eventIndex zero", receipt396572Dir, CH396572, receiptDocument(receiptSettlement({ eventIndex: "0" }))],
  ["settledBlock zero", receipt396572Dir, CH396572, receiptDocument(receiptSettlement({ settledBlock: "0" }))],
  ["eventIndex minus zero", receipt396572Dir, CH396572, receiptDocument(receiptSettlement({ eventIndex: "-0" }))],
  ["settledBlock max safe", receipt396572Dir, CH396572, receiptDocument(receiptSettlement({ settledBlock: maxSafeIntegerToken }))],
  ["settledBlock key missing", receipt396572Dir, CH396572, receiptDocument(receiptSettlement({ settledBlock: undefined }))],
  ["eventIndex key missing", receipt396572Dir, CH396572, receiptDocument(receiptSettlement({ eventIndex: undefined }))],
  ["three null", receipt396572Dir, CH396572, receiptDocument(receiptSettlement({ settledBlock: "null", settledBlockHash: "null", eventIndex: "null" }))],
  ["block null others set", receipt396572Dir, CH396572, receiptDocument(receiptSettlement({ settledBlock: "null" }))],
  ["hash null others set", receipt396572Dir, CH396572, receiptDocument(receiptSettlement({ settledBlockHash: "null" }))],
  ["index null others set", receipt396572Dir, CH396572, receiptDocument(receiptSettlement({ eventIndex: "null" }))],
  ["modelHash text", receipt396572Dir, CH396572, receiptDocument(receiptSettlement({ modelHash: '"model-description"' }))],
  ["modelHash hash", receipt396572Dir, CH396572, receiptDocument(receiptSettlement({ modelHash: '"0x' + "ab".repeat(32) + '"' }))],
  ["all party fields", receipt396572Dir, CH396572, receiptDocument(receiptSettlement({ agent: '"0x' + "33".repeat(32) + '"', miner: '"0x' + "44".repeat(32) + '"', minerPaid: '"1"', escrow: '"2"', settleTx: '"t"', cooperative: "false", complete: "true" }))],
  ["wrong genesis", receipt396572Dir, CH396572, receiptDocument(receiptSettlement({}, "0x" + "11".repeat(32)))],
  ["wrong channel", receipt396572Dir, CH396572, receiptDocument(receiptSettlement({}, TESTNET_GENESIS, OTHER_CHANNEL))],
  ["bad maxUsd", receipt396572Dir, CH396572, receiptDocument(receiptSettlement({}), ',"request":{"maxUsd":5}')],
  ["bad chargedUsd", receipt396572Dir, CH396572, receiptDocument(receiptSettlement({}), ',"cost":{"chargedUsd":5}')],
  ["bad chargedFlop", receipt396572Dir, CH396572, receiptDocument(receiptSettlement({}), ',"cost":{"chargedFlop":5}')],
  ["bad escrowFlop", receipt396572Dir, CH396572, receiptDocument(receiptSettlement({}), ',"cost":{"escrowFlop":5}')],
  ["bad schema", receipt396572Dir, CH396572, '{"v":"other","flopSettlement":{}}'],
  ["no settled event", receipt318078Dir, ABSENT_RECEIPT_CHANNEL, receiptDocument(receiptSettlement({ settledBlock: "318078", settledBlockHash: '"' + "0x5157e6285d1ea28ea523ea49cdfc8248a1e1214c4c68c1ad9e503f8b013b048d" + '"', eventIndex: "5", minerPaid: '"100"', escrow: '"200"' }, TESTNET_GENESIS, ABSENT_RECEIPT_CHANNEL), full)],
  ["optional fields null", receipt396572Dir, CH396572, receiptDocument(receiptSettlement({ burned: "null", aggregateGn: '""', cooperative: "null", completeWith: "null", complete: "null" }))],
  ["no settled event nulls", receipt318078Dir, ABSENT_RECEIPT_CHANNEL, receiptDocument(receiptSettlement({ settledBlock: "null", settledBlockHash: "null", eventIndex: "null" }, TESTNET_GENESIS, ABSENT_RECEIPT_CHANNEL))],
];

describe("external receipt result contract", () => {
  it.each(receiptContractCases)("preserves the receipt result for %s", (name, dir, channel, text) => {
    const file = writeReceipt(text);
    const amount = dir === receipt318078Dir ? "0.085" : "2.975";
    const outcome = (() => {
      try {
        return { report: checkPayment(dir, channel, amount, file).receipt };
      } catch (error) {
        if (!(error instanceof Error)) throw error;
        return { refusal: error.message, type: error.name };
      }
    })();
    expect(outcome, name).toMatchSnapshot();
  });

  it("reports the exact refusal for an unreadable receipt path", () => {
    const directory = makeTempDir("obs-unreadable-receipt-");
    expect(() => checkPayment(receipt396572Dir, CH396572, "2.975", directory)).toThrow(
      /^receipt refused: cannot read regular file$/,
    );
  });
});
