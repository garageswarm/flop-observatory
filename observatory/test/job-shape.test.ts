import { describe, expect, it } from "vitest";
import { reconcileDocument } from "../src/job-reconcile.js";
import { JOB_ID, sameKeys } from "../src/job-shape.js";

/** The longest id the grammar allows is 64 code units: these are the lengths at and next to it. */
const BOUND_LENGTHS = [63, 64, 65, 66];

/** Every kind of character an id may hold after its first. */
const MIXED = "aZ0._:-9Az";

/** Mixed valid characters from every starting point, behind each kind of first character. */
function addMixedIds(ids: Set<string>): void {
  for (const length of BOUND_LENGTHS) {
    for (let start = 0; start < MIXED.length; start += 1) {
      const body = MIXED.repeat(length).slice(start, start + length);
      ids.add(body);
      for (const first of ["a", "Z", "0"]) ids.add(first + body.slice(1));
    }
  }
}

/** A character outside the grammar as the last one, after a plain and after a mixed valid start. */
function addBadLastIds(ids: Set<string>): void {
  const bad = [..." +,/;@[\\]^`{|}~\t\n\r\u0000\u007f\u0085\u00a0\u00e9\u017f\u0661\u2028\u2029\u212a\ufeff\uff10\uff21"];
  for (const length of BOUND_LENGTHS) {
    for (const c of bad) {
      ids.add("a".repeat(length - 1) + c).add(MIXED.repeat(length).slice(0, length - 1) + c);
    }
  }
}

/** Surrogate pairs, lone surrogates and reversed pairs, alone and at each end of the bound. */
function addSurrogateIds(ids: Set<string>): void {
  const pairs = ["\ud800\udc00", "\ud835\udc00", "\ud83d\ude00", "\udbff\udfff"];
  const lone = ["\ud800", "\udbff", "\udc00", "\udfff"];
  for (const s of [...pairs, ...lone, "\udc00\ud800"]) {
    ids.add(s).add(s + s).add("a" + s).add(s + "a").add("a" + s + "a");
    for (const length of BOUND_LENGTHS) {
      const fill = "a".repeat(length - s.length);
      ids.add(fill + s).add(s + fill).add("a" + s + fill.slice(1));
    }
  }
  // 64 and 66 code units, but 32 and 33 code points.
  for (const count of [32, 33]) ids.add("\ud835\udc00".repeat(count)).add("a" + "\ud835\udc00".repeat(count));
}

/** Lengths far past the bound, also with a whole valid id before a line break. */
function addLongIds(ids: Set<string>): void {
  for (const length of [131, 192, 255, 256, 257, 1023, 1024, 4096, 65535, 65536, 65537]) {
    ids.add("a".repeat(length)).add(MIXED.repeat(length).slice(0, length));
    ids.add("a".repeat(length - 1) + "/").add("a".repeat(64) + "\n" + "a".repeat(length - 65));
  }
}

/**
 * Every code unit alone, first, inside and last; every length up to 130 and a range past it; every
 * string of up to three characters over the edges of each character range the grammar names; and,
 * at the bound, mixed characters, a bad last character and surrogates.
 */
function idCorpus(): Set<string> {
  const ids = new Set<string>([""]);
  for (let unit = 0; unit <= 0xffff; unit += 1) {
    const c = String.fromCharCode(unit);
    ids.add(c).add(c + "a").add("a" + c + "a").add("a" + c);
  }
  for (let length = 1; length <= 130; length += 1) {
    for (const c of ["a", "Z", "0"]) ids.add(c.repeat(length));
    for (const c of [".", "_", ":", "-", "/", "\n"]) {
      ids.add("a" + c.repeat(length - 1)).add("a".repeat(length - 1) + c).add(c + "a".repeat(length - 1));
    }
  }
  const edges = [..."/09:;@AZ[^_`az{.,-+ \n\u0000\u00e9\u0661\uff21"];
  let words = [""];
  for (let length = 1; length <= 3; length += 1) {
    words = words.flatMap((word) => edges.map((c) => word + c));
    for (const word of words) ids.add(word);
  }
  addMixedIds(ids);
  addBadLastIds(ids);
  addSurrogateIds(ids);
  addLongIds(ids);
  return ids;
}

describe("the shared job id grammar", () => {
  it("accepts exactly the ids the release 38 reader accepts", () => {
    const differ: string[] = [];
    let accepted = 0;
    let refused = 0;
    for (const id of idCorpus()) {
      const read = reconcileDocument({ v: "job-reconciliation/1", jobs: [{ id, origin: "observed", events: [] }] }).ok;
      if (read) accepted += 1;
      else refused += 1;
      if (read !== JOB_ID.test(id)) differ.push(JSON.stringify(id));
    }
    expect(differ).toEqual([]);
    expect(accepted).toBeGreaterThan(1000);
    expect(refused).toBeGreaterThan(1000);
  });
});

describe("sameKeys", () => {
  it("counts the enumerable keys and requires every name as an own key", () => {
    const names = ["v", "jobs"];
    const withHiddenV = (rest: Record<string, unknown>): unknown => Object.defineProperty(rest, "v", { value: 1, enumerable: false });
    expect(sameKeys({ v: 1, jobs: [] }, names)).toBe(true);
    expect(sameKeys({ jobs: [], v: 1 }, names)).toBe(true);
    expect(sameKeys({ v: 1 }, names)).toBe(false);
    expect(sameKeys({ v: 1, jobs: [], x: 1 }, names)).toBe(false);
    expect(sameKeys({ v: 1, x: 1 }, names)).toBe(false);
    expect(sameKeys(Object.assign(Object.create({ v: 1 }), { jobs: [], x: 1 }), names)).toBe(false);
    expect(sameKeys(withHiddenV({ jobs: [] }), names)).toBe(false);
    expect(sameKeys(withHiddenV({ jobs: [], x: 1 }), names)).toBe(true);
    for (const value of [null, undefined, "vj", 2, ["v", "jobs"]]) expect(sameKeys(value, names)).toBe(false);
  });
});
