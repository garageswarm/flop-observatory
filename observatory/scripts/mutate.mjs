#!/usr/bin/env node
// Mutation check: proves the tests catch the failures they claim to catch.
//
// Each mutants/<module>.json is an array of
//   { "id", "file", "find", "replace", "test", "why" }
// with "file" and "test" relative to the observatory package. "test" is a vitest file, or an
// end to end check script (scripts/*.mjs that prints a JSON array of {check, outcome}), which the
// runner runs on a fresh build of the copy: the command line and the MCP binary are mutated
// that way, since no unit test drives them.
//
// 1. Copy the repo layout the tests read into one temp directory: every file git tracks, in the
//    observatory package and its sibling folders (interfaces/, imd-flop/ and the rest), and
//    nothing untracked (scripts/tracked.mjs). node_modules is linked, not copied. If the copy
//    cannot be made, the report says "setup-failed" and nothing else runs.
// 2. Control: run every named test file in that copy, unmutated. Every file must pass. If the
//    control fails, no kill counts, because a failure could come from the copy, not the mutant.
// 3. Each mutant: apply the one exact replacement ("find" must occur exactly once), run the named
//    test file with the JSON reporter, then restore the file. "killed" means at least one test
//    failed, or the read-only harness failed the file for a leftover attempt. A file that fails
//    only to load (a syntax error, a missing file) is "load-error", never a kill.
// 4. Control again, to prove every file was restored.
//
// Usage: node scripts/mutate.mjs [mutants/escrow.json ...]   (default: all mutants/*.json)
// Prints one JSON object. Exit 1 if a control fails, any mutant is not killed, or there are none.
// When the result is not a pass, it also writes to stderr why, in at most 20 lines
// (scripts/mutate-why.mjs), so the check's log shows the cause without the evidence folder.
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep, win32 } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  BOUNDED_JSON_REFUSAL,
  BoundedJsonRefusal,
  loadBoundedJson,
  MAX_TOOL_JSON_BYTES,
  parseBoundedJson,
} from "./bounded-json.mjs";
import { firstFailingOf, whyNotPass } from "./mutate-why.mjs";
import { copyTracked } from "./tracked.mjs";

const pkg = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const repo = dirname(pkg);
const pkgName = basename(pkg);
const HARNESS_ERROR = /unexpected network, write, sign or spend attempts/;
const TIMEOUT_MS = 180_000;

let work = "";
let copy = "";
let copyPkg = pkg;
const clean = (s) => {
  let out = String(s ?? "");
  if (copy) out = out.split(copy).join("<copy>");
  if (work) out = out.split(work).join("<work>");
  return out;
};

/** Runs vitest on the given test files in the copy. Returns a summary built from the JSON report. */
function runVitest(tests, label) {
  const out = join(work, `${label}.json`);
  rmSync(out, { force: true });
  const r = spawnSync("npx", ["--no-install", "vitest", "run", ...tests, "--reporter=json", `--outputFile=${out}`], {
    cwd: copyPkg,
    encoding: "utf8",
    timeout: TIMEOUT_MS,
    env: { ...process.env, OBS_ATTEMPTS_FILE: "" },
  });
  const tail = clean(((r.stdout ?? "") + (r.stderr ?? "")).split("\n").slice(-8).join("\n"));
  if (r.error && r.error.code === "ETIMEDOUT") return { exit: null, timeout: true, files: [], tail };
  let report = null;
  try {
    if (existsSync(out)) report = loadBoundedJson(out, { maxBytes: MAX_TOOL_JSON_BYTES });
  } catch (e) {
    if (e instanceof BoundedJsonRefusal) {
      rmSync(work, { recursive: true, force: true });
      process.stderr.write(`${BOUNDED_JSON_REFUSAL}\n`);
      process.exit(2);
    }
    report = null;
  }
  if (!report) return { exit: r.status, files: [], noReport: true, tail };
  const perFile = (report.testResults ?? []).map((f) => {
    const asserts = f.assertionResults ?? [];
    const failed = asserts.filter((a) => a.status === "failed");
    return {
      file: relative(copyPkg, f.name),
      status: f.status,
      tests: asserts.length,
      failed: failed.map((a) => a.fullName ?? a.title),
      firstFailure: clean((failed[0]?.failureMessages?.[0] ?? "").split("\n")[0]).slice(0, 240),
      message: clean(f.message ?? "").split("\n")[0].slice(0, 240),
    };
  });
  return { exit: r.status, files: perFile, tail };
}

const isScript = (t) => t.startsWith("scripts/") && t.endsWith(".mjs");

/** Builds the copy and runs one end to end check script. Same summary shape as runVitest. */
function runScript(test) {
  const build = spawnSync("npx", ["--no-install", "tsc", "-p", "tsconfig.json"], { cwd: copyPkg, encoding: "utf8", timeout: TIMEOUT_MS });
  if (build.status !== 0) {
    const tail = clean(((build.stdout ?? "") + (build.stderr ?? "")).split("\n").slice(-8).join("\n"));
    return { exit: build.status, files: [{ file: test, status: "failed", tests: 0, failed: [], firstFailure: "", message: `build failed: ${tail}` }], tail };
  }
  const r = spawnSync("node", [test], { cwd: copyPkg, encoding: "utf8", timeout: TIMEOUT_MS });
  const tail = clean(((r.stdout ?? "") + (r.stderr ?? "")).split("\n").slice(-8).join("\n"));
  if (r.error && r.error.code === "ETIMEDOUT") return { exit: null, timeout: true, files: [], tail };
  let checks = null;
  try {
    checks = parseBoundedJson(r.stdout, { maxBytes: MAX_TOOL_JSON_BYTES });
  } catch (e) {
    if (e instanceof BoundedJsonRefusal) {
      rmSync(work, { recursive: true, force: true });
      process.stderr.write(`${BOUNDED_JSON_REFUSAL}\n`);
      process.exit(2);
    }
    checks = null;
  }
  if (!Array.isArray(checks) || checks.length === 0) return { exit: r.status, files: [], noReport: true, tail };
  const failed = checks.filter((c) => c.outcome !== "pass");
  return {
    exit: r.status,
    files: [
      {
        file: test,
        status: failed.length === 0 && r.status === 0 ? "passed" : "failed",
        tests: checks.length,
        failed: failed.map((c) => c.check),
        firstFailure: clean(String(failed[0]?.stderr ?? "")).slice(0, 240),
        message: "",
      },
    ],
    tail,
  };
}

/** Runs vitest on the vitest files and each script on its own, and merges the per-file results. */
function runTests(tests, label) {
  const unit = tests.filter((t) => !isScript(t));
  const runs = [...(unit.length ? [runVitest(unit, label)] : []), ...tests.filter(isScript).map((t) => runScript(t))];
  return {
    exit: runs.every((x) => x.exit === 0) ? 0 : (runs.find((x) => x.exit !== 0)?.exit ?? null),
    timeout: runs.some((x) => x.timeout),
    noReport: runs.some((x) => x.noReport),
    files: runs.flatMap((x) => x.files),
    tail: runs.map((x) => x.tail).join("\n"),
  };
}

export function insidePackage(target, root = copyPkg) {
  const child = relative(root, target);
  return child !== "" && child !== ".." && !child.startsWith(".." + sep) && !isAbsolute(child);
}

export function mutationTarget(file, root = copyPkg) {
  const lexicalPath = resolve(root, file);
  if (isAbsolute(file) || win32.isAbsolute(file) || !insidePackage(lexicalPath, root)) {
    return { error: "file must stay inside the copied package" };
  }

  let target;
  try {
    target = realpathSync(lexicalPath);
  } catch {
    return { error: "file not found" };
  }
  return insidePackage(target, root) ? { target } : { error: "file must stay inside the copied package" };
}

export function mutationTestTarget(test, root = copyPkg) {
  const lexicalPath = resolve(root, test);
  if (isAbsolute(test) || win32.isAbsolute(test) || !insidePackage(lexicalPath, root)) {
    return { error: "test file must stay inside the copied package" };
  }

  let target;
  try {
    target = realpathSync(lexicalPath);
  } catch {
    return { error: "test file not found" };
  }
  return insidePackage(target, root) ? { target } : { error: "test file must stay inside the copied package" };
}

function setup() {
  const copied = copyTracked(repo, copy);
  symlinkSync(join(pkg, "node_modules"), join(copyPkg, "node_modules"));
  return copied;
}

/** Runs a control. Its report goes to stdout as it is; the first failing test, to stderr only. */
function control(tests, label) {
  const run = runTests(tests, label);
  const missing = tests.filter((t) => !run.files.some((f) => f.file === t));
  const failing = run.files.filter((f) => f.status !== "passed" || f.failed.length > 0 || f.tests === 0);
  // A control that ran no test file shows nothing passing, so it fails.
  const pass = tests.length > 0 && !run.timeout && !run.noReport && run.exit === 0 && missing.length === 0 && failing.length === 0;
  const report = {
    outcome: pass ? "control-pass" : "control-fail",
    exit: run.exit,
    files: run.files.map((f) => ({ file: f.file, status: f.status, tests: f.tests, failed: f.failed.length })),
    missing,
    detail: pass ? undefined : failing.map((f) => `${f.file}: ${f.firstFailure || f.message}`).concat(run.timeout ? ["timeout"] : [], run.noReport ? [run.tail] : []),
  };
  return { report, firstFailing: pass ? undefined : firstFailingOf(run, failing, missing) };
}

export function runMutateCli(args = process.argv.slice(2)) {
const files = args.length
  ? args
  : readdirSync(join(pkg, "mutants"))
      .filter((f) => f.endsWith(".json"))
      .sort()
      .map((f) => join("mutants", f));
work = realpathSync(mkdtempSync(join(tmpdir(), "obs-mutate-")));
copy = join(work, "repo");
copyPkg = join(copy, pkgName);
const mutants = [];
const problems = [];
const ids = new Set();
for (const f of files) {
  let list;
  try {
    list = loadBoundedJson(resolve(pkg, f), { maxBytes: MAX_TOOL_JSON_BYTES });
  } catch (error) {
    if (error instanceof BoundedJsonRefusal) {
      rmSync(work, { recursive: true, force: true });
      process.stderr.write(`${BOUNDED_JSON_REFUSAL}\n`);
      process.exit(2);
    }
    throw error;
  }
  for (const m of list) {
    // "replace" may be empty (a deletion); everything else must be a non-empty string.
    const bad = ["id", "file", "find", "replace", "test", "why"].filter((k) => typeof m[k] !== "string" || (m[k] === "" && k !== "replace"));
    if (bad.length) problems.push({ id: m.id ?? null, source: f, outcome: "invalid", detail: `missing ${bad.join(", ")}` });
    else if (ids.has(m.id)) problems.push({ id: m.id, source: f, outcome: "invalid", detail: "duplicate id" });
    else mutants.push({ ...m, source: f });
    if (typeof m.id === "string") ids.add(m.id);
  }
}

const results = [...problems];
let bad = problems.length;
// A run that tests nothing proves nothing (L9): no mutants at all fails.
if (mutants.length === 0) {
  results.push({ id: null, source: files.join(", ") || null, outcome: "no-mutants", detail: "the mutant files hold no mutant" });
  bad++;
}
let before = null;
let after = null;
const firstFailing = {};
let copied = null;
let setupFailure = null;
try {
  try {
    copied = setup();
  } catch (e) {
    setupFailure = e instanceof Error ? e.message : String(e);
  }
  if (setupFailure !== null) {
    bad++;
    throw new Error("setup failed");
  }
  // A mutant naming a test file outside the copied package or missing on disk is reported invalid
  // below; the control runs only confined test files inside copyPkg.
  const tests = [...new Set(mutants.map((m) => m.test))].filter((t) => !mutationTestTarget(t, copyPkg).error).sort();
  ({ report: before, firstFailing: firstFailing.before } = control(tests, "control-before"));
  if (before.outcome !== "control-pass") bad++;
  for (const m of mutants) {
    const base = { id: m.id, source: m.source, file: m.file, test: m.test, why: m.why };
    const { target, error } = mutationTarget(m.file, copyPkg);
    if (error) {
      results.push({ ...base, outcome: "invalid", detail: error });
      bad++;
      continue;
    }
    const { error: testError } = mutationTestTarget(m.test, copyPkg);
    if (testError) {
      results.push({ ...base, outcome: "invalid", detail: testError });
      bad++;
      continue;
    }
    const original = readFileSync(target, "utf8");
    const count = original.split(m.find).length - 1;
    if (count !== 1) {
      results.push({ ...base, outcome: "invalid", detail: `find matches ${count} times` });
      bad++;
      continue;
    }
    let run;
    try {
      // A function replacer, so "$&" and its kin in a mutant are written as they are, never substituted.
      writeFileSync(target, original.replace(m.find, () => m.replace));
      run = runTests([m.test], "mutant");
    } finally {
      writeFileSync(target, original);
    }
    const file = run.files.find((x) => x.file === m.test);
    let outcome;
    let detail;
    if (run.timeout) {
      outcome = "timeout";
      detail = `no result within ${TIMEOUT_MS / 1000}s`;
    } else if (!file) {
      outcome = "error";
      detail = run.tail;
    } else if (file.failed.length > 0) {
      outcome = "killed";
    } else if (file.status === "failed" && HARNESS_ERROR.test(file.message)) {
      outcome = "killed";
      detail = "the read-only harness failed the file for a leftover attempt";
    } else if (file.status === "failed") {
      outcome = "load-error";
      detail = file.message;
    } else {
      outcome = "survived";
    }
    if (outcome !== "killed") bad++;
    results.push({
      ...base,
      outcome,
      exit: run.exit,
      caught_by: outcome === "killed" ? file.failed.slice(0, 3) : undefined,
      first_failure: outcome === "killed" ? file.firstFailure || undefined : undefined,
      detail,
    });
  }
  ({ report: after, firstFailing: firstFailing.after } = control(tests, "control-after"));
  if (after.outcome !== "control-pass") bad++;
} catch (e) {
  if (setupFailure === null) throw e;
} finally {
  rmSync(work, { recursive: true, force: true });
}

const count = (o) => results.filter((r) => r.outcome === o).length;
const summary = {
  mutants: results.filter((r) => r.outcome !== "no-mutants").length,
  killed: count("killed"),
  survived: count("survived"),
  load_error: count("load-error"),
  invalid: count("invalid"),
  other: results.length - count("killed") - count("survived") - count("load-error") - count("invalid"),
  setup: setupFailure === null ? "setup-pass" : "setup-failed",
  control_before: before?.outcome ?? "not-run",
  control_after: after?.outcome ?? "not-run",
};
const copyReport = setupFailure === null ? { outcome: "setup-pass", ...copied } : { outcome: "setup-failed", detail: clean(setupFailure) };
const doc = { copy: copyReport, control_before: before, control_after: after, summary, results };
console.log(JSON.stringify(doc, null, 2));
if (bad) for (const line of whyNotPass(doc, firstFailing)) console.error(line);
// exitCode, not exit(): a caller may read this report through a pipe, where a write is
// asynchronous and exit() could cut it short.
process.exitCode = bad ? 1 : 0;
return doc;
}

const invokedMutate = process.argv[1];
if (invokedMutate !== undefined && import.meta.url === pathToFileURL(resolve(invokedMutate)).href) {
  runMutateCli();
}
