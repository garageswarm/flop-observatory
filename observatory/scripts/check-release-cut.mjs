#!/usr/bin/env node
// Plain filesystem release check for the observatory standalone export or package folder.
// Does not read or parse git's index, starts no child process, and uses Node built-ins only.
//
// - Candidate export mode (default, `mode: "candidate"`): runs on the plain door export folder
//   holding `LICENSE` and `observatory/`, with no `.git`, no `node_modules` and no `dist`. A root
//   entry named `docs` is allowed only when it is a real directory whose listing is exactly the
//   four regular files `payment-evidence-and-open-questions.md`,
//   `retry-before-another-payment.md`, `job-reconciliation.md` and `saved-payment-records.md`. Every
//   entry in the folder is visited; `.git`, `node_modules`, `dist` and `__pycache__` at any depth,
//   dot entries other than `observatory/.gitignore` and the one recorded census dotfile fixture,
//   and symbolic links other than the two recorded census fixture links are named and refused.
// - Package test mode (`mode: "package"`): runs the same function on the `observatory/` package
//   folder and skips only that folder's top-level `node_modules` and `dist`, nothing deeper.
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync, readlinkSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HEX64 = /0x[0-9a-f]{64}/g;

const KEPT_RECORDINGS = [
  "recording-20261111160917-3c228907aa129a01",
  "recording-20261114071524-9afba293ba8d1b2f",
];

const LAB_ONLY_RECORDINGS = [
  "recording-20261112004113-0b2b505d2d4b703b",
  "recording-20261112080132-05842a6db1e9c890",
  "recording-20261112132634-0a472f1b49f7b661",
  "recording-20261113182100-8769e8d2841bf49a",
  "recording-20261114192128-f12962e17bc4c07d",
];

const LAB_ONLY_TESTS = [
  "test/status-imd-flop-pin.lab.test.ts",
  "test/payment-readme-count.lab.test.ts",
  "test/missing-list.test.ts",
  "test/batch-record-cut.test.ts",
  "test/recordings-cut.test.ts",
];

const PLAIN_COST_TESTS = [
  "test/channel-cost-boundaries.test.ts",
  "test/channel-cost-reasons.test.ts",
  "test/channel-cost-fee-json.test.ts",
];

const ALLOWED_DOT_OBS_PATHS = new Set([
  ".gitignore",
  "fixtures/census-dotfile-page/event-pages/.01.json",
]);

const ALLOWED_FIXTURE_SYMLINKS = new Map([
  ["fixtures/census-event-pages-link/event-pages", { target: "link-target", kind: "dir" }],
  ["fixtures/census-symlink-page/event-pages/01.json", { target: "../link-target/extra-page-0.json", kind: "file" }],
]);

const REQUIRED_CANDIDATE_ROOT_FILES = [
  "LICENSE",
  "README.md",
  "AGENTS.md",
];

const ALLOWED_DOCS_ROOT_FILES = [
  "payment-evidence-and-open-questions.md",
  "retry-before-another-payment.md",
  "job-reconciliation.md",
  "saved-payment-records.md",
];

const ALLOWED_CANDIDATE_ROOT_ENTRIES = new Set([
  ...REQUIRED_CANDIDATE_ROOT_FILES,
  "observatory",
  "docs",
]);

const FORBIDDEN_CANDIDATE_NAMES = new Set([".git", "node_modules", "dist", "__pycache__"]);

// All 30 distinct SHA256 digests covering the 2 removed batch-record files and 30 removed recording files.
export const FLAGGED_FILE_SHA256 = new Set([
  "786c38351a06432d9a98e0fc94f7b70464105ab8e4cf3a263e6d3df9e4b2cf1e",
  "b5d2094aadfc78425c356dd4a909d5a25b45ccb166be7446b1eed785d41fefcb",
  "d239542a4f9fab5f6645a01f3f5851b50a177471d2a7999e7bbafc1dad211042",
  "0b2b505d2d4b703b84d017f670e2c3bd10938af75ee3373dfae5fea23d6a1f58",
  "b04c8eec1498ef126a597968675a93c71b8bb5c56e81497ffc692450611d8e5c",
  "8ded440a4741c34212f6be9cd519ee8838e64b0c25267b831effad40af2c42ef",
  "2b6fda06e80ab0da70213c3e95540fe15782b3c72d72522ac9e43b82a0153a59",
  "437b8091e0d2db71afaa2c5974009f6cb44a940cd0d193556c5314f782f48af7",
  "c40d05f9bb5f3dad7fa59f63006eaff31a6761a5bdafc939c34c20fe646f1be6",
  "05842a6db1e9c890bc41d89aac3210b1a57f23e1b5953f485e2f2a374e73c669",
  "4508b6349884887d04783e6100ad31164f0ac92debc3dfe9d1b7f761912167de",
  "4e64eeffb4cb076bcfdb746acfef3d2f687bc279be51c88dc9ffd72595daf7f6",
  "6d4b660fee8c881f8b44515c268d52243ef29ff4e821f841d962f0b3ab1e9145",
  "66e4048ede987acf1309ddab90fbb0c026cef3444d1753a476d121ed2780ea89",
  "9f86e1c37f61c4be68bc831548d69c0fe2240e99336a04667eb51c915ee21db7",
  "0a472f1b49f7b661e9cae29a4e2c8db4e3f534d6ec10a810e8bebc013b3dbad0",
  "546eb8affcab9cc0cc4d2015f1447513243bdec6863d613e892c964cfe184d3b",
  "75f0559604b7110382ba5aa74a73b2d859877b04c80e3da2d7b4fdfae571f0c5",
  "6f29b231645484cd20c4c9fdba42bdbcc76eda616d891729a5b3c15ad003d74b",
  "1c2cfe8580b93459a012f81a4fce4f27205f7f7ed90f0e6068b1de3f1fb1a990",
  "7522746d8540d5adea586f401c43c806fa6486d3e3a21add620fb9df6998ffa4",
  "8769e8d2841bf49a1a750fe84459f6423096bf5c7075833b12a413242febe06a",
  "e6bd56e513094f7bfd84aa033620a3d98c79810b31d974923e75c1e9f7969c8a",
  "16b417bc361a705a37fb5999305d60772d0944fb876da1c0c1ae3bd3f5ff0c17",
  "e30ffa90ce4d545341257373d49b4c0dc87f865d8c7586e82672b7d579e4635d",
  "f14818a2c6c918488037429cef50816f55ea82f3027737d70b0af331cd1ef456",
  "f17a1b880b912ce7f55329a56631961caaed47fbb96bd4512ff478f4c2091f80",
  "f12962e17bc4c07d4a800cdf18c0c3b1e6896ed7747dab732db3e9d78bf79f4b",
  "82d16068270d4d7641e9201cc6eee43c454d9a77717cbc09b707e0d86b9daf77",
  "984af6efd90950697d99ff147a9c6e1054605791eacd136cd2b5ca31aef4fa53",
]);

export const REPLACED_TOKEN_SHA256 = new Set([
  "d796cb759ab4fbd29dbe7a352e38c76d1a8838dd926b2934e2c81b37fbd2a915",
  "35517dfdc4b84e4465201916d75c57a721ce7554bf4c2a187286a80fc9b2fc19",
  "dc70486ba63e5111f3e401f6c83814074f2b34f44cd652e34aecce72ed18fb71",
]);

const isRegularFile = (p) => existsSync(p) && lstatSync(p).isFile();

function pushDocsRootFailures(root, failures) {
  const docsPath = join(root, "docs");
  const docsStat = lstatSync(docsPath);
  if (docsStat.isSymbolicLink() || !docsStat.isDirectory()) {
    failures.push("docs root entry is not a real directory");
    return;
  }
  const present = new Set(readdirSync(docsPath));
  for (const name of [...present].sort()) {
    if (ALLOWED_DOCS_ROOT_FILES.includes(name)) continue;
    const child = lstatSync(join(docsPath, name));
    if (child.isSymbolicLink()) failures.push(`docs entry is a symbolic link: ${name}`);
    else if (child.isDirectory()) failures.push(`docs entry is a subfolder: ${name}`);
    else failures.push(`unexpected docs entry: ${name}`);
  }
  for (const name of ALLOWED_DOCS_ROOT_FILES) {
    if (!present.has(name)) {
      failures.push(`missing regular docs file: ${name}`);
      continue;
    }
    const child = lstatSync(join(docsPath, name));
    if (child.isSymbolicLink()) failures.push(`docs entry is a symbolic link: ${name}`);
    else if (child.isDirectory()) failures.push(`docs entry is a subfolder: ${name}`);
    else if (!child.isFile()) failures.push(`docs entry is not a regular file: ${name}`);
  }
}

/**
 * @param {string} targetDir
 * @param {{ mode?: "candidate" | "package" }} [options]
 * @returns {{ ok: boolean, filesRead: number, linksChecked: number, failures: string[] }}
 */
export function checkReleaseCut(targetDir, options = {}) {
  const mode = options.mode ?? "candidate";
  const root = resolve(targetDir);
  /** @type {string[]} */
  const failures = [];
  let filesRead = 0;
  let linksChecked = 0;

  let rootStat;
  try {
    rootStat = lstatSync(root);
  } catch {
    return { ok: false, filesRead: 0, linksChecked: 0, failures: ["root directory not found"] };
  }
  if (!rootStat.isDirectory()) {
    return {
      ok: false,
      filesRead: 0,
      linksChecked: 0,
      failures: [rootStat.isSymbolicLink() ? "symbolic link refused: ." : "root is not a directory"],
    };
  }

  const isCandidate = mode === "candidate";
  const obsDir = isCandidate ? join(root, "observatory") : root;

  if (isCandidate) {
    const topNames = readdirSync(root).sort();
    for (const n of topNames) {
      if (!ALLOWED_CANDIDATE_ROOT_ENTRIES.has(n) && !FORBIDDEN_CANDIDATE_NAMES.has(n) && !n.startsWith(".")) {
        failures.push(`unexpected root entry: ${n}`);
      }
    }
    for (const reqFile of REQUIRED_CANDIDATE_ROOT_FILES) {
      if (!isRegularFile(join(root, reqFile))) {
        failures.push(`missing regular root file: ${reqFile}`);
      }
    }
    if (!existsSync(obsDir) || !lstatSync(obsDir).isDirectory()) failures.push("missing observatory directory at candidate root");
    if (topNames.includes("docs")) pushDocsRootFailures(root, failures);
  }

  const toObsRel = (rel) => {
    if (!isCandidate) return rel;
    return rel.startsWith("observatory/") ? rel.slice("observatory/".length) : null;
  };

  const walk = (dir, relPrefix) => {
    for (const name of readdirSync(dir).sort()) {
      const rel = relPrefix === "" ? name : `${relPrefix}/${name}`;
      if (!isCandidate && relPrefix === "" && (name === "node_modules" || name === "dist")) {
        continue;
      }
      if (isCandidate && FORBIDDEN_CANDIDATE_NAMES.has(name)) {
        failures.push(`forbidden build or VCS entry: ${rel}`);
        continue;
      }
      const full = join(dir, name);
      const st = lstatSync(full);
      const obsRel = toObsRel(rel);

      if (name.startsWith(".") && (obsRel === null || !ALLOWED_DOT_OBS_PATHS.has(obsRel))) {
        failures.push(`dot entry refused: ${rel}`);
        continue;
      }

      if (st.isSymbolicLink()) {
        const allowed = obsRel !== null ? ALLOWED_FIXTURE_SYMLINKS.get(obsRel) : undefined;
        if (!allowed) {
          failures.push(`symbolic link refused: ${rel}`);
          continue;
        }
        const target = readlinkSync(full);
        if (target !== allowed.target) {
          failures.push(`symbolic link target refused: ${rel}`);
          continue;
        }
        const dst = resolve(dirname(full), target);
        const dstOk =
          existsSync(dst) &&
          !lstatSync(dst).isSymbolicLink() &&
          (allowed.kind === "dir" ? lstatSync(dst).isDirectory() : lstatSync(dst).isFile());
        if (!dstOk) {
          failures.push(`symbolic link destination invalid: ${rel}`);
          continue;
        }
        linksChecked++;
        continue;
      }

      if (st.isDirectory()) {
        walk(full, rel);
      } else if (st.isFile()) {
        filesRead++;
        const raw = readFileSync(full);
        const fileSha = createHash("sha256").update(raw).digest("hex");
        if (FLAGGED_FILE_SHA256.has(fileSha)) failures.push(`flagged file bytes: ${rel}`);
        const matches = raw.toString("utf8").match(HEX64);
        if (matches) {
          for (const m of matches) {
            const d = createHash("sha256").update(m).digest("hex");
            if (REPLACED_TOKEN_SHA256.has(d)) {
              failures.push(`replaced token digest: ${rel}`);
              break;
            }
          }
        }
      } else {
        failures.push(`non-regular entry refused: ${rel}`);
      }
    }
  };

  walk(root, "");

  if (existsSync(obsDir) && lstatSync(obsDir).isDirectory()) {
    if (isCandidate) {
      for (const labRel of LAB_ONLY_TESTS) {
        if (existsSync(join(obsDir, labRel))) failures.push(`lab-only test present in candidate: observatory/${labRel}`);
      }
    }

    const netSchemaPath = join(obsDir, "interfaces/network-status.v0.schema.json");
    const escSchemaPath = join(obsDir, "interfaces/escrow-state.v0.schema.json");
    if (!isRegularFile(netSchemaPath) || !isRegularFile(escSchemaPath) || !isRegularFile(join(obsDir, "interfaces/README.md"))) {
      failures.push("missing observatory/interfaces schema files or README");
    } else {
      const netSchema = JSON.parse(readFileSync(netSchemaPath, "utf8"));
      const escSchema = JSON.parse(readFileSync(escSchemaPath, "utf8"));
      if (netSchema.title !== "NetworkStatus v0" || escSchema.title !== "EscrowState v0") {
        failures.push("unexpected schema title in observatory/interfaces");
      }
    }

    for (const plainRel of PLAIN_COST_TESTS) {
      if (!isRegularFile(join(obsDir, plainRel))) failures.push(`missing renamed test file: ${plainRel}`);
    }

    const checkText = (relPath, mustInclude, mustExclude) => {
      const p = join(obsDir, relPath);
      if (!isRegularFile(p)) {
        failures.push(`missing expected file: ${relPath}`);
        return;
      }
      const txt = readFileSync(p, "utf8");
      for (const inc of mustInclude) {
        if (!txt.includes(inc)) failures.push(`${relPath} missing expected reference ${inc}`);
      }
      for (const exc of mustExclude) {
        if (txt.includes(exc)) failures.push(`${relPath} still holds outside reference ${exc}`);
      }
    };

    checkText("test/status-schema.test.ts", ["../interfaces/network-status.v0.schema.json"], ["../../interfaces/"]);
    checkText("test/escrow.test.ts", ['"..", "interfaces", "escrow-state.v0.schema.json"'], ['"..", "..", "interfaces"']);
    checkText("test/status.test.ts", [], ["imd-flop"]);
    checkText("test/payment-parties.test.ts", [], ["../../README.md"]);
    checkText("README.md", ["[interfaces/](interfaces/)"], ["[../interfaces](../interfaces)"]);

    for (const gone of ["recordings", "test/storage-recording.test.ts", "test/helpers/recorded-storage.ts"]) {
      if (existsSync(join(obsDir, gone))) failures.push(`removed path still present: ${gone}`);
    }
    for (const r of LAB_ONLY_RECORDINGS) {
      if (existsSync(join(obsDir, "fixtures", r))) failures.push(`lab recording still present: fixtures/${r}`);
    }
    const fixturesPath = join(obsDir, "fixtures");
    if (existsSync(fixturesPath) && lstatSync(fixturesPath).isDirectory()) {
      const held = readdirSync(fixturesPath)
        .filter((n) => n.startsWith("recording-"))
        .sort();
      if (JSON.stringify(held) !== JSON.stringify(KEPT_RECORDINGS)) {
        failures.push(`unexpected kept recordings list: ${held.join(", ")}`);
      }
    }

    const mutantsPath = join(obsDir, "mutants");
    if (existsSync(mutantsPath) && lstatSync(mutantsPath).isDirectory()) {
      for (const mf of readdirSync(mutantsPath).filter((n) => n.endsWith(".json")).sort()) {
        const rows = JSON.parse(readFileSync(join(mutantsPath, mf), "utf8"));
        for (const r of rows) {
          if (r.file.startsWith("recordings/") || r.file === "test/helpers/recorded-storage.ts") {
            failures.push(`mutant row targets removed file in mutants/${mf}: ${r.id}`);
          }
        }
      }
    }
  }

  return { ok: failures.length === 0, filesRead, linksChecked, failures };
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  const args = process.argv.slice(2);
  if (args.length !== 1) {
    process.stderr.write("Usage: node check-release-cut.mjs <candidate-export-dir>\n");
    process.exit(2);
  }
  const res = checkReleaseCut(args[0], { mode: "candidate" });
  if (!res.ok) {
    process.stderr.write(`REFUSED (${res.failures.length} failures):\n${res.failures.map((f) => `  - ${f}`).join("\n")}\n`);
    process.exit(1);
  }
  process.stdout.write(`OK: read ${res.filesRead} files, ${res.linksChecked} pinned fixture links verified, 0 release-cut failures\n`);
}
