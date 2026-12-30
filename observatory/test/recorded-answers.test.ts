// What a test may take as a fact from recorded answers: every try of one endpoint, each with its own
// request list, one result for one call, nothing from a failed call, and one value for one key of a batch.
import { describe, expect, it } from "vitest";
import { sumsOf } from "../src/sums.js";
import { answeredOf, factsOf } from "./helpers/answered-facts.js";
import { readBatchAnswer } from "./helpers/batch-answer.js";
import { judgeRun1, run1Files } from "./helpers/recorded-testnet-run1.js";

const FILES = run1Files();
const text = (name: string) => FILES[name] as string;
const call = (seq: number, method: string, params: unknown[], result: unknown) => ({ tape: "planted/tape.jsonl", seq, method, params, result });

describe("tries judged together", () => {
  it("are refused when they were not all asked of one endpoint", () => {
    const run = text("runs/metadata/run.json").replace("rpc wss://testnet.flop.network", "rpc wss://rpc.devnet.flop.network");
    const sums = sumsOf([["run.json", run], ["tape.jsonl", text("runs/metadata/tape.jsonl")]]);
    expect(() => judgeRun1({ ...FILES, "runs/metadata/run.json": run, "runs/metadata/SHA256SUMS": sums })).toThrow("not all asked of one endpoint");
  });

  it("are refused when two tries' request lists are swapped", () => {
    const swapped = { ...FILES, "lists/runtime.json": text("lists/boundary.json"), "lists/boundary.json": text("lists/runtime.json") };
    expect(() => judgeRun1(swapped)).toThrow("run.json names another request list");
  });
});

describe("facts from answered calls", () => {
  const genesis = call(0, "chain_getBlockHash", [0], "0x" + "99".repeat(32));

  it("gives no answer to a call answered twice with different results", () => {
    const facts = factsOf("planted", [genesis, call(1, "system_chain", [], "one"), call(2, "system_chain", [], "two")]);
    expect(() => facts.answerTo("system_chain", [])).toThrow("answered system_chain [] twice, differently");
  });

  it("takes nothing from a failed call", () => {
    const calls = [
      { method: "system_chain", params: [], why: "planted", answer: { error: "rpc socket error" } },
      { method: "system_chain", params: [], why: "planted", answer: { result: "one" } },
    ];
    expect(answeredOf("planted/tape.jsonl", calls)).toEqual([call(1, "system_chain", [], "one")]);
  });
});

it("refuses a batch answer that lists one key twice, taking neither value", () => {
  const at = "0x" + "ab".repeat(32);
  const key = "0x0101";
  expect(readBatchAnswer([{ block: at, changes: [[key, "0x01"], [key, "0x02"]] }], [key], at)).toEqual({
    read: false,
    refused: `the batch at ${at} is refused: change 1 lists the key ${key} twice`,
  });
});
