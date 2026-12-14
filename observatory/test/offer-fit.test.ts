import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { runOfferFit } from "../scripts/offer-fit.mjs";

const fixture = readFileSync(new URL("fixtures/offer-fit/synthetic-saved-offer.json", import.meta.url), "utf8");
const { data: [sample], pagination } = JSON.parse(fixture);
const minimum = "9734567890123456789";
const privatePath = "synthetic-private-input.json";
const argsError = "Refused: expected a saved file path and a caller bound.\n";
const boundError = "Refused: caller bound must be a canonical integer of zero or above.\n";
const envelopeError = "Refused: expected a saved offer envelope.\n";

function tokens(value: unknown): string[] {
  if (value !== null && typeof value === "object") return Object.values(value).flatMap(tokens);
  const text = String(value);
  return /synthetic-|^\d{8,}$/.test(text) ? [text] : [];
}

function words(escrow: string) {
  return `Offer 1: escrow ${escrow} | duration UNKNOWN | fit UNKNOWN\n`;
}

function run(body: string | undefined, args: string[], status: number, stdout = "", stderr = "") {
  const dir = mkdtempSync(join(tmpdir(), "offer-escrow-check-"));
  const file = join(dir, privatePath);
  try {
    if (body !== undefined) writeFileSync(file, body);
    let out = "", err = "";
    const exit: number = runOfferFit(
      args.map(arg => arg === privatePath ? file : arg),
      { write: (text: string) => { out += text; } },
      { write: (text: string) => { err += text; } },
    );
    expect({ exit, out, err }).toEqual({ exit: status, out: stdout, err: stderr });
    expect(out).not.toContain("FIT");
    const sentinel = "synthetic-invalid-minimum-sentinel";
    for (const value of [...tokens(sample), privatePath, sentinel]) {
      expect(out).not.toContain(value);
      expect(err).not.toContain(value);
    }
    expect(readdirSync(dir)).toEqual(body === undefined ? [] : [privatePath]);
    if (body !== undefined) expect(readFileSync(file, "utf8")).toBe(body);
  } finally {
    rmSync(dir, { recursive: true });
  }
}

const minWire = (wire: string) => fixture.replace(JSON.stringify(minimum), wire);

describe("saved offer escrow bound", () => {
  it("keeps quoted and bare exact integers greater than the safe-number range", () => {
    for (const body of [fixture, minWire(minimum)]) {
      run(body, [privatePath, "9734567890123456790"], 0, words("PASS"));
      run(body, [privatePath, minimum], 0, words("PASS"));
      run(body, [privatePath, "9734567890123456788"], 0, words("STOP"));
    }
  });

  it("distinguishes missing escrow from a recorded zero", () => {
    const absent = JSON.stringify({ data: [{ ...sample, offer: { ...sample.offer, minEscrow: undefined } }], pagination });
    run(absent, [privatePath, "0"], 0, words("UNKNOWN"));
    run(minWire('"0"'), [privatePath, "0"], 0, words("PASS"));
    run(fixture, [privatePath, "0"], 0, words("STOP"));
  });

  it.each([
    ["empty quoted", '""'],
    ["null", "null"],
    ["negative", '"-1"'],
    ["fraction", "1.1"],
    ["noncanonical digits", '"01"'],
    ["extra text", '"synthetic-invalid-minimum-sentinel"'],
    ["object", "{}"],
  ])("refuses a present invalid %s minimum without emitting its value", (_label, wire) => {
    run(minWire(wire), [privatePath, "0"], 0, "Offer 1: refused\n");
  });

  it("refuses invalid caller bounds and argument counts before any row", () => {
    for (const bound of ["-1", "+1", "1.5", "", "01", "1 FLOP", "1e3"]) {
      run(fixture, [privatePath, bound], 2, "", boundError);
    }
    for (const args of [[], [privatePath], ["", "0"], [privatePath, "0", "extra"]]) {
      run(fixture, args, 2, "", argsError);
    }
  });

  it("refuses unreadable and invalid envelopes without printing a path or data", () => {
    for (const body of [undefined, "[]", "null", "7", "{}", '{"data":{}}', '{"data":[', '{"data":[],"data":[]}']) {
      run(body, [privatePath, "0"], 2, "", envelopeError);
    }
    run(JSON.stringify({ data: [], pagination }), [privatePath, "0"], 0);
  });

  it("preserves row order and refuses malformed rows without suppressing valid rows", () => {
    const body = JSON.stringify({ data: [sample, null, { ...sample, offer: [] }], pagination });
    run(body, [privatePath, minimum], 0, words("PASS") + "Offer 2: refused\nOffer 3: refused\n");
  });

  it("refuses rows whose offer is absent or is not an object", () => {
    const body = JSON.stringify({
      data: [
        { ...sample, offer: undefined },
        { ...sample, offer: null },
        { ...sample, offer: [] },
        { ...sample, offer: "synthetic-invalid-minimum-sentinel" },
        7,
        sample,
      ],
      pagination,
    });
    run(body, [privatePath, minimum], 0, [
      "Offer 1: refused",
      "Offer 2: refused",
      "Offer 3: refused",
      "Offer 4: refused",
      "Offer 5: refused",
      "Offer 6: escrow PASS | duration UNKNOWN | fit UNKNOWN",
    ].join("\n") + "\n");
  });

  it("keeps account, model, nonce, signature, and escrow tokens off both output streams", () => {
    expect(tokens(sample)).toEqual(expect.arrayContaining([
      sample.minerSignature, sample.offer.miner, sample.offer.modelHash, sample.offer.enclaveKey, sample.offer.nonce, minimum,
    ]));
    run(fixture, [privatePath, minimum], 0, words("PASS"));
    run(fixture, [privatePath, "-1"], 2, "", boundError);
    run(fixture.trimEnd().slice(0, -1), [privatePath, minimum], 2, "", envelopeError);
    const source = readFileSync(new URL("../scripts/offer-fit.mjs", import.meta.url), "utf8");
    expect([...source.matchAll(/^import .+ from "([^"]+)";/gm)].map(match => match[1])).toEqual([
      "node:path", "node:url", "./bounded-json.mjs", "./exact-integer-json.mjs",
    ]);
    expect(source).not.toMatch(/mailbox\.raw|https?:|wss?:|\b(?:fetch|WebSocket|spawnSync|writeFileSync)\s*\(|\bimport\s*\(/);
  });
});
