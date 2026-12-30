import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { BOUNDED_JSON_REFUSAL, MAX_SAVED_JSON_BYTES, MAX_TOOL_JSON_BYTES } from "../scripts/bounded-json.mjs";
import { runReconcileJobs } from "../scripts/reconcile-jobs.mjs";
import { reconcileDocument } from "../src/job-reconcile.js";
import { reconcileV3 } from "../src/job-v3.js";
import { readVerdictInput } from "../src/verdict-envelopes.js";
import { REFUND, documentOf, job, settlement } from "./helpers/job-v3-events.js";

const CHANNEL = "0x" + "11".repeat(32);
const CASES = fileURLToPath(new URL("./job-cases.json", import.meta.url));
const dirs: string[] = [];

function scratch(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  while (dirs.length > 0) {
    const dir = dirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

function run(args: readonly string[]) {
  let stdout = "";
  let stderr = "";
  const code = runReconcileJobs(
    [...args],
    { write: (chunk: string) => { stdout += chunk; } },
    { write: (chunk: string) => { stderr += chunk; } },
  );
  return { code, stdout, stderr };
}

function writeJob(dir: string, body: string): string {
  const path = join(dir, "saved.json");
  writeFileSync(path, body);
  return path;
}

const settled = JSON.stringify({
  v: "job-reconciliation/1",
  jobs: [{
    id: "paid",
    origin: "observed",
    finality: "fixture_trusted",
    events: [{
      now: "10",
      channel: { id: CHANNEL, state: "Open", expiry: "100", escrow: "50" },
      receipts: [{ name: "ComputeChannel.Settled", channelId: CHANNEL, amount: "50" }],
    }],
  }],
});

describe("reconcile jobs command", () => {
  it("checks job ID spellings across documents in the reader and --file", () => {
    const cases = JSON.parse(readFileSync(new URL("./job-id-spellings.json", import.meta.url), "utf8")) as {
      case: string;
      input: unknown;
      expected: ReturnType<typeof reconcileDocument>;
      exit: number;
      stderr: string;
    }[];
    expect(cases.map((row) => row.case)).toEqual(["J1", "J1b", "J2", "J3", "J4"]);
    for (const row of cases) {
      expect(reconcileDocument(row.input), row.case).toStrictEqual(row.expected);
      const file = writeJob(scratch("job-id-"), JSON.stringify(row.input));
      const stdout = row.expected.ok ? JSON.stringify(row.expected.report, null, 2) + "\n" : "";
      expect(run(["--file", file]), row.case).toStrictEqual({ code: row.exit, stderr: row.stderr, stdout });
    }
  });

  it("prints usage and does not read a file when the arguments are not one mode", () => {
    const dir = scratch("reconcile-usage-");
    const path = writeJob(dir, settled);
    for (const args of [[], ["--nope"], ["--file"], ["--file", path, "--cases", CASES, "--out", dir]]) {
      const result = run(args);
      expect(result.code).toBe(2);
      expect(result.stdout).toBe("");
      expect(result.stderr).toContain("Usage: node scripts/reconcile-jobs.mjs --file <saved.json>");
      expect(result.stderr).not.toContain("SAFE_TO_RETRY");
    }
  });

  it("prints one offline report for a saved job file and does not name a zero payee", () => {
    const dir = scratch("reconcile-file-");
    const path = writeJob(dir, settled);
    const result = run(["--file", path]);
    expect(result.code).toBe(0);
    expect(result.stderr).toBe("");
    const report = JSON.parse(result.stdout) as {
      v: string;
      offline: boolean;
      retry: string;
      newPaidRequest: boolean;
      jobs: { finished: boolean; paidTo: string; paidRaw: string }[];
    };
    expect(report).toMatchObject({
      v: "job-reconciliation/1",
      offline: true,
      retry: "not_inferred",
      newPaidRequest: false,
    });
    expect(report.jobs[0]).toMatchObject({ finished: true, paidTo: "miner", paidRaw: "50" });
    expect(result.stdout).not.toContain("SAFE_TO_RETRY");
    expect(result.stdout).not.toContain(dir);

    const numeric = settled.replace('"escrow":"50"', '"escrow":50');
    const numberPath = writeJob(dir, numeric);
    const refused = run(["--file", numberPath]);
    expect(refused.code).toBe(0);
    expect(refused.stdout).not.toContain('"paidRaw": "0"');
    expect(refused.stdout).not.toContain('"paidRaw":0');
    const row = JSON.parse(refused.stdout) as { jobs: { paidRaw: null; finished: boolean }[] };
    expect(row.jobs[0]).toMatchObject({ paidRaw: null, finished: false });
  });

  it("refuses an oversized saved file with the bounded line and no path", () => {
    const dir = scratch("reconcile-bound-");
    const path = writeJob(dir, `{${" ".repeat(65536)}`);
    const result = run(["--file", path]);
    expect(result.code).toBe(2);
    expect(result.stdout).toBe("");
    expect(result.stderr).toBe(BOUNDED_JSON_REFUSAL + "\n");
    expect(result.stderr).not.toContain(dir);
    expect(result.stderr).not.toContain(path);
  });

  it("refuses a document of the wrong schema without printing the path", () => {
    const dir = scratch("reconcile-schema-");
    const path = writeJob(dir, '{"v":"other","jobs":[]}\n');
    const result = run(["--file", path]);
    expect(result.code).toBe(2);
    expect(result.stdout).toBe("");
    expect(result.stderr).toBe("reconcile-jobs: schema\n");
    expect(result.stderr).not.toContain(dir);
  });

  it("reads a version 3 file with --file, by its own reader, and never a version 2 file", () => {
    const dir = scratch("reconcile-v3-");
    const document = documentOf(job(settlement()), job(REFUND, { id: "job-2" }));
    const result = reconcileV3(document);
    if (!result.ok) throw new Error(result.problem);
    expect(result.report.jobs.map(({ paidRaw }) => paidRaw)).toEqual(["40", "50"]);
    expect(run(["--file", writeJob(dir, JSON.stringify(document))])).toEqual({ code: 0, stdout: JSON.stringify(result.report, null, 2) + "\n", stderr: "" });
    const refused = { code: 2, stdout: "", stderr: "reconcile-jobs: schema\n" };
    for (const wrong of [{ ...document, rail: "flop" }, { v: "job-reconciliation/2", jobs: [job([], { rail: "flop" })] }, { v: ["job-reconciliation/3"], jobs: [] }, null, []]) {
      expect(run(["--file", writeJob(dir, JSON.stringify(wrong))]), JSON.stringify(wrong)).toEqual(refused);
    }
    expect(run(["--cases", writeJob(dir, JSON.stringify(document)), "--out", join(dir, "out")])).toEqual(refused);
    expect(readdirSync(dir)).toEqual(["saved.json"]);
  });

  it("writes eighteen versioned cards and 90 second replay fixtures", () => {
    const dir = scratch("reconcile-cases-");
    const out = join(dir, "out");
    const started = Date.now();
    const result = run(["--cases", CASES, "--out", out]);
    expect(result.code).toBe(0);
    expect(result.stderr).toBe("");
    expect(result.stdout).toBe("cases 18\n");
    const names = readdirSync(out).sort();
    expect(names).toHaveLength(54);
    for (let n = 1; n <= 18; n += 1) {
      const id = "GS-" + String(n).padStart(2, "0");
      const report = JSON.parse(readFileSync(join(out, id + ".json"), "utf8")) as {
        v: string;
        retry: string;
        newPaidRequest: boolean;
      };
      const replay = JSON.parse(readFileSync(join(out, id + ".replay.json"), "utf8")) as {
        v: string;
        budgetSeconds: number;
        networkCalls: number;
        offline: boolean;
      };
      const card = readFileSync(join(out, id + ".md"), "utf8");
      expect(report.v).toBe("job-case/1");
      expect(report.retry).toBe("not_inferred");
      expect(report.newPaidRequest).toBe(false);
      expect(replay).toMatchObject({ v: "job-replay/1", budgetSeconds: 90, networkCalls: 0, offline: true });
      expect(card).not.toMatch(/0x[0-9a-fA-F]{8,}/);
      expect(card).not.toContain("SAFE_TO_RETRY");
      expect(card).not.toContain("DO_NOT_RETRY");
    }
    expect(Date.now() - started).toBeLessThan(90_000);
  });
});

const REFUSED = { code: 2, stdout: "", stderr: "reconcile-jobs: schema\n" };
const UNLOADED = { code: 2, stdout: "", stderr: BOUNDED_JSON_REFUSAL + "\n" };
const MARK = "\uFEFF";

/** One settled job as text, in either version, and the name of its receipt's amount. */
const TEXTS = [
  { version: 1, text: settled, amount: '"amount":"50"', escaped: '"\\u0061mount":"50"' },
  { version: 3, text: JSON.stringify(documentOf(job(settlement()))), amount: '"minerPaid":"40"', escaped: '"miner\\u0050aid":"40"' },
] as const;

/** The text with one member given twice: first with another value, then as it was. */
function twice(text: string, member: string, first: string, last = member): string {
  if (text.split(member).length !== 2) throw new Error(`not one ${member}`);
  return text.replace(member, () => `${first},${last}`);
}

/** The repeats of one name in each kind of object. The last value is always the good one. */
function repeats({ version, text, amount, escaped }: (typeof TEXTS)[number]): [string, string][] {
  const other = amount.replace(/"\d+"$/, '"1"');
  return [
    ["top", text.replace('"jobs":', '"jobs":[],"jobs":')],
    ["version", twice(text, `"v":"job-reconciliation/${version}"`, '"v":"job-reconciliation/2"')],
    ["job", twice(text, '"origin":"observed"', '"origin":"asserted"')],
    ["channel", text.replace('"escrow":"50"', '"escrow":"1","escrow":"50"')],
    ["receipt", twice(text, amount, other)],
    ["escape", twice(text, amount, other, escaped)],
    ["same value", twice(text, amount, amount)],
  ];
}

describe("the text of a file given to --file", () => {
  const read = (text: string) => run(["--file", writeJob(scratch("reconcile-text-"), text)]);

  it("refuses a version 3 file that gives a name twice, as the verdict command does", () => {
    const [, saved] = TEXTS;
    expect(read(saved.text).code).toBe(0);
    for (const [name, text] of repeats(saved)) {
      expect(JSON.parse(text), name).toEqual(JSON.parse(saved.text));
      expect(read(text), name).toEqual(REFUSED);
      expect(readVerdictInput({ text, maxBytes: MAX_TOOL_JSON_BYTES }), name).toMatchObject({ ok: false, reason: "track2: file" });
    }
  });

  it("counts the last of two equal names in a version 1 file", () => {
    const [saved] = TEXTS;
    const plain = read(saved.text);
    expect(plain.code).toBe(0);
    for (const [name, text] of repeats(saved)) expect(read(text), name).toEqual(plain);
  });

  it("takes the last of two versions, so only a file that ends as version 3 is read strictly", () => {
    const [one, three] = TEXTS;
    expect(read(one.text.replace("{", '{"v":"job-reconciliation/3",'))).toEqual(read(one.text));
    expect(read(three.text.replace("{", '{"v":"job-reconciliation/1",'))).toEqual(REFUSED);
  });

  it("refuses a byte order mark in either version, each with its own line", () => {
    const [one, three] = TEXTS;
    expect(read(MARK + one.text)).toEqual(UNLOADED);
    expect(read(MARK + three.text)).toEqual(REFUSED);
    expect(read(MARK + MARK + three.text)).toEqual(UNLOADED);
    expect(read(MARK)).toEqual(UNLOADED);
  });

  it("reads a version 3 file up to the verdict command's bound and a version 1 file up to its own", () => {
    const [one, three] = TEXTS;
    for (const [saved, bound] of [[one, MAX_SAVED_JSON_BYTES], [three, MAX_TOOL_JSON_BYTES]] as const) {
      expect(read(saved.text.padEnd(bound)), `version ${saved.version}`).toEqual(read(saved.text));
      expect(read(saved.text.padEnd(bound + 1)), `version ${saved.version}`).toEqual(UNLOADED);
    }
  });

  it("holds a job for a number no double holds, and refuses a text only the strict reader refuses", () => {
    const text = JSON.stringify(documentOf(job([0])));
    const large = read(text.replace("[0]", "[1e999]"));
    expect(large).toEqual(read(text));
    expect(JSON.parse(large.stdout)).toMatchObject({ jobs: [{ hold: "unreadable" }] });
    expect(read(text.replace("[0]", '["\\ud800"]'))).toEqual(REFUSED);
  });

  it("leaves a text that names no version to the loader's line or the schema line, as before", () => {
    const deep = `${"[".repeat(65)}${"]".repeat(65)}`;
    for (const { version, text } of TEXTS) {
      expect(read(text + "x"), `version ${version}`).toEqual(UNLOADED);
      expect(read(text.replace(/"events":\[/, `"events":[${deep},`)), `version ${version}`).toEqual(UNLOADED);
      expect(read(text.slice(0, -1)), `version ${version}`).toEqual(REFUSED);
    }
  });
});
