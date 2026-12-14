import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { runRecognitionGate } from "../scripts/recognition-gate.mjs";

const fixture = readFileSync(new URL("fixtures/recognition-gate/synthetic-channel-envelope.json", import.meta.url), "utf8");
const { data: [sample], pagination } = JSON.parse(fixture);
const argumentError = "Refused: expected a saved file path and a price.\n";
const priceError = "Refused: price must be a positive canonical integer.\n";
const envelopeError = "Refused: expected a saved channels envelope.\n";
const privatePath = "SYNTHETIC_PATH_PRIVATE.json";

function privateTokens(value: unknown): string[] {
  if (value !== null && typeof value === "object") {
    return Object.values(value).flatMap(privateTokens);
  }
  const text = String(value);
  return /PRIVATE|^\d{8,}$|^PAID$/.test(text) ? [text] : [];
}

function check(body: string | undefined, args: string[], expected: { status: number; stdout: string; stderr: string }) {
  const folder = mkdtempSync(join(tmpdir(), "recognition-gate-"));
  const path = join(folder, privatePath);
  try {
    if (body !== undefined) writeFileSync(path, body);
    let stdout = "", stderr = "";
    const status: number = runRecognitionGate(
      args.map(value => value === privatePath ? path : value),
      { write: (text: string) => { stdout += text; } },
      { write: (text: string) => { stderr += text; } },
    );
    expect({ status, stdout, stderr }).toEqual(expected);
    for (const token of [...privateTokens({ sample, pagination }), privatePath, "32876543210987654321"]) {
      expect(stdout).not.toContain(token);
      expect(stderr).not.toContain(token);
    }
    expect(readdirSync(folder)).toEqual(body === undefined ? [] : [privatePath]);
    if (body !== undefined) expect(readFileSync(path, "utf8")).toBe(body);
  } finally {
    rmSync(folder, { recursive: true });
  }
}

function row(overrides: Record<string, unknown>) {
  return JSON.stringify({ data: [{ ...sample, ...overrides }], pagination });
}
function kept(parties: string, side: string) {
  return `Row 1: parties ${parties} | side ${side} | free UNKNOWN`;
}
function success(text = "") {
  return { status: 0, stdout: text ? text + "\n" : "", stderr: "" };
}
function refused(stderr: string) {
  return { status: 2, stdout: "", stderr };
}

describe("saved channels recognition gate", () => {
  it.each([
    ["quoted BigInt fields", {}, "4", "DIFFERENT", "WORK"],
    ["same party", { miner: sample.agent }, "4", "SAME", "WORK"],
    ["exact case-sensitive parties", { miner: sample.agent.toLowerCase() }, "4", "DIFFERENT", "WORK"],
    ["missing miner", { miner: undefined }, "4", "UNKNOWN", "WORK"],
    ["empty agent", { agent: "" }, "4", "UNKNOWN", "WORK"],
    ["non-string miner", { miner: 12 }, "4", "UNKNOWN", "WORK"],
    ["exact tie", { escrow: "36", aggregateGn: "9" }, "4", "DIFFERENT", "TIE"],
    ["escrow lower than work times price", { escrow: "35", aggregateGn: "9" }, "4", "DIFFERENT", "ESCROW"],
    ["same body at a different price", {}, "40", "DIFFERENT", "ESCROW"],
    ["missing work", { aggregateGn: undefined }, "4", "DIFFERENT", "UNKNOWN"],
    ["null work", { aggregateGn: null }, "4", "DIFFERENT", "UNKNOWN"],
    ["empty work remains missing", { aggregateGn: "" }, "4", "DIFFERENT", "UNKNOWN"],
    ["empty miner leaves parties unknown", { miner: "" }, "4", "UNKNOWN", "WORK"],
    ["non-string agent leaves parties unknown", { agent: 12 }, "4", "UNKNOWN", "WORK"],
    ["missing escrow", { escrow: undefined }, "4", "DIFFERENT", "UNKNOWN"],
    ["zero work", { aggregateGn: "0" }, "4", "DIFFERENT", "WORK"],
    ["adjacent large integers stay different", { escrow: "32876543210987654321", aggregateGn: "32876543210987654320" }, "1", "DIFFERENT", "WORK"],
  ] as const)("%s", (_name, fields, price, parties, side) => {
    check(row(fields), [privatePath, price], success(kept(parties, side)));
  });

  it.each([
    ["open", { status: "open" }, "not counted"],
    ["unfamiliar status", { status: "SYNTHETIC_STATUS_PRIVATE" }, "UNKNOWN"],
    ["zero escrow", { escrow: "0" }, "refused"],
    ["negative escrow", { escrow: "-1" }, "refused"],
    ["null escrow", { escrow: null }, "refused"],
    ["negative work", { aggregateGn: "-1" }, "refused"],
    ["invalid escrow", { escrow: "SYNTHETIC_ESCROW_PRIVATE" }, "refused"],
    ["invalid work with a private escrow", { aggregateGn: "SYNTHETIC_WORK_PRIVATE" }, "refused"],
    ["an invalid value even if another is missing", { escrow: "0", aggregateGn: undefined }, "refused"],
  ] as const)("%s", (_name, fields, word) => {
    check(row(fields), [privatePath, "4"], success(`Row 1: ${word}`));
  });

  it.each(["0", "-4", "+4", "4.0", "", "04", " 4", "4\n"])("refuses price %j", price => {
    check(fixture, [privatePath, price], refused(priceError));
  });

  it.each([[], [privatePath], [privatePath, "4", "extra"], ["", "4"]])("refuses arguments %j", (...args: string[]) => {
    check(fixture, args, refused(argumentError));
  });

  it.each([undefined, "[]", "null", "7", '{"data":{}}', '{"pagination":{}}', '{"data":[', '{"data":[],"data":[]}'])(
    "refuses unreadable or invalid envelopes %j",
    body => check(body, [privatePath, "4"], refused(envelopeError)),
  );

  it("refuses primitive rows", () => {
    check(JSON.stringify({ data: [7, "invalid"], pagination }), [privatePath, "4"],
          success("Row 1: refused\nRow 2: refused"));
  });

  it("refuses array rows", () => {
    check(JSON.stringify({ data: [[]], pagination }), [privatePath, "4"], success("Row 1: refused"));
  });

  it("accepts an empty page without emitting a count", () => {
    check(JSON.stringify({ data: [], pagination }), [privatePath, "4"], success());
  });

  it("preserves row order without leaking any fixture fields or nested private tokens", () => {
    const mixed = JSON.stringify({
      data: [sample, { ...sample, status: "open" }, { ...sample, aggregateGn: "SYNTHETIC_WORK_PRIVATE" }, null],
      pagination,
    });
    check(mixed, [privatePath, "4"],
          success([kept("DIFFERENT", "WORK"), "Row 2: not counted", "Row 3: refused", "Row 4: refused"].join("\n")));
    check(fixture, [privatePath, "4"], success(kept("DIFFERENT", "WORK")));
  });

  it("uses a read-only local entry point without naming the captured input", () => {
    const source = readFileSync(new URL("../scripts/recognition-gate.mjs", import.meta.url), "utf8");
    const imports = Array.from(source.matchAll(/^import (.+) from "([^"]+)";$/gm), match => match.slice(1));
    expect(imports).toEqual([
      ['{ resolve }', 'node:path'],
      ['{ pathToFileURL }', 'node:url'],
      ['{ BOUNDED_JSON_REFUSAL, BoundedJsonRefusal, readBoundedText }', './bounded-json.mjs'],
      ['{ exactInteger, parseExactJSON, UNPARSED }', './exact-integer-json.mjs'],
    ]);
    expect(source).not.toMatch(/settled\.json|CHANNELS-BODY|\b(?:fetch|require|Bun|Deno|eval)\s*\(|\bimport\s*\(|https?:|wss?:/);
  });
});
