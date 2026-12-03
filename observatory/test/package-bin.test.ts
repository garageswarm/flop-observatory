// package.json "bin" tells the truth about the programs the build makes. A file in dist that starts
// with #! is a program, so it is named in "bin" (and its declaration file beside it, which tsc
// writes with the same first line, is allowed because its .js is named). The other way: every
// target "bin" names exists in dist and starts with #!. Nothing is typed here: the names come from
// package.json and the files from dist. The check builds before it tests (scripts/check.sh: build,
// then test). `npm test` builds first too; `npm run test:only` skips the build, so run
// `npm run build` before it.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const DIST = join(ROOT, "dist");
const PACKAGE = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as { bin?: Record<string, string> };
const BIN = PACKAGE.bin ?? {};

/** Every regular file under a folder, as a path relative to the package root. */
function filesUnder(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...filesUnder(path));
    else if (entry.isFile()) out.push(relative(ROOT, path));
  }
  return out.sort();
}

const startsWithShebang = (rel: string): boolean => readFileSync(join(ROOT, rel)).subarray(0, 2).toString("latin1") === "#!";

/** A bin target as a path relative to the package root, in the form filesUnder gives. */
const targetPath = (target: string): string => relative(ROOT, resolve(ROOT, target));

/**
 * The shebang files that "bin" does not allow: a file is allowed only when it is a bin target, or
 * the .d.ts beside a bin target that ends in .js (same folder, same base name).
 */
function notAllowed(shebangFiles: string[], bin: Record<string, string>): string[] {
  const allowed = new Set<string>();
  for (const target of Object.values(bin)) {
    const path = targetPath(target);
    allowed.add(path);
    if (path.endsWith(".js")) allowed.add(`${path.slice(0, -3)}.d.ts`);
  }
  return shebangFiles.filter((f) => !allowed.has(f));
}

describe("package.json bin names every program in dist, and only programs", () => {
  it("every dist file that starts with #! is a bin target, or the .d.ts beside one", () => {
    const shebangFiles = filesUnder(DIST).filter(startsWithShebang);
    expect(shebangFiles.length, "dist holds no file that starts with #!: run npm run build").toBeGreaterThan(0);
    expect(notAllowed(shebangFiles, BIN)).toStrictEqual([]);
  });

  it("every bin target exists in dist and starts with #!", () => {
    const targets = Object.entries(BIN);
    expect(targets.length).toBeGreaterThan(0);
    for (const [name, target] of targets) {
      const rel = targetPath(target);
      expect(rel.startsWith("dist/"), `${name}: ${target} is not under dist`).toBe(true);
      expect(statSync(join(ROOT, rel), { throwIfNoEntry: false })?.isFile(), `${name}: ${target} is not a file in dist`).toBe(true);
      expect(startsWithShebang(rel), `${name}: ${target} does not start with #!`).toBe(true);
    }
  });

  it("the rule allows a .d.ts only beside a bin target, and refuses any other shebang file", () => {
    const bin = { "x-a": "./dist/a.js", "x-b": "./dist/sub/b.js" };
    expect(notAllowed(["dist/a.js", "dist/a.d.ts", "dist/sub/b.js", "dist/sub/b.d.ts"], bin)).toStrictEqual([]);
    // A program nobody named.
    expect(notAllowed(["dist/c.js"], bin)).toStrictEqual(["dist/c.js"]);
    // A .d.ts beside a file that is not a bin target is no allowed program.
    expect(notAllowed(["dist/c.d.ts"], bin)).toStrictEqual(["dist/c.d.ts"]);
    // Same base name, other folder: not the one beside the target.
    expect(notAllowed(["dist/sub/a.d.ts"], bin)).toStrictEqual(["dist/sub/a.d.ts"]);
    // A target that is not a .js allows itself and no .d.ts.
    expect(notAllowed(["dist/run.mjs", "dist/run.d.ts"], { "x-r": "./dist/run.mjs" })).toStrictEqual(["dist/run.d.ts"]);
    // No bin field names nothing.
    expect(notAllowed(["dist/a.js"], {})).toStrictEqual(["dist/a.js"]);
  });
});
