// Review of the 1014039 decoder row (43ba6da4), R39-1: the stable witness's joins read each value by
// its run and seq, and hold the params of some reads, but never the method of any read, so anchor 1
// (H, the finalized head) is taken from whatever call answered it. The rule under test: "Match
// request.kind, request.method and request.params to lists/<name>.json.calls[seq]", with the
// request named for each value (anchor 0 is chain_getBlockHash [0], anchor 1 chain_getFinalizedHead
// []). The judge holds a tape to its list, but the list is a fixture file too: a list and tape
// changed together, with the run's envelope written again, pass the judge, and then only a join can
// refuse. Each test below changes one read's request in list and tape alike, in memory, shows the
// judge passes, and asks the joins to refuse. Each fails on 43ba6da4: stableWitness returns a witness.
// A fix that holds each read's method and params to the request the join names makes each pass.
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { canonicalJson } from "../src/store.js";
import { sumsOf } from "../src/sums.js";
import { judgeRun1, recordedRun1, run1Files, stableWitness } from "./helpers/recorded-testnet-run1.js";

const sha256 = (b: string) => createHash("sha256").update(b).digest("hex");
const FILES = run1Files();

/** The witness's files with one run's list and tape each changed once, the run's envelope written again. */
function changed(run: string, list: [string, string], tape: [string, string]): Record<string, string> {
  const before = FILES[`lists/${run}.json`] as string;
  const oldTape = FILES[`runs/${run}/tape.jsonl`] as string;
  for (const [text, [find]] of [[before, list], [oldTape, tape]] as const) {
    if (text.split(find).length !== 2) throw new Error(`${run}: ${JSON.stringify(find)} does not occur exactly once`);
  }
  const next = before.replace(list[0], list[1]);
  const nextTape = oldTape.replace(tape[0], tape[1]);
  const runJson = (FILES[`runs/${run}/run.json`] as string).replace(sha256(before), sha256(next));
  return { ...FILES, [`lists/${run}.json`]: next, [`runs/${run}/run.json`]: runJson, [`runs/${run}/tape.jsonl`]: nextTape, [`runs/${run}/SHA256SUMS`]: sumsOf([["run.json", runJson], ["tape.jsonl", nextTape]]) };
}
/** One read's method renamed in its list and its tape. */
const renamed = (run: string, method: string, to: string) => changed(run, [`"method": "${method}"`, `"method": "${to}"`], [`"method":"${method}"`, `"method":"${to}"`]);

describe("review R39-1: the stable witness holds each read to the request its join names", () => {
  it("control: the committed witness joins", () => {
    expect(recordedRun1().height).toBeGreaterThan(0);
  });

  it("R39-1b refuses an H that is not the answer to chain_getFinalizedHead: anchor 1 asked as chain_getHead, the best block", () => {
    const files = renamed("anchor", "chain_getFinalizedHead", "chain_getHead");
    expect(() => judgeRun1(files)).not.toThrow();
    expect(() => stableWitness(files)).toThrow();
  });

  // Every other read the joins take a value from, its method renamed to another of the RPC name form.
  // Anchor 0 is held already: judgeTries' factsOf refuses a recording with no answer to
  // chain_getBlockHash [0], so a changed anchor 0 fails at the judge (the review tried it).
  for (const [run, seq, method] of [
    ["runtime", 0, "chain_getHeader"],
    ["boundary", 0, "chain_getBlockHash"],
    ["runtime", 1, "state_getRuntimeVersion"],
    ["boundary", 1, "state_getRuntimeVersion"],
    ["runtime", 2, "state_getStorage"],
    ["metadata", 0, "state_getMetadata"],
    ["parent-metadata", 0, "state_getMetadata"],
  ] as const) {
    it(`R39-1c refuses ${run} ${seq} when it was not asked as ${method}`, () => {
      const files = renamed(run, method, "review_otherCall");
      expect(() => judgeRun1(files)).not.toThrow();
      expect(() => stableWitness(files)).toThrow();
    });
  }
});

/** One read's answer changed in its tape alone, the run's sums written again: the list still asks what was asked. */
function reanswered(run: string, seq: number, change: (result: unknown) => unknown): Record<string, string> {
  const lines = (FILES[`runs/${run}/tape.jsonl`] as string).split("\n");
  const entry = JSON.parse(lines[seq + 1] as string) as { answer: { result: unknown } };
  entry.answer.result = change(entry.answer.result);
  lines[seq + 1] = canonicalJson(entry);
  const tape = lines.join("\n");
  const sums = sumsOf([["run.json", FILES[`runs/${run}/run.json`] as string], ["tape.jsonl", tape]]);
  return { ...FILES, [`runs/${run}/tape.jsonl`]: tape, [`runs/${run}/SHA256SUMS`]: sums };
}

describe("the stable witness holds its answers to one another, not only to their runs", () => {
  const { head, parent, executing, childMetadata } = recordedRun1();
  const otherHash = "0x" + "22".repeat(32);
  const flippedEnd = (hex: unknown) => `${String(hex).slice(0, -2)}${String(hex).endsWith("00") ? "01" : "00"}`;
  const faults: readonly [what: string, join: string, files: () => Record<string, string>][] = [
    ["a header that does not hash to H", "header", () => reanswered("runtime", 0, (h) => ({ ...(h as object), stateRoot: otherHash }))],
    ["another canonical hash at the header's number", "canonical", () => reanswered("boundary", 0, () => otherHash)],
    ["a read in the parent's place asked at H", "parent", () => changed("parent-metadata", [parent, head], [parent, head])],
    ["metadata at H that differs from the parent's", "stability", () => reanswered("metadata", 0, flippedEnd)],
    ["the finalized head asked with a param", "head", () => changed("anchor", [`"chain_getFinalizedHead",\n      "params": []`, `"chain_getFinalizedHead",\n      "params": [\n        "${head}"\n      ]`], [`"chain_getFinalizedHead","params":[]`, `"chain_getFinalizedHead","params":["${head}"]`])],
    ["a version at the parent that differs from the one at H", "versions", () => reanswered("boundary", 1, (v) => ({ ...(v as object), specVersion: 1 }))],
  ];

  it.each(faults)("refuses %s, by the %s join", (_what, join, files) => {
    const planted = files();
    expect(() => judgeRun1(planted)).not.toThrow();
    expect(() => stableWitness(planted)).toThrow(new RegExp(`^${join}: `));
  });

  it("pins H with the metadata asked at its parent, not the metadata asked at H", () => {
    expect([executing.at, childMetadata.at]).toEqual([parent, head]);
  });
});
