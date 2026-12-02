// Review of the 1014039 decoder row (43ba6da4), R39-2: four joins of the stable witness
// (test/helpers/recorded-testnet-run1.ts) have no negative control in the author's tests: the child
// reads asked at H, runtime 2 asked for System.LastRuntimeUpgrade, runtime 0 asked at H and boundary
// 0 asked at the header's number. A mutant that skips any of them leaves
// test/runtime-testnet-1014039-run1.test.ts green (mutants/review-1014039.json). These controls pass
// on 43ba6da4 and each kills one of those mutants: each changes one read's params in list and tape
// alike, in memory, writes the run's envelope again so the judge passes, and requires the join's own
// refusal. Every value is read from the witness's files; no hash or height is typed.
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { sumsOf } from "../src/sums.js";
import { EVENTS_KEY, LAST_RUNTIME_UPGRADE_KEY } from "./helpers/recorded.js";
import { judgeRun1, recordedRun1, run1Files, stableWitness } from "./helpers/recorded-testnet-run1.js";

const sha256 = (b: string) => createHash("sha256").update(b).digest("hex");
const FILES = run1Files();
const W = recordedRun1();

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
/** A list's call as the written form spells its method and its one param. */
const listed = (method: string, param: string) => `"method": "${method}",\n      "params": [\n        ${param}\n      ]`;
const taped = (method: string, param: string) => `"method":"${method}","params":[${param}]`;
const q = (s: string) => JSON.stringify(s);

describe("review R39-2: the joins the author's controls leave unexercised, each refused at its own name", () => {
  it("refuses the child's metadata asked at P: child", () => {
    const files = changed("metadata", [listed("state_getMetadata", q(W.head)), listed("state_getMetadata", q(W.parent))], [taped("state_getMetadata", q(W.head)), taped("state_getMetadata", q(W.parent))]);
    expect(() => judgeRun1(files)).not.toThrow();
    expect(() => stableWitness(files)).toThrow(`child: metadata 0 is asked at ${W.parent}, not at H ${W.head}`);
  });

  it("refuses runtime 2 asked for another storage key than System.LastRuntimeUpgrade: child", () => {
    const files = changed("runtime", [q(LAST_RUNTIME_UPGRADE_KEY), q(EVENTS_KEY)], [q(LAST_RUNTIME_UPGRADE_KEY), q(EVENTS_KEY)]);
    expect(() => judgeRun1(files)).not.toThrow();
    expect(() => stableWitness(files)).toThrow("child: runtime 2 is not System.LastRuntimeUpgrade at H");
  });

  it("refuses runtime 0 asked at P though it answers H's header: header", () => {
    const files = changed("runtime", [listed("chain_getHeader", q(W.head)), listed("chain_getHeader", q(W.parent))], [taped("chain_getHeader", q(W.head)), taped("chain_getHeader", q(W.parent))]);
    expect(() => judgeRun1(files)).not.toThrow();
    expect(() => stableWitness(files)).toThrow(`header: runtime 0 asks the header at ${W.parent}, not at H ${W.head}`);
  });

  it("refuses boundary 0 asked at the height before H's though it answers H: canonical", () => {
    const before = String(W.height - 1);
    const files = changed("boundary", [listed("chain_getBlockHash", String(W.height)), listed("chain_getBlockHash", before)], [taped("chain_getBlockHash", String(W.height)), taped("chain_getBlockHash", before)]);
    expect(() => judgeRun1(files)).not.toThrow();
    expect(() => stableWitness(files)).toThrow(`canonical: boundary 0 asks the hash at ${before}, not at the header's number ${W.height}`);
  });
});
