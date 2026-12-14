import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { renderSavedOffers, runOffersReader } from "../scripts/offers-reader.mjs";

const fixture = readFileSync(new URL("fixtures/offers-reader/synthetic-offers.json", import.meta.url), "utf8");
const { data, pagination } = JSON.parse(fixture);
const [outer] = data;
const low = "STOP escrow below minimum";
const badMinimum = "UNKNOWN minimum unparsed";
const badDuration = "UNKNOWN duration unparsed";
const unitMissing = "UNKNOWN unit missing";
const pathSentinel = "synthetic-input-path.json";
const fileRefusal = "Refused: expected a supported saved offers file.\n";
const callerRefusal = "Refused: expected positive raw escrow, positive duration, and unit blocks or seconds.\n";

function body(terms: string) {
  const fields = Object.fromEntries(Object.entries(outer).filter(([key]) => key !== "offer"));
  return `{"data":[{${JSON.stringify(fields).slice(1, -1)},"offer":{${terms}}}],"pagination":${JSON.stringify(pagination)}}`;
}

const terms = (minimum: string, duration = "3600") => body(`"minEscrow":${minimum},"maxDuration":${duration}`);
const read = (text: string, escrow = "100", duration = "3600", unit = "blocks") =>
  renderSavedOffers(text, escrow, duration, unit);

function privateValues(value: unknown): string[] {
  if (value !== null && typeof value === "object") return Object.values(value).flatMap(privateValues);
  const text = String(value);
  return /synthetic-|^\d{8,}$/.test(text) ? [text] : [];
}

function run(text: string, args: string[], exit: number, stdout: string, stderr: string) {
  const directory = mkdtempSync(join(tmpdir(), "saved-offers-"));
  const path = join(directory, pathSentinel);
  try {
    writeFileSync(path, text);
    let out = "", err = "";
    const code: number = runOffersReader(
      args.map(arg => arg === pathSentinel ? path : arg),
      { write: (s: string) => { out += s; } }, { write: (s: string) => { err += s; } },
    );
    expect({ code, out, err }).toEqual({ code: exit, out: stdout, err: stderr });
    for (const token of [...privateValues({ data, pagination }), pathSentinel]) {
      expect(out).not.toContain(token);
      expect(err).not.toContain(token);
    }
    expect(readdirSync(directory)).toEqual([pathSentinel]);
    expect(readFileSync(path, "utf8")).toBe(text);
  } finally {
    rmSync(directory, { recursive: true });
  }
}

describe("saved offers feed", () => {
  it("reads the saved data envelope in row order and ignores pagination totals", () => {
    const output = [low, unitMissing, unitMissing];
    expect(read(fixture)).toEqual(output);
    run(fixture, [pathSentinel, "100", "3600", "blocks"], 0, output.join("\n") + "\n", "");
    expect(read(JSON.stringify({ data: [], pagination }))).toEqual([]);
  });

  it("allows an unrelated file name with the same saved response shape", () => {
    run(fixture, [pathSentinel, "100", "3600", "seconds"], 0, [low, unitMissing, unitMissing].join("\n") + "\n", "");
  });

  it("compares raw and display minimums exactly", () => {
    for (const [wire, threshold, below] of [
      ['"12"', "12", "11"], ["12", "12", "11"],
      ['"0.5 FLOP"', "500000000000000000", "499999999999999999"],
      ['"1.28 FLOP"', "1280000000000000000", "1279999999999999999"],
      ['"1 FLOP"', "1000000000000000000", "999999999999999999"],
      ["9007199254740993", "9007199254740993", "9007199254740992"],
      ["8".repeat(311), "8".repeat(311), "8".repeat(310) + "7"],
    ] as const) {
      expect(read(terms(wire), threshold)).toEqual([unitMissing]);
      expect(read(terms(wire), below)).toEqual([low]);
    }
    expect(read(terms('"0.000000000000000001 FLOP"'), "1")).toEqual([unitMissing]);
  });

  it("does not invent a zero minimum or accept alternate numeric forms", () => {
    for (const wire of [
      "0", "-0", "-2", "1.5", "1e2", "null", "true", "[]", "{}", '"01"', '"+2"',
      '"1e2"', '"1.5"', '"0.5 flop"', '"0 FLOP"', '"-1 FLOP"', '"1.0000000000000000001 FLOP"', '"1 OTHER"',
    ]) expect(read(terms(wire))).toEqual([badMinimum]);
    expect(read(body('"maxDuration":"3600"'))).toEqual([badMinimum]);
    expect(read(body('"minEscrow":101'))).toEqual([low]);
  });

  it("requires positive granted duration before reporting the unconfirmed unit", () => {
    for (const wire of ["0", "-1", "1.5", "1e3", '"03600"', '"-1"', '"1e3"', "null", "true", "{}", "[]"]) {
      expect(read(terms("1", wire))).toEqual([badDuration]);
    }
    expect(read(body('"minEscrow":"1"'))).toEqual([badDuration]);
    for (const duration of ["1", "3600", "9007199254740993"]) {
      expect(read(terms("1", JSON.stringify(duration)), "100", "3600", "blocks")).toEqual([unitMissing]);
      expect(read(terms("1", JSON.stringify(duration)), "100", "3600", "seconds")).toEqual([unitMissing]);
    }
    expect(read(body('"minEscrow":"1","maxDuration":"3600","durationUnit":"blocks"'))).toEqual([unitMissing]);
  });

  it("refuses malformed or unrelated envelopes before any row", () => {
    for (const text of [
      "{}", "[]", '{"items":[],"synthetic":true}', '{"data":[]}', '{"data":[],"pagination":null}',
      '{"data":[],"pagination":{},"extra":1}', '{"data":null,"pagination":{}}', "[",
      JSON.stringify({ data: [{}, ...data], pagination }),
      JSON.stringify({ data: [...data, { ...outer, offer: null }], pagination }),
      JSON.stringify({ data: [{ ...outer, minerSignature: null }], pagination }),
    ]) run(text, [pathSentinel, "100", "3600", "blocks"], 2, "", fileRefusal);
  });

  it("validates all caller terms before reading a saved body", () => {
    for (const bad of ["0", "-1", "+1", "01", "1.1", "1e2", "1 FLOP", "", "1\n"]) {
      run("not JSON", [pathSentinel, bad, "3600", "blocks"], 2, "", callerRefusal);
      run("not JSON", [pathSentinel, "1", bad, "blocks"], 2, "", callerRefusal);
    }
    run("not JSON", [pathSentinel, "1", "3600", "minutes"], 2, "", callerRefusal);
  });

  it("rejects leading-zero display minimums, empty fractions, and trailing text", () => {
    for (const minimum of ["01 FLOP", "00.5 FLOP", "1. FLOP", "1 FLOP extra", "1 FLOP\n"]) {
      expect(read(terms(JSON.stringify(minimum)), "2000000000000000000")).toEqual([badMinimum]);
    }
  });

  it("refuses malformed pages with the saved-envelope error", () => {
    for (const text of [
      "null",
      JSON.stringify({ data: {}, pagination }),
      JSON.stringify({ data: [], pagination, extra: 1 }),
      JSON.stringify({ data: [], pagination: { ...pagination, extra: 1 } }),
      JSON.stringify({ data: [], pagination: { ...pagination, hasMore: "yes" } }),
    ]) {
      expect(() => read(text)).toThrow(new Error(fileRefusal.trimEnd()));
    }
  });

  it("requires three nonnegative integer pagination counters", () => {
    for (const key of ["total", "limit", "offset"]) {
      for (const value of [-1, 1.5, "1", null]) {
        const text = JSON.stringify({ data: [], pagination: { ...pagination, [key]: value } });
        expect(() => read(text)).toThrow(new Error(fileRefusal.trimEnd()));
      }
    }
  });

  it("refuses invalid rows even after a valid one", () => {
    const { venue: _venue, ...withoutVenue } = outer;
    for (const bad of [
      { ...outer, offer: [] },
      { ...outer, onChainFacts: [] },
      { ...outer, extra: 1 },
      { ...outer, offer: "invalid" },
      { ...outer, onChainFacts: null },
      { ...outer, publishedAt: null },
      { ...withoutVenue, extra: 1 },
      { ...outer, venueVerified: "false" },
    ]) {
      const text = JSON.stringify({ data: [outer, bad], pagination });
      expect(() => read(text)).toThrow(new Error(fileRefusal.trimEnd()));
      run(text, [pathSentinel, "100", "3600", "blocks"], 2, "", fileRefusal);
    }
  });

  it("prints usage for too few or too many arguments and no output for an empty page", () => {
    const usage = "Usage: node scripts/offers-reader.mjs <saved offers JSON> <raw escrow> <duration> <blocks|seconds>\n";
    for (const args of [
      [pathSentinel, "100", "3600"],
      [pathSentinel, "100", "3600", "blocks", "extra"],
    ]) run(fixture, args, 2, "", usage);
    run(JSON.stringify({ data: [], pagination }), [pathSentinel, "100", "3600", "blocks"], 0, "", "");
  });

  it("keeps signatures and other private values out of every disposition and refusal", () => {
    const tokens = privateValues({ data, pagination });
    for (const value of [outer.minerSignature, outer.offer.miner, outer.offer.enclaveKey, outer.offer.nonce, outer.offer.modelHash]) {
      expect(tokens).toContain(value);
    }
    const varied = [
      { ...outer, offer: { ...outer.offer, minEscrow: "1" } },
      { ...outer, offer: { ...outer.offer, minEscrow: "0" } },
      { ...outer, offer: { ...outer.offer, minEscrow: "1", maxDuration: "" } },
      outer,
    ];
    const saved = JSON.stringify({ data: varied, pagination });
    run(saved, [pathSentinel, "100", "1", "blocks"], 0, [unitMissing, badMinimum, badDuration, low].join("\n") + "\n", "");
    run(saved, [pathSentinel, "0", "1", "blocks"], 2, "", callerRefusal);
    run(saved.slice(0, -1), [pathSentinel, "100", "1", "blocks"], 2, "", fileRefusal);
    const source = readFileSync(new URL("../scripts/offers-reader.mjs", import.meta.url), "utf8");
    expect([...source.matchAll(/^import .+ from "([^"]+)";/gm)].map(match => match[1])).toEqual([
      "node:path", "node:url", "./bounded-json.mjs", "./exact-integer-json.mjs",
    ]);
    expect(source).not.toMatch(/\b(?:fetch|WebSocket|writeFileSync|spawnSync)\s*\(|https?:\/\/|import\s*\(/);
  });
});
