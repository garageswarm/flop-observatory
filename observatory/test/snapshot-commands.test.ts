// The escrow command and the tool server's reading of its snapshot file, each run in this process: the
// entry module reads process.argv and runs as it loads, so each run loads it fresh with the arguments
// set. process.exit, stdout and stderr are recorded, not acted on. No child process.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { writeFeeds } from "../src/feed.js";
import { buildSnapshot } from "../src/snapshot.js";
import { FixtureSource } from "../src/source.js";
import { DEVNET_GENESIS } from "../src/status.js";
import { hashSnapshot } from "../src/store.js";

// The server's input is never opened: what it asks to hear from readline is only recorded.
const input = vi.hoisted(() => ({ heard: [] as string[] }));
vi.mock("node:readline", () => ({ createInterface: () => ({ on: (event: string) => void input.heard.push(event) }) }));

const fixture = (name: string): string => fileURLToPath(new URL(`../fixtures/${name}`, import.meta.url));

interface Run {
  out: string;
  err: string;
  exits: number[];
}

class Exited extends Error {}

async function run(entry: "cli.js" | "mcp-bin.js", args: readonly string[]): Promise<Run> {
  const got: Run = { out: "", err: "", exits: [] };
  const argv = process.argv;
  const spies = [
    vi.spyOn(process.stdout, "write").mockImplementation(((t: unknown) => ((got.out += String(t)), true)) as never),
    vi.spyOn(process.stderr, "write").mockImplementation(((t: unknown) => ((got.err += String(t)), true)) as never),
    vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
      got.exits.push(code ?? 0);
      // The server checks its file at the top of its module, so only a throw stops it there. The command
      // line runs in main(), whose catch calls exit again, so there the call is only recorded.
      if (entry === "mcp-bin.js") throw new Exited();
    }) as never),
  ];
  try {
    process.argv = [argv[0]!, entry, ...args];
    vi.resetModules();
    if (entry === "mcp-bin.js") await import("../src/mcp-bin.js");
    else {
      await import("../src/cli.js");
      await new Promise((resolve) => setImmediate(resolve));
    }
  } catch (error) {
    if (!(error instanceof Exited)) throw error;
  } finally {
    process.argv = argv;
    for (const spy of spies) spy.mockRestore();
  }
  return got;
}

describe("the escrow command", () => {
  const escrow = ["escrow", "--fixtures", fixture("escrows-unreadable-page")];

  it("leaves every escrow unverified and names the event page it could not read", async () => {
    const got = await run("cli.js", escrow);
    expect([got.exits, got.err]).toEqual([[], ""]);
    const rows = JSON.parse(got.out) as { state: string; notes: string[] }[];
    expect(rows.map((row) => row.state)).toEqual(["unverified", "unverified"]);
    for (const row of rows) {
      expect(row.notes).toContain("event page could not be read, so nothing is verified: event-pages/001.json: not valid JSON");
    }
  });

  it("refuses one escrow id given twice in two cases of its letters", async () => {
    const upper = "0x" + "A1".repeat(32);
    const got = await run("cli.js", [...escrow, "--id", upper.toLowerCase(), "--id", upper]);
    expect(got.exits).toEqual([2]);
    expect(got.err).toBe(`flop-observatory: --id: escrow id ${upper} is listed twice\n`);
  });
});

describe("the tool server's snapshot file", () => {
  let dir: string;
  let written: string;

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "obs-served-"));
    const built = await buildSnapshot(
      { status: FixtureSource.fromDir(fixture("status-healthy")) },
      { pinnedGenesis: DEVNET_GENESIS, now: "2026-11-09T23:47:53Z", sourceSha: "test" },
    );
    const unhashed = { ...built, seq: 0, prev_hash: null };
    writeFeeds(dir, { ...unhashed, hash: hashSnapshot(unhashed) });
    written = join(dir, "snapshot.json");
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  beforeEach(() => {
    input.heard.length = 0;
  });

  it("is served as the snapshot command writes it: one line handler, no exit and no output", async () => {
    expect(await run("mcp-bin.js", [written])).toEqual({ out: "", err: "", exits: [] });
    expect(input.heard).toEqual(["line"]);
  });

  it("is refused without its final newline, before any request line is heard", async () => {
    const text = readFileSync(written, "utf8");
    expect(text.endsWith("}\n")).toBe(true);
    const cut = join(dir, "cut.json");
    writeFileSync(cut, text.slice(0, -1));
    expect(await run("mcp-bin.js", [cut])).toEqual({
      out: "",
      err: `cannot read snapshot ${cut}: it is not in the written form (keys sorted, two-space indent, one trailing newline); refusing to serve it\n`,
      exits: [2],
    });
    expect(input.heard).toEqual([]);
  });
});
