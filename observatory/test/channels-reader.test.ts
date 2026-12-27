import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { renderSavedChannels, runChannelsReader } from "../scripts/channels-reader.mjs";
import { exactInteger } from "../scripts/exact-integer-json.mjs";
import { JsonNumberToken, parseNumberTokens } from "../src/json-number.js";

const fixtureDir = new URL("fixtures/channels-reader/", import.meta.url);
const fixture = fileURLToPath(new URL("synthetic-rows.json", fixtureDir));
// Deliberate out-of-schema and legacy inputs live in the test, outside the wire fixtures.
const input = `[
  {"status":"synthetic-settled","escrow":"2000000000000000000","aggregateGn":6},
  {"status":"synthetic-settled","aggregateGn":5},
  {"status":"synthetic-settled","escrow":"3000000000000000000","aggregateGn":5},
  {"status":"synthetic-settled","escrow":"2000000000000000000"},
  {"status":"synthetic-open"},
  {"status":"synthetic-unfamiliar"},
  {},
  {"status":"synthetic-settled","escrow":"2000000000000000000","aggregateGn":0},
  {"status":"synthetic-settled","escrow":"0","aggregateGn":6}
]`;
const explorerFixture = fileURLToPath(new URL("synthetic-explorer-envelope.json", fixtureDir));
const explorerRows = [
  "Row 1: settled | escrow: 2000000000000000000 | aggregateGn: 6 | G_n per FLOP: 3 | count: 24",
  "Row 2: settled | escrow: 10 | aggregateGn: 6 | G_n per FLOP: 600000000000000000 | count: 10",
];
const synthetic = {
  statusKey: "status",
  settled: "synthetic-settled",
  notSettled: ["synthetic-open"],
  escrowScaleConfirmed: true,
};
const rows = [
  "Row 1: settled | escrow: 2000000000000000000 | aggregateGn: 6 | G_n per FLOP: 3 | count: 24",
  "Row 2: settled | escrow: UNKNOWN | aggregateGn: 5 | G_n per FLOP: UNKNOWN | count: UNKNOWN",
  "Row 3: settled | escrow: 3000000000000000000 | aggregateGn: 5 | G_n per FLOP: refused | count: 20",
  "Row 4: settled | escrow: 2000000000000000000 | aggregateGn: missing | G_n per FLOP: missing | count: missing",
  "Row 5: not counted",
  "Row 6: UNKNOWN",
  "Row 7: UNKNOWN",
  "Row 8: settled | escrow: 2000000000000000000 | aggregateGn: 0 | G_n per FLOP: 0 | count: 0",
  "Row 9: refused",
];
const settled = (escrow: string, work?: string) =>
  `[{"status":"synthetic-settled","escrow":${escrow}${work === undefined ? "" : ',"aggregateGn":' + work}}]`;

function run(args: string[]) {
  let stdout = "", stderr = "";
  const status = runChannelsReader(
    args,
    { write: (text: string) => { stdout += text; } },
    { write: (text: string) => { stderr += text; } },
  );
  return { status, stdout, stderr };
}

function hasFields(value: unknown, fields: string[]): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) &&
    Object.keys(value).length === fields.length && fields.every(field => Object.hasOwn(value, field));
}

const safeRowFields = {
  channelId: "synthetic-channel", agent: "synthetic-agent", miner: "synthetic-miner",
  measuredRoot: "synthetic-root", modelHash: "synthetic-model", lineage: null,
  status: "settled", paymentStatus: "PAID", evidenceStatus: "WITNESS_ONLY",
  timeoutPath: "claimed_before_timeout", observationHead: "synthetic-head",
  minerPaid: "11", burned: "13", cooperative: false, marketKind: "synthetic-market",
  assuranceTier: "synthetic-tier",
};
const safeRowNumbers = {
  calibrationVersion: "1", capGflopsPerSec: "2", softTierSpotCheckRatePpm: "3",
  openedBlock: "10", statusBlockNumber: "12", openedAt: "101", updatedAt: "103",
};
const safeSettlementFields = {
  kind: "synthetic-kind", event: "synthetic-event", blockHash: "synthetic-block-hash",
  extrinsicHash: "synthetic-extrinsic-hash", callSection: "synthetic-section",
  callMethod: "synthetic-method",
};
const safeSettlementNumbers = { blockNumber: "12", timestamp: "103", extrinsicIndex: "0", eventIndex: "1" };

function matchesNumbers(value: Record<string, unknown>, numbers: Record<string, string>) {
  return Object.entries(numbers).every(([key, expected]) => {
    const token = value[key];
    return token instanceof JsonNumberToken && token.text === expected;
  });
}

function assertFixture(text: string) {
  const decoded = parseNumberTokens(text);
  if (decoded === null || typeof decoded !== "object" ||
      Object.keys(decoded).some(key => key !== "data" && key !== "pagination")) {
    throw Error("unexpected fixture envelope");
  }
  const { data, pagination } = decoded as Record<string, unknown>;
  if (!Array.isArray(data)) throw Error("fixture must contain an array");
  if (!Object.hasOwn(decoded, "pagination")) throw Error("unexpected fixture envelope");
  if (!hasFields(pagination, ["total", "limit", "offset", "hasMore"]) ||
      pagination.hasMore !== true || !matchesNumbers(pagination, { total: "4", limit: "2", offset: "0" })) {
    throw Error("unexpected fixture pagination");
  }

  for (const row of data as unknown[]) {
    const fields = [...Object.keys(safeRowFields), ...Object.keys(safeRowNumbers), "escrow", "aggregateGn", "settlement"];
    if (!hasFields(row, fields) || !matchesNumbers(row, safeRowNumbers) ||
        Object.entries(safeRowFields).some(([key, expected]) => row[key] !== expected)) {
      throw Error("unexpected fixture field");
    }
    for (const name of ["escrow", "aggregateGn"]) {
      const value = row[name];
      if (typeof value !== "string" || typeof exactInteger(value) !== "bigint") {
        throw Error(`unexpected fixture ${name} wire value`);
      }
    }
    const settlement = row.settlement;
    if (!hasFields(settlement, [...Object.keys(safeSettlementFields), ...Object.keys(safeSettlementNumbers)]) ||
        !matchesNumbers(settlement, safeSettlementNumbers) ||
        Object.entries(safeSettlementFields).some(([key, expected]) => settlement[key] !== expected)) {
      throw Error("unexpected fixture settlement");
    }
  }
}

function assertRenderedLines(rendered: string[], allowed: string[]) {
  if (rendered.length !== allowed.length ||
      rendered.some((line, index) => line !== allowed[index])) {
    throw Error("unexpected rendered figure or text");
  }
}

describe("offline saved channels reader", () => {
  it("keeps independent figures and distinguishes settled, open, unknown, missing and zero", () => {
    expect(renderSavedChannels(input, "4", synthetic)).toEqual(rows);
    expect(renderSavedChannels("[null,true,[]]", "4", synthetic))
      .toEqual(["Row 1: refused", "Row 2: refused", "Row 3: refused"]);
    expect(renderSavedChannels("[true]", "4")).toEqual(["Row 1: refused"]);
    const alternate = { ...synthetic, statusKey: "state", settled: "paid", notSettled: ["queued"] };
    expect(renderSavedChannels('[{"state":"paid","escrow":"10","aggregateGn":"6"},{"state":"queued"}]', "4", alternate))
      .toEqual(["Row 1: settled | escrow: 10 | aggregateGn: 6 | G_n per FLOP: 600000000000000000 | count: 10", "Row 2: not counted"]);
    expect(renderSavedChannels(input, "4")).toEqual(rows.map((_, index) => `Row ${index + 1}: UNKNOWN`));
    const row = settled('"2000000000000000000"', "6");
    expect(renderSavedChannels(row, "4", { ...synthetic, escrowScaleConfirmed: false })[0])
      .toBe("Row 1: settled | escrow: 2000000000000000000 | aggregateGn: 6 | G_n per FLOP: UNKNOWN | count: 24");
    for (const work of ['""', "null", undefined]) {
      expect(renderSavedChannels(settled('"2000000000000000000"', work), "4", synthetic)).toEqual([rows[3]!.replace("Row 4", "Row 1")]);
    }
  });

  it("uses exact integers for both sides of the minimum and refuses invalid numbers", () => {
    const big = "9007199254740993";
    const roundingPrice = String(exactInteger(big));
    expect(renderSavedChannels(settled("1000000000000000000", "1"), roundingPrice, synthetic)[0])
      .toMatch(/count: 9007199254740993$/);
    const underEscrow = String(exactInteger("9007199254740992"));
    expect(renderSavedChannels(settled(roundingPrice, "1"), underEscrow, synthetic)[0])
      .toMatch(/count: 9007199254740992$/);
    for (const work of [big, '"' + big + '"']) {
      expect(renderSavedChannels(settled('"9999999999999999999"', work), "4", synthetic))
        .toEqual([`Row 1: settled | escrow: 9999999999999999999 | aggregateGn: ${big} | G_n per FLOP: refused | count: 36028797018963972`]);
    }
    expect(renderSavedChannels(settled(big, "6"), "4", synthetic)).toEqual([
      `Row 1: settled | escrow: ${big} | aggregateGn: 6 | G_n per FLOP: refused | count: 24`,
    ]);
    expect(renderSavedChannels(settled("10", "6"), "4", synthetic)).toEqual([
      "Row 1: settled | escrow: 10 | aggregateGn: 6 | G_n per FLOP: 600000000000000000 | count: 10",
    ]);
    for (const bad of ["0", "-1", "1.5", '"1.5"', '"01"', '"1e2"']) {
      expect(renderSavedChannels(settled(bad, "6"), "4", synthetic)).toEqual(["Row 1: refused"]);
    }
    for (const bad of ["-1", "1.5", '"1.5"', '"01"', "1e2", "true", "[6]"]) {
      expect(renderSavedChannels(settled("10", bad), "4", synthetic)).toEqual(["Row 1: refused"]);
    }
    expect(renderSavedChannels(settled("10", "6"), "1", synthetic)[0]).toMatch(/count: 6$/);
    expect(renderSavedChannels(settled("10", "6"), "0", synthetic)[0]).toMatch(/count: 0$/);
    for (const price of ["", " 4", "-1", "1.5", "01", "+1", "1e2"]) {
      expect(() => renderSavedChannels(input, price, synthetic)).toThrow("price");
    }
  });

  it("requires a saved array and a price and keeps the real command unconfirmed", () => {
    expect(run([fixture, "4"])).toEqual({
      status: 0, stdout: [rows[0], rows[2]!.replace("Row 3", "Row 2")].join("\n") + "\n", stderr: "",
    });
    expect(run([explorerFixture, "4"])).toEqual({ status: 0, stdout: explorerRows.join("\n") + "\n", stderr: "" });
    expect(renderSavedChannels('{"data":[{"status":"open"},{"status":"unrecognized"},{}]}', "4"))
      .toEqual(["Row 1: not counted", "Row 2: UNKNOWN", "Row 3: UNKNOWN"]);
    const usage = "Refused: expected a saved file path and price.\n";
    for (const args of [[], ["", "4"], [fixture], [fixture, "4", "extra"]]) {
      expect(run(args)).toEqual({ status: 2, stdout: "", stderr: usage });
    }
    expect(run([fixture, "1.2"])).toEqual({
      status: 2, stdout: "", stderr: "Refused: price must be a non-negative canonical integer.\n",
    });
    expect(run([fixture + ".absent", "4"])).toEqual({
      status: 2, stdout: "", stderr: "Refused: expected a readable saved channels body.\n",
    });
    for (const text of ["[", '{"rows":[]}', '[{"escrow":01}]']) {
      expect(() => renderSavedChannels(text, "4", synthetic)).toThrow();
    }
    expect(() => renderSavedChannels("{}", "4", synthetic)).toThrow("saved channels must be a JSON array or a data envelope");
    expect(() => Reflect.apply(renderSavedChannels, undefined, [input])).toThrow("price");
    const scratch = mkdtempSync(join(tmpdir(), "saved-channels-"));
    try {
      const emptyFile = join(scratch, "empty.json");
      writeFileSync(emptyFile, "");
      expect(run([emptyFile, "4"])).toEqual({
        status: 2, stdout: "", stderr: "Refused: expected a readable saved channels body.\n",
      });
      writeFileSync(emptyFile, "[]");
      expect(run([emptyFile, "4"])).toEqual({ status: 0, stdout: "UNKNOWN (no rows in saved response)\n", stderr: "" });
      for (const none of ["[]", '{"data":[]}', '{"data":[],"error":"unavailable"}', '{"data":[],"pages":3}']) {
        expect(renderSavedChannels(none, "1")).toEqual(["UNKNOWN (no rows in saved response)"]);
        writeFileSync(emptyFile, none);
        expect(run([emptyFile, "1"])).toEqual({ status: 0, stdout: "UNKNOWN (no rows in saved response)\n", stderr: "" });
      }
      const bareFixture = join(scratch, "bare.json");
      writeFileSync(bareFixture, '[{"status":"synthetic-settled","escrow":"10","aggregateGn":"6"}]');
      expect(run([bareFixture, "4"])).toEqual({ status: 0, stdout: "Row 1: UNKNOWN\n", stderr: "" });
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
    const many = JSON.stringify(Array.from({ length: 51 }, () => ({})));
    expect(renderSavedChannels(many, "4")).toEqual(
      Array.from({ length: 51 }, (_, index) => `Row ${index + 1}: UNKNOWN`),
    );
    const source = readFileSync(new URL("../scripts/channels-reader.mjs", import.meta.url), "utf8");
    expect(source).not.toMatch(/https?:\/\/|\bfetch\s*\(|node:(?:http|https|net)/);
    expect(source).toContain('from "./exact-integer-json.mjs"');
  });

  it("checks all shipped fixture fields and every output line while accepting the calculated figures", () => {
    const fixtures = readdirSync(fixtureDir, { withFileTypes: true });
    expect(fixtures.map(file => file.name).sort()).toEqual(["synthetic-explorer-envelope.json", "synthetic-rows.json"]);
    for (const malformed of ["null", "true", '{"data":[]}', '{"data":[],"pagination":{},"account":"extra"}']) {
      expect(() => assertFixture(malformed)).toThrow(/^unexpected fixture envelope$/);
    }
    expect(() => assertFixture('{"data":null,"pagination":{}}')).toThrow("fixture must contain an array");
    expect(() => assertFixture('{"data":[],"pagination":null}')).toThrow(/^unexpected fixture pagination$/);
    const syntheticExplorer = readFileSync(explorerFixture, "utf8");
    const unrecognizedStatus = syntheticExplorer.replace('"status":"settled"', '"status":"unrecognized"');
    expect(unrecognizedStatus).not.toBe(syntheticExplorer);
    expect(() => assertFixture(unrecognizedStatus)).toThrow("unexpected fixture field");
    const extra = [
      ["amount", "25"], ["agent", "example-account"], ["balance", "27"],
      ["txHash", "0x" + "a".repeat(64)], ["nonce", "9007199254740993"],
      ["instruction", "Fund now"], ["command", "node example.mjs"], ["url", "https://example.invalid"],
    ];
    for (const file of fixtures) {
      expect(file.isFile()).toBe(true);
      const text = readFileSync(new URL(file.name, fixtureDir), "utf8");
      const expected = file.name === "synthetic-explorer-envelope.json"
        ? explorerRows : [rows[0]!, rows[2]!.replace("Row 3", "Row 2")];
      assertFixture(text);
      const rendered = renderSavedChannels(text, "4", synthetic);
      assertRenderedLines(rendered, expected);
      const taintedEnvelope = text.replace('"pagination":', '"account":"extra","pagination":');
      expect(() => assertFixture(taintedEnvelope)).toThrow(/^unexpected fixture envelope$/);
      assertRenderedLines(renderSavedChannels(taintedEnvelope, "4"), expected);
      for (const name of ["escrow", "aggregateGn"]) {
        const unquoted = text.replace(new RegExp(`"${name}":"([0-9]+)"`), `"${name}":$1`);
        expect(() => assertFixture(unquoted)).toThrow(`unexpected fixture ${name} wire value`);
        const malformed = text.replace(new RegExp(`"${name}":"[0-9]+"`), `"${name}":"01"`);
        expect(() => assertFixture(malformed)).toThrow(`unexpected fixture ${name} wire value`);
        assertRenderedLines(renderSavedChannels(unquoted, "4"), expected);
      }
      for (const [key, value] of extra) {
        const tainted = key === "agent" ? text.replace('"synthetic-agent"', JSON.stringify(value))
          : text.replace('{"channelId":', JSON.stringify({ [key!]: value }).slice(0, -1) + ',"channelId":');
        expect(() => assertFixture(tainted)).toThrow("unexpected fixture field");
        assertRenderedLines(renderSavedChannels(tainted, "4", synthetic), expected);
      }
      const nestedExtra = text.replace('"settlement":{', '"settlement":{"nonce":"12",');
      expect(() => assertFixture(nestedExtra)).toThrow("unexpected fixture settlement");
      const paginationExtra = text.replace(/("pagination":\s*\{)/, '$1"account":"extra",');
      expect(paginationExtra).not.toBe(text);
      expect(() => assertFixture(paginationExtra)).toThrow("unexpected fixture pagination");
      expect(() => assertRenderedLines(rendered.slice(0, -1), expected)).toThrow("unexpected rendered figure or text");
      for (const [index, line] of rendered.entries()) {
        for (const [key, value] of extra) {
          const tainted = rendered.with(index, line + ` | ${key}: ${value}`);
          expect(() => assertRenderedLines(tainted, expected)).toThrow("unexpected rendered figure or text");
        }
      }
      expect(rendered[0]).toContain("G_n per FLOP: 3 | count: 24");
    }
    const notice = readFileSync(new URL("../licenses/flop-agent-starter-MIT.txt", import.meta.url), "utf8");
    expect(notice).toContain("Copyright (c) 2026 kvzuobai");
    expect(notice).toContain("The above copyright notice and this permission notice");
    expect(createHash("sha256").update(notice).digest("hex"))
      .toBe("5b359512bfb0a6bce972f602cff3f1ae7fcc2ac025798ca9b9c678e058ed0d32");
  });
});
