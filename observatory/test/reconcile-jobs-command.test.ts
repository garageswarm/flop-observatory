import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { BOUNDED_JSON_REFUSAL } from "../scripts/bounded-json.mjs";
import { runReconcileJobs } from "../scripts/reconcile-jobs.mjs";
import { reconcileDocument } from "../src/job-reconcile.js";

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
