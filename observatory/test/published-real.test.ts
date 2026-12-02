// The four real published readings in fixtures/published-*, handed to the reader of a published latest/ as they are
// kept. Each keeps four of the files its SHA256SUMS lists (meta.json says so), so the reader refuses each, naming the
// files that are not kept, before it reads one. A stranger who asks whether these folders pass the reader gets this
// answer from a test, not from a test of a synthetic folder.
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { judgeLatest } from "../src/published.js";

const FIXTURES = fileURLToPath(new URL("../fixtures/", import.meta.url));
const real = readdirSync(FIXTURES).filter((n) => n.startsWith("published-")).sort();

it("there are four real published readings", () => {
  expect(real).toEqual(["published-2026-11-11-0808", "published-2026-11-11-0823", "published-2026-11-11-1206", "published-2026-11-11-1239"]);
});

for (const name of real) {
  it(`${name}: the reader refuses it as kept, naming each published file that is not kept`, () => {
    const dir = FIXTURES + name + "/";
    const meta = JSON.parse(readFileSync(dir + "meta.json", "utf8")) as { now: string; synthetic: boolean };
    expect(meta.synthetic).toBe(false);
    // latest/ as kept: the files of the folder that the publish job wrote, without meta.json and log/, which are this tree's.
    const files = Object.fromEntries(["SHA256SUMS", "run.json", "snapshot.json", "tape.jsonl"].map((f) => [f, readFileSync(dir + f, "utf8")]));
    expect(readdirSync(dir).sort()).toEqual(["SHA256SUMS", "log", "meta.json", "run.json", "snapshot.json", "tape.jsonl"]);
    expect(judgeLatest(files, { now: meta.now, maxAgeSeconds: 3600 })).toEqual({
      usable: false,
      refused: ["missing census.json", "missing drift.json", "missing escrows.json", "missing snapshots.jsonl", "missing status.json", "missing upgrade.json"],
    });
  });
}
