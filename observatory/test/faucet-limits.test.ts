import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { renderFaucetGuidance } from "../scripts/faucet-guidance.mjs";
import { renderFaucetLimits, runFaucetLimitsCli } from "../scripts/faucet-limits.mjs";

const fixtureDir = new URL("fixtures/faucet-limits/", import.meta.url);
const fixture = fileURLToPath(new URL("synthetic-limits.json", fixtureDir));
const wire = readFileSync(fixture, "utf8");
const body = (minimum: string) => `{"faucet":{"agent":{"minimumRefillSpendFlop":${minimum}}}}`;
const met = "FLOOR MET\nGRANT UNKNOWN\n";
const short = (amount: string) => `FLOOR SHORT\nSHORTFALL ${amount}\nGRANT UNKNOWN\n`;
const unknown = (reason: string) => `UNKNOWN minimum ${reason}\nGRANT UNKNOWN\n`;

function run(args: string[]) {
  let stdout = "", stderr = "";
  const exit = runFaucetLimitsCli(
    args,
    { write: (text: string) => { stdout += text; } },
    { write: (text: string) => { stderr += text; } },
  );
  return { exit, stdout, stderr };
}

describe("saved faucet limits", () => {
  it("compares spend above, equal to and below the saved floor", () => {
    for (const spend of ["0.6", "0.600", "0.425", "0.4250"]) {
      expect(renderFaucetLimits(wire, spend)).toBe(met);
    }
    expect(renderFaucetLimits(wire, "0.424")).toBe(short("0.001"));
    expect(renderFaucetLimits(wire, "0.4150")).toBe(short("0.0100"));
    expect(renderFaucetLimits(body('"0"'), "0")).toBe(met);
    expect(renderFaucetLimits(body('"123"'), "122")).toBe(short("1"));
  });

  it("preserves 18 fractional places and separates very large spend figures", () => {
    const prefix = "9".repeat(310);
    expect(renderFaucetLimits(body(`"${prefix}2"`), prefix + "1")).toBe(short("1"));
    expect(renderFaucetLimits(body('"12345678901234567890.000000000000000001"'),
      "12345678901234567890")).toBe(short("0.000000000000000001"));
    expect(renderFaucetLimits(body('"1.000000000000000000"'), "0.999999999999999999"))
      .toBe(short("0.000000000000000001"));
  });

  it("distinguishes missing minimums from unparsed wire values", () => {
    for (const text of ["{}", '{"faucet":{"agent":{}}}', "null", '{"faucet":{}}']) {
      expect(renderFaucetLimits(text, "0")).toBe(unknown("missing"));
    }
    for (const value of [
      "0.425", "1", "null", "true", "[]", "{}", '"1e2"', '"+1"', '"-1"',
      '"01"', '"0.0000000000000000001"', '".4"', '"1."', '" 1"', '"1\\n"', '""',
    ]) {
      expect(renderFaucetLimits(body(value), "1")).toBe(unknown("unparsed"));
    }
    expect(run([fixture, "0.424"])).toEqual({ exit: 0, stdout: short("0.001"), stderr: "" });
  });

  it("rejects invalid spend before touching a file or writing a result", () => {
    const path = fixture + ".absent";
    for (const spend of ["", "+1", "-1", "1e2", "01", "0.1234567890123456789",
      "1 FLOP", "1\n", " 1", ".4", "1."]) {
      expect(run([path, spend])).toEqual({
        exit: 2, stdout: "", stderr: "Refused: expected spend as a non-negative display FLOP decimal.\n",
      });
    }
    expect(run([path, "1"])).toEqual({
      exit: 2, stdout: "", stderr: "Refused: expected a readable saved limits JSON file.\n",
    });
    for (const args of [[], [fixture], [fixture, "1", "extra"], ["", "1"]]) {
      expect(run(args)).toEqual({
        exit: 2, stdout: "", stderr: "Usage: node scripts/faucet-limits.mjs <saved limits JSON> <spend FLOP>\n",
      });
    }
    expect(() => renderFaucetLimits(wire, "1e2"))
      .toThrow("Refused: expected spend as a non-negative display FLOP decimal.");
    expect(() => renderFaucetLimits('{"faucet":', "1")).toThrow();
    expect(() => renderFaucetLimits('{"faucet":{"agent":{"minimumRefillSpendFlop":"1","minimumRefillSpendFlop":"2"}}}', "1"))
      .toThrow("duplicate");
  });

  it("limits output to the floor, shortfall and unknown grant for every fixture", () => {
    const files = readdirSync(fixtureDir, { withFileTypes: true });
    expect(files.map(file => file.name)).toEqual(["synthetic-limits.json"]);
    for (const file of files) {
      expect(file.isFile()).toBe(true);
      const text = readFileSync(new URL(file.name, fixtureDir), "utf8");
      const sentinels = [...text.matchAll(/"(synthetic-[^"]+)"/g)].map(match => match[1]!);
      expect(sentinels).toContain("synthetic-claimService-genesisHash");
      expect(sentinels).toContain("synthetic-faucet-agent-rewardGuidance");
      expect(sentinels).toContain("synthetic-sponsor-validator-signer");
      const outputs = [
        renderFaucetLimits(text, "0.6"),
        renderFaucetLimits(text, "0.424"),
        renderFaucetLimits(text.replace('"minimumRefillSpendFlop":', '"unusedMinimum":'), "0.6"),
        renderFaucetLimits(text.replace('"0.425"', "0.425"), "0.6"),
      ];
      expect(outputs).toEqual([met, short("0.001"), unknown("missing"), unknown("unparsed")]);
      for (const output of outputs) {
        for (const sentinel of sentinels) expect(output).not.toContain(sentinel);
      }
    }
    // Give the candidate grant formulas distinct values and check both floor outcomes.
    const alternate = '{"faucet":{"agent":{"minimumRefillSpendFlop":"1","refillFlop":37,"refillSpendMultiplier":61}}}';
    expect(renderFaucetLimits(alternate, "2")).toBe(met);
    expect(renderFaucetLimits(alternate, "0")).toBe(short("1"));
  });

  it("keeps the saved guidance refill unknown and uses only offline parsing", () => {
    expect(renderFaucetGuidance("", wire)).toContain("**Refill:** UNKNOWN");
    const script = readFileSync(new URL("../scripts/faucet-limits.mjs", import.meta.url), "utf8");
    const imports = [...script.matchAll(/^import .+ from "[^"]+";/gm)].map(match => match[0]);
    expect(imports).toEqual([
      'import { resolve } from "node:path";',
      'import { pathToFileURL } from "node:url";',
      'import { BOUNDED_JSON_REFUSAL, BoundedJsonRefusal, readBoundedText } from "./bounded-json.mjs";',
      'import { parseExactJSON } from "./exact-integer-json.mjs";',
    ]);
    expect(script).not.toMatch(/\b(?:fetch|WebSocket)\s*\(|https?:\/\/|claim_faucet|@flop-labs|import\s*\(/);
  });
});
