// Standalone release check for the observatory package:
// Calls the shared plain filesystem function checkReleaseCut on the observatory package folder
// (skipping only top-level node_modules and dist of observatory/, nothing deeper), verifies the
// two kept recordings remain usable, and holds checkReleaseCut's candidate and package rules on
// synthetic directories.
import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { checkReleaseCut } from "../scripts/check-release-cut.mjs";
import { judgeRecording } from "../src/recording.js";

const OBS = fileURLToPath(new URL("../", import.meta.url));
const KEPT_RECORDINGS = [
  "recording-20261111160917-3c228907aa129a01",
  "recording-20261114071524-9afba293ba8d1b2f",
];

const scratchDirs: string[] = [];
function makeScratch(): string {
  const d = mkdtempSync(join(tmpdir(), "obs-release-cut-"));
  scratchDirs.push(d);
  return d;
}

afterAll(() => {
  for (const d of scratchDirs) rmSync(d, { recursive: true, force: true });
});

describe("standalone observatory release cut", () => {
  it("passes checkReleaseCut on the observatory package folder (skipping only top-level node_modules and dist) and judges kept recordings usable", () => {
    const res = checkReleaseCut(OBS, { mode: "package" });
    expect(res.failures).toEqual([]);
    expect(res.ok).toBe(true);
    expect(res.linksChecked).toBe(2);
    expect(res.filesRead).toBeGreaterThan(1200);

    for (const r of KEPT_RECORDINGS) {
      const dir = join(OBS, "fixtures", r);
      const judged = judgeRecording(
        {
          "run.json": readFileSync(join(dir, "run.json"), "utf8"),
          "tape.jsonl": readFileSync(join(dir, "tape.jsonl"), "utf8"),
          SHA256SUMS: readFileSync(join(dir, "SHA256SUMS"), "utf8"),
        },
        readFileSync(join(dir, "requests.json"), "utf8"),
      );
      expect(judged.usable, r).toBe(true);
    }
  });

  it("names and refuses links, dot entries, forbidden candidate dirs, and nested dist or node_modules in checkReleaseCut", () => {
    const root = makeScratch();
    mkdirSync(join(root, "observatory/fixtures/dist"), { recursive: true });
    writeFileSync(join(root, "LICENSE"), "MIT\n");
    symlinkSync("0x" + "ab".repeat(32), join(root, "observatory/fixtures/pointer"));
    writeFileSync(join(root, "observatory/.gitattributes"), "*.json text eol=crlf\n");
    mkdirSync(join(root, ".git"));

    const candRes = checkReleaseCut(root, { mode: "candidate" });
    expect(candRes.ok).toBe(false);
    expect(candRes.failures).toContain("forbidden build or VCS entry: .git");
    expect(candRes.failures).toContain("forbidden build or VCS entry: observatory/fixtures/dist");
    expect(candRes.failures).toContain("symbolic link refused: observatory/fixtures/pointer");
    expect(candRes.failures).toContain("dot entry refused: observatory/.gitattributes");
    expect(candRes.failures.join("\n")).not.toContain("0x" + "ab".repeat(32));

    const pkgRes = checkReleaseCut(join(root, "observatory"), { mode: "package" });
    expect(pkgRes.ok).toBe(false);
    expect(pkgRes.failures).toContain("symbolic link refused: fixtures/pointer");
    expect(pkgRes.failures).toContain("dot entry refused: .gitattributes");
  });

  it("requires LICENSE, README.md and AGENTS.md as plain root files in candidate mode and refuses any other root entry", () => {
    const root = makeScratch();
    mkdirSync(join(root, "observatory"), { recursive: true });
    const reqFiles = ["LICENSE", "README.md", "AGENTS.md"];
    for (const f of reqFiles) writeFileSync(join(root, f), `${f}\n`);

    const baseRes = checkReleaseCut(root, { mode: "candidate" });
    expect(baseRes.failures.filter((x) => x.startsWith("missing regular root file:") || x.startsWith("unexpected root entry:"))).toEqual([]);

    for (const f of reqFiles) {
      rmSync(join(root, f));
      const missRes = checkReleaseCut(root, { mode: "candidate" });
      expect(missRes.ok).toBe(false);
      expect(missRes.failures).toContain(`missing regular root file: ${f}`);
      writeFileSync(join(root, f), `${f}\n`);
    }

    writeFileSync(join(root, "EXTRA.md"), "extra\n");
    mkdirSync(join(root, "public-root"));
    const extraRes = checkReleaseCut(root, { mode: "candidate" });
    expect(extraRes.ok).toBe(false);
    expect(extraRes.failures).toContain("unexpected root entry: EXTRA.md");
    expect(extraRes.failures).toContain("unexpected root entry: public-root");
  });

  it("refuses a root file when it is a symbolic link or directory instead of a plain file", () => {
    const root = makeScratch();
    mkdirSync(join(root, "observatory"), { recursive: true });
    writeFileSync(join(root, "LICENSE"), "MIT\n");
    writeFileSync(join(root, "README.md"), "# Readme\n");
    const secretTarget = "0x" + "ef".repeat(32);
    symlinkSync(secretTarget, join(root, "AGENTS.md"));

    const symRes = checkReleaseCut(root, { mode: "candidate" });
    expect(symRes.ok).toBe(false);
    expect(symRes.failures).toContain("symbolic link refused: AGENTS.md");
    expect(symRes.failures).toContain("missing regular root file: AGENTS.md");
    expect(symRes.failures.join("\n")).not.toContain(secretTarget);

    rmSync(join(root, "AGENTS.md"));
    mkdirSync(join(root, "AGENTS.md"));
    const dirRes = checkReleaseCut(root, { mode: "candidate" });
    expect(dirRes.ok).toBe(false);
    expect(dirRes.failures).toContain("missing regular root file: AGENTS.md");
  });

  it("lets a candidate carry .github/workflows/ci.yml and nothing else under .github", () => {
    const root = makeScratch();
    mkdirSync(join(root, "observatory"), { recursive: true });
    for (const f of ["LICENSE", "README.md", "AGENTS.md"]) writeFileSync(join(root, f), `${f}\n`);
    mkdirSync(join(root, ".github/workflows"), { recursive: true });
    writeFileSync(join(root, ".github/workflows/ci.yml"), "name: ci\n");

    const okRes = checkReleaseCut(root, { mode: "candidate" });
    expect(okRes.failures.filter((x) => x.includes(".github"))).toEqual([]);

    writeFileSync(join(root, ".github/workflows/other.yml"), "name: other\n");
    writeFileSync(join(root, ".github/CODEOWNERS"), "* @someone\n");
    mkdirSync(join(root, ".github/ISSUE_TEMPLATE"));
    const badRes = checkReleaseCut(root, { mode: "candidate" });
    expect(badRes.ok).toBe(false);
    expect(badRes.failures).toContain("unexpected .github entry: .github/workflows/other.yml");
    expect(badRes.failures).toContain("unexpected .github entry: .github/CODEOWNERS");
    expect(badRes.failures).toContain("unexpected .github entry: .github/ISSUE_TEMPLATE");
    expect(badRes.failures.filter((x) => x === "unexpected .github entry: .github/workflows/ci.yml")).toEqual([]);
  });
});
