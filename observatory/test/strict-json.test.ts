import { describe, expect, it } from "vitest";
import { MAX_TOOL_JSON_BYTES } from "../scripts/bounded-json.mjs";
import { MAX_STRICT_JSON_DEPTH, readStrictJson } from "../src/strict-json.js";

const BOUND = MAX_TOOL_JSON_BYTES;

const bytes = (text: string): Uint8Array => new TextEncoder().encode(text);

describe("the strict JSON reader", () => {
  it("reads the JSON grammar exactly, from a string or from UTF-8 bytes", () => {
    const text = '{"a":[1,-2.5e3,true,false,null,"x\\u00e9\\n"],"b":{}}';
    const want = { a: [1, -2500, true, false, null, "x\u00e9\n"], b: {} };
    expect(readStrictJson(text, BOUND)).toEqual({ ok: true, value: want });
    expect(readStrictJson(bytes(text), BOUND)).toEqual({ ok: true, value: want });
    expect(readStrictJson(" \t\r\n[] \n", BOUND)).toEqual({ ok: true, value: [] });
  });

  it("refuses a repeated member name at any depth, with equal or different values", () => {
    for (const text of [
      '{"a":1,"a":2}',
      '{"a":1,"a":1}',
      '{"x":{"a":1,"a":2}}',
      '{"x":[{"a":1},{"b":1,"b":2}]}',
      '{"v":"job-reconciliation/2","jobs":[],"jobs":[]}',
    ]) {
      expect(readStrictJson(text, BOUND), text).toEqual({ ok: false });
    }
    expect(readStrictJson('{"x":[{"a":1},{"a":2}]}', BOUND).ok).toBe(true);
  });

  it("compares member names after escapes are decoded, so an escape spelling is the same name", () => {
    for (const text of [
      '{"a":1,"\\u0061":2}',
      '{"pendingId":"p","\\u0070endingId":"q"}',
      '{"pendingId":"p","pending\\u0049d":"q"}',
      '{"a\\/b":1,"a/b":2}',
      '{"\\u00e9":1,"\u00e9":2}',
    ]) {
      expect(readStrictJson(text, BOUND), text).toEqual({ ok: false });
    }
    expect(readStrictJson('{"a":1,"\\u0062":2}', BOUND)).toEqual({ ok: true, value: { a: 1, b: 2 } });
  });

  it("refuses a byte order mark, invalid UTF-8 and a lone surrogate in the text", () => {
    expect(readStrictJson("\ufeff{}", BOUND)).toEqual({ ok: false });
    expect(readStrictJson("{}\ufeff", BOUND)).toEqual({ ok: false });
    expect(readStrictJson('"\ufeff"', BOUND)).toEqual({ ok: true, value: "\ufeff" });
    expect(readStrictJson(new Uint8Array([0xef, 0xbb, 0xbf, 0x7b, 0x7d]), BOUND)).toEqual({ ok: false });
    expect(readStrictJson(new Uint8Array([0x22, 0xc3, 0x28, 0x22]), BOUND)).toEqual({ ok: false });
    expect(readStrictJson(new Uint8Array([0x22, 0xed, 0xa0, 0x80, 0x22]), BOUND)).toEqual({ ok: false });
    expect(readStrictJson('"\ud800"', BOUND)).toEqual({ ok: false });
    expect(readStrictJson('"\ud83d\\ude00"', BOUND)).toEqual({ ok: false });
    expect(readStrictJson(42 as never, BOUND)).toEqual({ ok: false });
  });

  it("refuses a lone surrogate spelled as an escape, in a value or a member name, and keeps an escaped pair", () => {
    for (const text of ['"\\ud800"', '"\\udfff"', '"a\\ud800b"', '"\\ud83d"', '"\\ude00\\ud83d"', '{"\\udfff":1}', '["ok","\\udbff"]']) {
      expect(readStrictJson(text, BOUND), text).toEqual({ ok: false });
    }
    expect(readStrictJson('"\\ud83d\\ude00"', BOUND)).toEqual({ ok: true, value: "\u{1f600}" });
    expect(readStrictJson('{"\\ud83d\\ude00":"\\u00e9"}', BOUND)).toEqual({ ok: true, value: { "\u{1f600}": "\u00e9" } });
  });

  it("hands back each string code point for code point: no normalization, case folding or trimming", () => {
    const composed = "\u00e9";
    const decomposed = "e\u0301";
    for (const value of [composed, decomposed, " a ", "\u00a0a\u2003", "\u200ba", "A", "\u212b", "\u00c5", "\ufb01", "\u0130", "a\u0000"]) {
      const escaped = '"' + Array.from({ length: value.length }, (_, i) => "\\u" + value.charCodeAt(i).toString(16).padStart(4, "0")).join("") + '"';
      expect(readStrictJson(JSON.stringify(value), BOUND), escaped).toEqual({ ok: true, value });
      expect(readStrictJson(bytes(JSON.stringify(value)), BOUND), escaped).toEqual({ ok: true, value });
      expect(readStrictJson(escaped, BOUND), escaped).toEqual({ ok: true, value });
      expect(readStrictJson(escaped.toUpperCase().replaceAll("U", "u"), BOUND), escaped).toEqual({ ok: true, value });
    }
    const names = [composed, decomposed, "a", "A", " a", "a "];
    const read = readStrictJson("{" + names.map((name) => JSON.stringify(name) + ":1").join(",") + "}", BOUND);
    expect(read.ok && Object.keys(read.value as object)).toEqual(names);
  });

  it("refuses every form outside the grammar", () => {
    for (const text of [
      "", "{", '{"a":1,}', "[1,]", "01", "1.", ".5", "+1", "NaN", "Infinity", "1e400", "'a'", '{"a" 1}', "{a:1}",
      '"tab\there"', '"\\x41"', '"\\u12"', "[] []", "tru", "nul", '"open',
    ]) {
      expect(readStrictJson(text, BOUND), JSON.stringify(text)).toEqual({ ok: false });
    }
  });

  it("bounds nesting depth as the saved JSON loader does", () => {
    const deep = (n: number): string => "[".repeat(n) + "]".repeat(n);
    expect(readStrictJson(deep(MAX_STRICT_JSON_DEPTH), BOUND).ok).toBe(true);
    expect(readStrictJson(deep(MAX_STRICT_JSON_DEPTH + 1), BOUND)).toEqual({ ok: false });
    expect(readStrictJson("[".repeat(100_000), BOUND)).toEqual({ ok: false });
    const objects = (n: number): string => '{"a":'.repeat(n - 1) + "{}" + "}".repeat(n - 1);
    expect(readStrictJson(objects(MAX_STRICT_JSON_DEPTH), BOUND).ok).toBe(true);
    expect(readStrictJson(objects(MAX_STRICT_JSON_DEPTH + 1), BOUND)).toEqual({ ok: false });
  });

  it("takes its byte bound from the caller, counts UTF-8 bytes, and refuses one byte over", () => {
    const fill = (n: number): string => '"' + "a".repeat(n - 2) + '"';
    for (const bound of [100, BOUND]) {
      expect(readStrictJson(fill(bound), bound).ok, String(bound)).toBe(true);
      expect(readStrictJson(bytes(fill(bound)), bound).ok, String(bound)).toBe(true);
      expect(readStrictJson(fill(bound + 1), bound), String(bound)).toEqual({ ok: false });
      expect(readStrictJson(bytes(fill(bound + 1)), bound), String(bound)).toEqual({ ok: false });
    }
    const wide = '"' + "\u00e9".repeat(49) + '"';
    expect(bytes(wide).length).toBe(100);
    expect(readStrictJson(wide, 100).ok).toBe(true);
    expect(readStrictJson(wide, 99)).toEqual({ ok: false });
    for (const bad of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, "100" as never, undefined as never]) {
      expect(readStrictJson("1", bad), String(bad)).toEqual({ ok: false });
    }
    expect(readStrictJson("1", 1)).toEqual({ ok: true, value: 1 });
    expect(readStrictJson("1", 0)).toEqual({ ok: false });
  });

  it("keeps a member named __proto__ as data, never as the prototype", () => {
    const read = readStrictJson('{"__proto__":{"polluted":1}}', BOUND);
    expect(read.ok).toBe(true);
    const value = (read as { value: Record<string, unknown> }).value;
    expect(Object.keys(value)).toEqual(["__proto__"]);
    expect(Object.getPrototypeOf(value)).toBe(Object.prototype);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  // Valid number tokens a double holds, and valid ones it does not.
  const NARROW = ["0", "-0", "1", "-0.5", "1.5", "2e3", "1e-999", "9007199254740993", "9".repeat(308)];
  const WIDE = ["1e309", "-1e999", "1E+400", "9".repeat(309), "9".repeat(4301), "-" + "9".repeat(400) + ".5"];

  it("reads a number as a double and refuses a wider one, unless the caller asks for unread numbers", () => {
    for (const token of NARROW) {
      const want = { ok: true, value: JSON.parse(token) as number };
      expect(readStrictJson(token, BOUND), token).toEqual(want);
      expect(readStrictJson(token, BOUND, "read"), token).toEqual(want);
    }
    for (const token of WIDE) {
      for (const text of [token, "[" + token + "]", '{"a":' + token + "}"]) {
        expect(readStrictJson(text, BOUND), text.slice(0, 20)).toEqual({ ok: false });
        expect(readStrictJson(bytes(text), BOUND, "read"), text.slice(0, 20)).toEqual({ ok: false });
        for (const other of [undefined, null, true, 1, "Unread", {}]) expect(readStrictJson(text, BOUND, other as never)).toEqual({ ok: false });
      }
    }
  });

  it("with unread numbers, hands back NaN for every number and never converts one", () => {
    const original = globalThis.Number;
    let calls = 0;
    const spy = new Proxy(original, { apply: (target, self, args) => { calls += 1; return Reflect.apply(target, self, args) as number; } });
    const reads: unknown[] = [];
    globalThis.Number = spy;
    try {
      for (const token of [...NARROW, ...WIDE]) {
        reads.push(readStrictJson(token, BOUND, "unread"), readStrictJson(bytes(token), BOUND, "unread"));
      }
      expect(calls).toBe(0);
      readStrictJson("1", BOUND);
      expect(calls).toBe(1);
    } finally {
      globalThis.Number = original;
    }
    expect(reads).toHaveLength(2 * (NARROW.length + WIDE.length));
    for (const read of reads) expect(read).toEqual({ ok: true, value: Number.NaN });
    expect(readStrictJson('{"a":[1,"2",null,' + "9".repeat(4301) + '],"b":-1e999}', BOUND, "unread"))
      .toEqual({ ok: true, value: { a: [Number.NaN, "2", null, Number.NaN], b: Number.NaN } });
  });

  it("with unread numbers, keeps every other rule", () => {
    const deep = (n: number): string => "[".repeat(n) + "1" + "]".repeat(n);
    expect(readStrictJson(deep(MAX_STRICT_JSON_DEPTH), BOUND, "unread").ok).toBe(true);
    expect(readStrictJson("9".repeat(100), 100, "unread")).toEqual({ ok: true, value: Number.NaN });
    for (const [text, bound] of [
      [deep(MAX_STRICT_JSON_DEPTH + 1), BOUND], ["9".repeat(101), 100], ["1", -1], ["1", 1.5], ["1", undefined as never],
    ] as const) {
      expect(readStrictJson(text, bound, "unread"), text.slice(0, 20)).toEqual({ ok: false });
      expect(readStrictJson(bytes(text), bound, "unread"), text.slice(0, 20)).toEqual({ ok: false });
    }
    for (const text of [
      '{"a":1,"a":1}', '{"a":1,"\\u0061":2}', "1 2", "1,", "[1,]", "01", "-01", "1.", ".5", "+1", "-", "1e", "1e+", "0x1", "1_0", "NaN", "Infinity",
      "-Infinity", "\ufeff1", '"\\ud800"', '"\ud800"', "", "tru",
    ]) {
      expect(readStrictJson(text, BOUND, "unread"), JSON.stringify(text)).toEqual({ ok: false });
    }
    expect(readStrictJson(new Uint8Array([0xef, 0xbb, 0xbf, 0x31]), BOUND, "unread")).toEqual({ ok: false });
    expect(readStrictJson(new Uint8Array([0x22, 0xc3, 0x28, 0x22]), BOUND, "unread")).toEqual({ ok: false });
  });
});
