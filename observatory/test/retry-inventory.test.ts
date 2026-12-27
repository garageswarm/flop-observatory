// The host's inventory of a purchase's attempts: which text is read, and that every other one is refused.
import { describe, expect, it } from "vitest";
import { MAX_ATTEMPTS, readInventory } from "../src/retry-decision.js";
import { type Json, RAILS, inventoryText, otherSpellings, purchase, sha256, stored, unread } from "./helpers/retry-inputs.js";

const MAX = 4_194_304;
const read = (text: string, maxBytes = MAX): ReturnType<typeof readInventory> => readInventory({ text, maxBytes });
const FILE = { ok: false, code: 4, reason: "track2b: file" };
const SCHEMA = { ok: false, code: 4, reason: "track2b: schema" };

const [A, B] = [stored(2).digest, stored(3).digest];
const GOOD: Json = {
  v: "gs-retry-inventory/1", invocationId: "order-7", sealed: true, reserved: false,
  attempts: [{ attemptId: "first", rail: "flop", envelopeDigest: A }, { attemptId: "second", rail: "x402", envelopeDigest: null }],
};
const ATTEMPT: Json = (GOOD.attempts as Json[])[0]!;
const inAttempt = (over: Json): Json => ({ ...GOOD, attempts: [{ ...ATTEMPT, ...over }, (GOOD.attempts as Json[])[1]] });
const without = (value: Json, name: string): Json => Object.fromEntries(Object.entries(value).filter(([key]) => key !== name));

function accepts(value: Json, text = JSON.stringify(value)): void {
  const { v: _v, ...rest } = value;
  const got = read(text);
  expect(got, text.slice(0, 200)).toEqual({ ok: true, inventory: { v: "gs-retry-inventory/1", ...rest, sha256: sha256(text) } });
}
const refuses = (value: unknown): void => expect(read(JSON.stringify(value)), JSON.stringify(value).slice(0, 200)).toEqual(SCHEMA);

/** One value of each JSON kind, and some that a loose reader takes for true, false or nothing. */
const VALUES: readonly unknown[] = [null, true, false, 0, 1, -1, 0.5, "", "true", "false", "null", "0", "1", [], {}, [null], [true], ["flop"], { v: "gs-retry-inventory/1" }];

describe("an inventory that is read", () => {
  it("is its five keys, each attempt's three, and the hash of the text as it stands", () => {
    accepts(GOOD);
    accepts(GOOD, `\n ${JSON.stringify(GOOD, null, 2)}\r\n`);
    accepts(GOOD, JSON.stringify(Object.fromEntries(Object.entries(GOOD).reverse())));
    accepts({ ...GOOD, attempts: [] });
    for (const sealed of [true, false]) for (const reserved of [true, false]) accepts({ ...GOOD, sealed, reserved });
    for (const rail of RAILS) accepts(inAttempt({ rail }));
    accepts(inAttempt({ envelopeDigest: "0".repeat(64) }));
  });

  it("has one meaning however its strings are written", () => {
    const text = JSON.stringify(GOOD);
    for (const [plain, escaped] of [['"v"', '"\\u0076"'], ['"flop"', '"fl\\u006fp"'], ['"gs-retry-inventory/1"', '"gs-retry-inventory\\/1"'], ['"sealed"', '"\\u0073ealed"']] as const) {
      const other = text.replace(plain, escaped);
      expect(other).not.toBe(text);
      accepts(GOOD, other);
    }
  });

  it("lists up to 64 attempts, with any number of them without an envelope", () => {
    expect(MAX_ATTEMPTS).toBe(64);
    const none = Array.from({ length: 65 }, (_, at) => unread(`a${at}`, RAILS[at % 3]));
    const all = none.map((one, at) => ({ ...one, envelopeDigest: sha256(String(at)) }));
    for (const attempts of [none, all, all.map((one, at) => (at % 2 === 0 ? one : none[at]!))]) {
      accepts(JSON.parse(inventoryText(purchase(attempts.slice(0, 64)))) as Json);
      expect(read(inventoryText(purchase(attempts)))).toEqual(SCHEMA);
    }
  });
});

describe("an inventory that is refused", () => {
  it("is no strict JSON text", () => {
    const text = JSON.stringify(GOOD);
    const withKey = (value: string): string => `${text.slice(0, -1)},"x":${value}}`;
    for (const bad of [
      "", " ", text.slice(0, -1), `${text}x`, text + text, `\ufeff${text}`, `${text}\u0000`, `${text}\u00a0`, `{"v":"gs-retry-inventory/1",${text.slice(1)}`, `{"\\u0076":1,${text.slice(1)}`,
      text.replace('"rail":', '"rail":"flop","rail":'), text.replace('"sealed":true', '"sealed":false,"sealed":true'), text.replace('"envelopeDigest":', '"envelopeDigest":null,"envelopeDigest":'),
      withKey('"\\ud800"'), withKey('{"\\udc00":1}'), withKey('[{"a":1,"a":1}]'), withKey("NaN"), withKey("01"), withKey("[".repeat(64) + "]".repeat(64)), "[".repeat(65) + "]".repeat(65),
    ]) expect(read(bad), bad.slice(-60)).toEqual(FILE);
    for (const fine of ["1", "1e999", "9".repeat(400), '"\\ud83d\\ude00"', "[".repeat(63) + "]".repeat(63)]) expect(read(withKey(fine)), fine.slice(0, 20)).toEqual(SCHEMA);
    for (const number of ["1e999", "-1e999", "0"]) for (const from of ['"order-7"', "true", "false", `"${A}"`, '"flop"', "null", '"gs-retry-inventory/1"', '"first"']) expect(read(text.replace(from, number)), from).toEqual(SCHEMA);
  });

  it("is over the bound it was read with", () => {
    const text = JSON.stringify(GOOD);
    expect(read(text, text.length)).toMatchObject({ ok: true });
    expect(read(text, text.length - 1)).toEqual(FILE);
  });

  it("is another JSON value than an object, at the top or as an attempt", () => {
    for (const value of [...VALUES, [GOOD], JSON.stringify(GOOD)]) {
      refuses(value);
      refuses({ ...GOOD, attempts: [value] });
      refuses({ ...GOOD, attempts: [ATTEMPT, value] });
    }
  });

  it("lacks a key, or has one more, at the top or in an attempt", () => {
    for (const key of ["v", "invocationId", "sealed", "reserved", "attempts"]) refuses(without(GOOD, key));
    for (const key of ["attemptId", "rail", "envelopeDigest"]) {
      for (const at of [0, 1]) refuses({ ...GOOD, attempts: (GOOD.attempts as Json[]).map((one, n) => (n === at ? without(one, key) : one)) });
    }
    const more = [
      "scope", "presignReports", "unitAccounting", "receipt", "quote", "full", "autoRetry", "decision", "rules", "extra", "", "V", "Sealed", "constructor", "toString", "jobId", "state", "verdict",
      "invocationId", "attempts", "attemptId", "rail", "envelopeDigest",
    ];
    for (const key of more) {
      for (const value of [null, [], {}, "x", false, 0]) {
        if (!(key in GOOD)) refuses({ ...GOOD, [key]: value });
        if (!(key in ATTEMPT)) refuses(inAttempt({ [key]: value }));
      }
    }
    // An object literal would take these two as its prototype, so the text is written out.
    expect(read(JSON.stringify(GOOD).replace("{", '{"__proto__":{},'))).toEqual(SCHEMA);
    expect(read(JSON.stringify(GOOD).replace('{"attemptId"', '{"__proto__":{},"attemptId"'))).toEqual(SCHEMA);
    // A key missing beside one too many keeps the count.
    for (const key of Object.keys(GOOD)) refuses({ ...without(GOOD, key), scope: GOOD[key] });
    for (const key of Object.keys(ATTEMPT)) refuses({ ...GOOD, attempts: [{ ...without(ATTEMPT, key), scope: ATTEMPT[key] }] });
  });

  it("has a value of another kind in any place", () => {
    const fits: Readonly<Record<string, (value: unknown) => boolean>> = {
      sealed: (value) => typeof value === "boolean", reserved: (value) => typeof value === "boolean",
      invocationId: (value) => typeof value === "string" && /^\w+$/.test(value), attemptId: (value) => typeof value === "string" && /^\w+$/.test(value),
      attempts: (value) => Array.isArray(value) && value.length === 0, envelopeDigest: (value) => value === null,
    };
    for (const key of ["v", "invocationId", "sealed", "reserved", "attempts"]) for (const value of VALUES) (fits[key]?.(value) ? accepts : refuses)({ ...GOOD, [key]: value });
    for (const key of ["attemptId", "rail", "envelopeDigest"]) for (const value of VALUES) (fits[key]?.(value) ? accepts : refuses)(inAttempt({ [key]: value }));
    // The right value in a list of one reads as that value where a kind is not asked first.
    for (const key of Object.keys(GOOD)) refuses({ ...GOOD, [key]: [GOOD[key]] });
    for (const key of Object.keys(ATTEMPT)) refuses(inAttempt({ [key]: [ATTEMPT[key]] }));
    refuses({ ...GOOD, attempts: { length: 0 } });
    refuses({ ...GOOD, attempts: { 0: ATTEMPT, length: 1 } });
  });

  it("names an attempt or an envelope twice, wherever the two stand", () => {
    const attempts = [["a", A], ["b", B], ["c", null], ["d", null]].map(([attemptId, envelopeDigest]) => ({ attemptId, rail: "flop", envelopeDigest }));
    accepts({ ...GOOD, attempts });
    for (let i = 0; i < 4; i += 1) for (let j = 0; j < 4; j += 1) {
      if (i === j) continue;
      for (const rail of RAILS) refuses({ ...GOOD, attempts: attempts.map((one, at) => (at === j ? { ...one, rail, attemptId: attempts[i]!.attemptId } : one)) });
      for (const rail of RAILS) {
        const same = { ...GOOD, attempts: attempts.map((one, at) => (at === j ? { ...one, rail, envelopeDigest: attempts[i]!.envelopeDigest } : one)) };
        (attempts[i]!.envelopeDigest === null ? accepts : refuses)(same);
      }
    }
    // Two ids that differ in letter case only are two attempts.
    accepts({ ...GOOD, attempts: attempts.map((one, at) => ({ ...one, attemptId: ["x", "X", "x.", "x-"][at] })) });
  });
});

describe("the words and ids of an inventory, spelled in every other way", () => {
  /** Reads one text for each spelling. The first few answers that are not the expected one are given back. */
  function wrong(spellings: readonly string[], textFor: (spelling: string) => string, fits: (spelling: string) => boolean): string[] {
    const faults: string[] = [];
    let read_ = 0;
    for (const spelling of spellings) {
      const text = textFor(spelling);
      const got = read(text);
      read_ += 1;
      if (got.ok !== fits(spelling) || (!got.ok && got.reason !== "track2b: schema")) faults.push(JSON.stringify(spelling));
    }
    expect(read_).toBe(spellings.length);
    return faults.slice(0, 5);
  }
  const never = (): boolean => false;
  const text = JSON.stringify(GOOD);
  /** The text with one JSON string, which stands in it once, written as another. */
  const swap = (from: string, count = 1) => (to: string): string => {
    expect(text.split(JSON.stringify(from)).length - 1).toBe(count);
    return text.replace(JSON.stringify(from), () => JSON.stringify(to));
  };

  it("are refused for the version, a rail and each of the eight keys", () => {
    expect(otherSpellings("v").length).toBeGreaterThan(400);
    expect(wrong(otherSpellings("gs-retry-inventory/1"), swap("gs-retry-inventory/1"), never)).toEqual([]);
    for (const rail of RAILS) {
      const at = JSON.stringify(inAttempt({ rail }));
      expect(wrong(otherSpellings(rail), (other) => at.replace(JSON.stringify(rail), () => JSON.stringify(other)), never), rail).toEqual([]);
    }
    for (const key of ["v", "invocationId", "sealed", "reserved", "attempts"]) expect(wrong(otherSpellings(key), swap(key), never), key).toEqual([]);
    for (const key of ["attemptId", "rail", "envelopeDigest"]) expect(wrong(otherSpellings(key), swap(key, 2), never), key).toEqual([]);
  });

  it("are refused for a digest that is not 64 lower case hex digits", () => {
    const hex = (one: string): boolean => one.length === 64 && Array.from(one).every((c) => "0123456789abcdef".includes(c));
    const others = otherSpellings(A);
    expect(others.filter(hex).length).toBeGreaterThan(64 * 14);
    expect(wrong(others, swap(A), hex)).toEqual([]);
    expect(wrong([A.toUpperCase(), A.slice(1), `${A}0`, `0x${A}`, `sha256:${A}`, `${A}\n`, "", "null", "0".repeat(63), "g".repeat(64)], swap(A), never)).toEqual([]);
  });

  it("are other ids when they fit the form of an id, and are refused when not", () => {
    const LETTERS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
    const fits = (most: number) => (id: string): boolean =>
      id.length > 0 && id.length <= most && LETTERS.includes(id.charAt(0)) && Array.from(id).every((c) => `${LETTERS}._:-`.includes(c));
    for (const [id, most, at] of [["order-7", 128, "order-7"], ["first", 64, "first"]] as const) {
      const others = otherSpellings(id);
      expect(others.filter(fits(most)).length).toBeGreaterThan(300);
      expect(wrong(others, swap(at), fits(most)), id).toEqual([]);
      const lengths = [0, 1, 2, most - 1, most, most + 1, most * 2].flatMap((length) => ["a", "Z", "9"].map((c) => c.repeat(length)));
      expect(wrong(lengths, swap(at), fits(most)), id).toEqual([]);
      const full = `a${"B.9_:-".repeat(most)}`.slice(0, most);
      expect(wrong(otherSpellings(full), swap(at), fits(most)), id).toEqual([]);
    }
    accepts({ ...GOOD, invocationId: "a.B_c:D-9" });
    accepts(inAttempt({ attemptId: "FIRST" }));
  });
});
