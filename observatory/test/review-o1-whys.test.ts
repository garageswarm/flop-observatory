// Review of the sixth list, attack 5: its whys held to the first recording's tape. The
// list is the copy its recording's fixture keeps.
// The events of the two settled blocks are read through the decoder's door. Nothing here reads the
// network.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { decodeBlockEvents } from "../src/scale/block.js";
import { REVIEWED } from "../src/scale/shape.js";
import { reviewedLine } from "./helpers/reviewed-line.js";
import { recorded } from "./helpers/recorded.js";

const REPO = new URL("../../", import.meta.url);
const LIST = JSON.parse(readFileSync(new URL("observatory/fixtures/recording-20261114071524-9afba293ba8d1b2f/requests.json", REPO), "utf8")) as { calls: { method: string; params: unknown[]; why: string }[] };
const R = recorded();
const SHAPE = readFileSync(new URL(`observatory/${reviewedLine({ specName: String(R.runtimeVersion.specName), specVersion: Number(R.runtimeVersion.specVersion), genesisHash: R.genesis }).shapeFile}`, REPO), "utf8");
function eventsOf(height: number) {
  const b = R.blocks.find((x) => x.number === height);
  if (b === undefined) throw new Error(`no block ${height}`);
  const d = decodeBlockEvents({ specName: String(R.runtimeVersion.specName), specVersion: Number(R.runtimeVersion.specVersion), genesisHash: R.genesis, metadata: R.metadata, lastRuntimeUpgrade: b.lastRuntimeUpgrade, shapeText: SHAPE, events: b.events });
  if (!d.decoded) throw new Error(d.refused);
  return d.events;
}
/** The variant name of an event's phase, as the door decodes it. */
const phaseName = (p: unknown): string => (typeof p === "object" && p !== null ? String((p as Record<string, unknown>).name ?? (p as Record<string, unknown>).variant ?? Object.keys(p)[0]) : String(p));

describe("review of the sixth list: its whys (attack 5)", () => {
  it("HOLDS (was a DEFECT): the settled block's why says System.Events, every event of the block, since the block's events hold phases that are not an extrinsic", () => {
    const why = LIST.calls[4]?.why ?? "";
    expect(why).toContain("System.Events, every event of the block,");
    expect(why).not.toContain("the events of every extrinsic of the block");
    // Not every event of a block is an extrinsic's: the phases hold more than ApplyExtrinsic.
    const phases = [3479299, 3479277].flatMap((h) => eventsOf(h).map((e) => phaseName(e.phase)));
    expect(phases.filter((p) => !/ApplyExtrinsic/.test(p)).length).toBeGreaterThan(0);
  });

  it("HOLDS: each settled block's why names the channel the block's one Settled event names, by its first ten characters", () => {
    for (const [i, h] of [
      [2, 3479299],
      [7, 3479277],
    ] as const) {
      const settled = eventsOf(h).filter((e) => e.pallet === "ComputeChannel" && e.event === "Settled");
      expect(settled).toHaveLength(1);
      const id = String((settled[0]?.fields as Record<string, unknown>).channel_id);
      for (const c of LIST.calls.slice(i, i + 5)) expect(c.why).toContain(`${id.slice(0, 10)}... settled`);
    }
  });
});

describe("a reviewed line is found by its spec name, its spec version and its genesis together", () => {
  const first = REVIEWED[0]!;
  const other = { ...first, genesisHash: "0x" + "12".repeat(32) };

  it("finds the line of the genesis asked, not the first of that name and version", () => {
    expect(reviewedLine(other, [first, other])).toBe(other);
  });

  it("refuses a spec no line names, never giving another spec's line", () => {
    expect(() => reviewedLine({ ...first, specName: "no-such-spec" })).toThrow('spec "no-such-spec"');
  });
});
