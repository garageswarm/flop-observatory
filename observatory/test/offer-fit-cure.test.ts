import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { runOfferFit } from "../scripts/offer-fit.mjs";
import { runOffersReader } from "../scripts/offers-reader.mjs";

const fixture = readFileSync(new URL("fixtures/offer-fit/synthetic-saved-offer.json", import.meta.url), "utf8");
const { data: [sample], pagination } = JSON.parse(fixture);
const minimum = "9734567890123456789";
const argsError = "Refused: expected a saved file path and a caller bound.\n";
const envelopeError = "Refused: expected a saved offer envelope.\n";
const passLine = "Offer 1: escrow PASS | duration UNKNOWN | fit UNKNOWN\n";

function callOfferFit(args: string[]) {
  let out = "";
  let err = "";
  const exit: number = runOfferFit(
    args,
    { write: (chunk: string) => { out += chunk; } },
    { write: (chunk: string) => { err += chunk; } },
  );
  return { exit, out, err };
}

function callOffersReader(args: string[]) {
  let out = "";
  let err = "";
  const exit: number = runOffersReader(
    args,
    { write: (chunk: string) => { out += chunk; } },
    { write: (chunk: string) => { err += chunk; } },
  );
  return { exit, out, err };
}

function withTempDir<T>(fn: (dir: string) => T): T {
  const dir = mkdtempSync(join(tmpdir(), "offer-fit-envelope-"));
  try {
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("saved offer envelope, symlink, and option-argument hardening", () => {
  it("refuses corrupt, missing-pagination, or extra-key outer envelopes consistently with the offers reader", () => {
    withTempDir((dir) => {
      const zeroBoundary = join(dir, "zero-pagination.json");
      writeFileSync(
        zeroBoundary,
        JSON.stringify({ data: [sample], pagination: { total: 0, limit: 0, offset: 0, hasMore: true } }),
      );
      expect(callOfferFit([zeroBoundary, minimum])).toEqual({ exit: 0, out: passLine, err: "" });

      const badEnvelopes = [
        '{"data":[{"offer":{"minEscrow":"100","maxDuration":"3600"},"publishedAt":"42"}],"pagination":"corrupt"}',
        JSON.stringify({ data: {}, pagination }),
        JSON.stringify({ data: [sample], pagination: null }),
        JSON.stringify({ data: [sample], pagination: [] }),
        JSON.stringify({ data: [sample] }),
        JSON.stringify({ data: [sample], pagination, unexpected: true }),
      ];
      for (const [idx, raw] of badEnvelopes.entries()) {
        const file = join(dir, `bad-outer-${idx}.json`);
        writeFileSync(file, raw);
        expect(callOffersReader([file, minimum, "3600", "blocks"]).exit).toBe(2);
        expect(callOfferFit([file, minimum])).toEqual({ exit: 2, out: "", err: envelopeError });
      }
    });
  });

  it("refuses non-integer, negative, quoted, or wrong-arity pagination fields in saved offer envelopes", () => {
    withTempDir((dir) => {
      const badPaginations = [
        '{"total":-1,"limit":50,"offset":0,"hasMore":false}',
        '{"total":1,"limit":-1,"offset":0,"hasMore":false}',
        '{"total":1,"limit":50,"offset":-1,"hasMore":false}',
        '{"total":"1","limit":50,"offset":0,"hasMore":false}',
        '{"total":1,"limit":"50","offset":0,"hasMore":false}',
        '{"total":1,"limit":50,"offset":"0","hasMore":false}',
        '{"total":1,"limit":1.5,"offset":0,"hasMore":false}',
        '{"total":1,"limit":50,"offset":0,"hasMore":"false"}',
        '{"total":1,"limit":50,"offset":0,"hasMore":0}',
        '{"total":1,"limit":50,"offset":0}',
        '{"total":1,"limit":50,"offset":0,"hasMore":false,"extra":0}',
      ];
      const rowJson = JSON.stringify([sample]);
      for (const [idx, pag] of badPaginations.entries()) {
        const file = join(dir, `bad-pag-${idx}.json`);
        writeFileSync(file, `{"data":${rowJson},"pagination":${pag}}`);
        expect(callOffersReader([file, minimum, "3600", "blocks"]).exit).toBe(2);
        expect(callOfferFit([file, minimum])).toEqual({ exit: 2, out: "", err: envelopeError });
      }
    });
  });

  it("refuses a symbolic link path instead of following it outside the saved directory", () => {
    withTempDir((dir) => {
      const outside = mkdtempSync(join(tmpdir(), "offer-fit-outside-"));
      try {
        const target = join(outside, "target-offer.json");
        writeFileSync(target, fixture);
        expect(callOfferFit([target, minimum])).toEqual({ exit: 0, out: passLine, err: "" });

        const link = join(dir, "linked-offer.json");
        symlinkSync(target, link);
        expect(callOfferFit([link, minimum])).toEqual({ exit: 2, out: "", err: "Refused: saved JSON file rejected by bounded loader.\n" });
      } finally {
        rmSync(outside, { recursive: true, force: true });
      }
    });
  });

  it("refuses leading-dash option flags before opening a matching filename in the working directory", () => {
    expect(callOfferFit(["--help", "0"])).toEqual({ exit: 2, out: "", err: argsError });
    expect(callOfferFit(["-h", "0"])).toEqual({ exit: 2, out: "", err: argsError });

    withTempDir((dir) => {
      const previous = process.cwd();
      writeFileSync(join(dir, "--help"), fixture);
      writeFileSync(join(dir, "-h"), fixture);
      process.chdir(dir);
      try {
        expect(callOfferFit(["--help", minimum])).toEqual({ exit: 2, out: "", err: argsError });
        expect(callOfferFit(["-h", minimum])).toEqual({ exit: 2, out: "", err: argsError });
        expect(callOfferFit(["./--help", minimum])).toEqual({ exit: 0, out: passLine, err: "" });
        expect(callOfferFit(["./-h", minimum])).toEqual({ exit: 0, out: passLine, err: "" });
      } finally {
        process.chdir(previous);
      }
    });
  });
});
