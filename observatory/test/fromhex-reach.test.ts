// fromHex has no size guard, and needs none while no door can reach it (a source only note of an
// outside review: "add the guard only if a door can reach it; say which"). Read on the branch: no module under src calls it; the
// package exports only src/scale/block.ts, which neither calls nor exports it; only test helpers and
// tests do, on hex of their own. This wall holds that premise: a module under src that calls fromHex
// fails here, and then the guard is due. Offline: it reads committed files only.
import { readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";

const SRC = new URL("../src", import.meta.url).pathname;

/** Every .ts file under src, by its path from src. */
function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? sources(join(dir, e.name)) : e.name.endsWith(".ts") ? [join(dir, e.name)] : []));
}

describe("no door reaches fromHex", () => {
  it("HOLDS: only src/scale/reader.ts names fromHex, once, where it is defined", () => {
    const named = sources(SRC).flatMap((f) => {
      const n = (readFileSync(f, "utf8").match(/\bfromHex\b/g) ?? []).length;
      return n === 0 ? [] : [`${relative(SRC, f)} ${n}`];
    });
    expect(named).toEqual(["scale/reader.ts 1"]);
    expect(readFileSync(join(SRC, "scale", "reader.ts"), "utf8")).toContain("export function fromHex(hex: string): Uint8Array {");
  });

  it("HOLDS: the package exports the block, recording and channel cost doors, none naming fromHex", () => {
    const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { exports: Record<string, unknown> };
    expect(Object.keys(pkg.exports).sort()).toEqual(["./channel-cost", "./recording", "./scale/block", "./shapes/*.json"]);
    for (const file of ["index.ts", "recordings.ts"]) expect(readFileSync(join(SRC, "channel-cost", file), "utf8")).not.toMatch(/\bfromHex\b/);
    expect(readFileSync(join(SRC, "recording-reader.ts"), "utf8")).not.toMatch(/\bfromHex\b/);
    expect(readFileSync(join(SRC, "scale", "block.ts"), "utf8")).not.toMatch(/\bfromHex\b/);
  });
});
