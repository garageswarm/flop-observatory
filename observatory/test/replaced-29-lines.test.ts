// Replacement check for the 29 lines across 15 observatory files whose 3 values had
// no named holder: none of the 3 baseline token SHA256 digests remains on any 32 byte
// hex token anywhere in observatory, and all 29 lines hold their deterministic made
// fixture values preserving MADE_V12 < MADE_V13 < MADE_V9 and post replacement digests.
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const OBS = fileURLToPath(new URL("../", import.meta.url));
const HEX64 = /0x[0-9a-f]{64}/g;

const REPLACED_TOKEN_SHA256 = new Set([
  "d796cb759ab4fbd29dbe7a352e38c76d1a8838dd926b2934e2c81b37fbd2a915",
  "35517dfdc4b84e4465201916d75c57a721ce7554bf4c2a187286a80fc9b2fc19",
  "dc70486ba63e5111f3e401f6c83814074f2b34f44cd652e34aecce72ed18fb71",
]);

const MADE_V12 = `0x${Buffer.from("fixture:MADE-BLOCK-HASH-12").toString("hex").padEnd(64, "0")}`;
const MADE_V13 = `0x${Buffer.from("fixture:MADE-ESCROW-ID-13").toString("hex").padEnd(64, "0")}`;
const MADE_V9 = `0x${Buffer.from("fixture:MADE-OTHER-ID-09").toString("hex").padEnd(64, "0")}`;

const LINE_SPEC: ReadonlyArray<readonly [string, ReadonlyArray<readonly [number, string]>, string]> = [
  [
    "fixtures/escrows-malformed/event-pages/000.json",
    [[87, MADE_V12]],
    "810b4b81a53080fb19054d8076590206064788cf553497f7568a3c02c19d9f9b",
  ],
  [
    "fixtures/live-faucet-disagrees/tape.jsonl",
    [[3, MADE_V13]],
    "23897d71273b3426dbbf6149a150285d7d6d9d880b4b9c6fb526e5622f7f7bd5",
  ],
  [
    "fixtures/live-other-genesis/tape.jsonl",
    [[7, MADE_V13]],
    "218fabae1e3ceb19f71b732acb551aeb3bcee7b4aabd7ba9da15ed9deacabe1f",
  ],
  [
    "test/live-run.test.ts",
    [[132, MADE_V9]],
    "7058ce39e3acce9a28146aa0e67cf9d3b7011756a0374e2ce8f1cc031bccb966",
  ],
  [
    "tools/testdata/complete/event-pages/a-second.json",
    [
      [7, MADE_V13],
      [20, MADE_V9],
    ],
    "50b5368b83370317c857fd2f3b307ffd0fe8b5283b18d02790045a3c30a8144d",
  ],
  [
    "tools/testdata/complete/event-pages/z-first.json",
    [
      [7, MADE_V13],
      [19, MADE_V13],
    ],
    "4703f01affaf2326e029baa52e1d1d0e1f2970f7ca31443dae79719ad57f6ff0",
  ],
  [
    "tools/testdata/dups/event-pages/p0.json",
    [
      [7, MADE_V13],
      [19, MADE_V13],
      [31, MADE_V13],
    ],
    "ba3512cfb80244ca7952890cab11795e37e095d4dd38b3ff7aa84d4e86ffa4d2",
  ],
  [
    "tools/testdata/dups/event-pages/p1.json",
    [
      [7, MADE_V13],
      [19, MADE_V13],
    ],
    "18e01020da74ea017b749829f76881ac401b2d25c875693a2827637f6a619480",
  ],
  [
    "tools/testdata/gap/event-pages/a.json",
    [[7, MADE_V13]],
    "d7e56cf4a3807d05765c373d0b459a327a10f25175582836a53c2791692a2733",
  ],
  [
    "tools/testdata/gap/event-pages/b.json",
    [[7, MADE_V13]],
    "6b2d7678f529bff29195f12ef88c881f5f9f23d5dfc312a1a4b826dcd4cca772",
  ],
  [
    "tools/testdata/gap/event-pages/c.json",
    [[8, MADE_V9]],
    "4281aa9b1216bf902379557e5d603c370ea8931f9fef28164c877535f324d07e",
  ],
  [
    "tools/testdata/malformed/event-pages/p0.json",
    [
      [7, MADE_V13],
      [19, MADE_V13],
      [31, MADE_V13],
      [42, MADE_V13],
      [52, MADE_V13],
      [64, MADE_V13],
      [75, MADE_V13],
    ],
    "975c31bdac17c78612fe9bb3e8d03a6cb4f2a74c8c99bec55b2806830571d4c0",
  ],
  [
    "tools/testdata/othergen/event-pages/other.json",
    [
      [7, MADE_V13],
      [19, MADE_V13],
    ],
    "1ffcd505f7dcc57e293de56b11f0bc1675c54bb108d9aa2d4e7eefb314b5977a",
  ],
  [
    "tools/testdata/othergen/event-pages/own.json",
    [[7, MADE_V13]],
    "d7e56cf4a3807d05765c373d0b459a327a10f25175582836a53c2791692a2733",
  ],
  [
    "tools/testdata/unfinal/event-pages/p0.json",
    [
      [7, MADE_V13],
      [19, MADE_V13],
      [31, MADE_V13],
    ],
    "7088559b021defe5dc42ec1a4712f1648bbda304aafe3cb518fece2a027b1922",
  ],
];

const SKIP_DIRS = new Set(["node_modules", "dist", ".git", "__pycache__"]);

function* walkObservatory(dir: string): Generator<string> {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(e.name)) continue;
    const p = join(dir, e.name);
    if (e.isDirectory()) yield* walkObservatory(p);
    else if (e.isFile()) yield p;
  }
}

describe("the 29 lines across 15 observatory files hold made fixture values", () => {
  it("holds none of the 3 replaced token SHA256 digests anywhere in observatory", () => {
    const remaining: string[] = [];
    for (const p of walkObservatory(OBS)) {
      const txt = readFileSync(p, "utf8");
      const matches = txt.match(HEX64);
      if (!matches) continue;
      for (const m of matches) {
        const d = createHash("sha256").update(m).digest("hex");
        if (REPLACED_TOKEN_SHA256.has(d)) {
          remaining.push(p.slice(OBS.length));
          break;
        }
      }
    }
    expect(remaining).toEqual([]);
  });

  it("holds the 3 made fixture values across all 29 lines and matches all 15 file digests", () => {
    expect(MADE_V12 < MADE_V13 && MADE_V13 < MADE_V9).toBe(true);
    let count = 0;
    for (const [rel, lines, wantSha] of LINE_SPEC) {
      const raw = readFileSync(join(OBS, rel));
      expect(createHash("sha256").update(raw).digest("hex"), rel).toBe(wantSha);
      const split = raw.toString("utf8").split("\n");
      for (const [lno, wantTok] of lines) {
        expect(split[lno - 1], `${rel}:${lno}`).toContain(wantTok);
        count += 1;
      }
    }
    expect(count).toBe(29);
  });
});
