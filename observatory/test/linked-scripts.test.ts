// A script run through a symbolic link must answer as it does by its own path. It used to compare
// the two paths as written, so a linked run printed nothing and exited 0. Child processes are
// blocked in tests, so each script's own entry block is run here by importing the module afresh
// with process.argv set as node sets it.
import { mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isMain } from "../scripts/is-main.mjs";
import { recordFdWrites } from "./helpers/fd-writes.js";

const SCRIPTS = fileURLToPath(new URL("../scripts", import.meta.url));

class Exit extends Error {
  constructor(readonly code: unknown) {
    super("exit");
  }
}

interface Run {
  code: unknown;
  stdout: string;
  stderr: string;
}

let area: string;

beforeEach(() => {
  area = realpathSync(mkdtempSync(join(tmpdir(), "linked-scripts-")));
  symlinkSync(SCRIPTS, join(area, "folder"));
});

afterEach(() => {
  rmSync(area, { recursive: true, force: true });
});

/** What the script's entry block prints, by stream or by file number, and exits with when node is started with `script`. */
async function run(name: string, script: string, args: readonly string[]): Promise<Run> {
  const got: Run = { code: undefined, stdout: "", stderr: "" };
  const argv = process.argv;
  const exitCode = process.exitCode;
  const spies = [
    vi.spyOn(process.stdout, "write").mockImplementation((s) => ((got.stdout += String(s)), true)),
    vi.spyOn(process.stderr, "write").mockImplementation((s) => ((got.stderr += String(s)), true)),
    vi.spyOn(console, "error").mockImplementation((s) => void (got.stderr += `${String(s)}\n`)),
    vi.spyOn(process, "exit").mockImplementation((code) => {
      throw new Exit(code);
    }),
  ];
  const byNumber = recordFdWrites({}, (fd, text) => void (fd === 1 ? (got.stdout += text) : (got.stderr += text)));
  try {
    process.exitCode = undefined;
    process.argv = [process.execPath, script, ...args];
    vi.resetModules();
    await import(/* @vite-ignore */ pathToFileURL(join(SCRIPTS, name)).href);
    got.code = process.exitCode;
  } catch (error) {
    if (!(error instanceof Exit)) throw error;
    got.code = error.code;
  } finally {
    process.argv = argv;
    process.exitCode = exitCode;
    byNumber.undo();
    for (const spy of spies) spy.mockRestore();
  }
  return got;
}

const REFUSED: ReadonlyArray<readonly [name: string, args: readonly string[], stream: "stdout" | "stderr", start: string]> = [
  ["ad-fields.mjs", [], "stderr", "Refused: expected one saved ad file.\n"],
  ["attempts-check.mjs", [], "stderr", "usage: node scripts/attempts-check.mjs "],
  ["channels-reader.mjs", [], "stderr", "Refused: expected a saved file path and price.\n"],
  ["dry-run-status.mjs", [], "stdout", "status: error\n"],
  ["faucet-guidance.mjs", [], "stderr", "Usage: node scripts/faucet-guidance.mjs "],
  ["faucet-limits.mjs", [], "stderr", "Usage: node scripts/faucet-limits.mjs "],
  // A folder is refused before any mutant runs.
  ["mutate.mjs", ["."], "stderr", "Refused: saved JSON file rejected by bounded loader.\n"],
  ["offer-fit.mjs", [], "stderr", "Refused: expected a saved file path and a caller bound.\n"],
  ["offer-freshness.mjs", [], "stderr", "Usage: node scripts/offer-freshness.mjs "],
  ["offers-reader.mjs", [], "stderr", "Usage: node scripts/offers-reader.mjs "],
  ["purchase-ledger.mjs", [], "stderr", "Refused: arguments.\n"],
  ["recognition-gate.mjs", [], "stderr", "Refused: expected a saved file path and a price.\n"],
  ["reconcile-jobs.mjs", [], "stderr", "Usage: node scripts/reconcile-jobs.mjs "],
  ["retry-decision.mjs", [], "stderr", 'flop-observatory: retry diagnostic: "track2b: usage"\n'],
  ["shape-diff.mjs", [], "stderr", "usage: node scripts/shape-diff.mjs "],
  ["timings.mjs", [], "stderr", "usage: node scripts/timings.mjs "],
  ["verdict-envelopes.mjs", [], "stderr", 'flop-observatory: verdict diagnostic: "track2: usage"\n'],
  ["x402-jobs.mjs", [], "stderr", "warning: replay across files is not checked\nUsage: node scripts/x402-jobs.mjs "],
];

describe("a script run through a symbolic link answers as it does by its own path", () => {
  it.each(REFUSED)("%s", async (name, args, stream, start) => {
    const direct = await run(name, join(SCRIPTS, name), args);
    expect(direct.code).toBe(2);
    expect(direct[stream].startsWith(start), direct[stream]).toBe(true);
    symlinkSync(join(SCRIPTS, name), join(area, "file.mjs"));
    expect(await run(name, join(area, "folder", name), args)).toEqual(direct);
    expect(await run(name, join(area, "file.mjs"), args)).toEqual(direct);
    // Imported by another program, it stays silent.
    const other = join(area, "other.mjs");
    writeFileSync(other, "");
    expect(await run(name, other, args)).toEqual({ code: undefined, stdout: "", stderr: "" });
  });
});

describe("isMain", () => {
  const self = pathToFileURL(join(SCRIPTS, "is-main.mjs")).href;

  it("only looks up paths: it imports nothing that reads a file, writes one or opens a connection", () => {
    const source = readFileSync(join(SCRIPTS, "is-main.mjs"), "utf8");
    expect(Array.from(source.matchAll(/^import (.+) from "([^"]+)";$/gm), (match) => match.slice(1))).toEqual([
      ["{ existsSync, realpathSync }", "node:fs"],
      ["{ fileURLToPath }", "node:url"],
    ]);
    expect(source.match(/\bimport\b(?!\.meta)/g)).toHaveLength(2);
    expect(source).not.toMatch(/\b(?:fetch|WebSocket|require|eval|getBuiltinModule)\b/);
  });

  it("is true for the script itself, by its own path or a linked one, on either side", () => {
    expect(isMain(self, join(SCRIPTS, "is-main.mjs"))).toBe(true);
    expect(isMain(self, join(area, "folder", "is-main.mjs"))).toBe(true);
    expect(isMain(pathToFileURL(join(area, "folder", "is-main.mjs")).href, join(SCRIPTS, "is-main.mjs"))).toBe(true);
  });

  it("is false for another file, no script, and a first argument that is not a file", () => {
    expect(isMain(self, join(SCRIPTS, "tracked.mjs"))).toBe(false);
    const argv = process.argv;
    try {
      process.argv = [process.execPath];
      expect(isMain(self)).toBe(false);
    } finally {
      process.argv = argv;
    }
    for (const script of ["", "no such file", join(area, "gone.mjs")]) expect(isMain(self, script), script).toBe(false);
  });
});
