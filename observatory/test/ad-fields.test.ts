import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { runAdFields } from "../scripts/ad-fields.mjs";

const fixture = readFileSync(new URL("fixtures/ad-fields/synthetic-ad.json", import.meta.url), "utf8");
const fileArg = "synthetic-file-path.json";
const usage = "Refused: expected one saved ad file.\n";
const issued = "913579024681357902469";
const numericKey = "723456789000123456789";
const extra = "synthetic-extra-field-sentinel";
const tokens = [...fixture.matchAll(/"(synthetic-[^"]+)"/g)].map(match => match[1]!);
const expected = [
  "account PRESENT",
  "genesis PRESENT",
  "enclave PRESENT",
  "endpoint PRESENT",
  "model PRESENT",
  "issued PARSED",
  "signature PRESENT",
  "validity UNKNOWN",
  "match UNKNOWN",
  "fresh UNKNOWN",
];

function check(body: string | undefined, lines: string[], args = [fileArg], status = 0) {
  const directory = mkdtempSync(join(tmpdir(), "ad-fields-"));
  const path = join(directory, fileArg);
  try {
    if (body !== undefined) writeFileSync(path, body);
    let stdout = "", stderr = "";
    const exit: number = runAdFields(
      args.map(arg => arg === fileArg ? path : arg),
      { write: (text: string) => { stdout += text; } },
      { write: (text: string) => { stderr += text; } },
    );
    expect({ exit, stdout, stderr }).toEqual({
      exit: status, stdout: lines.length ? lines.join("\n") + "\n" : "", stderr: status === 0 ? "" : usage,
    });
    for (const token of [...tokens, issued, numericKey, extra, fileArg]) {
      expect(stdout).not.toContain(token);
      expect(stderr).not.toContain(token);
    }
    expect(readdirSync(directory)).toEqual(body === undefined ? [] : [fileArg]);
    if (body !== undefined) expect(readFileSync(path, "utf8")).toBe(body);
  } finally {
    rmSync(directory, { recursive: true });
  }
}

function withLine(index: number, line: string) {
  return expected.map((old, i) => i === index ? line : old);
}

describe("saved advertisement fields", () => {
  it("labels all seven fields in fixed order without emitting any value", () => {
    expect(tokens).toHaveLength(6);
    check(fixture.trimEnd().slice(0, -1) + `,"ignored":"${extra}"}`, expected);
  });

  it("reports an absent signature without claiming validity", () => {
    check(fixture.replace(/,\n  "signature": "[^"]+"/, ""), withLine(6, "signature MISSING"));
  });

  it("reports an empty account as missing", () => {
    check(fixture.replace("synthetic-account-sentinel", ""), withLine(0, "account MISSING"));
  });

  it("accepts a one-character account string", () => {
    check(fixture.replace("synthetic-account-sentinel", "a"), expected);
  });

  it.each([
    ["enclave", "synthetic-enclave-sentinel", 2],
    ["endpoint", "synthetic-endpoint-sentinel", 3],
    ["model", "synthetic-model-sentinel", 4],
  ] as const)("reports a missing %s value", (label, sentinel, index) => {
    for (const wire of ['""', "null", "17"]) {
      check(fixture.replace(JSON.stringify(sentinel), wire), withLine(index, `${label} MISSING`));
    }
  });

  it("recognizes quoted digit-only strings as present and rejects non-string values for those fields", () => {
    check(fixture.replace("synthetic-genesis-sentinel", numericKey), expected);
    for (const wire of ["null", "false", "17", "[]", `{"ignored":"${extra}"}`]) {
      check(fixture.replace('"synthetic-genesis-sentinel"', wire), withLine(1, "genesis MISSING"));
    }
  });

  it("reports an absent or unparsed issue time as unknown", () => {
    const unknown = withLine(5, "issued UNKNOWN");
    check(fixture.replace(/  "issued_at_ms": \d+,\n/, ""), unknown);
    for (const wire of ["null", "false", "[]", "{}", '""', '"not a time"', '"07"', "1e2", "1.5"]) {
      check(fixture.replace(issued, wire), unknown);
    }
  });

  it("parses zero and exact integers without printing their digits", () => {
    for (const wire of ["0", "-3", `"${issued}"`]) {
      check(fixture.replace(issued, wire), expected);
    }
  });

  it("refuses unreadable files, malformed JSON, and nonobject bodies", () => {
    for (const body of [undefined, "[]", "null", "7", '"text"', fixture.slice(0, -3)]) {
      check(body, [], [fileArg], 2);
    }
    check('{"signature":"one","signature":"two"}', [], [fileArg], 2);
  });

  it("refuses missing or extra arguments before writing any output", () => {
    for (const args of [[], [""], [fileArg, extra]]) check(fixture, [], args, 2);
  });

  it("uses only the named file and reads no clock or network", () => {
    const source = readFileSync(new URL("../scripts/ad-fields.mjs", import.meta.url), "utf8");
    expect([...source.matchAll(/^import .+ from "([^"]+)";/gm)].map(match => match[1])).toEqual([
      "node:path", "node:url", "./bounded-json.mjs", "./exact-integer-json.mjs",
    ]);
    expect(source.match(/\breadBoundedText\s*\(/g)).toHaveLength(1);
    expect(source).not.toMatch(/\breadFileSync\s*\(/);
    expect(source).not.toMatch(/ad\.raw|proof\.raw|genesis\.raw|\.url["']|https?:|wss?:|\b(?:fetch|WebSocket|Date|require|eval|writeFileSync|spawnSync)\s*\(|\bimport\s*\(|Date\.now|performance\.now/);
  });
});
