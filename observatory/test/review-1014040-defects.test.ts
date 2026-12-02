// Review of the flop-testnet 1014040 row (commit 80caa020), by a reviewer who wrote none
// of it: the defects. Each test fails on 80caa020 and passes once the defect it names is fixed. The
// controls change copies in memory only, and no number is typed: each is read from the window.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { recordedWindow, windowFiles, windowWitness } from "./helpers/recorded-testnet-window.js";

const pkg = (rel: string) => readFileSync(new URL(`../${rel}`, import.meta.url), "utf8");
const FILES = windowFiles();
const W = recordedWindow();

describe("defect R40-1: window.json's endpoint is never joined to the endpoint the runs were asked of", () => {
  it("refuses window.json naming an endpoint no run of the window was asked of, at the notes join", () => {
    const asked = W.judged.tries.map((t) => t.run.endpoint);
    expect(new Set(asked).size).toBe(1);
    const other = (FILES["window.json"] as string).replace(W.endpoint, `${W.endpoint}.another`);
    expect(other).not.toBe(FILES["window.json"]);
    expect(() => windowWitness({ ...FILES, "window.json": other })).toThrow(/^notes: /);
  });
});

describe("defect R40-2: RULES.md section 10's window exception does not say the later blocks are pinned with P's metadata", () => {
  it("names, among what it leaves unproved, that no metadata is read at the parent of any block but the first, so each later block is pinned with the metadata answered at P", () => {
    const rules = pkg("RULES.md").replace(/\s+/g, " ");
    const ten = rules.slice(rules.indexOf("The recorded window exception"), rules.indexOf("Any other new runtime takes every step."));
    const unproved = ten.slice(ten.indexOf("What that leaves unproved"));
    expect(unproved.length).toBeGreaterThan("What that leaves unproved".length);
    expect(unproved).toContain(`${W.first - 1}`);
    expect(unproved).toMatch(/pinned with/);
  });
});
