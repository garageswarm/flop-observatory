import { NEXT_FEE_MULTIPLIER_KEY } from "../src/channel-cost/recordings.js";
import { createHash } from "node:crypto";
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { feedText } from "../src/feed.js";
import { resetAttempts } from "../src/guard.js";
import { checkPayment, compareFinalizedHeight, renderPayment } from "../src/payment-check.js";
import { TESTNET_RPC_URL, runRecordPayment } from "../src/record-payment.js";
import { readAnsweredRecording } from "../src/recording-reader.js";
import { EXIT } from "../src/run-command.js";
import type { Transport } from "../src/transport.js";
import { UPGRADE_KEYS } from "../src/upgrade-watch.js";
import { network, type Reply } from "./helpers/answering.js";
import { sample } from "./helpers/payment-sample.js";

const FIXTURES_DIR = new URL("../fixtures/", import.meta.url).pathname;
const CH396572 = "0x8ac17ccf172a18e70cf47e93b5885acfb48f21233b9fbbcef8f39b623ea414d9";
const CH456258 = "0xb9cf90c5cbe33c93aa50e8d97bb270efb78a38e130cfa8ff4095f572aea7f6ba";
const CH461430 = "0x39a494d0f666f033ab8f2a067b9e9791f930406d6db4d37e053a341c23416456";
const NEW_CLAIM = "at or under the finalized head, by this endpoint's answers";
const CLOCK = () => "2026-12-02T07:00:00.000Z";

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

function copyFixture(name: string): string {
  const dir = makeTempDir("obs-fin-");
  cpSync(join(FIXTURES_DIR, name), dir, { recursive: true });
  return dir;
}

function writeSealedRun(
  bundleDir: string,
  runName: string,
  listCalls: { method: string; params: unknown[]; why: string }[],
  results: unknown[],
  opts: { endpoint?: string; times?: { started: string; ended: string } } = {},
): void {
  const listPath = join(bundleDir, "lists", `${runName}.json`);
  const runDir = join(bundleDir, "runs", runName);
  mkdirSync(runDir, { recursive: true });
  const listText = feedText({ schema: "flop-observatory/requests@0", calls: listCalls });
  const tapeRows: string[] = [JSON.stringify({ schema: "flop-observatory/tape@0" })];
  for (let i = 0; i < listCalls.length; i++) {
    const c = listCalls[i]!;
    tapeRows.push(
      JSON.stringify({
        answer: { result: results[i] },
        request: { kind: "rpc", method: c.method, params: c.params },
        seq: i,
      }),
    );
  }
  const tapeText = tapeRows.join("\n") + "\n";
  const runText = feedText({
    schema: "flop-observatory/record-run@0",
    started_at: opts.times?.started ?? CLOCK(),
    ended_at: opts.times?.ended ?? CLOCK(),
    source_sha: null,
    endpoint: opts.endpoint ?? `rpc ${TESTNET_RPC_URL}`,
    request_list_sha256: sha256(listText),
    calls: { asked: listCalls.length, answered: listCalls.length, failed: 0 },
    exit_code: 0,
    exit_reason: `every call was made and recorded: ${listCalls.length} answered, 0 failed on the way`,
  });
  const sumsText = `${sha256(runText)}  run.json\n${sha256(tapeText)}  tape.jsonl\n`;
  writeFileSync(listPath, listText);
  writeFileSync(join(runDir, "run.json"), runText);
  writeFileSync(join(runDir, "tape.jsonl"), tapeText);
  writeFileSync(join(runDir, "SHA256SUMS"), sumsText);
}

function readAnchorParts(bundleDir: string, height: number) {
  const rows = readFileSync(join(bundleDir, `runs/anchor-${height}/tape.jsonl`), "utf8")
    .trimEnd()
    .split("\n")
    .slice(1)
    .map((l) => JSON.parse(l) as { request: { method: string; params: unknown[] }; answer: { result: unknown } });
  const genesis = rows.find((r) => r.request.method === "chain_getBlockHash" && r.request.params[0] === 0)!.answer.result as string;
  const head = rows.find((r) => r.request.method === "chain_getFinalizedHead")!.answer.result as string;
  const heightHash = rows.find((r) => r.request.method === "chain_getBlockHash" && r.request.params[0] === height)!.answer.result as string;
  return { genesis, head, heightHash };
}

function makeQualifyingFarBundle(
  opts: {
    baseFixture?: string;
    height?: number;
    channel?: string;
    headHeight?: number;
    anchorEndpoint?: string;
    headerEndpoint?: string;
    heightHashOverride?: string;
    headerParamOverride?: string;
    omitHeader?: boolean;
    headerInSameAnchorRun?: boolean;
    anchorTimes?: { started: string; ended: string };
    headerTimes?: { started: string; ended: string };
  } = {},
) {
  const height = opts.height ?? 456258;
  const channel = opts.channel ?? CH456258;
  const dir = copyFixture(opts.baseFixture ?? `payment-${height}-with-channel`);
  const parts = readAnchorParts(dir, height);
  const headHeight = opts.headHeight ?? 567535; // 0x8a8ef
  const calls: { method: string; params: unknown[]; why: string }[] = [
    { method: "chain_getBlockHash", params: [0], why: "Read genesis." },
    { method: "chain_getFinalizedHead", params: [], why: "Read finalized head." },
    { method: "chain_getBlockHash", params: [height], why: "Read height hash." },
  ];
  const results: unknown[] = [parts.genesis, parts.head, opts.heightHashOverride ?? parts.heightHash];
  if (opts.headerInSameAnchorRun && !opts.omitHeader) {
    calls.push({ method: "chain_getHeader", params: [opts.headerParamOverride ?? parts.head], why: "Read finalized head header." });
    results.push({ number: `0x${headHeight.toString(16)}`, parentHash: "0x" + "11".repeat(32) });
  }
  writeSealedRun(dir, `anchor-${height}`, calls, results, { endpoint: opts.anchorEndpoint, times: opts.anchorTimes });
  if (!opts.omitHeader && !opts.headerInSameAnchorRun) {
    writeSealedRun(
      dir,
      `head-header-${height}`,
      [{ method: "chain_getHeader", params: [opts.headerParamOverride ?? parts.head], why: "Read finalized head header by hash." }],
      [{ number: `0x${headHeight.toString(16)}`, parentHash: "0x" + "11".repeat(32) }],
      { endpoint: opts.headerEndpoint ?? opts.anchorEndpoint, times: opts.headerTimes },
    );
  }
  return { dir, channel, height, ...parts, headHeight };
}

function loadWorldForRecorder(fixtureName: string, height: number, finalizedHeader: Record<string, unknown> | null) {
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
  const head = answers.get(JSON.stringify(["chain_getFinalizedHead", []])) as string;
  answers.set(JSON.stringify(["chain_getBlockHash", [height - 1]]), header.parentHash);
  answers.set(JSON.stringify(["state_getStorage", [NEXT_FEE_MULTIPLIER_KEY, header.parentHash]]), null);
  // The fixture was recorded before the parent's marker was asked for. Parent and block ran one runtime.
  answers.set(
    JSON.stringify(["state_getStorage", [UPGRADE_KEYS.lastRuntimeUpgrade, header.parentHash]]),
    answers.get(JSON.stringify(["state_getStorage", [UPGRADE_KEYS.lastRuntimeUpgrade, blockHash]])),
  );
  answers.set(JSON.stringify(["chain_getHeader", [head]]), finalizedHeader);
  return { answers, blockHash, parentHash: header.parentHash, head };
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

describe("payment finality for an old block: anchor run and head header stage", () => {
  it("real shape passes when anchor holds height hash and finalized head and later run reads head header by hash on same endpoint, while same-run header or separate height hash refuses", () => {
    // Companion header sits inside the same anchor run (not its own later stage) -> refused
    const sameRunBundle = makeQualifyingFarBundle({ headerInSameAnchorRun: true });
    expect(() => checkPayment(sameRunBundle.dir, sameRunBundle.channel, "2.975")).toThrow(
      /different finalized head at or above the payment height/,
    );

    // Height hash sits in a separate run while head and header exist -> refused
    const splitHeightDir = copyFixture("payment-456258-with-channel");
    const splitParts = readAnchorParts(splitHeightDir, 456258);
    writeSealedRun(
      splitHeightDir,
      "anchor-456258",
      [
        { method: "chain_getBlockHash", params: [0], why: "Read genesis." },
        { method: "chain_getFinalizedHead", params: [], why: "Read finalized head." },
      ],
      [splitParts.genesis, splitParts.head],
    );
    writeSealedRun(
      splitHeightDir,
      "head-header-456258",
      [{ method: "chain_getHeader", params: [splitParts.head], why: "Read finalized head header by hash." }],
      [{ number: "0x8a8ef", parentHash: "0x" + "22".repeat(32) }],
    );
    writeSealedRun(
      splitHeightDir,
      "height-456258",
      [{ method: "chain_getBlockHash", params: [456258], why: "Read height hash separately." }],
      [splitParts.heightHash],
    );
    expect(() => checkPayment(splitHeightDir, CH456258, "2.975")).toThrow(
      /different finalized head at or above the payment height/,
    );

    // Header param does not match the anchor's finalized head -> refused
    const mismatchedParam = makeQualifyingFarBundle({ headerParamOverride: "0x" + "dd".repeat(32) });
    expect(() => checkPayment(mismatchedParam.dir, mismatchedParam.channel, "2.975")).toThrow(
      /does not match the anchor's finalized head/,
    );

    // Real shape: anchor run + later head-header run on the same endpoint -> passes with required words in JSON and text
    const { dir, channel } = makeQualifyingFarBundle();
    const res = checkPayment(dir, channel, "2.975");
    const text = renderPayment(res);
    const jsonText = JSON.stringify(res);
    expect(res.atOrUnderFinalizedHead).toBeNull();
    expect(res.ancestryDetail).toContain(NEW_CLAIM);
    expect(res.ancestryDetail).toContain("head reported by anchor run anchor-456258");
    expect(res.ancestryDetail).toContain("header read by hash in later run head-header-456258");
    expect(res.ancestryDetail).toContain(`by one endpoint rpc ${TESTNET_RPC_URL}`);
    expect(res.ancestryDetail).toContain("consensus finality was not checked");
    expect(jsonText).toContain(NEW_CLAIM);
    expect(text).toContain(NEW_CLAIM);
  });

  it("a header run that did not start after the anchor run ended gives no later run claim: UNKNOWN with the reason", () => {
    const at = (s: string) => `2026-12-02T07:00:${s}.000Z`;
    const before = makeQualifyingFarBundle({
      anchorTimes: { started: at("10"), ended: at("11") },
      headerTimes: { started: at("05"), ended: at("06") },
    });
    const overlapping = makeQualifyingFarBundle({
      anchorTimes: { started: at("10"), ended: at("12") },
      headerTimes: { started: at("11"), ended: at("13") },
    });
    for (const b of [before, overlapping]) {
      const res = checkPayment(b.dir, b.channel, "2.975");
      const text = renderPayment(res);
      expect(res.atOrUnderFinalizedHead).toBeNull();
      for (const s of [JSON.stringify(res), text]) {
        expect(s).not.toContain("at or under the finalized head, by this endpoint's answers");
        expect(s).not.toContain("header read by hash in later run");
        expect(s).toContain("header run head-header-456258 did not start after anchor run anchor-456258 ended");
      }
      expect(text).toContain("Ancestry to reported finalized head UNKNOWN (no finalized head claim:");
    }
    const atTheEnd = makeQualifyingFarBundle({
      anchorTimes: { started: at("10"), ended: at("11") },
      headerTimes: { started: at("11"), ended: at("12") },
    });
    expect(checkPayment(atTheEnd.dir, atTheEnd.channel, "2.975").ancestryDetail).toContain(
      "header read by hash in later run head-header-456258",
    );
  });

  it("header run from another endpoint refuses while qualifying bundle names only the shared endpoint", () => {
    const otherEndpoint = makeQualifyingFarBundle({ headerEndpoint: "rpc wss://rpc.devnet.flop.network" });
    expect(() => checkPayment(otherEndpoint.dir, otherEndpoint.channel, "2.975")).toThrow(/endpoint differs/);

    const { dir, channel } = makeQualifyingFarBundle();
    const res = checkPayment(dir, channel, "2.975");
    const text = renderPayment(res);
    expect(res.ancestryDetail).toContain(`rpc ${TESTNET_RPC_URL}`);
    expect(text).toContain(`rpc ${TESTNET_RPC_URL}`);
    expect(res.ancestryDetail).not.toContain("devnet");
    expect(text).not.toContain("devnet");
  });

  it("finalized head below payment height stays false without new sentence, and equal height with different hash refuses", () => {
    const lower = makeQualifyingFarBundle({ headHeight: 456257 });
    const lowerRes = checkPayment(lower.dir, lower.channel, "2.975");
    const lowerText = renderPayment(lowerRes);
    expect(lowerRes.atOrUnderFinalizedHead).toBe(false);
    expect(JSON.stringify(lowerRes)).not.toContain(NEW_CLAIM);
    expect(lowerText).not.toContain(NEW_CLAIM);

    const equal = makeQualifyingFarBundle({ headHeight: 456258 });
    expect(() => checkPayment(equal.dir, equal.channel, "2.975")).toThrow(
      /different finalized head at or above the payment height/,
    );

    const other = "0x" + "f".repeat(64);
    expect(compareFinalizedHeight(lower.heightHash, 456258, other, { number: `0x${(456257).toString(16)}` })).toBe(false);
    expect(compareFinalizedHeight(lower.heightHash, 456258, other, { number: `0x${(456258).toString(16)}` })).toBe(false);
    expect(
      compareFinalizedHeight(lower.heightHash, 456258, other, {
        number: `0x${(456259).toString(16)}`,
        parentHash: "0x" + "e".repeat(64),
      }),
    ).toBeNull();
  });

  it("wrong height hash or parent-height hash at payment height in anchor run still refuses without new sentence", () => {
    const wrongHash = "0x" + "aa".repeat(32);
    const bad = makeQualifyingFarBundle({ heightHashOverride: wrongHash });
    expect(() => checkPayment(bad.dir, bad.channel, "2.975")).toThrow(
      /different finalized head at or above the payment height/,
    );

    // Parent height hash at payment height parameter position cannot satisfy checkPayment
    const parentAsHeight = makeQualifyingFarBundle({ heightHashOverride: "0x" + "bb".repeat(32) });
    expect(() => checkPayment(parentAsHeight.dir, parentAsHeight.channel, "2.975")).toThrow(
      /different finalized head at or above the payment height/,
    );

    // Check also that adding an extra chain_getBlockHash([height - 1]) does not satisfy equality when [height] disagrees
    const dir = copyFixture("payment-456258-with-channel");
    const parts = readAnchorParts(dir, 456258);
    writeSealedRun(
      dir,
      "anchor-456258",
      [
        { method: "chain_getBlockHash", params: [0], why: "Read genesis." },
        { method: "chain_getFinalizedHead", params: [], why: "Read finalized head." },
        { method: "chain_getBlockHash", params: [456258], why: "Read payment height hash." },
        { method: "chain_getBlockHash", params: [456257], why: "Read parent height hash." },
        { method: "chain_getHeader", params: [parts.head], why: "Read finalized head header." },
      ],
      [parts.genesis, parts.head, wrongHash, parts.heightHash, { number: "0x8a8ef", parentHash: "0x" + "33".repeat(32) }],
    );
    expect(() => checkPayment(dir, CH456258, "2.975")).toThrow(
      /different finalized head at or above the payment height/,
    );
  });

  it("record-payment records anchor once with no retry loop, records head header in head-header stage, and handles a moving finalized head", async () => {
    const world = loadWorldForRecorder("payment-456258-with-channel", 456258, {
      number: "0x8a8ef",
      parentHash: "0x" + "44".repeat(32),
    });
    const out = join(makeTempDir("obs-fin-rec-"), "out");
    let finHeadCalls = 0;
    const head1 = world.head;
    const head2 = "0x" + "55".repeat(32);
    const rec = makeRecorderTransport(world.answers, (method) => {
      if (method === "chain_getFinalizedHead") {
        finHeadCalls += 1;
        // Even if a live chain would advance head on any second call, anchor is recorded once and never retried.
        return { result: finHeadCalls === 1 ? head1 : head2 };
      }
      return undefined;
    });
    const res = await runRecordPayment(rec.factory, {
      height: 456258,
      out,
      channel: CH456258,
      rpc: TESTNET_RPC_URL,
      sourceSha: null,
      clock: CLOCK,
    });
    expect(res.code, res.reason).toBe(EXIT.ok);
    expect(finHeadCalls).toBe(1);
    expect(res.summary?.runs).toEqual(["anchor", "head-header", "block", "parent-metadata", "channel"]);

    const anchorListText = readFileSync(join(out, "lists/anchor.json"), "utf8");
    expect(anchorListText).not.toMatch(/0x[0-9a-fA-F]{64}/);
    const anchorFiles = Object.fromEntries(
      ["SHA256SUMS", "run.json", "tape.jsonl"].map((f) => [f, readFileSync(join(out, "runs/anchor", f), "utf8")]),
    );
    const judgedAnchor = readAnsweredRecording(anchorFiles, anchorListText, `rpc ${TESTNET_RPC_URL}`, "anchor");
    expect(judgedAnchor.usable).toBe(true);
    if (judgedAnchor.usable) {
      expect(judgedAnchor.calls.some((c) => c.method === "chain_getHeader")).toBe(false);
    }

    const headHeaderListText = readFileSync(join(out, "lists/head-header.json"), "utf8");
    const headHeaderFiles = Object.fromEntries(
      ["SHA256SUMS", "run.json", "tape.jsonl"].map((f) => [f, readFileSync(join(out, "runs/head-header", f), "utf8")]),
    );
    const judgedHeadHeader = readAnsweredRecording(
      headHeaderFiles,
      headHeaderListText,
      `rpc ${TESTNET_RPC_URL}`,
      "head-header",
    );
    expect(judgedHeadHeader.usable).toBe(true);
    if (judgedHeadHeader.usable) {
      expect(judgedHeadHeader.calls).toHaveLength(1);
      expect(judgedHeadHeader.calls[0]).toMatchObject({
        attemptName: "head-header",
        method: "chain_getHeader",
        params: [head1],
      });
    }

    const checked = checkPayment(out, CH456258, "2.975");
    expect(checked.reportedFinalizedHead).toBe(head1);
    expect(checked.atOrUnderFinalizedHead).toBeNull();
    expect(checked.ancestryDetail).toContain(NEW_CLAIM);
    expect(checked.ancestryDetail).toContain("head reported by anchor run anchor");
    expect(checked.ancestryDetail).toContain("header read by hash in later run head-header");
    expect(renderPayment(checked)).toContain(NEW_CLAIM);

    // Deleting the head-header stage leaves UNKNOWN + missing recorded ancestry
    const noHeader = makeQualifyingFarBundle({ omitHeader: true });
    const noHeaderRes = checkPayment(noHeader.dir, noHeader.channel, "2.975");
    expect(noHeaderRes.atOrUnderFinalizedHead).toBeNull();
    expect(noHeaderRes.ancestryDetail).toBeNull();
    expect(renderPayment(noHeaderRes)).toContain("Ancestry to reported finalized head UNKNOWN (missing recorded ancestry)");
    expect(renderPayment(noHeaderRes)).not.toContain(NEW_CLAIM);

    // Non-object or null head header in head-header stage refuses and cleans output folder
    const badHeadWorld = loadWorldForRecorder("payment-456258-with-channel", 456258, null);
    const outBad = join(makeTempDir("obs-fin-nullhh-"), "out");
    const recBad = makeRecorderTransport(badHeadWorld.answers);
    const badRes = await runRecordPayment(recBad.factory, {
      height: 456258,
      out: outBad,
      channel: CH456258,
      rpc: TESTNET_RPC_URL,
      sourceSha: null,
      clock: CLOCK,
    });
    expect(badRes.code).toBe(EXIT.crashed);
    expect(badRes.reason).toContain("head-header stage did not return a valid finalized head header");
    expect(readdirSync(outBad)).toEqual([]);

    // Invalid header number in head-header stage refuses and cleans output folder
    const badNumWorld = loadWorldForRecorder("payment-456258-with-channel", 456258, {
      number: "not-hex",
      parentHash: "0x" + "44".repeat(32),
    });
    const outBadNum = join(makeTempDir("obs-fin-badnum-"), "out");
    const badNumRes = await runRecordPayment(makeRecorderTransport(badNumWorld.answers).factory, {
      height: 456258,
      out: outBadNum,
      channel: CH456258,
      rpc: TESTNET_RPC_URL,
      sourceSha: null,
      clock: CLOCK,
    });
    expect(badNumRes.code).toBe(EXIT.crashed);
    expect(badNumRes.reason).toContain("head-header stage did not return a valid finalized head header");
    expect(readdirSync(outBadNum)).toEqual([]);

    // Non-hash chain_getFinalizedHead refuses before requesting chain_getHeader and cleans output folder
    const outBadHead = join(makeTempDir("obs-fin-badhead-"), "out");
    const recBadHead = makeRecorderTransport(world.answers, (method) =>
      method === "chain_getFinalizedHead" ? { result: "not-a-hash" } : undefined,
    );
    const badHeadRes = await runRecordPayment(recBadHead.factory, {
      height: 456258,
      out: outBadHead,
      channel: CH456258,
      rpc: TESTNET_RPC_URL,
      sourceSha: null,
      clock: CLOCK,
    });
    expect(badHeadRes.code).toBe(EXIT.crashed);
    expect(badHeadRes.reason).toContain("valid genesis, block, parent, and finalized head hashes");
    expect(recBadHead.asked.some((c) => c.method === "chain_getHeader")).toBe(false);
    expect(readdirSync(outBadHead)).toEqual([]);
  });

  it("qualifying bundle carries endpoint words, run names, and consensus words in both text and JSON", () => {
    const { dir, channel } = makeQualifyingFarBundle();
    const res = checkPayment(dir, channel, "2.975");
    const text = renderPayment(res);
    const json = JSON.stringify(res);
    expect(res.ancestryDetail).toContain(`rpc ${TESTNET_RPC_URL}`);
    expect(res.ancestryDetail).toContain("consensus finality was not checked");
    expect(res.evidence).toContain("Consensus finality was not checked.");
    expect(json).toContain(`rpc ${TESTNET_RPC_URL}`);
    expect(json).toContain("consensus finality was not checked");
    expect(text).toContain(`rpc ${TESTNET_RPC_URL}`);
    expect(text).toContain("consensus finality was not checked");
    expect(text).toContain("Consensus finality was not checked.");

    const plain = checkPayment(join(FIXTURES_DIR, "payment-456258-with-channel"), CH456258, "2.975");
    expect(renderPayment(plain)).toContain("Consensus finality was not checked.");
    expect(JSON.stringify(plain)).not.toContain(NEW_CLAIM);
  });

  it("UNKNOWN ancestry never becomes 0 in JSON or text", () => {
    const s = sample();
    const sRes = checkPayment(s, CH396572, "2.975");
    expect(sRes.atOrUnderFinalizedHead).toBeNull();
    expect(renderPayment(sRes)).not.toContain("Ancestry to reported finalized head 0");

    const nh = sample("null-header");
    const nhRes = checkPayment(nh, CH396572, "2.975");
    expect(nhRes.atOrUnderFinalizedHead).toBeNull();
    expect(renderPayment(nhRes)).toContain("chain_getHeader returned null");
    expect(renderPayment(nhRes)).not.toContain("Ancestry to reported finalized head 0");

    const { dir, channel } = makeQualifyingFarBundle();
    const farRes = checkPayment(dir, channel, "2.975");
    expect(farRes.atOrUnderFinalizedHead).toBeNull();
    expect(renderPayment(farRes)).not.toContain("Ancestry to reported finalized head 0");
    expect(renderPayment(farRes)).toContain("Ancestry to reported finalized head UNKNOWN");
  });

  it("UNKNOWN ancestry never becomes yes or true for a far head, while direct child stays true", () => {
    const child = sample("child");
    const childRes = checkPayment(child, CH396572, "2.975");
    expect(childRes.atOrUnderFinalizedHead).toBe(true);
    expect(renderPayment(childRes)).toContain("direct parent");
    expect(renderPayment(childRes)).not.toContain(NEW_CLAIM);

    const { dir, channel } = makeQualifyingFarBundle();
    const farRes = checkPayment(dir, channel, "2.975");
    expect(farRes.atOrUnderFinalizedHead).toBeNull();
    expect(farRes.ancestryDetail).toContain(NEW_CLAIM);
    expect(renderPayment(farRes)).toContain(NEW_CLAIM);
  });

  it("old bundles and existing sample variants print identically to before with no new sentence", () => {
    for (const [fixture, channel, amt] of [
      ["payment-318078", "0xf7baf1ba6dbcedc32cf3a67e370c2260d295bc2a59539487811065c52f638179", "0.085"],
      ["payment-396572-with-channel", CH396572, "2.975"],
      ["payment-456258-with-channel", CH456258, "2.975"],
      ["payment-461430-with-channel", CH461430, "2.975"],
    ] as const) {
      const res = checkPayment(join(FIXTURES_DIR, fixture), channel, amt);
      const text = renderPayment(res);
      expect(JSON.stringify(res)).not.toContain(NEW_CLAIM);
      expect(text).not.toContain(NEW_CLAIM);
    }

    const sBase = checkPayment(sample(), CH396572, "2.975");
    expect(sBase.atOrUnderFinalizedHead).toBeNull();
    expect(sBase.ancestryDetail).toBeNull();
    expect(renderPayment(sBase)).toContain("Ancestry to reported finalized head UNKNOWN (missing recorded ancestry)");

    const sChild = checkPayment(sample("child"), CH396572, "2.975");
    expect(sChild.atOrUnderFinalizedHead).toBe(true);
    expect(sChild.ancestryDetail).toBe("recorded head names the payment block as its direct parent");

    const sNull = checkPayment(sample("null-header"), CH396572, "2.975");
    expect(sNull.atOrUnderFinalizedHead).toBeNull();
    expect(sNull.ancestryDetail).toBe("chain_getHeader returned null for the reported head");
  });

  it("two anchor runs with two answers for the same call refuse as ambiguous instead of choosing one", () => {
    const { dir, channel, genesis, head, heightHash } = makeQualifyingFarBundle();
    const otherHead = "0x" + "99".repeat(32);
    writeSealedRun(
      dir,
      "anchor-extra",
      [
        { method: "chain_getBlockHash", params: [0], why: "Second genesis." },
        { method: "chain_getFinalizedHead", params: [], why: "Second head." },
        { method: "chain_getBlockHash", params: [456258], why: "Second height hash." },
        { method: "chain_getHeader", params: [otherHead], why: "Second head header." },
      ],
      [genesis, otherHead, heightHash, { number: "0x8a8f5", parentHash: head }],
    );
    expect(() => checkPayment(dir, channel, "2.975")).toThrow(/ambiguous recorded answer for/);
  });
});
