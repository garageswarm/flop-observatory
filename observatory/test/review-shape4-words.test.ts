// Review of decoder-shape@4, attack 12: the words of README.md and RULES.md sections 9
// and 10 held to the committed shape files and the tables they describe.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { REVIEWED, STATED_CONSTANTS, STATED_CONSTANT_TABLE, STATED_ENTRIES, STATED_TABLE, checkConstantTable } from "../src/scale/shape.js";

const text = (f: string) => readFileSync(new URL(`../${f}`, import.meta.url), "utf8");
const README = text("README.md").replace(/\s+/g, " ");
const RULES = text("RULES.md").replace(/\s+/g, " ");
const SHAPES = REVIEWED.map((r) => ({ r, shape: JSON.parse(text(r.shapeFile)) as Record<string, Record<string, unknown>> }));

describe("review shape 4, attack 12: the words", () => {
  it("HOLDS: the counts and digests the words give are the tables' and the files': 25 entries, 11 constants, 488 and 491 types, both digests' ends", () => {
    // 25 entries and one type more in each file since decoder-shape@5 (Aleph.LastFinalized).
    expect([STATED_ENTRIES.length, STATED_CONSTANTS.length]).toEqual([25, 11]);
    for (const w of [README, RULES]) {
      expect(w).toContain("25 stated entries");
      expect(w).toContain("11");
    }
    // The shape files of 1014014 and 1014020; those of 1014027 and 1014029 and their words are held in test/runtime-1014029.test.ts.
    const types = SHAPES.slice(0, 2).map(({ shape }) => Object.keys(shape.types ?? {}).length);
    expect(types).toEqual([488, 491]);
    expect(README).toContain("488 types (491 at 1014020)");
    for (const r of REVIEWED) expect(README, r.shapeFile).toContain(`${r.shapeSha256.slice(0, 8)}...${r.shapeSha256.slice(-4)}`);
  });

  it("HOLDS: RS4-2: RULES.md section 9 says a section's constants are written into a part named constants in the file's sorted order; in each committed shape file the part constants sits where its name sorts among its section's keys", () => {
    expect(RULES).toContain("Its constants are written into one part of their section, named `constants`, in the file's sorted order: `shapeText` sorts a section's keys, so the part sits among the section's entries where its name sorts.");
    expect(RULES).not.toContain("after the section's entries");
    expect(text("src/scale/shape.ts")).not.toContain("after the section's entries");
    for (const { r, shape } of SHAPES) {
      for (const c of STATED_CONSTANT_TABLE) {
        const keys = Object.keys(shape[c.section] ?? {});
        expect(keys, `${r.specVersion} ${c.section}: holds the part constants`).toContain("constants");
        expect(keys, `${r.specVersion} ${c.section}: keys in sorted order`).toEqual([...keys].sort());
        const entries = (STATED_TABLE.find((t) => t.pallet === c.pallet)?.entries ?? []).map((e) => e.key);
        const at = keys.indexOf("constants");
        expect(entries.filter((k) => keys.indexOf(k) < at), `${r.specVersion} ${c.section}: entries before constants`).toEqual(entries.filter((k) => k < "constants"));
        expect(entries.filter((k) => keys.indexOf(k) > at), `${r.specVersion} ${c.section}: entries after constants`).toEqual(entries.filter((k) => k > "constants"));
      }
    }
  });
});

it("prints the reviewed metadata digest in the 1014042 README entry", () => {
  const row = REVIEWED.find(r => r.specName === "flop-testnet" && r.specVersion === 1014042);
  expect(row).toBeDefined();
  const entry = /The flop-testnet 1014042 shape is [^.]+\.json,[^.]+\.\.\.[^.]+\. Its \d+ metadata bytes have SHA-256 ([0-9a-f]{64})\./.exec(README);
  expect(entry?.[1]).toBe(row!.metadataSha256);
});

it("prints the reviewed metadata digest in the 1014047 README entry", () => {
  const row = REVIEWED.find(r => r.specName === "flop-testnet" && r.specVersion === 1014047);
  expect(row).toBeDefined();
  const entry = /The flop-testnet 1014047 shape is [^.]+\.json,[^.]+\.\.\.[^.]+\. Its \d+ metadata bytes have SHA-256 ([0-9a-f]{64})\./.exec(README);
  expect(entry?.[1]).toBe(row!.metadataSha256);
});

it("prints the reviewed metadata digest in the 1014049 README entry", () => {
  const row = REVIEWED.find(r => r.specName === "flop-testnet" && r.specVersion === 1014049);
  expect(row).toBeDefined();
  const entry = /The flop-testnet 1014049 shape is [^.]+\.json,[^.]+\.\.\.[^.]+\. Its \d+ metadata bytes have SHA-256 ([0-9a-f]{64})\./.exec(README);
  expect(entry?.[1]).toBe(row!.metadataSha256);
});

it("refuses a constant table that puts a pallet's constants in another section than the pallet's", () => {
  expect(checkConstantTable(STATED_TABLE, STATED_CONSTANT_TABLE)).toBe(STATED_CONSTANT_TABLE);
  const moved = STATED_CONSTANT_TABLE.map((c) => (c.pallet === "ComputeChannel" ? { ...c, section: "channel" } : c));
  expect(() => checkConstantTable(STATED_TABLE, moved)).toThrow(
    "the constant table puts pallet ComputeChannel in section channel, not its section compute_channel",
  );
});
