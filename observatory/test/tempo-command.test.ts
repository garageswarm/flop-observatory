import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { BOUNDED_JSON_REFUSAL, MAX_SAVED_JSON_BYTES, MAX_TOOL_JSON_BYTES } from "../scripts/bounded-json.mjs";
import { runTempoJobs } from "../scripts/tempo-jobs.mjs";

// The command, run in process with captured output; it warns on every run.
const WARNING = "warning: replay across files is not checked\n";
const USAGE =
  "Usage: node scripts/tempo-jobs.mjs --config <config.json> --evidence <tempo-evidence.json>\n" +
  "       node scripts/tempo-jobs.mjs --config <config.json> --document <job-reconciliation-2.json>\n";
const LOADER = BOUNDED_JSON_REFUSAL + "\n";
const dir = mkdtempSync(join(tmpdir(), "tempo-command-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const H1 = "0x" + "a1".repeat(32);

function write(name: string, text: string | Uint8Array): string {
  const path = join(dir, name);
  writeFileSync(path, text);
  return path;
}

function run(args: string[]) {
  let stdout = "";
  let stderr = "";
  const status = runTempoJobs(
    [...args],
    { write: (chunk: string) => { stdout += chunk; } },
    { write: (chunk: string) => { stderr += chunk; } },
  );
  return { status, stdout, stderr };
}

const refusal = (line: string) => ({ status: 2, stdout: "", stderr: WARNING + line });
const problem = (name: string) => refusal("tempo-jobs: " + name + "\n");

const receipt = Buffer.from(JSON.stringify({ method: "tempo", reference: H1, status: "success", timestamp: "t" })).toString("base64url");
const CONFIG = JSON.stringify({ chainId: "1" });
const EVIDENCE = JSON.stringify({ v: "tempo-evidence/1", records: [{ job: "j1", intent: "charge", credentialType: "transaction", receipt }] });
const job = (id: string, rail = "tempo") => ({ id, rail, origin: "observed", events: [] });
const documentOf = (jobs: unknown[]): string => JSON.stringify({ v: "job-reconciliation/2", jobs });
const DOCUMENT = documentOf([{ ...job("d1"), events: [{ kind: "proof" }] }]);

const config = write("config.json", CONFIG);
const evidence = write("evidence.json", EVIDENCE);
const direct = write("document.json", DOCUMENT);
const absent = join(dir, "absent.json");

const withEvidence = (path: string, configPath = config) => run(["--config", configPath, "--evidence", path]);
const withDocument = (path: string, configPath = config) => run(["--config", configPath, "--document", path]);
const pad = (text: string, total: number): string => text + " ".repeat(total - new TextEncoder().encode(text).length);

describe("the tempo command", () => {
  it("prints the report on standard output, the warning once on standard error, and exits 0", () => {
    const row = { rail: "tempo", paidTo: null, paidRaw: null, terminal: null, hold: null, needsChecking: true, state: null };
    const envelope = { v: "job-reconciliation/2", offline: true, retry: "not_inferred", newPaidRequest: false };
    const unknown = { finished: "UNKNOWN", paidTo: "UNKNOWN", paidRaw: "UNKNOWN", terminal: "UNKNOWN" };
    const one = withEvidence(evidence);
    expect({ ...one, stdout: JSON.parse(one.stdout) as unknown }).toEqual({ status: 0, stderr: WARNING, stdout: { ...envelope, jobs: [{ ...row, ...unknown, id: "j1", checkReason: "finality" }] } });
    const two = withDocument(direct);
    expect({ ...two, stdout: JSON.parse(two.stdout) as unknown }).toEqual({ status: 0, stderr: WARNING, stdout: { ...envelope, jobs: [{ ...row, id: "d1", finished: false, checkReason: "proof-no-payment" }] } });
    expect(one.stdout.endsWith("}\n")).toBe(true);
    expect(run(["--evidence", evidence, "--config", config])).toEqual(one);
    expect(run(["--document", direct, "--config", config])).toEqual(two);
  });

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
    for (const args of cases) expect(run(args), JSON.stringify(args)).toEqual(refusal(USAGE));
  });

  it("names the file that cannot be opened: config first, then file or schema", () => {
    const missing = [absent, join(dir, "no-folder", "x.json"), join(config, "x.json"), "-x-absent.json"];
    for (const path of missing) {
      expect(withEvidence(path), path).toEqual(problem("file"));
      expect(withDocument(path), path).toEqual(problem("schema"));
      for (const other of [evidence, absent, write("bad.json", "{")]) {
        expect(withEvidence(other, path), path).toEqual(problem("config"));
        expect(withDocument(other, path), path).toEqual(problem("config"));
      }
    }
  });

  it("prints the loader's own line for each file it finds and refuses", () => {
    const linked = join(dir, "linked.json");
    symlinkSync(config, linked);
    const folder = join(dir, "folder.json");
    mkdirSync(folder);
    const closed = write("closed.json", CONFIG);
    chmodSync(closed, 0);
    const refused = [write("bom.json", "\ufeff" + CONFIG), write("utf8.json", new Uint8Array([0x7b, 0xff, 0x7d])), closed, linked, folder, ""];
    for (const path of refused) {
      expect(withEvidence(path), path).toEqual(refusal(LOADER));
      expect(withDocument(path), path).toEqual(refusal(LOADER));
      for (const other of [evidence, absent]) expect(withEvidence(other, path), path).toEqual(refusal(LOADER));
    }
  });

  it("orders the faults of two files", () => {
    const badText = write("config-repeated.json", '{"chainId":"1","chainId":"1"}');
    const deep = write("config-deep.json", '{"chainId":' + "[".repeat(64) + "]".repeat(64) + "}");
    const badValue = write("config-value.json", '{"chainId":"0"}');
    const badFile = write("evidence-bad.json", JSON.stringify({ v: "tempo-evidence/1", records: [null] }));
    const badDocument = write("document-bad.json", '{"v":"job-reconciliation/2","jobs":[],"\\u006aobs":[]}');
    const bom = write("other-bom.json", "\ufeff{}");
    for (const text of [badText, deep]) {
      for (const other of [evidence, badFile, absent, bom]) expect(withEvidence(other, text)).toEqual(problem("config"));
      for (const other of [direct, badDocument, absent, bom]) expect(withDocument(other, text)).toEqual(problem("config"));
    }
    expect(withEvidence(badFile)).toEqual(problem("file"));
    expect(withDocument(badDocument)).toEqual(problem("schema"));
    expect(withEvidence(evidence, badValue)).toEqual(problem("config"));
    expect(withEvidence(badFile, badValue)).toEqual(problem("file"));
    expect(withEvidence(absent, badValue)).toEqual(problem("file"));
    expect(withEvidence(bom, badValue)).toEqual(refusal(LOADER));
    expect(withDocument(direct, badValue)).toEqual(problem("config"));
    expect(withDocument(badDocument, badValue)).toEqual(problem("config"));
    expect(withDocument(absent, badValue)).toEqual(problem("schema"));
    expect(withDocument(bom, badValue)).toEqual(refusal(LOADER));
    for (const wide of ['{"chainId":4217}', '{"chainId":1e999}', '{"chainId":"1","x":1e999}']) expect(withEvidence(evidence, write("config-number.json", wide))).toEqual(problem("config"));
  });

  it("reads the evidence file and the document up to MAX_TOOL_JSON_BYTES and the configuration up to MAX_SAVED_JSON_BYTES", () => {
    expect(withEvidence(write("evidence-at.json", pad(EVIDENCE, MAX_TOOL_JSON_BYTES)))).toEqual(withEvidence(evidence));
    expect(withEvidence(write("evidence-over.json", pad(EVIDENCE, MAX_TOOL_JSON_BYTES + 1)))).toEqual(refusal(LOADER));
    expect(withDocument(write("document-at.json", pad(DOCUMENT, MAX_TOOL_JSON_BYTES)))).toEqual(withDocument(direct));
    expect(withDocument(write("document-over.json", pad(DOCUMENT, MAX_TOOL_JSON_BYTES + 1)))).toEqual(refusal(LOADER));
    expect(withEvidence(evidence, write("config-at.json", pad(CONFIG, MAX_SAVED_JSON_BYTES)))).toEqual(withEvidence(evidence));
    expect(withEvidence(evidence, write("config-over.json", pad(CONFIG, MAX_SAVED_JSON_BYTES + 1)))).toEqual(refusal(LOADER));
  });

  it("refuses a direct document with any job whose rail is not tempo", () => {
    for (const rail of ["flop", "x402", "bitcoin"]) {
      for (const jobs of [[job("o", rail)], [job("o", rail), job("a"), job("b")], [job("a"), job("o", rail), job("b")], [job("a"), job("b"), job("o", rail)]]) {
        expect(withDocument(write("rail.json", documentOf(jobs))), rail).toEqual(problem("schema"));
      }
    }
    expect(withDocument(write("rail-ok.json", documentOf([job("a"), job("b"), job("c")]))).status).toBe(0);
  });

  it("never prints caller text, a path or a value on a refusal", () => {
    const hostile = "<b>hostile</b>";
    const bad = write("hostile.json", JSON.stringify({ v: hostile, records: [{ job: hostile }], jobs: hostile, chainId: hostile }));
    const runs = [withEvidence(bad), withDocument(bad), withEvidence(evidence, bad), withEvidence(join(dir, hostile)), run([hostile]), run(["--config", hostile, "--evidence"])];
    for (const out of runs) {
      expect(out.status).toBe(2);
      expect(out.stdout).toBe("");
      expect([USAGE, "tempo-jobs: config\n", "tempo-jobs: file\n", "tempo-jobs: schema\n"].map((line) => WARNING + line)).toContain(out.stderr);
    }
  });
});
