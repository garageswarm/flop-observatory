import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { BOUNDED_JSON_REFUSAL, MAX_SAVED_JSON_BYTES, MAX_TOOL_JSON_BYTES } from "../scripts/bounded-json.mjs";
import { runX402Jobs } from "../scripts/x402-jobs.mjs";

// The command, run in process with captured output; it warns on every run.
const WARNING = "warning: replay across files is not checked\n";
const dir = mkdtempSync(join(tmpdir(), "x402-command-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const NET = "eip155:8453";
const ASSET = "0x" + "a1".repeat(20);
const PAY = "0x" + "b2".repeat(20);
const P1 = "0x" + "c3".repeat(20);
const N1 = "0x" + "11".repeat(32);
const TX1 = "0x" + "e5".repeat(32);

function write(name: string, text: string): string {
  const path = join(dir, name);
  writeFileSync(path, text);
  return path;
}

function run(args: string[]) {
  let stdout = "";
  let stderr = "";
  const status = runX402Jobs(
    [...args],
    { write: (chunk: string) => { stdout += chunk; } },
    { write: (chunk: string) => { stderr += chunk; } },
  );
  return { status, stdout, stderr };
}

const config = write("config.json", JSON.stringify({ network: NET, asset: ASSET, payTo: PAY }));
const settleRecord = {
  job: "j1",
  kind: "settle",
  paymentPayload: {
    x402Version: 2,
    accepted: { scheme: "exact", network: NET, asset: ASSET, amount: "1000", payTo: PAY, maxTimeoutSeconds: 60, extra: {} },
    payload: { authorization: { from: P1, to: PAY, value: "1000", validAfter: "0", validBefore: "1760000000", nonce: N1 } },
  },
  settleResponse: { success: true, transaction: TX1, network: NET },
};
const evidence = write("evidence.json", JSON.stringify({ v: "x402-evidence/1", records: [settleRecord] }));

function warnedOnce(stderr: string): boolean {
  return stderr.startsWith(WARNING) && stderr.split(WARNING).length === 2;
}

describe("the x402 command", () => {
  const size = (text: string): number => new TextEncoder().encode(text).length;
  const pad = (text: string, total: number): string => text + " ".repeat(total - size(text));

  it("reads a 64 record evidence file and a document of exactly MAX_TOOL_JSON_BYTES and refuses one byte over", () => {
    const records = Array.from({ length: 64 }, (_, i) => ({
      ...settleRecord,
      job: "j" + i,
      paymentPayload: {
        ...settleRecord.paymentPayload,
        payload: { authorization: { ...settleRecord.paymentPayload.payload.authorization, nonce: "0x" + i.toString(16).padStart(64, "0") } },
      },
      settleResponse: { ...settleRecord.settleResponse, transaction: "0x" + (i + 1).toString(16).padStart(64, "0") },
    }));
    const text = JSON.stringify({ v: "x402-evidence/1", records });
    const atBound = run(["--config", config, "--evidence", write("at-bound.json", pad(text, MAX_TOOL_JSON_BYTES))]);
    expect(atBound.status).toBe(0);
    expect(atBound.stderr).toBe(WARNING);
    expect(JSON.parse(atBound.stdout).jobs.map((r: { checkReason: string }) => r.checkReason)).toEqual(Array.from({ length: 64 }, () => "finality"));
    const over = run(["--config", config, "--evidence", write("over-bound.json", pad(text, MAX_TOOL_JSON_BYTES + 1))]);
    expect(over).toEqual({ status: 2, stdout: "", stderr: WARNING + BOUNDED_JSON_REFUSAL + "\n" });
    const docText = JSON.stringify({ v: "job-reconciliation/2", jobs: [{ id: "a", rail: "x402", origin: "observed", events: [] }] });
    const docAt = run(["--config", config, "--document", write("doc-at.json", pad(docText, MAX_TOOL_JSON_BYTES))]);
    expect(docAt.status).toBe(0);
    expect(JSON.parse(docAt.stdout).jobs[0].checkReason).toBe("missing");
    const doc = write("doc-over.json", pad(docText, MAX_TOOL_JSON_BYTES + 1));
    expect(run(["--config", config, "--document", doc])).toEqual({ status: 2, stdout: "", stderr: WARNING + BOUNDED_JSON_REFUSAL + "\n" });
  });

  it("refuses a direct document with any job whose rail is not x402: exit 2, no output, the schema line", () => {
    const x402Event = { kind: "settle", pendingId: "x402:" + NET + ":" + PAY + ":0x" + "11".repeat(32), settledId: "x402:" + NET + ":0x" + "e5".repeat(32),
      amount: "1000", validAfter: "0", deadline: "4000000000", to: PAY, asset: ASSET, resourceSha256: null, settledAmount: null };
    const refusal = { status: 2, stdout: "", stderr: WARNING + "x402-jobs: schema\n" };
    const doc = (jobs: unknown[]): string => write("rail-" + JSON.stringify(jobs).length + "-" + jobs.length + ".json", JSON.stringify({ v: "job-reconciliation/2", jobs }));
    expect(run(["--config", config, "--document", doc([{ id: "f", rail: "flop", origin: "observed", events: [x402Event] }])])).toEqual(refusal);
    for (const rail of ["flop", "tempo", "bitcoin"]) {
      expect(run(["--config", config, "--document", doc([{ id: "o", rail, origin: "observed", events: [] }])]), rail).toEqual(refusal);
      for (const at of [0, 1, 2]) {
        const jobs: unknown[] = ["a", "b", "c"].map((id) => ({ id, rail: "x402", origin: "observed", events: [] }));
        jobs[at] = { id: "o" + rail, rail, origin: "observed", events: [x402Event] };
        expect(run(["--config", config, "--document", doc(jobs)]), rail + " at " + at).toEqual(refusal);
      }
    }
    const fine = run(["--config", config, "--document", doc(["a", "b", "c"].map((id) => ({ id, rail: "x402", origin: "observed", events: [] })))]);
    expect(fine.status).toBe(0);
    expect(JSON.parse(fine.stdout).jobs.map((r: { checkReason: string }) => r.checkReason)).toEqual(["missing", "missing", "missing"]);
  });

  it("keeps the configuration at MAX_SAVED_JSON_BYTES", () => {
    const text = JSON.stringify({ network: NET, asset: ASSET, payTo: PAY });
    expect(run(["--config", write("config-at.json", pad(text, MAX_SAVED_JSON_BYTES)), "--evidence", evidence]).status).toBe(0);
    expect(run(["--config", write("config-over.json", pad(text, MAX_SAVED_JSON_BYTES + 1)), "--evidence", evidence])).toEqual({
      status: 2, stdout: "", stderr: WARNING + BOUNDED_JSON_REFUSAL + "\n",
    });
  });

  it("prints the report on standard output and the warning once on standard error", () => {
    const out = run(["--config", config, "--evidence", evidence]);
    expect(out.status).toBe(0);
    expect(out.stderr).toBe(WARNING);
    expect(out.stdout).not.toContain("warning");
    const report = JSON.parse(out.stdout);
    expect(report).toMatchObject({ v: "job-reconciliation/2", offline: true, jobs: [{ id: "j1", rail: "x402", finished: "UNKNOWN", checkReason: "finality" }] });
  });

  it("reads a direct job-reconciliation/2 document as text", () => {
    const doc = write("doc.json", JSON.stringify({ v: "job-reconciliation/2", jobs: [{ id: "a", rail: "x402", origin: "observed", events: [] }] }));
    const out = run(["--config", config, "--document", doc]);
    expect(out.status).toBe(0);
    expect(warnedOnce(out.stderr)).toBe(true);
    expect(JSON.parse(out.stdout).jobs[0].checkReason).toBe("missing");
  });

  it("refuses with no output on standard output, a non zero exit and the warning once", () => {
    const repeatedConfig = write("config-repeated.json", '{"network":"eip155:0","network":"' + NET + '","asset":"' + ASSET + '","payTo":"' + PAY + '"}');
    const badConfig = write("config-bad.json", JSON.stringify({ network: "eip155:0", asset: ASSET, payTo: PAY }));
    const badFile = write("bad-evidence.json", JSON.stringify({ v: "x402-evidence/1", records: [null] }));
    const repeatedDoc = write("doc-repeated.json", '{"v":"job-reconciliation/2","jobs":[],"\\u006aobs":[]}');
    const bom = write("bom.json", "﻿" + JSON.stringify({ v: "x402-evidence/1", records: [] }));
    const cases: [string[], string][] = [
      [[], "Usage"],
      [["--config", config], "Usage"],
      [["--config", config, "--evidence", evidence, "--document", evidence], "Usage"],
      [["--config", config, "--evidence"], "Usage"],
      [["--evidence", evidence], "Usage"],
      [["--config", repeatedConfig, "--evidence", evidence], "x402-jobs: config"],
      [["--config", badConfig, "--evidence", evidence], "x402-jobs: config"],
      [["--config", config, "--evidence", badFile], "x402-jobs: file"],
      [["--config", config, "--document", repeatedDoc], "x402-jobs: schema"],
      [["--config", config, "--evidence", bom], "Refused: saved JSON file rejected by bounded loader."],
      [["--config", config, "--evidence", join(dir, "absent.json")], "x402-jobs: schema"],
    ];
    for (const [args, message] of cases) {
      const out = run(args);
      expect(out.status, args.join(" ")).toBe(2);
      expect(out.stdout, args.join(" ")).toBe("");
      expect(warnedOnce(out.stderr), args.join(" ") + out.stderr).toBe(true);
      expect(out.stderr, args.join(" ")).toContain(message);
    }
  });

  const USAGE =
    "Usage: node scripts/x402-jobs.mjs --config <config.json> --evidence <x402-evidence.json>\n" +
    "       node scripts/x402-jobs.mjs --config <config.json> --document <job-reconciliation-2.json>\n";
  const absent = join(dir, "absent.json");

  it("answers every usage error with the warning and the two usage lines, and opens no file", () => {
    // The paths are absent, so a command that opened one would print a refusal line instead.
    const c = ["--config", absent];
    const e = ["--evidence", absent];
    const d = ["--document", absent];
    const cases: string[][] = [
      [], c, e, d, [...e, ...d], [...c, ...e, ...d], [...c, ...d, ...e], [...c, ...c, ...e], [...c, ...e, ...e], [...c, ...d, ...d],
      ["--config"], [...c, "--evidence"], [...c, "--document"], [...e, "--config"], ["--config", "--evidence", absent], [...c, "--evidence", "--document"],
      [...c, ...e, "extra"], ["extra", ...c, ...e], [...c, ...e, "--verbose", "1"], [...c, "--Evidence", absent], ["--config=" + absent, ...e],
      [...c, "--evidence=" + absent], ["--help"], ["-h"], [...c, ...e, "--help"], [...c, ...e, "-h"],
    ];
    for (const args of cases) expect(run(args), JSON.stringify(args)).toEqual({ status: 2, stdout: "", stderr: WARNING + USAGE });
    for (const args of [[...c, ...e], [...e, ...c], [...c, ...d], [...d, ...c]]) {
      expect(run(args), JSON.stringify(args)).toEqual({ status: 2, stdout: "", stderr: WARNING + "x402-jobs: schema\n" });
    }
  });

  it("takes the two flags in either order", () => {
    const want = run(["--config", config, "--evidence", evidence]);
    expect(want.status).toBe(0);
    expect(run(["--evidence", evidence, "--config", config])).toEqual(want);
  });
});
