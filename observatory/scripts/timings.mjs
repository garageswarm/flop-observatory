#!/usr/bin/env node
// timings.json for one run of the check: the commit, the machine node reports, and for each test
// file its duration and its counts, read from vitest's own JSON result of that run (vitest.json,
// which the test step writes beside its log). CHK-1.
//
// Usage: node scripts/timings.mjs <vitest.json> <timings.json> <source_sha> [<vitest config>]
// Called by scripts/check-lib.sh (check_write_timings) after the last step, outside every step, so
// no step's log changes. Offline: it reads two files and writes one. timings.json sits in the run
// folder beside report.txt and is listed in SHA256SUMS like every other file there. It is not in
// outputs/, so the outputs digest, which is taken over outputs/ alone, never sees it: durations
// differ from run to run.
//
// Fields:
//   source_sha          the commit, as report.txt has it
//   node, platform, arch   process.version, os.platform(), os.arch() of the node that wrote this file
//   cores_node_reports  os.availableParallelism() (os.cpus().length where that is missing)
//   workers             null: neither vitest's config nor its result says how many workers it ran
//                       with, so the number is not claimed; workers_source says so
//   files[]             one per test file, sorted by path (code unit order, so two runs on one
//                       commit compare line by line): path (from the package root), duration_ms
//                       (the file's last test end minus its first test start, as vitest's JSON
//                       reporter gives them: it leaves out collection and set up), and passed,
//                       failed, skipped, todo (the file's tests, by status)
// A test status vitest has but this file does not know, a missing time, or a config that sets
// workers (which this file does not read) is an error: a number is never guessed, and the report
// then says `timings: none`.
import { writeFileSync } from "node:fs";
import os from "node:os";
import { dirname, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  BOUNDED_JSON_REFUSAL,
  BoundedJsonRefusal,
  loadBoundedJson,
  MAX_TOOL_JSON_BYTES,
  readBoundedText,
} from "./bounded-json.mjs";

const PKG = resolve(dirname(fileURLToPath(import.meta.url)), "..");
/** A vitest config that names any of these sets how many workers run: this writer does not read it. */
export const WORKER_KEYS = /\b(maxWorkers|minWorkers|maxThreads|minThreads|maxForks|minForks|poolOptions|fileParallelism)\b/;
/** The test statuses it counts, in the order each file's counts are written. */
export const COUNTED = ["passed", "failed", "skipped", "todo"];
export const WORKERS_SOURCE = "not given: the vitest config sets none and the vitest result does not say; cores_node_reports is what node reports, not what vitest ran with";

/** The machine facts, from what node itself reports. */
export function machine() {
  return {
    node: process.version,
    platform: os.platform(),
    arch: os.arch(),
    cores_node_reports: typeof os.availableParallelism === "function" ? os.availableParallelism() : os.cpus().length,
  };
}

/**
 * The timings of one vitest JSON result. Throws an Error that says why when it cannot give one.
 * @param {any} result      vitest's JSON result (parsed)
 * @param {{ pkg?: string, sourceSha: string, config: string, machine?: ReturnType<typeof machine> }} given
 * @returns {{ source_sha: string, node: string, platform: string, arch: string, cores_node_reports: number, workers: null, workers_source: string, files: { path: string, duration_ms: number, passed: number, failed: number, skipped: number, todo: number }[] }}
 */
export function timingsOf(result, { pkg = PKG, sourceSha, config, machine: facts = machine() }) {
  if (typeof sourceSha !== "string" || sourceSha === "") throw new Error("no source sha");
  if (WORKER_KEYS.test(config)) throw new Error("the vitest config sets workers, which this writer does not read");
  if (!Array.isArray(result?.testResults) || result.testResults.length === 0) throw new Error("the vitest result lists no test file");
  const files = result.testResults.map((f) => {
    const name = String(f?.name ?? "");
    if (name === "") throw new Error("a test file has no name");
    const { startTime, endTime } = f;
    if (!Number.isFinite(startTime) || !Number.isFinite(endTime) || endTime < startTime) throw new Error(`${name} has no usable start and end time`);
    const counts = Object.fromEntries(COUNTED.map((s) => [s, 0]));
    for (const t of Array.isArray(f.assertionResults) ? f.assertionResults : []) {
      if (!COUNTED.includes(t?.status)) throw new Error(`${name} has a test with the status ${JSON.stringify(t?.status)}`);
      counts[t.status] += 1;
    }
    return { path: relative(pkg, name).split(sep).join("/"), duration_ms: Math.round(endTime - startTime), ...counts };
  });
  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  for (let i = 1; i < files.length; i++) if (files[i].path === files[i - 1].path) throw new Error(`${files[i].path} is listed twice`);
  return { source_sha: sourceSha, ...facts, workers: null, workers_source: WORKERS_SOURCE, files };
}

/** The file's text: one key per line, then one test file per line. */
export function timingsText(t) {
  const { files, ...head } = t;
  const lines = Object.entries(head).map(([k, v]) => `  ${JSON.stringify(k)}: ${JSON.stringify(v)},`);
  const body = files.map((f) => `    ${JSON.stringify(f)}`).join(",\n");
  return `{\n${lines.join("\n")}\n  "files": [\n${body}\n  ]\n}\n`;
}

export function runTimingsCli(argv, stderr = process.stderr) {
  const [resultPath, outPath, sourceSha, configArg] = argv;
  if (!resultPath || !outPath || !sourceSha) {
    stderr.write("usage: node scripts/timings.mjs <vitest.json> <timings.json> <source_sha> [<vitest config>]\n");
    return 2;
  }
  try {
    const config = readBoundedText(configArg ?? resolve(PKG, "vitest.config.ts"), { maxBytes: MAX_TOOL_JSON_BYTES });
    const result = loadBoundedJson(resultPath, { maxBytes: MAX_TOOL_JSON_BYTES });
    writeFileSync(outPath, timingsText(timingsOf(result, { sourceSha, config })));
    return 0;
  } catch (e) {
    if (e instanceof BoundedJsonRefusal) {
      stderr.write(`${BOUNDED_JSON_REFUSAL}\n`);
      return 2;
    }
    stderr.write(`timings: ${e?.message ?? e}\n`);
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  process.exitCode = runTimingsCli(process.argv.slice(2), process.stderr);
}
