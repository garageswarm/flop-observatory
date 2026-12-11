import { readFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { describe, expect, it } from "vitest";
import { renderOfferFreshness } from "../scripts/offer-freshness.mjs";
import { parseExactJSON } from "../scripts/exact-integer-json.mjs";

const files = [
  "mailbox.start", "mailbox.status", "mailbox.raw", "ad.status", "ad.raw",
  "proof.status", "proof.raw", "proof.request", "genesis.status", "genesis.raw", "genesis.request",
] as const;

function fixture(name: string): Record<string, string> {
  return Object.fromEntries(files.map(file => [
    file, readFileSync(new URL(`./fixtures/offer-freshness/${name}/${file}`, import.meta.url), "utf8"),
  ]));
}
const first = fixture("earlier");
const later = fixture("later");
const changed = fixture("changed");
const expiry = fixture("expiry-only");
const note = (a = first, b = later) => renderOfferFreshness(a, b);
const parsed = (bundle: Record<string, string>, file: string) => parseExactJSON(bundle[file]!);
const rows = (bundle: Record<string, string>) => parsed(bundle, "mailbox.raw").data;
const names = (a: Record<string, unknown>, b: Record<string, unknown>, same: boolean) =>
  [...new Set([...Object.keys(a), ...Object.keys(b)])].sort().filter(name =>
    (Object.hasOwn(a, name) && Object.hasOwn(b, name) &&
      isDeepStrictEqual(a[name], b[name])) === same);
const list = (items: string[]) => items.length ? items.join(", ") : "(none)";
const facts = (a: Record<string, string>, b: Record<string, string>, text: string) => {
  for (const [label, bundle] of [["Earlier", a], ["Later", b]] as const) {
    expect(text).toContain(`${label} mailbox.start: ${bundle["mailbox.start"]!.trim()}\n`);
    for (const file of ["mailbox.status", "ad.status", "proof.status", "genesis.status"]) {
      expect(text).toContain(`${label} ${file}: ${bundle[file]!.trim()}\n`);
    }
    expect(text).toContain(`${label} rows: ${rows(bundle).length}\n`);
  }
};
const unknown = (text: string, label: string) =>
  expect(text).toContain(`${label}: UNKNOWN\n`);

describe("saved offer comparison", () => {
  it("compares a capture against itself without changed offer fields", () => {
    const text = note(first, first);
    facts(first, first, text);
    expect(text).toContain("Earlier row 1 / Later row 1 offer changed: (none)\n");
    unknown(text, "Freshness");
  });
  it("names only expiry when only expiry changes", () => {
    const actual = names(rows(first)[0].offer, rows(expiry)[0].offer, false);
    expect(actual).toEqual(["expiry"]);
    expect(note(first, expiry)).toContain(`Earlier row 1 / Later row 1 offer changed: ${list(actual)}\n`);
  });
  it("reports the saved pair and both later rows without choosing one", () => {
    const text = note();
    facts(first, later, text);
    for (const [i, row] of rows(later).entries()) {
      const label = `Earlier row 1 / Later row ${i + 1}`;
      const before = rows(first)[0];
      expect(text).toContain(`${label} offer changed: ${list(names(before.offer, row.offer, false))}\n`);
      expect(text).toContain(`${label} offer matching: ${list(names(before.offer, row.offer, true))}\n`);
      expect(text).toContain(`${label} row changed: ${list(names(before, row, false))}\n`);
      expect(text).toContain(`${label} row matching: ${list(names(before, row, true))}\n`);
    }
    const [a, b] = rows(later);
    expect(text).toContain(`Later row 1 / Later row 2 offer changed: ${list(names(a.offer, b.offer, false))}\n`);
    expect(text).toContain(`Later row 1 / Later row 2 row matching: ${list(names(a, b, true))}\n`);
    for (const [label, file] of [["Advertisement", "ad.raw"], ["Proof", "proof.raw"], ["Proof request", "proof.request"]] as const) {
      const left = parsed(first, file), right = parsed(later, file);
      expect(text).toContain(`${label} changed: ${list(names(left, right, false))}\n`);
      expect(text).toContain(`${label} matching: ${list(names(left, right, true))}\n`);
    }
    expect(text).toContain(`Advertisement bytes: ${first["ad.raw"] === later["ad.raw"] ? "equal" : "different"}\n`);
    expect(text).toContain(`Pagination changed: ${list(names(parsed(first, "mailbox.raw").pagination, parsed(later, "mailbox.raw").pagination, false))}\n`);
  });
  it("leaves a removed mailbox unknown rather than zero", () => {
    const missing = {...later}; delete missing["mailbox.raw"];
    const text = note(first, missing);
    unknown(text, "Later rows");
    unknown(text, "Offer comparison");
    expect(text).not.toContain("Later rows: 0");
  });
  it("keeps values from the saved files off the note", () => {
    const text = note();
    facts(first, later, text);
    expect(text).toContain("Earlier row 1 / Later row 1 offer changed:");
    for (const bundle of [first, later]) {
      for (const row of rows(bundle)) {
        for (const name of ["miner", "nonce", "expiry", "enclaveKey", "modelHash", "minEscrow"]) {
          expect(text).not.toContain(String(row.offer[name]));
        }
        expect(text).not.toContain(row.minerSignature);
        expect(text).not.toContain(String(row.publishedAt));
      }
      const ad = parsed(bundle, "ad.raw");
      for (const name of ["account_id", "endpoint", "genesis_hash", "signature"]) {
        expect(text).not.toContain(ad[name]);
      }
      expect(text).not.toContain(parsed(bundle, "proof.raw").signature);
      expect(text).not.toContain(parsed(bundle, "proof.request").challenge);
    }
  });
  it("never decides the acceptance window", () => {
    const text = note();
    unknown(text, "Freshness"); unknown(text, "Acceptance window");
    expect(text).toContain("No acceptance window is established by these saved files.");
  });
  it("does not choose a later nonce", () => {
    unknown(note(), "Nonce a later command would use");
  });
  it("preserves the first genesis status and its missing result", () => {
    const text = note();
    expect(text).toContain(`Earlier genesis.status: ${first["genesis.status"]!.trim()}\n`);
    unknown(text, "Earlier genesis evidence");
    expect(text).not.toContain(parsed(later, "genesis.raw").result);
  });
  it("names on-chain facts without decoding a cost or count", () => {
    const text = note();
    expect(text).toContain("onChainFacts");
    for (const label of ["Fee", "Tariff", "Settled cost", "Free balance"]) unknown(text, label);
    expect(text).not.toMatch(/(?:settledCount|timeoutCount|offerOpenFailedCount|freeBalance)\s*[:=]/);
  });
  it("does not claim a price field or endpoint on the saved offers", () => {
    const text = note();
    expect(text).toContain("Offer endpoint field: absent\n");
    expect(text).toContain("Offer price field: absent\n");
    unknown(text, "Offer open now"); unknown(text, "Endpoint reachable now");
  });
  it("contains no paid command or instruction to fund", () => {
    const text = note();
    expect(text).not.toMatch(/flop\s+(?:session\s+run|chat|proxy)|--max-flop|\bfund\b|\bsign\b/i);
    expect(text).toContain("Offline comparison of saved captures only.");
  });
  it("reads changed start, status and row count from the new bundle rather than a fixed note", () => {
    const original = note(), text = note(first, changed);
    expect(changed["mailbox.start"]).not.toEqual(later["mailbox.start"]);
    expect(changed["ad.status"]).not.toEqual(later["ad.status"]);
    expect(rows(changed).length).not.toBe(rows(later).length);
    expect(text).not.toEqual(original);
    facts(first, changed, text);
    expect(text).not.toContain(`Later mailbox.start: ${later["mailbox.start"]!.trim()}\n`);
    expect(text).not.toContain(`Later ad.status: ${later["ad.status"]!.trim()}\n`);
    expect(text).not.toContain(`Later rows: ${rows(later).length}\n`);
  });
  it("keeps acceptance, readiness and fresh challenge unknown on both saved and changed input", () => {
    for (const bundle of [later, changed]) {
      expect(parsed(first, "proof.raw").ready).toBe(parsed(bundle, "proof.raw").ready);
      expect(parsed(first, "proof.request").challenge).not.toBe(parsed(bundle, "proof.request").challenge);
      const text = note(first, bundle);
      for (const label of ["Acceptance window", "Current readiness", "Fresh-challenge proof"]) unknown(text, label);
    }
  });
  it("uses array length rather than pagination total and refuses a non-array", () => {
    const mismatch = parsed(later, "mailbox.raw");
    mismatch.pagination.total = BigInt(rows(later).length) + 100n;
    expect(note(first, {...later, "mailbox.raw": JSON.stringify(mismatch, (_key, value) => typeof value === "bigint" ? value.toString() : value)}))
      .toContain(`Later rows: ${rows(later).length}\n`);
    mismatch.data = {};
    const text = note(first, {...later, "mailbox.raw": JSON.stringify(mismatch, (_key, value) => typeof value === "bigint" ? value.toString() : value)});
    unknown(text, "Later rows"); unknown(text, "Offer comparison");
  });
});
