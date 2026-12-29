import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { HASHERS, PRIMITIVES } from "../src/scale/metadata.js";
import { MAX_INPUT_BYTES, ScaleError } from "../src/scale/reader.js";
import { REVIEWED, STATED_ENTRIES, STATED_TABLE, copyBytes } from "../src/scale/shape.js";

const readJson = (rel: string): unknown => JSON.parse(readFileSync(new URL(rel, import.meta.url), "utf8"));

/** The result of seq 1 of the shipped tape, which is chain_getBlockHash [0]. */
const shippedGenesis = (): string => {
  const text = readFileSync(new URL("../fixtures/recording-20261111160917-3c228907aa129a01/tape.jsonl", import.meta.url), "utf8");
  const calls = text.split("\n").flatMap((line) => {
    if (line.trim() === "") return [];
    const row = JSON.parse(line) as {
      seq?: number;
      request?: { method?: string; params?: unknown };
      answer?: { result?: unknown };
    };
    return row.request === undefined ? [] : [row];
  });
  const call = calls.find((row) => row.seq === 1);
  const params = call?.request?.params;
  if (call === undefined || call.request?.method !== "chain_getBlockHash" || !Array.isArray(params) || params.length !== 1 || params[0] !== 0) {
    throw new Error("seq 1 of the shipped tape is not chain_getBlockHash [0]");
  }
  if (typeof call.answer?.result !== "string") throw new Error("seq 1 of the shipped tape holds no result");
  return call.answer.result;
};

/** The top level spec_version of a shape file shipped in observatory. */
const specVersionOf = (name: string): number => {
  const doc = readJson(`../shapes/${name}`) as { spec_version?: unknown };
  if (typeof doc.spec_version !== "number") throw new Error(`${name} has no spec_version`);
  return doc.spec_version;
};

const lineOf = (spec: number) => REVIEWED.find((row) => row.specName === "tzkv-runtime" && row.specVersion === spec);

describe("frozen values, shipped line fields, and copyBytes", () => {
  it("expects the nine values that must be frozen to be frozen", () => {
    expect(Object.isFrozen(REVIEWED)).toBe(true);
    expect(Object.isFrozen(lineOf(1014014))).toBe(true);
    expect(Object.isFrozen(lineOf(1014020))).toBe(true);
    expect(STATED_ENTRIES.length).toBeGreaterThan(0);
    expect(Object.isFrozen(STATED_ENTRIES)).toBe(true);
    for (const pair of STATED_ENTRIES) expect(Object.isFrozen(pair)).toBe(true);
    expect(Object.isFrozen(PRIMITIVES)).toBe(true);
    expect(Object.isFrozen(HASHERS)).toBe(true);
    expect(STATED_TABLE.length).toBeGreaterThan(0);
    expect(Object.isFrozen(STATED_TABLE)).toBe(true);
    for (const pallet of STATED_TABLE) {
      expect(pallet.entries.length).toBeGreaterThan(0);
      expect(Object.isFrozen(pallet.entries)).toBe(true);
      for (const entry of pallet.entries) expect(Object.isFrozen(entry)).toBe(true);
    }
  });

  it("expects the five shipped line fields to equal the files", () => {
    for (const name of ["tzkv-runtime-1014029.json", "tzkv-runtime-1014031.json"]) {
      const shapeFile = `shapes/${name}`;
      const line = REVIEWED.find((row) => row.specName === "tzkv-runtime" && row.shapeFile === shapeFile);
      expect(line, shapeFile).toBeDefined();
      expect(line?.specVersion).toBe(specVersionOf(name));
    }
    const genesis = shippedGenesis();
    for (const spec of [1014020, 1014029, 1014031]) {
      const line = lineOf(spec);
      expect(line, String(spec)).toBeDefined();
      expect(line?.genesisHash).toBe(genesis);
    }
  });

  it("expects copyBytes to refuse one byte over the limit", () => {
    const bytes = new Uint8Array(MAX_INPUT_BYTES + 1);
    let thrown: unknown = "returned";
    try {
      copyBytes(bytes, "the bytes");
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(ScaleError);
    expect(thrown instanceof ScaleError ? thrown.message : "").toBe(
      `the bytes is ${bytes.length} bytes, more than the ${MAX_INPUT_BYTES} this decoder reads`,
    );
  });

  it("expects copyBytes to return a new array that stays as it was", () => {
    const caller = Uint8Array.of(1, 2, 3);
    const before = Uint8Array.from(caller);
    const copy = copyBytes(caller, "the bytes");
    caller[0] = 9;
    expect(copy).not.toBe(caller);
    expect(copy).toEqual(before);
  });
});
