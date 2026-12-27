import { NEXT_FEE_MULTIPLIER_KEY } from "../src/channel-cost/recordings.js";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { attemptLog, resetAttempts } from "../src/guard.js";
import { checkPayment, compareFinalizedHeight, renderPayment } from "../src/payment-check.js";
import { TESTNET_RPC_URL, parseRecordPaymentArgs, runRecordPayment } from "../src/record-payment.js";
import { EXIT } from "../src/run-command.js";
import type { Transport } from "../src/transport.js";
import { UPGRADE_KEYS } from "../src/upgrade-watch.js";
import { network, type Reply } from "./helpers/answering.js";

const OBS_ROOT = new URL("../", import.meta.url).pathname;
const FIXTURES_DIR = join(OBS_ROOT, "fixtures");
const OLD_FIRST_SECTION_SHA256 = "7bfb0d152523b6ac358dc56fe5b9642ee2ccf036dca28f4bdc14b963eab0b953";
const CH318078 = "0xf7baf1ba6dbcedc32cf3a67e370c2260d295bc2a59539487811065c52f638179";
const CHECK_PAYMENT_FLAGS = new Set(["--recording", "--channel", "--amount", "--format", "--network", "--receipt"]);
const NEW_GUIDE_FILES = ["test/first-five-minutes.test.ts", "scripts/test-first-five-minutes.mjs"];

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

function loadFixtureWorld(fixtureName: string, height: number) {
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
  const blockHash = answers.get(JSON.stringify(["chain_getBlockHash", [height]])) as string;
  const header = answers.get(JSON.stringify(["chain_getHeader", [blockHash]])) as { parentHash: string };
  const finalizedHead = answers.get(JSON.stringify(["chain_getFinalizedHead", []])) as string;
  answers.set(JSON.stringify(["state_getStorage", [NEXT_FEE_MULTIPLIER_KEY, header.parentHash]]), null);
  // The fixture was recorded before the parent's marker was asked for. Parent and block ran one runtime.
  answers.set(
    JSON.stringify(["state_getStorage", [UPGRADE_KEYS.lastRuntimeUpgrade, header.parentHash]]),
    answers.get(JSON.stringify(["state_getStorage", [UPGRADE_KEYS.lastRuntimeUpgrade, blockHash]])),
  );
  answers.set(JSON.stringify(["chain_getBlockHash", [height - 1]]), header.parentHash);
  if (!answers.has(JSON.stringify(["chain_getHeader", [finalizedHead]]))) {
    answers.set(JSON.stringify(["chain_getHeader", [finalizedHead]]), {
      number: `0x${(height + 1000).toString(16)}`,
      parentHash: "0x" + "1".repeat(64),
    });
  }
  return answers;
}

function makeScriptedFactory(answers: Map<string, unknown>) {
  const urlsUsed: string[] = [];
  const httpCalls: string[] = [];
  const asked: { method: string; params: unknown[] }[] = [];

  const factory = (rpcUrl: string): Transport => {
    urlsUsed.push(rpcUrl);
    const { t: inner } = network(
      (method, params): Reply => {
        asked.push({ method, params });
        const key = JSON.stringify([method, params]);
        if (answers.has(key)) return { result: answers.get(key) };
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
      close: () => inner.close(),
    };
  };

  return { factory, urlsUsed, httpCalls, asked };
}

function extractNewTop(readmeText: string): string {
  const oldHeadingIdx = readmeText.indexOf("\n## Try a payment check\n");
  if (oldHeadingIdx === -1) throw new Error("missing ## Try a payment check heading");
  const topHeadingIdx = readmeText.indexOf("\n## Check your own job\n");
  if (topHeadingIdx === -1) throw new Error("missing ## Check your own job heading");
  if (topHeadingIdx >= oldHeadingIdx) throw new Error("new top section must appear before ## Try a payment check");
  return readmeText.slice(topHeadingIdx + 1, oldHeadingIdx);
}

function extractFencedLines(sectionText: string): string[][] {
  const matches = [...sectionText.matchAll(/```sh\n([\s\S]*?)\n```/g)];
  if (matches.length === 0) throw new Error("missing sh code fence in new top section");
  return matches.map((m) =>
    m[1]!
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean),
  );
}

function parseCheckPaymentArgv(argv: readonly string[]): {
  recording: string;
  channel: string;
  amount: string;
  format: string;
  network: string;
} {
  if (argv[0] !== "node" || argv[1] !== "dist/cli.js" || argv[2] !== "check-payment") {
    throw new Error(`expected node dist/cli.js check-payment command, got ${argv.slice(0, 3).join(" ")}`);
  }
  const rest = argv.slice(3);
  const seen = new Map<string, string>();
  while (rest.length > 0) {
    const flag = rest.shift()!;
    if (!flag.startsWith("--") || flag.includes("=")) throw new Error(`invalid check-payment flag ${flag}`);
    if (!CHECK_PAYMENT_FLAGS.has(flag)) throw new Error(`unknown check-payment flag ${flag}`);
    if (seen.has(flag)) throw new Error(`duplicate check-payment flag ${flag}`);
    const val = rest.shift();
    if (val === undefined || val === "" || val.startsWith("--")) throw new Error(`missing value for ${flag}`);
    seen.set(flag, val);
  }
  const recording = seen.get("--recording");
  const channel = seen.get("--channel");
  const amount = seen.get("--amount");
  if (!recording || !channel || !amount) throw new Error("check-payment requires --recording, --channel, and --amount");
  return {
    recording,
    channel,
    amount,
    format: seen.get("--format") ?? "json",
    network: seen.get("--network") ?? "testnet",
  };
}

function parseTopFencedCommands(sectionText: string) {
  const fences = extractFencedLines(sectionText);
  if (fences.length !== 1) throw new Error(`expected 1 code fence in new top section, found ${fences.length}`);
  const lines = fences[0]!;
  if (lines.length !== 4) throw new Error(`expected exactly 4 fenced commands, found ${lines.length}`);
  const tokenized = lines.map((line) => line.split(/\s+/));
  if (tokenized[0]!.join(" ") !== "npm ci") throw new Error("first command must be npm ci");
  if (tokenized[1]!.join(" ") !== "npm run build") throw new Error("second command must be npm run build");
  if (tokenized[2]![0] !== "node" || tokenized[2]![1] !== "dist/cli.js" || tokenized[2]![2] !== "record-payment") {
    throw new Error("third command must be node dist/cli.js record-payment");
  }
  const recordParsed = parseRecordPaymentArgs(tokenized[2]!.slice(3));
  if (typeof recordParsed === "string") throw new Error(`invalid record-payment args: ${recordParsed}`);
  if (recordParsed.channel === null) throw new Error("record-payment command must include --channel");
  const checkParsed = parseCheckPaymentArgv(tokenized[3]!);
  return { lines, tokenized, recordParsed, checkParsed };
}

function validateArgumentParity(sectionText: string) {
  const { recordParsed, checkParsed } = parseTopFencedCommands(sectionText);
  if (checkParsed.recording !== recordParsed.out) {
    throw new Error(`check-payment --recording (${checkParsed.recording}) must equal record-payment --out (${recordParsed.out})`);
  }
  if (checkParsed.channel !== recordParsed.channel) {
    throw new Error(`check-payment --channel (${checkParsed.channel}) must equal record-payment --channel (${recordParsed.channel})`);
  }
  return { recordParsed, checkParsed };
}

function validateLineExplanations(sectionText: string) {
  const lower = sectionText.toLowerCase();
  if (/default output is text|prints text by default|default print is text/.test(lower)) {
    throw new Error("must not say the default output is text");
  }
  if (/--amount[^\n.]*(?:is|means|gives|shows)\s+(?:the\s+)?measured cost/.test(lower)) {
    throw new Error("must not equate --amount with measured cost");
  }
  if (/escrow \(raw\)[^\n.]*(?:is|means|shows)\s+(?:the\s+)?amount (?:left|remaining) after the block/.test(lower)) {
    throw new Error("must not call parent Escrow (raw) an amount remaining after the block");
  }
  const required = [
    /prints json by default|default output is json/i,
    /`--format text`/,
    /`--amount`[^\n]+caller's expected miner payout/i,
    /`status: "settled"`[^\n]+one `ComputeChannel\.Settled` event(?: appeared)? in that single recorded block/i,
    /`Escrow \(raw\)`[^\n]+parent channel record/i,
    /the record's escrow field is the opening deposit and does not fall on settle/i,
    /`Measured compute \(GN\)`[^\n]+chain's recorded compute/i,
    /says nothing about what the miner delivered/i,
  ];
  for (const pat of required) {
    if (!pat.test(sectionText)) throw new Error(`missing accurate explanation matching ${pat}`);
  }
}

function validateNoOverclaim(sectionText: string) {
  const forbidden = [
    /\bthe block is final\b/i,
    /\bproves? finality\b/i,
    /\bsettled means paid\b/i,
    /\bverified on chain\b/i,
  ];
  for (const pat of forbidden) {
    if (pat.test(sectionText)) throw new Error(`forbidden overclaim matching ${pat}`);
  }
  if (!/Consensus finality was not checked\./.test(sectionText)) {
    throw new Error("must state consensus finality was not checked");
  }
  if (!/`atOrUnderFinalizedHead` is not finality/i.test(sectionText)) {
    throw new Error("must state atOrUnderFinalizedHead is not finality");
  }
  if (!/Verified miner transfer matches caller amount[\s\S]*UNKNOWN/.test(sectionText)) {
    throw new Error("must keep UNKNOWN on missing miner transfer comparison");
  }
}

function validateUnknownRule(sectionText: string) {
  const forbidden = [
    /UNKNOWN\s+(?:means|equals|counts as)\s+0\b/i,
    /(?:missing|unlisted)\s+fee\s+is\s+0\b/i,
    /UNKNOWN\s+(?:means|is)\s+fine\b/i,
  ];
  for (const pat of forbidden) {
    if (pat.test(sectionText)) throw new Error(`forbidden UNKNOWN rewrite matching ${pat}`);
  }
  if (!/fee not listed is unknown, never `?0`?/i.test(sectionText)) {
    throw new Error("must state an unlisted fee is unknown, never 0");
  }
  if (!/stays `UNKNOWN` with its reason[^\n.]*never `?0`?[^\n.]*never treated as fine/i.test(sectionText)) {
    throw new Error("must state missing fields stay UNKNOWN with reason, never 0, never fine");
  }
}

function validateNoLocalPathsOrFolders(sectionText: string) {
  if (/(?:^|[\s(`"'])\/[A-Za-z]/.test(sectionText)) {
    throw new Error("disallowed absolute path in top section");
  }
  const disallowed = ["progress/", "field-1b", "door-out", "on this tree"];
  for (const lit of disallowed) {
    if (sectionText.toLowerCase().includes(lit.toLowerCase())) {
      throw new Error(`disallowed local reference in top section: ${lit}`);
    }
  }
}

function validateAllowedPathsOnly(sectionText: string) {
  const { recordParsed } = parseTopFencedCommands(sectionText);
  const pathTokens = [...sectionText.matchAll(/(?:^|[\s(`"'])(\.?\/?[\w.-]+\/[\w./-]+)/g)].map((m) => m[1]!);
  for (const p of pathTokens) {
    if (p !== "dist/cli.js" && p !== recordParsed.out && p !== "justweight-receipt/1") {
      throw new Error(`unexpected path in new top section: ${p}`);
    }
  }
}

function validateReadOnlyNoKey(sectionText: string) {
  for (const fence of extractFencedLines(sectionText)) {
    for (const line of fence) {
      if (/--(key|sign|seed|mnemonic|send|transfer)\b/i.test(line)) {
        throw new Error(`forbidden key or write flag in command: ${line}`);
      }
    }
  }
  parseTopFencedCommands(sectionText);
  if (!/holds no key, signs nothing, and spends nothing/i.test(sectionText)) {
    throw new Error("must state commands hold no key, sign nothing, and spend nothing");
  }
  if (!/check-payment` reads [^\n.]*writes nothing/i.test(sectionText)) {
    throw new Error("must state check-payment writes nothing");
  }
}

function validateOldSectionPreserved(readmeText: string) {
  const newTopStart = readmeText.indexOf("## Check your own job\n");
  const start = readmeText.indexOf("## Try a payment check\n");
  const end = readmeText.indexOf("\n## Commands\n");
  if (newTopStart === -1) throw new Error("missing ## Check your own job heading");
  if (start === -1 || end === -1 || end <= start) throw new Error("missing ## Try a payment check or ## Commands heading");
  if (newTopStart >= start) throw new Error("old first section must move below ## Check your own job");
  const oldSlice = readmeText.slice(start, end);
  if (sha256(oldSlice) !== OLD_FIRST_SECTION_SHA256) {
    throw new Error("moved ## Try a payment check section changed from base tree");
  }
}

function renderedLabelsFor(text: string): string[] {
  const labels = new Set<string>();
  const knownPrefixes = [
    "Channel",
    "Recorded block",
    "Runtime",
    "Escrow account",
    "Reported miner amount",
    "Reported refund amount",
    "Reported finalized head",
    "Buyer",
    "Miner",
    "Escrow (raw)",
    "Miner payout (raw)",
    "Refund (raw)",
    "Measured compute (GN)",
    "Cooperative settlement",
    "Gross settlement (raw)",
    "Scoring evidence",
    "Voucher evidence",
    "Voucher campaign",
    "Voucher pause",
    "Voucher buyer issuance",
    "Voucher miner issuance",
    "Voucher independence",
    "Issuance asset",
    "Issuances",
    "validator fee (raw)",
    "audit earmark fee (raw)",
    "transaction fee (raw)",
    "Fees",
    "Transaction fee payer",
    "Transaction fee payer role",
    "Channel after block:",
    "Transcript commitment",
    "Expected miner payout (raw)",
    "Verified miner transfer matches caller amount",
    "Ancestry to reported finalized head",
    "Output delivery",
  ];
  for (const line of text.split("\n")) {
    const matched = knownPrefixes
      .filter((p) => line === p || line.startsWith(p + " "))
      .sort((a, b) => b.length - a.length)[0];
    if (matched) labels.add(matched);
    else if (line.includes("Consensus finality was not checked.")) labels.add("Consensus finality was not checked.");
  }
  return [...labels];
}

function validateAllLabelsAndScope(sectionText: string, renderedText: string) {
  if (/(?:confirms|proves)\s+(?:that\s+)?output\s+was\s+delivered|output\s+was\s+delivered/i.test(sectionText)) {
    throw new Error("must not claim output was delivered");
  }
  for (const label of renderedLabelsFor(renderedText)) {
    if (!sectionText.includes(label)) {
      throw new Error(`new top section does not explain rendered label: ${label}`);
    }
  }
  if (!sectionText.includes("Fees")) throw new Error("new top section must explain Fees when absent");
  if (!sectionText.includes("No buyer scoring pallet or activation block exists in runtime state.")) {
    throw new Error("must keep scoring pallet missing evidence sentence");
  }
}

function validateNoJoinedStrings(sourceText: string, label: string) {
  const matches = sourceText.match(/\[\s*"[^"\n]*"\s*(?:,\s*"[^"\n]*"\s*)+\]\.join\(""\)/g) ?? [];
  if (matches.length > 0) throw new Error(`${label}: found runtime-joined string array`);
}

function validatePlainTitles(sourceText: string, label: string) {
  const titles = [...sourceText.matchAll(/\b(?:it|test|describe)\(\s*["'`]([^"'`]*)["'`]/g)].map((m) => m[1]!);
  const bad = titles.filter((t) => /\bway \d+\b|\bseat\b/i.test(t));
  if (bad.length > 0) throw new Error(`${label}: non-plain test title: ${bad.join(", ")}`);
}

function validateCliFlagTable(sectionText: string, cliSource: string) {
  const { tokenized } = parseTopFencedCommands(sectionText);
  const nodeCommands = tokenized.filter((a) => a[0] === "node" && a[1] === "dist/cli.js");
  if (nodeCommands.length !== 2) throw new Error("expected two node commands in guide fence");
  for (const argv of nodeCommands) {
    const cmd = argv[2]!;
    const row = cliSource.match(new RegExp(`\\["${cmd}", \\{ one: \\[([^\\]]*)\\], many: \\[([^\\]]*)\\] \\}\\]`));
    if (!row) throw new Error(`command ${cmd} missing from cli COMMANDS table`);
    const accepted = new Set([...(row[1]! + "," + row[2]!).matchAll(/"(--[a-z-]+)"/g)].map((m) => m[1]!));
    for (const flag of argv.slice(3).filter((tok) => tok.startsWith("--"))) {
      if (!accepted.has(flag)) throw new Error(`${flag} is missing from cli COMMANDS table for ${cmd}`);
    }
  }
}

describe("first five minutes README guide and offline command parity", () => {
  const readmeText = readFileSync(join(OBS_ROOT, "README.md"), "utf8");
  const cliSource = readFileSync(join(OBS_ROOT, "src/cli.ts"), "utf8");
  const pkgJson = JSON.parse(readFileSync(join(OBS_ROOT, "package.json"), "utf8")) as {
    scripts?: Record<string, string>;
    bin?: Record<string, string>;
  };

  it("every fenced command in the top guide runs offline and unrun commands are refused", async () => {
    const top = extractNewTop(readmeText);
    const { recordParsed, checkParsed } = parseTopFencedCommands(top);
    expect(existsSync(join(OBS_ROOT, "package-lock.json"))).toBe(true);
    expect(pkgJson.scripts?.build).toBe("tsc -p tsconfig.json");
    expect(pkgJson.bin?.["flop-observatory"]).toBe("./dist/cli.js");

    const answers = loadFixtureWorld("payment-456258-with-channel", recordParsed.height);
    const scripted = makeScriptedFactory(answers);
    const outDir = join(makeTempDir("obs-ffm-"), recordParsed.out);
    let tick = Date.parse("2026-12-02T00:00:00.000Z");

    const rec = await runRecordPayment(scripted.factory, {
      ...recordParsed,
      out: outDir,
      clock: () => {
        const iso = new Date(tick).toISOString();
        tick += 1000;
        return iso;
      },
    });
    expect(rec.code).toBe(EXIT.ok);
    expect([...new Set(scripted.urlsUsed)]).toEqual([TESTNET_RPC_URL]);
    expect(scripted.httpCalls).toEqual([]);
    expect(scripted.asked.length).toBeGreaterThan(0);
    expect(attemptLog()).toEqual([]);

    const checked = checkPayment(outDir, checkParsed.channel, checkParsed.amount);
    expect(checked.height).toBe(recordParsed.height);
    expect(checked.status).toBe("settled");
    expect(checked.ancestryDetail).toContain("at or under the finalized head, by this endpoint's answers");
    expect(checked.channelAfter?.recordPresent).toBe(true);
    expect(checked.channelAfter?.openingDepositRaw).toBe(checked.escrowRaw);
    expect(checked.channelAfter?.stillReserved).toBeNull();
    const rendered = renderPayment(checked);
    expect(rendered).toContain(`Channel ${checkParsed.channel}`);
    expect(rendered).toContain("Channel after block: record present;");

    const brokenTop = top.replace("```sh\n", "```sh\necho unrun-extra-command\n");
    expect(() => parseTopFencedCommands(brokenTop)).toThrow(/4 fenced commands/);
  });

  it("check-payment arguments match record-payment --out and --channel and reject mismatched flags", () => {
    const top = extractNewTop(readmeText);
    const { recordParsed, checkParsed } = validateArgumentParity(top);
    expect(recordParsed.out).toBe("job-456258");
    expect(checkParsed.recording).toBe("job-456258");
    expect(checkParsed.format).toBe("text");

    expect(() =>
      validateArgumentParity(top.replace(`--recording ${recordParsed.out}`, "--recording wrong-folder")),
    ).toThrow(/must equal/);
    expect(() =>
      validateArgumentParity(
        top.replace(
          `record-payment --height ${recordParsed.height} --channel ${recordParsed.channel}`,
          `record-payment --height ${recordParsed.height}`,
        ),
      ),
    ).toThrow(/must include --channel/);
    expect(() =>
      parseTopFencedCommands(top.replace("--out job-456258", "--out job-456258 --bad-flag x")),
    ).toThrow(/not a flag/);
  });

  it("flags and rendered lines are explained accurately against recorded JSON and text", () => {
    const top = extractNewTop(readmeText);
    validateLineExplanations(top);

    const { checkParsed } = parseTopFencedCommands(top);
    const recorded = checkPayment(join(FIXTURES_DIR, "payment-456258-with-channel"), checkParsed.channel, checkParsed.amount);
    const rendered = renderPayment(recorded);
    expect(recorded.status).toBe("settled");
    expect(recorded.fieldEvidence.escrowRaw).toContain("ComputeChannel.Channels");
    expect(recorded.channelAfter?.stillReservedReason).toContain(
      "the record's escrow field is the opening deposit and does not fall on settle",
    );
    expect(rendered).toContain("Measured compute (GN) 8731");
    expect(rendered).toContain("Expected miner payout (raw) 2975000000000000000 (caller input)");

    expect(() => validateLineExplanations(top + "\nThe default output is text.\n")).toThrow(/default output is text/);
    expect(() => validateLineExplanations(top + "\n`--amount` is the measured cost.\n")).toThrow(/measured cost/);
    expect(() =>
      validateLineExplanations(top + "\n`Escrow (raw)` shows the amount remaining after the block.\n"),
    ).toThrow(/remaining after the block/);
  });

  it("makes no stronger finality, paid, or verified claim than the checker makes", () => {
    const top = extractNewTop(readmeText);
    validateNoOverclaim(top);

    const partial = checkPayment(join(FIXTURES_DIR, "payment-318078"), CH318078, "0.085");
    expect(partial.buyer).toBeNull();
    expect(partial.matchesExpected).toBeNull();
    expect(partial.atOrUnderFinalizedHead).toBeNull();
    const partialText = renderPayment(partial);
    expect(partialText).toContain("Verified miner transfer matches caller amount UNKNOWN (missing verified miner transfer)");
    expect(partialText).toContain("Ancestry to reported finalized head UNKNOWN (missing recorded ancestry)");
    expect(partialText).toContain("Consensus finality was not checked.");

    expect(() => validateNoOverclaim(top + "\nThis proves the block is final.\n")).toThrow(/overclaim/);
    expect(() => validateNoOverclaim(top.replace("Consensus finality was not checked.", "Consensus checked."))).toThrow(
      /consensus finality/,
    );
  });

  it("explains UNKNOWN with reasons, never as 0 or fine, including unlisted fees", () => {
    const top = extractNewTop(readmeText);
    validateUnknownRule(top);

    expect(renderPayment(checkPayment(join(FIXTURES_DIR, "payment-318078"), CH318078, "0.085"))).not.toContain(
      "validator fee (raw) 0 ",
    );

    expect(() => validateUnknownRule(top + "\nUNKNOWN means 0.\n")).toThrow(/UNKNOWN rewrite/);
    expect(() => validateUnknownRule(top + "\nA missing fee is 0.\n")).toThrow(/UNKNOWN rewrite/);
    expect(() => validateUnknownRule(top + "\nUNKNOWN is fine.\n")).toThrow(/UNKNOWN rewrite/);
  });

  it("contains no absolute path, hidden directory, or local-only workspace reference in the top guide", () => {
    const top = extractNewTop(readmeText);
    validateNoLocalPathsOrFolders(top);

    const samplePath = "/opt/local/work";
    expect(() => validateNoLocalPathsOrFolders(top + `\nRun from ${samplePath}.\n`)).toThrow(/absolute path/);
    expect(() => validateNoLocalPathsOrFolders(top + "\nSee progress/live.log.\n")).toThrow(/disallowed local reference/);
  });

  it("every path in the top guide is dist/cli.js or the fenced --out folder", () => {
    const top = extractNewTop(readmeText);
    validateAllowedPathsOnly(top);

    expect(() => validateAllowedPathsOnly(top + "\nSee fixtures/payment-318078 for a sample.\n")).toThrow(/unexpected path/);
    expect(() => validateAllowedPathsOnly(top + "\nSee src/payment-check.ts.\n")).toThrow(/unexpected path/);
  });

  it("commands are read-only with no key, sign, or spend step and default allowed RPC", () => {
    const top = extractNewTop(readmeText);
    validateReadOnlyNoKey(top);
    expect(UPGRADE_KEYS.lastRuntimeUpgrade).toMatch(/^0x/);

    expect(() =>
      validateReadOnlyNoKey(top.replace("record-payment --height", "record-payment --key secret.json --height")),
    ).toThrow(/forbidden key/);
  });

  it("old first section moved below unchanged byte for byte and preserves quickstart 318078 check", () => {
    validateOldSectionPreserved(readmeText);
    const afterHeading = readmeText.split("## Try a payment check")[1]!;
    const block = afterHeading.match(/```sh\n([^`]+)\n```/);
    expect(block).not.toBeNull();
    const lines = block![1]!.split("\n");
    expect(lines).toHaveLength(3);
    const oldChecked = checkPayment(join(FIXTURES_DIR, "payment-318078"), CH318078, "0.085");
    expect([oldChecked.height, oldChecked.status, oldChecked.reportedMinerRaw]).toEqual([
      318078,
      "settled",
      "85000000000000000",
    ]);

    expect(() =>
      validateOldSectionPreserved(readmeText.replace("npm installs the versions in the lockfile", "npm installs changed lockfile")),
    ).toThrow(/changed from base tree/);
  });

  it("every label rendered for the job bundle is documented without claiming off-chain output delivery", () => {
    const top = extractNewTop(readmeText);
    const { checkParsed } = parseTopFencedCommands(top);
    const rendered = renderPayment(
      checkPayment(join(FIXTURES_DIR, "payment-456258-with-channel"), checkParsed.channel, checkParsed.amount),
    );
    validateAllLabelsAndScope(top, rendered);

    expect(() => validateAllLabelsAndScope(top.replaceAll("Channel after block:", "Removed label"), rendered)).toThrow(
      /does not explain rendered label/,
    );
    expect(() => validateAllLabelsAndScope(top.replaceAll("Gross settlement (raw)", "Removed label"), rendered)).toThrow(
      /does not explain rendered label/,
    );
    expect(() => validateAllLabelsAndScope(top + "\nThis confirms output was delivered.\n", rendered)).toThrow(
      /output was delivered/,
    );
  });

  it("no new test file builds a word out of string pieces joined at run time", () => {
    for (const rel of NEW_GUIDE_FILES) {
      validateNoJoinedStrings(readFileSync(join(OBS_ROOT, rel), "utf8"), rel);
    }
    const q = '"';
    const joinedSample = "[" + q + "al" + q + ", " + q + "pha" + q + "].join(" + q + q + ")";
    expect(() => validateNoJoinedStrings(joinedSample, "sample")).toThrow(/runtime-joined/);
  });

  it("no new test title uses numbered list labels or internal room wording", () => {
    for (const rel of NEW_GUIDE_FILES) {
      validatePlainTitles(readFileSync(join(OBS_ROOT, rel), "utf8"), rel);
    }
    const q = '"';
    const numberedSample = "it(" + q + "Way " + "1: bad" + q + ", () => {})";
    expect(() => validatePlainTitles(numberedSample, "sample")).toThrow(/non-plain test title/);
  });

  it("every flag of the guide's two node commands is accepted by the CLI flag table", () => {
    const top = extractNewTop(readmeText);
    validateCliFlagTable(top, cliSource);

    expect(() =>
      validateCliFlagTable(top, cliSource.replace('"--out", ', "")),
    ).toThrow(/--out is missing from cli COMMANDS table for record-payment/);
    expect(() =>
      validateCliFlagTable(top, cliSource.replace('"--recording",', "")),
    ).toThrow(/--recording is missing from cli COMMANDS table for check-payment/);
  });

  it("the guide says when ancestry to the finalized head is true or false the way the checker decides it", () => {
    // A made block and made heads: the checker's own rule for each case.
    const block = { hash: "0x" + "a1".repeat(32), height: 1000 };
    const otherHash = "0x" + "b2".repeat(32);
    const headAt = (height: number, parentHash: string) => ({ number: "0x" + height.toString(16), parentHash });
    expect(compareFinalizedHeight(block.hash, block.height, block.hash, null)).toBe(true);
    expect(compareFinalizedHeight(block.hash, block.height, otherHash, headAt(block.height+1, block.hash))).toBe(true);
    expect(compareFinalizedHeight(block.hash, block.height, otherHash, headAt(block.height-1, otherHash))).toBe(false);
    expect(compareFinalizedHeight(block.hash, block.height, otherHash, headAt(block.height, otherHash))).toBe(false);
    expect(compareFinalizedHeight(block.hash, block.height, otherHash, headAt(block.height+2, otherHash))).toBeNull();

    // The guide names the same cases, the same way round.
    const line = extractNewTop(readmeText)
      .split("\n")
      .find((l) => l.startsWith("- `Ancestry to reported finalized head`"));
    expect(line).toBeDefined();
    expect(line).toContain("is `true` only when the head is the payment block or names it as its direct parent");
    expect(line).toContain(
      "`false` when another head is at or below the payment block's height, so a head that is the payment block's parent gives `false`",
    );
    expect(line).toContain("and `UNKNOWN` otherwise");
    expect(line).not.toMatch(/directly parents the payment block|stays `UNKNOWN` unless/);
  });

  it("the top guide states that --amount is optional and names what both amount lines print when --amount is omitted", () => {
    const top = extractNewTop(readmeText);
    const { checkParsed } = parseTopFencedCommands(top);
    const opening = top.split("```sh\n")[0]!;
    expect(opening).toMatch(/optional[\s\S]*omit `--amount`/i);

    const bulletFor = (label: string) => top.split("\n").find((l) => l.startsWith("- `" + label + "`"))!;
    const printedValue = (text: string, label: string) =>
      text.split("\n").find((l) => l.startsWith(label + " "))!.slice(label.length + 1);

    const noAmountOutputs = [
      renderPayment(checkPayment(join(FIXTURES_DIR, "payment-318078"), CH318078)),
      renderPayment(checkPayment(join(FIXTURES_DIR, "payment-456258-with-channel"), checkParsed.channel)),
    ];
    for (const rendered of noAmountOutputs) {
      for (const label of ["Expected miner payout (raw)", "Verified miner transfer matches caller amount"]) {
        const shown = printedValue(rendered, label);
        expect(shown, label).toMatch(/^UNKNOWN \(/);
        expect(bulletFor(label), label).toContain(shown);
      }
    }
  });

  it("the top guide matches what the checker prints with and without --amount on proved and missing transfers", () => {
    const top = extractNewTop(readmeText);
    const { checkParsed } = parseTopFencedCommands(top);
    const bulletFor = (label: string) => top.split("\n").find((l) => l.startsWith("- `" + label + "`"))!;
    const printedValue = (text: string, label: string) =>
      text.split("\n").find((l) => l.startsWith(label + " "))!.slice(label.length + 1);

    const expectedBullet = bulletFor("Expected miner payout (raw)");
    const matchBullet = bulletFor("Verified miner transfer matches caller amount");

    const noAmount318 = renderPayment(checkPayment(join(FIXTURES_DIR, "payment-318078"), CH318078));
    expect(printedValue(noAmount318, "Miner payout (raw)")).toMatch(/^UNKNOWN \(/);
    const noAmountMatch = printedValue(noAmount318, "Verified miner transfer matches caller amount");
    expect(noAmountMatch).toBe("UNKNOWN (no --amount given)");
    const wheneverPromise = /`(UNKNOWN \([^`]+\))` whenever no unique transfer to the miner is proved/.exec(matchBullet);
    if (wheneverPromise) expect(noAmountMatch).toBe(wheneverPromise[1]);
    expect(matchBullet).toMatch(/when `--amount` is given[\s\S]*when `--amount` is omitted[\s\S]*`UNKNOWN \(no --amount given\)`/);

    const oldAmount = /payment-318078 --channel 0x[0-9a-f]{64} --amount ([0-9.]+)/.exec(readmeText)![1]!;
    const withAmount318 = renderPayment(checkPayment(join(FIXTURES_DIR, "payment-318078"), CH318078, oldAmount));
    expect(matchBullet).toContain(printedValue(withAmount318, "Verified miner transfer matches caller amount"));

    const matching456 = renderPayment(
      checkPayment(join(FIXTURES_DIR, "payment-456258-with-channel"), checkParsed.channel, checkParsed.amount),
    );
    expect(printedValue(matching456, "Expected miner payout (raw)")).toMatch(/\(caller input\)$/);
    expect(expectedBullet).toContain("(caller input)");
    expect(printedValue(matching456, "Verified miner transfer matches caller amount")).toBe("true");
    expect(matchBullet).toContain("`true`");

    const mismatched456 = renderPayment(checkPayment(join(FIXTURES_DIR, "payment-456258-with-channel"), checkParsed.channel, "1"));
    expect(printedValue(mismatched456, "Verified miner transfer matches caller amount")).toBe("false");
    expect(matchBullet).toContain("`false`");
  });
});
