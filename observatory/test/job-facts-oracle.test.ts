import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { projectCases } from "../src/job-case.js";
import { verdictOf, type Verdict } from "../src/job-facts.js";
import { reconcileDocument } from "../src/job-reconcile.js";
import {
  alphabet,
  canonical,
  heldPrefixOk,
  namedInputs,
  paid,
  parseEvent,
  transitionCover,
  walk,
} from "./job-table-ref.js";

function documentRow(events: readonly unknown[], origin: "observed" | "asserted", finality: unknown): Verdict {
  const job: { id: string; origin: "observed" | "asserted"; events: readonly unknown[]; finality?: unknown } = {
    id: "j1",
    origin,
    events,
  };
  if (finality !== undefined) job.finality = finality;
  const result = reconcileDocument({ v: "job-reconciliation/1", jobs: [job] });
  expect(result.ok).toBe(true);
  if (!result.ok) throw new Error("refused");
  const row = result.report.jobs[0];
  if (!row) throw new Error("missing row");
  return [row.finished, row.paidTo, row.paidRaw, row.terminal, row.hold, row.checkReason, row.needsChecking, row.state];
}

const COVER_SHARDS = 8;

function coverSlice(index: number, parts: number, total: number): { start: number; end: number } {
  return {
    start: Math.floor((index * total) / parts),
    end: Math.floor(((index + 1) * total) / parts),
  };
}

interface CoverPrepared {
  events: Record<string, unknown>;
  letters: string[];
  seqs: string[][];
  edges: number;
  heightOf: (letter: string) => number | null;
}

describe("verdict table oracle", () => {
  it("matches the 22 named inputs on every field", () => {
    const inputs = namedInputs();
    expect(inputs).toHaveLength(22);
    for (const input of inputs) {
      const expected = walk(input.events, input.finality, input.origin).row;
      expect(verdictOf(input.origin, input.events, input.finality), input.name).toEqual(expected);
      expect(documentRow(input.events, input.origin, input.finality), input.name).toEqual(expected);
    }
  });

  let prepared: CoverPrepared | undefined;
  let coverSeqs: string[][] | undefined;
  let coverLetters: string[] | undefined;
  const shardTransitions: number[] = [];
  const walkedEdges = new Map<string, number>();

  beforeAll(() => {
    const events = alphabet();
    const letters = Object.keys(events).sort();
    expect(letters).toHaveLength(93);
    const cover = transitionCover(events, letters);
    expect(cover.states).toBe(3740);
    expect(cover.edges).toBe(347820);
    prepared = {
      events,
      letters,
      seqs: [...cover.access.values()],
      edges: cover.edges,
      heightOf: (letter: string): number | null => {
        const parsed = parseEvent(events[letter]);
        return parsed === null ? null : parsed.h;
      },
    };
    expect(prepared.seqs).toHaveLength(cover.states);
    coverSeqs = prepared.seqs.map((seq) => [...seq]);
    coverLetters = [...prepared.letters];
  });

  function walkSlice(run: CoverPrepared, start: number, end: number): {
    unfinishedPaid: number;
    minerAfterExpired: number;
    fieldMismatch: number;
    orderMismatch: number;
    holdCleared: number;
    sample: string;
    transitions: number;
  } {
    const { events, letters, seqs, heightOf } = run;
    let unfinishedPaid = 0;
    let minerAfterExpired = 0;
    let fieldMismatch = 0;
    let orderMismatch = 0;
    let holdCleared = 0;
    let sample = "";
    let transitions = 0;
    const note = (seq: readonly string[], got: readonly unknown[], refRow: readonly unknown[], holds: ReadonlySet<string>) => {
      if (refRow[0] !== true && paid(got)) unfinishedPaid += 1;
      if (got[1] === "miner" && holds.has("expired-open")) minerAfterExpired += 1;
      if (JSON.stringify(got) !== JSON.stringify(refRow)) {
        fieldMismatch += 1;
        if (sample === "") sample = seq.join(" ");
      }
      const ordered = canonical(seq, heightOf);
      if (ordered.join("\u0000") !== seq.join("\u0000")) {
        const alt = verdictOf("observed", ordered.map((letter) => events[letter]), "fixture_trusted");
        if (JSON.stringify(alt) !== JSON.stringify(got)) orderMismatch += 1;
      }
    };
    for (let place = start; place < end; place += 1) {
      const seq = seqs[place];
      if (seq === undefined) throw new Error("missing sequence");
      const parentRaw = seq.map((letter) => events[letter]);
      const parent = walk(parentRaw);
      const parentGot = verdictOf("observed", parentRaw, "fixture_trusted");
      note(seq, parentGot, parent.row, parent.holds);
      for (const letter of letters) {
        const extended = seq.concat(letter);
        const raw = extended.map((item) => events[item]);
        const ref = walk(raw);
        const got = verdictOf("observed", raw, "fixture_trusted");
        note(extended, got, ref.row, ref.holds);
        if (!heldPrefixOk(parentGot, got)) holdCleared += 1;
        transitions += 1;
        const edgeKey = extended.join("\u0000");
        walkedEdges.set(edgeKey, (walkedEdges.get(edgeKey) ?? 0) + 1);
      }
    }
    return { unfinishedPaid, minerAfterExpired, fieldMismatch, orderMismatch, holdCleared, sample, transitions };
  }

  for (let shard = 0; shard < COVER_SHARDS; shard += 1) {
    it(`checks finish, miner payment, order and holds on the transition cover, shard ${shard + 1} of ${COVER_SHARDS}`, () => {
      if (prepared === undefined) throw new Error("missing cover");
      const { start, end } = coverSlice(shard, COVER_SHARDS, prepared.seqs.length);
      const got = walkSlice(prepared, start, end);
      expect(got.transitions).toBe((end - start) * prepared.letters.length);
      expect({
        unfinishedPaid: got.unfinishedPaid,
        minerAfterExpired: got.minerAfterExpired,
        fieldMismatch: got.fieldMismatch,
        orderMismatch: got.orderMismatch,
        holdCleared: got.holdCleared,
        sample: got.sample,
      }).toEqual({
        unfinishedPaid: 0,
        minerAfterExpired: 0,
        fieldMismatch: 0,
        orderMismatch: 0,
        holdCleared: 0,
        sample: "",
      });
      shardTransitions[shard] = got.transitions;
    }, 300000);
  }

  afterAll(() => {
    if (prepared === undefined) throw new Error("missing cover");
    let cursor = 0;
    let union = 0;
    for (let shard = 0; shard < COVER_SHARDS; shard += 1) {
      const { start, end } = coverSlice(shard, COVER_SHARDS, prepared.seqs.length);
      expect(start).toBe(cursor);
      const counted = shardTransitions[shard];
      expect(counted).toBe((end - start) * prepared.letters.length);
      union += counted ?? 0;
      cursor = end;
    }
    expect(cursor).toBe(prepared.seqs.length);
    expect(union).toBe(prepared.edges);
    if (coverSeqs === undefined || coverLetters === undefined) throw new Error("missing cover");
    const expectedEdges = new Set<string>();
    for (const seq of coverSeqs) {
      for (const letter of coverLetters) {
        expectedEdges.add(seq.concat(letter).join("\u0000"));
      }
    }
    let missing = 0;
    let repeated = 0;
    for (const key of expectedEdges) {
      const count = walkedEdges.get(key);
      if (count === undefined) missing += 1;
      else if (count !== 1) repeated += 1;
    }
    let other = 0;
    for (const [key, count] of walkedEdges) {
      if (count !== 1 || !expectedEdges.has(key)) other += 1;
    }
    expect(expectedEdges.size).toBe(prepared.edges);
    expect(walkedEdges.size).toBe(prepared.edges);
    expect(missing).toBe(0);
    expect(repeated).toBe(0);
    expect(other).toBe(0);
  });
});

interface CaseRow {
  id: string;
  title: string;
  kind: string;
  input: Record<string, unknown>;
  expected: Record<string, unknown>;
}

function caseDoc(): { cases: CaseRow[] } {
  return JSON.parse(readFileSync(new URL("./job-cases.json", import.meta.url), "utf8")) as { cases: CaseRow[] };
}

function dig(value: unknown, path: readonly (string | number)[]): unknown {
  let current = value;
  for (const key of path) {
    if (current === null || typeof current !== "object") return undefined;
    current = (current as Record<string | number, unknown>)[key];
  }
  return current;
}

function bury(value: unknown, path: readonly (string | number)[], next: unknown): void {
  const parent = dig(value, path.slice(0, -1));
  if (parent === null || typeof parent !== "object") throw new Error("path");
  const leaf = path[path.length - 1];
  if (leaf === undefined) throw new Error("path");
  (parent as Record<string | number, unknown>)[leaf] = next;
}

function applyOp(input: unknown, op: readonly [string, (string | number)[], unknown?]): void {
  const [name, path, value] = op;
  if (name === "set") bury(input, path, structuredClone(value));
  else if (name === "del") {
    const parent = dig(input, path.slice(0, -1));
    const leaf = path[path.length - 1];
    if (parent === null || typeof parent !== "object" || leaf === undefined) throw new Error("path");
    delete (parent as Record<string | number, unknown>)[leaf];
  } else if (name === "copy") bury(input, value as (string | number)[], structuredClone(dig(input, path)));
}

function sortValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortValue);
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      out[key] = sortValue((value as Record<string, unknown>)[key]);
    }
    return out;
  }
  return value;
}

function digits(value: unknown): boolean {
  return (typeof value === "number" && Number.isFinite(value)) || (typeof value === "string" && /^[0-9]+$/.test(value));
}

function failClosed(result: { ok: boolean; subset?: Record<string, unknown> }): boolean {
  if (!result.ok) return true;
  const subset = result.subset ?? {};
  const costs = subset.job_costs_atomic;
  const values = costs !== null && typeof costs === "object" ? Object.values(costs as Record<string, unknown>) : [];
  return !digits(subset.settled_channel_count)
    && !digits(subset.aggregate_payable_atomic)
    && !digits(subset.broker_total_outflow_atomic)
    && subset.request_allocation !== "MATCHED"
    && values.every((item) => item === null || item === "UNKNOWN");
}

describe("case perturbations", () => {
  it("keeps the 19 perturbed inputs on the stated side of the rule", () => {
    const hex = "0x" + "ab".repeat(32);
    const body = hex.slice(2);
    const dup: [string, (string | number)[], unknown?] = ["copy", ["channels", 0], ["channels", 1]];
    const items: { name: string; base: string; ops: [string, (string | number)[], unknown?][]; want: "closed" | "base" }[] = [
      { name: "c2", base: "GS-08", ops: [["set", ["finality"], "RPC_REPORTED"], ["set", ["open_fee_payer"], "miner"]], want: "closed" },
      { name: "c2b", base: "GS-08", ops: [["set", ["finality"], "RPC_REPORTED"]], want: "closed" },
      { name: "c2c", base: "GS-08", ops: [["del", ["finality"]]], want: "closed" },
      { name: "c3", base: "GS-07", ops: [["set", ["channels", 0, "finality"], null]], want: "closed" },
      { name: "c3b", base: "GS-07", ops: [["set", ["channels", 0, "finality"], "RPC_REPORTED"]], want: "closed" },
      { name: "c4", base: "GS-07", ops: [dup], want: "base" },
      { name: "c5", base: "GS-07", ops: [dup, ["set", ["channels", 1, "payable_atomic"], "2000000000000000000"]], want: "closed" },
      { name: "c6", base: "GS-07", ops: [dup, ["set", ["channels", 1, "payment"], "OPEN"]], want: "closed" },
      { name: "c6b", base: "GS-07", ops: [dup, ["set", ["channels", 0, "payment"], "OPEN"]], want: "closed" },
      { name: "c7", base: "GS-07", ops: [dup, ["set", ["channels", 1, "id"], "c"]], want: "closed" },
      { name: "c7b", base: "GS-07", ops: [dup, ["set", ["channels", 1, "id"], " C"]], want: "closed" },
      { name: "c7c", base: "GS-07", ops: [dup, ["set", ["channels", 1, "id"], "C "]], want: "closed" },
      { name: "c9", base: "GS-07", ops: [dup, ["del", ["channels", 0, "id"]], ["del", ["channels", 1, "id"]]], want: "closed" },
      { name: "c10", base: "GS-07", ops: [dup, ["set", ["channels", 0, "id"], 7], ["set", ["channels", 1, "id"], 7]], want: "closed" },
      { name: "c11", base: "GS-07", ops: [dup, ["set", ["channels", 0, "id"], ""], ["set", ["channels", 1, "id"], ""]], want: "closed" },
    ];
    for (const [form, spelled] of [
      ["upper", "0x" + body.toUpperCase()],
      ["0X upper", "0X" + body.toUpperCase()],
      ["bare", body],
      ["bare upper", body.toUpperCase()],
    ] as const) {
      items.push({
        name: `c8 ${form}`,
        base: "GS-07",
        ops: [
          ["set", ["channels", 0, "id"], hex],
          ["set", ["bindings", "A"], hex],
          ["set", ["bindings", "B"], hex],
          dup,
          ["set", ["channels", 1, "id"], spelled],
        ],
        want: "base",
      });
    }
    expect(items).toHaveLength(19);
    const doc = caseDoc();
    const bad: string[] = [];
    for (const item of items) {
      const source = doc.cases.find((row) => row.id === item.base);
      if (!source) throw new Error(item.base);
      const input = structuredClone(source.input);
      for (const op of item.ops) applyOp(input, op);
      const result = projectCases({
        v: "job-cases/1",
        cases: [{ id: source.id, title: source.title, kind: source.kind, input }],
      });
      const projected = result.ok
        ? { ok: true as const, subset: result.bundles[0]?.report.subset as Record<string, unknown> }
        : { ok: false as const };
      const good = item.want === "closed"
        ? failClosed(projected)
        : projected.ok && JSON.stringify(sortValue(projected.subset)) === JSON.stringify(sortValue(source.expected));
      if (!good) bad.push(item.name);
    }
    expect(bad).toEqual([]);
  });
});
