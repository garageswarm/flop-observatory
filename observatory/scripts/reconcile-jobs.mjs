// Offline command for saved job reconciliation and stated case projections.
// It reads one local JSON file. It does not open a network connection.
// --file takes a job-reconciliation/1 or job-reconciliation/3 document. --cases takes job-cases/1 only.
// A version 3 file is read as scripts/verdict-envelopes.mjs reads it: by the strict reader, with the
// same byte bound. A version 1 file keeps the loader it always had, where the last of two equal names counts.

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { BOUNDED_JSON_REFUSAL, BoundedJsonRefusal, MAX_TOOL_JSON_BYTES, loadBoundedJson, parseBoundedJson, readBoundedText } from "./bounded-json.mjs";
import { isMain } from "./is-main.mjs";
import { reconcileDocument } from "../dist/job-reconcile.js";
import { JOB_SCHEMA_V3, reconcileV3 } from "../dist/job-v3.js";
import { projectCases } from "../dist/job-case.js";
import { readStrictJson } from "../dist/strict-json.js";

function usage(stderr) {
  stderr.write("Usage: node scripts/reconcile-jobs.mjs --file <saved.json>\n");
  stderr.write("       node scripts/reconcile-jobs.mjs --cases <cases.json> --out <directory>\n");
}

function parseArgs(args) {
  let file;
  let cases;
  let out;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    const value = args[index + 1];
    if ((arg === "--file" || arg === "--cases" || arg === "--out") && (value === undefined || value.startsWith("--"))) {
      return null;
    }
    if (arg === "--file" && file === undefined) {
      file = value;
      index += 1;
    } else if (arg === "--cases" && cases === undefined) {
      cases = value;
      index += 1;
    } else if (arg === "--out" && out === undefined) {
      out = value;
      index += 1;
    } else {
      return null;
    }
  }
  if (file !== undefined && cases === undefined && out === undefined) return { mode: "file", file };
  if (file === undefined && cases !== undefined && out !== undefined) return { mode: "cases", cases, out };
  return null;
}

/** The version a text names, or null when the loader's own parser cannot read it. A byte order mark hides no version. */
function versionOf(text) {
  try {
    const body = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
    return parseBoundedJson(body, { maxBytes: MAX_TOOL_JSON_BYTES }).v;
  } catch {
    return null;
  }
}

/** Reads the file once, and its version decides the reader. What is not version 3 goes to the version 1 reader, which refuses what it does not know. */
function reconcileFile(path) {
  const text = readBoundedText(path, { maxBytes: MAX_TOOL_JSON_BYTES, keepMark: true });
  if (versionOf(text) !== JOB_SCHEMA_V3) return reconcileDocument(parseBoundedJson(text));
  const read = readStrictJson(text, MAX_TOOL_JSON_BYTES, "unread");
  return read.ok ? reconcileV3(read.value) : { ok: false, problem: "schema" };
}

function withoutExpected(doc) {
  if (!doc || typeof doc !== "object" || !Array.isArray(doc.cases)) return doc;
  return {
    v: doc.v,
    cases: doc.cases.map((item) => {
      if (!item || typeof item !== "object") return item;
      return {
        id: item.id,
        title: item.title,
        kind: item.kind,
        input: item.input,
      };
    }),
  };
}

function writeCases(dir, bundles) {
  mkdirSync(dir, { recursive: true });
  for (const bundle of bundles) {
    const id = bundle.report.caseId;
    if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/.test(id)) return false;
    writeFileSync(join(dir, id + ".json"), JSON.stringify(bundle.report, null, 2) + "\n");
    writeFileSync(join(dir, id + ".md"), bundle.markdown);
    writeFileSync(join(dir, id + ".replay.json"), JSON.stringify(bundle.replay, null, 2) + "\n");
  }
  return true;
}

export function runReconcileJobs(args, stdout, stderr) {
  if (args.length === 0) {
    usage(stderr);
    return 2;
  }
  const options = parseArgs(args);
  if (options === null) {
    usage(stderr);
    return 2;
  }
  try {
    if (options.mode === "file") {
      const report = reconcileFile(options.file);
      if (!report.ok) {
        stderr.write("reconcile-jobs: " + report.problem + "\n");
        return 2;
      }
      stdout.write(JSON.stringify(report.report, null, 2) + "\n");
      return 0;
    }
    const projected = projectCases(withoutExpected(loadBoundedJson(options.cases)));
    if (!projected.ok) {
      stderr.write("reconcile-jobs: " + projected.problem + "\n");
      return 2;
    }
    if (!writeCases(options.out, projected.bundles)) {
      stderr.write("reconcile-jobs: schema\n");
      return 2;
    }
    stdout.write("cases " + String(projected.bundles.length) + "\n");
    return 0;
  } catch (error) {
    if (error instanceof BoundedJsonRefusal || (error && error.name === "BoundedJsonRefusal")) {
      stderr.write(BOUNDED_JSON_REFUSAL + "\n");
      return 2;
    }
    stderr.write("reconcile-jobs: schema\n");
    return 2;
  }
}

if (isMain(import.meta.url)) {
  process.exitCode = runReconcileJobs(process.argv.slice(2), process.stdout, process.stderr);
}
