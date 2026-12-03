import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { SYSTEM_EVENTS_KEY } from "../src/channel-cost/recordings.js";
import { feedText } from "../src/feed.js";
import { attemptLog, resetAttempts } from "../src/guard.js";
import { checkPayment, renderPayment } from "../src/payment-check.js";
import * as block from "../src/scale/block.js";
import type { BlockEvent } from "../src/scale/events.js";

const OBS_ROOT = new URL("../", import.meta.url).pathname;
const FIXTURES_DIR = join(OBS_ROOT, "fixtures");
const SRC_CHECK_PATH = join(OBS_ROOT, "src", "payment-check.ts");
const SRC_RECEIPT_PATH = join(OBS_ROOT, "src", "payment-receipt.ts");
const README_PATH = join(OBS_ROOT, "README.md");
const PAYMENT_JSON_PATH = join(OBS_ROOT, "PAYMENT-JSON.md");
const PAYMENT_REFUSALS_PATH = join(OBS_ROOT, "PAYMENT-REFUSALS.md");

const CH396572 = "0x8ac17ccf172a18e70cf47e93b5885acfb48f21233b9fbbcef8f39b623ea414d9";
const CH456258 = "0xb9cf90c5cbe33c93aa50e8d97bb270efb78a38e130cfa8ff4095f572aea7f6ba";
const CH461430 = "0x39a494d0f666f033ab8f2a067b9e9791f930406d6db4d37e053a341c23416456";
const CH318078 = "0xf7baf1ba6dbcedc32cf3a67e370c2260d295bc2a59539487811065c52f638179";

const REAL_JOBS = [
  { fixture: "payment-396572-with-channel", suffix: "396572", channel: CH396572, eventIndex: 11 },
  { fixture: "payment-456258-with-channel", suffix: "456258", channel: CH456258, eventIndex: 95 },
  { fixture: "payment-461430-with-channel", suffix: "461430", channel: CH461430, eventIndex: 19 },
] as const;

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
  const dir = makeTempDir("obs-delivery-");
  cpSync(join(FIXTURES_DIR, name), dir, { recursive: true });
  return dir;
}

function readGenesis(bundleDir: string): string {
  const ancName = readdirSync(join(bundleDir, "runs")).find((n) => n.startsWith("anchor"))!;
  const line = readFileSync(join(bundleDir, "runs", ancName, "tape.jsonl"), "utf8").split("\n")[1]!;
  return (JSON.parse(line) as { answer: { result: string } }).answer.result;
}

function rewriteRun(bundleDir: string, runName: string, transform: (rows: Record<string, unknown>[]) => void): void {
  const runDir = join(bundleDir, "runs", runName);
  const listPath = join(bundleDir, "lists", `${runName}.json`);
  const list = JSON.parse(readFileSync(listPath, "utf8")) as {
    schema: string;
    calls: { method: string; params: unknown[]; why: string }[];
  };
  const rows = readFileSync(join(runDir, "tape.jsonl"), "utf8")
    .trimEnd()
    .split("\n")
    .map((l) => JSON.parse(l) as Record<string, unknown>);
  const run = JSON.parse(readFileSync(join(runDir, "run.json"), "utf8")) as Record<string, unknown>;
  transform(rows);
  list.calls = rows.slice(1).map((r, i) => {
    const req = r.request as { method: string; params: unknown[] };
    return { method: req.method, params: req.params, why: list.calls[i]?.why ?? "mutated call" };
  });
  const listText = feedText(list);
  const tapeText = rows.map((r) => JSON.stringify(r)).join("\n") + "\n";
  run.calls = { asked: list.calls.length, answered: list.calls.length, failed: 0 };
  run.request_list_sha256 = sha256(listText);
  run.exit_reason = `every call was made and recorded: ${list.calls.length} answered, 0 failed on the way`;
  const runText = feedText(run);
  writeFileSync(listPath, listText);
  writeFileSync(join(runDir, "run.json"), runText);
  writeFileSync(join(runDir, "tape.jsonl"), tapeText);
  writeFileSync(join(runDir, "SHA256SUMS"), `${sha256(runText)}  run.json\n${sha256(tapeText)}  tape.jsonl\n`);
}

function readChannelPair(bundleDir: string, suffix: string): { parentHex: string; afterHex: string; parentHash: string; blockHash: string } {
  const rows = readFileSync(join(bundleDir, `runs/channel-${suffix}/tape.jsonl`), "utf8")
    .trimEnd()
    .split("\n")
    .slice(1)
    .map((l) => JSON.parse(l) as { request: { params: [string, string] }; answer: { result: string } });
  return {
    parentHash: rows[0]!.request.params[1],
    parentHex: rows[0]!.answer.result,
    blockHash: rows[1]!.request.params[1],
    afterHex: rows[1]!.answer.result,
  };
}

function writeTestReceipt(
  bundleDir: string,
  channel: string,
  base: Record<string, unknown>,
  settlementOverrides: Record<string, unknown>,
): string {
  const dir = makeTempDir("obs-dl-rcpt-");
  const file = join(dir, "receipt.json");
  writeFileSync(
    file,
    JSON.stringify({
      v: "justweight-receipt/1",
      id: "delivery-link-test",
      ts: "2026-12-02T20:00:00Z",
      mode: "live",
      status: "completed",
      flopSettlement: {
        genesis: readGenesis(bundleDir),
        channelId: channel,
        settledBlock: base.height,
        settledBlockHash: base.hash,
        eventIndex: null,
        agent: base.buyer,
        miner: base.miner,
        modelHash: null,
        aggregateGn: base.measuredCompute,
        minerPaid: base.reportedMinerRaw,
        burned: "0",
        escrow: base.escrowRaw,
        settleTx: null,
        cooperative: true,
        complete: false,
        completeWith: "check-step",
        ...settlementOverrides,
      },
      prev: null,
      hash: null,
    }),
  );
  return file;
}

function collectAllKeysAndStrings(value: unknown, keys: string[], strings: string[]): void {
  if (typeof value === "string") {
    strings.push(value);
    return;
  }
  if (Array.isArray(value)) {
    for (const el of value) collectAllKeysAndStrings(el, keys, strings);
    return;
  }
  if (value !== null && typeof value === "object") {
    for (const [k, v] of Object.entries(value)) {
      keys.push(k);
      collectAllKeysAndStrings(v, keys, strings);
    }
  }
}

describe("cooperative settlement, transcript commitment, unlinked delivery, and receipt linkage", () => {
  it("cooperative flag and transcript commitment cite their exact recording seq and index", () => {
    for (const job of REAL_JOBS) {
      const dir = join(FIXTURES_DIR, job.fixture);
      const { blockHash, parentHash } = readChannelPair(dir, job.suffix);
      const res = checkPayment(dir, job.channel, "2.975") as Record<string, unknown>;
      const text = renderPayment(res as never);
      const fieldEv = res.fieldEvidence as Record<string, string>;
      const transcript = res.transcriptCommitment as {
        present: boolean | null;
        commitment: string | null;
        retention: string | null;
        evidence: string;
      };

      expect(res.cooperative).toBe(true);
      expect(fieldEv.cooperative).toContain("System.Events seq 2");
      expect(fieldEv.cooperative).toContain(`event ${job.eventIndex}`);
      const coopLine = text.split("\n").find((l) => l.startsWith("Cooperative settlement "));
      expect(coopLine).toBeDefined();
      expect(coopLine).toContain("Cooperative settlement true");
      expect(coopLine).toContain("System.Events seq 2");
      expect(coopLine).toContain(`event ${job.eventIndex}`);

      expect(transcript).toBeDefined();
      expect(transcript.present).toBe(true);
      expect(transcript.commitment).toMatch(/^0x[0-9a-f]{64}$/);
      expect(transcript.retention).toBe("Ephemeral");
      expect(transcript.evidence).toContain(`ComputeChannel.Channels seq 1 at ${blockHash}`);
      expect(transcript.evidence).not.toContain("seq 0");
      expect(transcript.evidence).not.toContain(parentHash);
      expect(fieldEv.transcriptCommitment).toBe(transcript.evidence);

      const trLine = text.split("\n").find((l) => l.startsWith("Transcript commitment "));
      expect(trLine).toBeDefined();
      expect(trLine).toContain(`Transcript commitment present ${transcript.commitment} retention Ephemeral`);
      expect(trLine).toContain(`ComputeChannel.Channels seq 1 at ${blockHash}`);
      expect(trLine).not.toContain("seq 0");
      expect(trLine).not.toContain(parentHash);
    }
  });

  it("transcript commitment uses only the after-block read and receipt modelHash compares only the parent read", () => {
    // 1. Put transcript_ref on parent (seq 0) and None on after-block (seq 1): must report absent, never present.
    const swappedDir = copyFixture("payment-396572-with-channel");
    const pair = readChannelPair(swappedDir, "396572");
    const baseSwapped = checkPayment(swappedDir, CH396572, "2.975");
    const at = pair.afterHex.indexOf(baseSwapped.transcriptCommitment!.commitment!.slice(2));
    expect(pair.afterHex.slice(at - 2, at)).toBe("01");
    expect(pair.parentHex.slice(478, 480)).toBe("00");
    const parentWithRef = pair.parentHex.slice(0, 478) + pair.afterHex.slice(at - 2, at + 68) + pair.parentHex.slice(480);
    const afterWithNone = pair.afterHex.slice(0, at - 2) + "00" + pair.afterHex.slice(at + 68);
    rewriteRun(swappedDir, "channel-396572", (rows) => {
      (rows[1] as { answer: { result: unknown } }).answer.result = parentWithRef;
      (rows[2] as { answer: { result: unknown } }).answer.result = afterWithNone;
    });
    const swappedRes = checkPayment(swappedDir, CH396572, "2.975");
    expect(swappedRes.channelAfter!.state).toBe("Closed");
    const swappedTr = swappedRes.transcriptCommitment!;
    expect(swappedTr.present).toBe(false);
    expect(swappedTr.commitment).toBeNull();
    expect(swappedTr.retention).toBeNull();
    const swappedLine = renderPayment(swappedRes).split("\n").find((l) => l.startsWith("Transcript commitment "))!;
    expect(swappedLine).toMatch(/^Transcript commitment absent \(/);
    expect(swappedLine).not.toContain("present");

    // 2. Diverge model_hash between parent (seq 0) and after-block (seq 1): receipt compares only parent seq 0.
    const modelParent = "0x" + "aa".repeat(32);
    const modelAfter = "0x" + "bb".repeat(32);
    const modelDir = copyFixture("payment-456258-with-channel");
    const mPair = readChannelPair(modelDir, "456258");
    const mParentHex = "0x" + mPair.parentHex.slice(2, 130) + modelParent.slice(2) + mPair.parentHex.slice(194);
    const mAfterHex = "0x" + mPair.afterHex.slice(2, 130) + modelAfter.slice(2) + mPair.afterHex.slice(194);
    rewriteRun(modelDir, "channel-456258", (rows) => {
      (rows[1] as { answer: { result: unknown } }).answer.result = mParentHex;
      (rows[2] as { answer: { result: unknown } }).answer.result = mAfterHex;
    });
    const modelBase = checkPayment(modelDir, CH456258, "2.975") as Record<string, unknown>;
    const rcptParent = writeTestReceipt(modelDir, CH456258, modelBase, { modelHash: modelParent });
    const rcptAfter = writeTestReceipt(modelDir, CH456258, modelBase, { modelHash: modelAfter });

    const matched = checkPayment(modelDir, CH456258, "2.975", rcptParent);
    const matchedClaim = matched.receipt!.claims.find((c) => c.field === "flopSettlement.modelHash")!;
    expect(matchedClaim.status).toBe("match");
    expect(matchedClaim.evidence).toContain(`seq 0 at ${mPair.parentHash}`);

    const mismatched = checkPayment(modelDir, CH456258, "2.975", rcptAfter);
    const mismatchedClaim = mismatched.receipt!.claims.find((c) => c.field === "flopSettlement.modelHash")!;
    expect(mismatchedClaim.status).toBe("mismatch");
    expect(mismatchedClaim.evidence).toContain(`seq 0 at ${mPair.parentHash}`);

    // 3. After-block read moved to a different hash: transcript commitment must stay UNKNOWN, not parent value.
    const wrongHashDir = copyFixture("payment-396572-with-channel");
    rewriteRun(wrongHashDir, "channel-396572", (rows) => {
      (rows[2] as { request: { params: [string, string] } }).request.params[1] = "0x" + "55".repeat(32);
    });
    const wrongRes = checkPayment(wrongHashDir, CH396572, "2.975") as Record<string, unknown>;
    const wrongTr = wrongRes.transcriptCommitment as { present: boolean | null; commitment: string | null; retention: string | null };
    expect(wrongTr.present).toBeNull();
    expect(wrongTr.commitment).toBeNull();
    expect(wrongTr.retention).toBeNull();
    const wrongLine = renderPayment(wrongRes as never).split("\n").find((l) => l.startsWith("Transcript commitment "))!;
    expect(wrongLine).toMatch(/^Transcript commitment UNKNOWN \(/);
  });

  it("delivery answer stays unlinked across present, absent, and unrecorded transcript commitments", () => {
    for (const job of REAL_JOBS) {
      const res = checkPayment(join(FIXTURES_DIR, job.fixture), job.channel, "2.975") as {
        delivery: { status: string; reason: string; leastEvidence: string };
      };
      expect(res.delivery.status).toBe("unlinked");
      expect(res.delivery.reason).toContain("wrote a transcript commitment");
      expect(res.delivery.reason).toContain("still not delivery");
      expect(res.delivery.leastEvidence).toContain("transcript_ref.commitment");
    }

    const absentDir = copyFixture("payment-461430-with-channel");
    const pair = readChannelPair(absentDir, "461430");
    const baseAbsent = checkPayment(absentDir, CH461430, "2.975");
    const at = pair.afterHex.indexOf(baseAbsent.transcriptCommitment!.commitment!.slice(2));
    expect(pair.afterHex.slice(at - 2, at)).toBe("01");
    const afterNone = pair.afterHex.slice(0, at - 2) + "00" + pair.afterHex.slice(at + 68);
    rewriteRun(absentDir, "channel-461430", (rows) => {
      (rows[2] as { answer: { result: unknown } }).answer.result = afterNone;
    });
    const absentRes = checkPayment(absentDir, CH461430, "2.975");
    expect(absentRes.channelAfter!.state).toBe("Closed");
    expect(absentRes.delivery.status).toBe("unlinked");
    expect(absentRes.delivery.reason).not.toContain("wrote a transcript commitment");
    expect(absentRes.delivery.reason).toContain("transcript_ref is None");

    const noChRes = checkPayment(join(FIXTURES_DIR, "payment-318078"), CH318078, "0.085") as {
      delivery: { status: string; reason: string; leastEvidence: string };
    };
    expect(noChRes.delivery.status).toBe("unlinked");
    expect(noChRes.delivery.reason).not.toContain("wrote a transcript commitment");
  });

  it("checker output, JSON keys, and added guide sentences never say delivered or safe", () => {
    const forbidden = /\b(?:delivered|safe)\b/i;
    for (const job of REAL_JOBS) {
      const dir = join(FIXTURES_DIR, job.fixture);
      const base = checkPayment(dir, job.channel, "2.975") as Record<string, unknown>;
      const rcptPath = writeTestReceipt(dir, job.channel, base, { modelHash: "0x" + "12".repeat(32) });
      const withRcpt = checkPayment(dir, job.channel, "2.975", rcptPath) as Record<string, unknown>;

      for (const res of [base, withRcpt]) {
        const text = renderPayment(res as never);
        expect(text).not.toMatch(forbidden);
        expect(Object.hasOwn(res, "delivered")).toBe(false);
        expect(Object.hasOwn(res, "delivery")).toBe(true);
        const keys: string[] = [];
        const strings: string[] = [];
        collectAllKeysAndStrings(res, keys, strings);
        expect(keys.filter((k) => forbidden.test(k))).toEqual([]);
        expect(strings.filter((s) => forbidden.test(s))).toEqual([]);
        const fieldEv = res.fieldEvidence as Record<string, string>;
        expect(fieldEv.cooperative).toContain("not a delivery judgment");
        expect(text.split("\n").find((l) => l.startsWith("Cooperative settlement "))).toContain("not a delivery judgment");
      }
    }

    const readme = readFileSync(README_PATH, "utf8");
    const deliveredSec = readme.split("\n### What was delivered as far as the chain says\n")[1]!.split("\n### ")[0]!;
    const unknownSec = readme.split("\n### What stays UNKNOWN and why\n")[1]!.split("\n## ")[0]!;
    const coopBullet = deliveredSec.split("\n").find((l) => l.includes("`Cooperative settlement`"));
    const transcriptBullet = deliveredSec.split("\n").find((l) => l.includes("`Transcript commitment`"));
    const deliveryBullet = deliveredSec.split("\n").find((l) => l.includes("`Output delivery`"));
    const spendBullet = unknownSec.split("\n").find((l) => l.includes("`channelAfter.state`") && l.includes("`grossSettlementRaw`"));
    for (const line of [coopBullet, transcriptBullet, deliveryBullet, spendBullet]) {
      expect(line).toBeDefined();
      expect(line!).not.toMatch(forbidden);
    }
  });

  it("text renderer, JSON output, and PAYMENT-JSON.md agree on cooperative, transcript commitment, and delivery", () => {
    const pageText = readFileSync(PAYMENT_JSON_PATH, "utf8");
    for (const expectedKey of [
      "cooperative",
      "fieldEvidence.cooperative",
      "transcriptCommitment",
      "transcriptCommitment.present",
      "transcriptCommitment.commitment",
      "transcriptCommitment.retention",
      "transcriptCommitment.evidence",
      "fieldEvidence.transcriptCommitment",
      "delivery",
      "delivery.status",
      "delivery.reason",
      "delivery.leastEvidence",
    ]) {
      expect(pageText).toContain(`| \`${expectedKey}\` |`);
    }

    for (const job of REAL_JOBS) {
      const res = checkPayment(join(FIXTURES_DIR, job.fixture), job.channel, "2.975") as Record<string, unknown>;
      const text = renderPayment(res as never);
      const transcript = res.transcriptCommitment as {
        present: boolean | null;
        commitment: string | null;
        retention: string | null;
        evidence: string;
      };
      const delivery = res.delivery as { status: string; reason: string; leastEvidence: string };
      expect(text).toContain(`Cooperative settlement ${String(res.cooperative)}`);
      expect(text).toContain(`Transcript commitment present ${transcript.commitment} retention ${transcript.retention}`);
      expect(text).toContain(`Output delivery ${delivery.status} (${delivery.reason} Least evidence: ${delivery.leastEvidence})`);

      const flippedCoop = renderPayment({ ...res, cooperative: false } as never);
      expect(flippedCoop).not.toBe(text);
      expect(flippedCoop).toContain("Cooperative settlement false");

      const leasedText = renderPayment({
        ...res,
        transcriptCommitment: { ...transcript, retention: "Leased" },
      } as never);
      expect(leasedText).not.toBe(text);
      expect(leasedText).toContain("retention Leased");
    }
  });

  it("receipt mismatches on cooperative or modelHash report mismatch and wrong-length modelHash never matches", () => {
    const dir = join(FIXTURES_DIR, "payment-396572-with-channel");
    const pair = readChannelPair(dir, "396572");
    const actualModelHash = "0x" + pair.parentHex.slice(130, 194);
    const otherModelHash = "0x" + "dd".repeat(32);
    const base = checkPayment(dir, CH396572, "2.975") as Record<string, unknown>;

    const coopMismatchPath = writeTestReceipt(dir, CH396572, base, { cooperative: false, modelHash: actualModelHash });
    const coopMismatch = checkPayment(dir, CH396572, "2.975", coopMismatchPath);
    const coopClaim = coopMismatch.receipt!.claims.find((c) => c.field === "flopSettlement.cooperative")!;
    expect(coopClaim.status).toBe("mismatch");
    expect(coopClaim.evidence).toContain("disagrees");
    expect(renderPayment(coopMismatch)).toContain("Receipt claim flopSettlement.cooperative false [mismatch]");
    const modelMatchClaim = coopMismatch.receipt!.claims.find((c) => c.field === "flopSettlement.modelHash")!;
    expect(modelMatchClaim.status).toBe("match");

    const diffHashPath = writeTestReceipt(dir, CH396572, base, { cooperative: true, modelHash: otherModelHash });
    const diffHash = checkPayment(dir, CH396572, "2.975", diffHashPath);
    const diffClaim = diffHash.receipt!.claims.find((c) => c.field === "flopSettlement.modelHash")!;
    expect(diffClaim.status).toBe("mismatch");
    expect(diffClaim.evidence).toContain("disagrees");
    expect(renderPayment(diffHash)).toContain(`Receipt claim flopSettlement.modelHash ${otherModelHash} [mismatch]`);

    for (const badModelHash of ["0x" + "aa".repeat(16), "0x" + "aa".repeat(33), "not-hex"]) {
      const badPath = writeTestReceipt(dir, CH396572, base, { modelHash: badModelHash });
      const badRes = checkPayment(dir, CH396572, "2.975", badPath);
      const claim = badRes.receipt!.claims.find((c) => c.field === "flopSettlement.modelHash")!;
      expect(claim.status).toBe("not_checked");
      expect(claim.status).not.toBe("match");
    }
  });

  it("missing or malformed cooperative or transcript_ref stays UNKNOWN with a reason and never throws or prints zero or false", () => {
    const dir = join(FIXTURES_DIR, "payment-396572-with-channel");
    const origDecodeEvents = block.decodeBlockEvents;
    const origDecodeStorage = block.decodeStorageValue;

    vi.spyOn(block, "decodeBlockEvents").mockImplementation((input) => {
      const decoded = origDecodeEvents(input);
      if (!decoded.decoded) return decoded;
      const events: BlockEvent[] = decoded.events.map((e) => {
        if (e.pallet === "ComputeChannel" && e.event === "Settled") {
          const f = { ...(e.fields as Record<string, BlockEvent["fields"]>) };
          delete f.cooperative;
          return { ...e, fields: f };
        }
        return e;
      });
      return { ...decoded, events };
    });

    let callNum = 0;
    vi.spyOn(block, "decodeStorageValue").mockImplementation((input) => {
      const decoded = origDecodeStorage(input);
      callNum++;
      if (!decoded.decoded || !decoded.stored || callNum !== 2) return decoded;
      const val = { ...(decoded.value as Record<string, BlockEvent["fields"]>) };
      delete val.transcript_ref;
      return { ...decoded, value: val };
    });

    const missingRes = checkPayment(dir, CH396572, "2.975") as Record<string, unknown>;
    const missingText = renderPayment(missingRes as never);
    expect(missingRes.cooperative).toBeNull();
    const tr = missingRes.transcriptCommitment as { present: boolean | null };
    expect(tr.present).toBeNull();
    expect(missingText).toMatch(/^Cooperative settlement UNKNOWN \(/m);
    expect(missingText).toMatch(/^Transcript commitment UNKNOWN \(/m);
    expect(missingText).not.toContain("Cooperative settlement false");
    expect(missingText).not.toContain("Cooperative settlement 0");

    vi.restoreAllMocks();
    const origDecodeEvents2 = block.decodeBlockEvents;
    const origDecodeStorage2 = block.decodeStorageValue;
    vi.spyOn(block, "decodeBlockEvents").mockImplementation((input) => {
      const decoded = origDecodeEvents2(input);
      if (!decoded.decoded) return decoded;
      return {
        ...decoded,
        events: decoded.events.map((e) =>
          e.pallet === "ComputeChannel" && e.event === "Settled"
            ? { ...e, fields: { ...(e.fields as Record<string, BlockEvent["fields"]>), cooperative: "yes" } }
            : e,
        ),
      };
    });
    let callNum2 = 0;
    vi.spyOn(block, "decodeStorageValue").mockImplementation((input) => {
      const decoded = origDecodeStorage2(input);
      callNum2++;
      if (!decoded.decoded || !decoded.stored || callNum2 !== 2) return decoded;
      return {
        ...decoded,
        value: {
          ...(decoded.value as Record<string, BlockEvent["fields"]>),
          transcript_ref: {
            variant: "Some",
            fields: { commitment: "bad", retention: { variant: "Unknown", fields: null } },
          },
        },
      };
    });

    const badRes = checkPayment(dir, CH396572, "2.975") as Record<string, unknown>;
    const badText = renderPayment(badRes as never);
    expect(badRes.cooperative).toBeNull();
    expect((badRes.transcriptCommitment as { present: boolean | null }).present).toBeNull();
    expect(badText).toMatch(/^Cooperative settlement UNKNOWN \(/m);
    expect(badText).toMatch(/^Transcript commitment UNKNOWN \(/m);

    vi.restoreAllMocks();
    const unseen = checkPayment(dir, "0x" + "0".repeat(64)) as Record<string, unknown>;
    expect(unseen.cooperative).toBeNull();
    expect(renderPayment(unseen as never)).toMatch(/^Cooperative settlement UNKNOWN \(/m);

    const base = checkPayment(dir, CH396572, "2.975") as Record<string, unknown>;
    const rcptNullPath = writeTestReceipt(dir, CH396572, base, { cooperative: null, modelHash: null });
    const rcptNull = checkPayment(dir, CH396572, "2.975", rcptNullPath);
    expect(rcptNull.receipt!.claims.find((c) => c.field === "flopSettlement.cooperative")!.status).toBe("unknown");
    expect(rcptNull.receipt!.claims.find((c) => c.field === "flopSettlement.modelHash")!.status).toBe("unknown");
  });

  it("tests read the three real fixture recordings from disk and notice a flipped cooperative byte or missing path", () => {
    for (const job of REAL_JOBS) {
      const dir = join(FIXTURES_DIR, job.fixture);
      expect(existsSync(join(dir, "runs", `block-${job.suffix}`, "tape.jsonl"))).toBe(true);
      const res = checkPayment(dir, job.channel, "2.975") as Record<string, unknown>;
      expect(res.cooperative).toBe(true);
    }

    const flippedDir = copyFixture("payment-396572-with-channel");
    const markerHex = "6717" + CH396572.slice(2);
    let flipped = false;
    rewriteRun(flippedDir, "block-396572", (rows) => {
      for (const r of rows.slice(1)) {
        const req = r.request as { method: string; params: unknown[] };
        if (req.method === "state_getStorage" && req.params[0] === SYSTEM_EVENTS_KEY) {
          const ans = r.answer as { result: string };
          const idx = ans.result.indexOf(markerHex);
          expect(idx).toBeGreaterThan(-1);
          const coopBytePos = idx + 4 + 64 + 96;
          expect(ans.result.slice(coopBytePos, coopBytePos + 2)).toBe("01");
          ans.result = ans.result.slice(0, coopBytePos) + "00" + ans.result.slice(coopBytePos + 2);
          flipped = true;
        }
      }
    });
    expect(flipped).toBe(true);
    const flippedRes = checkPayment(flippedDir, CH396572, "2.975") as Record<string, unknown>;
    expect(flippedRes.cooperative).toBe(false);

    expect(() => checkPayment(join(FIXTURES_DIR, "payment-does-not-exist"), CH396572)).toThrow();
  });

  it("PAYMENT-REFUSALS.md documents every new UNKNOWN and unlinked stdout line", () => {
    const pageText = readFileSync(PAYMENT_REFUSALS_PATH, "utf8");
    const unknownSec = pageText.split("\n## check-payment UNKNOWN reasons\n")[1] ?? "";
    const required = [
      "Cooperative settlement UNKNOWN (<cooperative-reason>)",
      "Transcript commitment UNKNOWN (<transcript-reason>)",
      "Output delivery unlinked (<delivery-reason> Least evidence: <least-evidence>)",
    ];
    for (const tpl of required) {
      expect(unknownSec).toContain(`| \`${tpl}\` | \`stdout\` | \`0\` |`);
    }
  });

  it("check-payment, receipt reader, and delivery tests import no transport and record zero network attempts", () => {
    for (const p of [SRC_CHECK_PATH, SRC_RECEIPT_PATH, new URL(import.meta.url).pathname]) {
      const src = readFileSync(p, "utf8");
      const importLines = src.split("\n").filter((l) => /^\s*import\b/.test(l)).join("\n");
      expect(importLines).not.toMatch(/["']\.\/net(?:-root)?\.js["']|["']ws["']|["']node:https?["']|["']undici["']/);
      expect(src).not.toMatch(/\bnew\s+WebSocket\b|\bfetch\s*\(/);
    }

    resetAttempts();
    for (const job of REAL_JOBS) {
      checkPayment(join(FIXTURES_DIR, job.fixture), job.channel, "2.975");
    }
    expect(attemptLog()).toEqual([]);
  });
});

describe("transcript retention, unknown reasons, and cooperative receipt checks", () => {
  it("a Leased retention byte in the recording prints Leased in JSON and text", () => {
    const dir = copyFixture("payment-461430-with-channel");
    const pair = readChannelPair(dir, "461430");
    const res0 = checkPayment(dir, CH461430, "2.975");
    const at = pair.afterHex.indexOf(res0.transcriptCommitment!.commitment!.slice(2));
    expect(pair.afterHex.slice(at - 2, at)).toBe("01");
    expect(res0.transcriptCommitment!.retention).toBe("Ephemeral");
    expect(pair.afterHex.slice(at + 66, at + 68)).toBe("00");
    const leasedHex = pair.afterHex.slice(0, at + 66) + "01" + pair.afterHex.slice(at + 68);
    rewriteRun(dir, "channel-461430", (rows) => {
      (rows[2] as { answer: { result: unknown } }).answer.result = leasedHex;
    });
    const res = checkPayment(dir, CH461430, "2.975");
    expect(res.transcriptCommitment!.present).toBe(true);
    expect(res.transcriptCommitment!.retention).toBe("Leased");
    expect(renderPayment(res)).toContain(`Transcript commitment present ${res.transcriptCommitment!.commitment} retention Leased (`);
  });

  it("a Settled event without cooperative prints UNKNOWN with a reason that names the field and its event", () => {
    const dir = join(FIXTURES_DIR, "payment-396572-with-channel");
    const orig = block.decodeBlockEvents;
    vi.spyOn(block, "decodeBlockEvents").mockImplementation((input) => {
      const decoded = orig(input);
      if (!decoded.decoded) return decoded;
      return {
        ...decoded,
        events: decoded.events.map((e) => {
          if (e.pallet !== "ComputeChannel" || e.event !== "Settled") return e;
          const f = { ...(e.fields as Record<string, BlockEvent["fields"]>) };
          delete f.cooperative;
          return { ...e, fields: f };
        }),
      };
    });
    const res = checkPayment(dir, CH396572, "2.975");
    expect(res.cooperative).toBeNull();
    expect(res.fieldEvidence.cooperative).toContain("ComputeChannel.Settled.cooperative");
    expect(res.fieldEvidence.cooperative).toContain("event 11");
    expect(renderPayment(res)).toMatch(/^Cooperative settlement UNKNOWN \(Missing or invalid ComputeChannel\.Settled\.cooperative at event 11\.\)$/m);
  });

  it("a channel record gone at the block hash leaves the transcript commitment UNKNOWN, not absent", () => {
    const dir = copyFixture("payment-396572-with-channel");
    rewriteRun(dir, "channel-396572", (rows) => {
      (rows[2] as { answer: { result: unknown } }).answer.result = null;
    });
    const res = checkPayment(dir, CH396572, "2.975");
    expect(res.channelAfter!.recordPresent).toBe(false);
    expect(res.transcriptCommitment!.present).toBeNull();
    const line = renderPayment(res).split("\n").find((l) => l.startsWith("Transcript commitment "))!;
    expect(line).toMatch(/^Transcript commitment UNKNOWN \(ComputeChannel\.Channels seq 1 at 0x[0-9a-f]{64} returned null\)$/);
    expect(res.delivery.reason).not.toContain("transcript_ref is None");
  });

  it("a receipt cooperative claim against a Settled event lacking cooperative stays not_checked, never match", () => {
    const dir = join(FIXTURES_DIR, "payment-396572-with-channel");
    const base = checkPayment(dir, CH396572, "2.975") as Record<string, unknown>;
    const rcpt = writeTestReceipt(dir, CH396572, base, { cooperative: true });
    const orig = block.decodeBlockEvents;
    vi.spyOn(block, "decodeBlockEvents").mockImplementation((input) => {
      const decoded = orig(input);
      if (!decoded.decoded) return decoded;
      return {
        ...decoded,
        events: decoded.events.map((e) => {
          if (e.pallet !== "ComputeChannel" || e.event !== "Settled") return e;
          const f = { ...(e.fields as Record<string, BlockEvent["fields"]>) };
          delete f.cooperative;
          return { ...e, fields: f };
        }),
      };
    });
    const res = checkPayment(dir, CH396572, "2.975", rcpt);
    const claim = res.receipt!.claims.find((c) => c.field === "flopSettlement.cooperative")!;
    expect(claim.chainValue).toBeNull();
    expect(claim.status).toBe("not_checked");
  });

  it("the refusals page row for an unknown cooperative names both causes and advice for each", () => {
    const page = readFileSync(PAYMENT_REFUSALS_PATH, "utf8");
    const row = page.split("\n").find((l) => l.startsWith("| `Cooperative settlement UNKNOWN (<cooperative-reason>)` |"))!;
    expect(row).toBeDefined();
    expect(row).toMatch(/no `ComputeChannel\.Settled` event/);
    expect(row).toMatch(/missing or invalid/i);
    expect(row).toMatch(/`status` is `not seen`/);
    expect(row).toMatch(/inspect the named event/i);
  });
});
