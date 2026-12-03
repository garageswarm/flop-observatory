// Which files the miner board reads: the recording's own files, and the shape file of each runtime the recording
// holds, from observatory/shapes, through main's reader. Every path the board opens, reads, lists or looks at is
// recorded here by a pass through node:fs, and the README and the module's comment are held to the same list.
import { describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { relative, resolve } from "node:path";

const seen: string[] = [];
vi.mock("node:fs", async (orig) => {
  const fs = await orig<typeof import("node:fs")>();
  const note = (f: (...a: never[]) => unknown) => (p: unknown, ...rest: unknown[]) => {
    if (typeof p === "string" || p instanceof URL) seen.push(p instanceof URL ? p.pathname : p);
    return (f as (...a: unknown[]) => unknown)(p, ...rest);
  };
  const w = { ...fs };
  for (const k of ["openSync", "readFileSync", "readdirSync", "statSync", "lstatSync", "existsSync", "realpathSync", "opendirSync"] as const) (w as Record<string, unknown>)[k] = note(fs[k] as never);
  return { ...w, default: w };
});

const root = resolve(new URL("..", import.meta.url).pathname);
const recording = resolve(root, "fixtures/testnet-1014040-window");
const flat = (t: string) => t.replace(/\s+/g, " ");

describe("what the miner board reads", () => {
  it("reads the recording's files and the one shape file its runtime names, nothing else", { timeout: 60_000 }, async () => {
    const { minerBoard } = await import("../src/miner-board.js");
    seen.length = 0;
    const b = minerBoard(recording, new Set());
    const paths = [...new Set(seen.map((p) => resolve(p)))];
    expect(paths.filter((p) => p.startsWith(recording + "/")).length).toBeGreaterThan(0);
    expect(paths.filter((p) => !p.startsWith(recording + "/") && p !== recording).map((p) => relative(root, p))).toEqual(["shapes/flop-testnet-1014040.json"]);
    expect(b.rows.length).toBeGreaterThan(0);
  });
  it("says so in the README and in the module's comment, and nowhere says it reads the recording only", () => {
    const section = readFileSync(resolve(root, "README.md"), "utf8").split("\n\n").find((p) => p.startsWith("`miner-board` prints"))!;
    expect(flat(section)).toContain("It reads the recording's files, and the shape file of each runtime the recording holds, from `observatory/shapes`, and the `--ours` file. Nothing else.");
    expect(flat(section)).not.toContain("recording's files and nothing else");
    const head = readFileSync(resolve(root, "src/miner-board.ts"), "utf8").split("\nimport ")[0]!.replace(/\n\/\/ ?/g, " ");
    expect(flat(head)).toContain("It reads the recording's files, and the shape file of each runtime the recording holds (observatory/shapes).");
    expect(head).not.toContain("reads recordings only");
  });
});
