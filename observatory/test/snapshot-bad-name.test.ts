// A page file whose name is not valid UTF-8, on every machine. Some file systems refuse such a name (macOS does), so
// a test that must make the file skips there, and the count of a run then depends on the machine. Here the case
// always runs: where the file system makes the name, the real file is listed; where it refuses, the folder listing
// returns the same bytes as one more regular file, as a file system that allows the name would. Nothing else of
// node:fs is changed, and the fixture source opens no page whose name it refuses.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { FixtureSource } from "../src/source.js";
import { DEVNET_GENESIS } from "../src/status.js";

const listed = vi.hoisted(() => ({ dir: null as string | null, name: null as Buffer | null }));

vi.mock("node:fs", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs")>();
  const readdirSync = ((path: Parameters<typeof real.readdirSync>[0], options?: Parameters<typeof real.readdirSync>[1]) => {
    const entries = real.readdirSync(path, options as never) as unknown[];
    if (listed.dir !== null && listed.name !== null && String(path) === listed.dir) {
      entries.push({ name: listed.name, isFile: () => true, isDirectory: () => false, isSymbolicLink: () => false });
    }
    return entries;
  }) as typeof real.readdirSync;
  return { ...real, readdirSync, default: { ...real, readdirSync } };
});

const NOW = "2026-11-09T23:47:53Z";
const badName = Buffer.from([0x30, 0x31, 0x2d, 0xff, 0x2e, 0x6a, 0x73, 0x6f, 0x6e]); // 01-\xff.json
const page = JSON.stringify({ genesis: DEVNET_GENESIS, from_block: 0, to_block: 9, page: 0, next_page: null, events: [] });

it("a page file whose name is not valid UTF-8 is a page error, shown byte for byte, never dropped, on every machine (IMD follow-up audit)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "obs-source-"));
  try {
    writeFileSync(join(dir, "meta.json"), JSON.stringify({ scenario: "x", description: "synthetic", now: NOW, synthetic: true }));
    const pages = join(dir, "event-pages");
    mkdirSync(pages);
    writeFileSync(join(pages, "00.json"), page);
    let made = true;
    try {
      writeFileSync(Buffer.concat([Buffer.from(pages + "/"), badName]), page);
    } catch {
      made = false;
      listed.dir = pages;
      listed.name = badName;
    }
    const src = FixtureSource.fromDir(dir);
    expect(await src.eventPageErrors()).toEqual(["event-pages/01-%FF.json: not a page file (its name is not valid UTF-8)"]);
    expect(await src.eventPages()).toHaveLength(1);
    // The listing is the real one where the file system made the name, and the added entry only where it refused.
    expect(listed.dir === null).toBe(made);
  } finally {
    listed.dir = null;
    listed.name = null;
    rmSync(dir, { recursive: true, force: true });
  }
});
