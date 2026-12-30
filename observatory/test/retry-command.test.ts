// The retry command, run in process with its writes to stdout and stderr recorded by file number. A
// named pipe as a file is not tried here, because making one takes a child process.
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, describe, expect, it, vi } from "vitest";
import { MAX_TOOL_JSON_BYTES } from "../scripts/bounded-json.mjs";
import { runRetryDecision } from "../scripts/retry-decision.mjs";
import { refuseStrict, strictRefusal } from "../src/strict-refusal.js";
import { readVerdictInput, verdictLines } from "../src/verdict-envelopes.js";
import { type Pipe, recordFdWrites } from "./helpers/fd-writes.js";
import { REFUND, documentOf, job } from "./helpers/job-v3-events.js";
import {
  FLAGS, type Json, type Listed, type Purchase, RAILS, ROWS, type Stored, canonicalText, expectedLine, inventoryText, listed, otherSpellings, purchase, sha256, stored, unread,
} from "./helpers/retry-inputs.js";

type Pipes = { readonly 1?: Pipe; readonly 2?: Pipe };

const dir = realpathSync(mkdtempSync(join(tmpdir(), "retry-command-")));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

let written = 0;
/** A new file in the test folder. */
function write(text: string | Uint8Array, name = "file.json"): string {
  written += 1;
  const folder = join(dir, String(written));
  mkdirSync(folder);
  const path = join(folder, name);
  writeFileSync(path, text);
  return path;
}
const pad = (text: string, total: number): string => text + " ".repeat(total - Buffer.byteLength(text, "utf8"));

// ---------------------------------------------------------------------------------------------
// The command and what it writes

const WARNING = "warning: read-only retry check; host inventory and fixture_trusted are not verified\n";
interface Run {
  readonly code: unknown;
  readonly stdout: string;
  readonly stderr: string;
}
const CODES = { usage: 2, loader: 4, file: 4, schema: 4, internal: 1 } as const;
type Problem = keyof typeof CODES;
const refusal = (problem: Problem): Run => ({ code: CODES[problem], stdout: "", stderr: `flop-observatory: retry diagnostic: "track2b: ${problem}"\n` });
const success = (line: string): Run => ({ code: 0, stdout: `${line}\n`, stderr: WARNING });

/** Records every way to print and to exit until stop is called. */
function watch(pipes: Pipes = {}) {
  const other: string[] = [];
  const say = (...words: unknown[]): true => (other.push(words.map(String).join(" ")), true);
  const exits: unknown[] = [];
  const spies = [
    vi.spyOn(process.stdout, "write").mockImplementation(say),
    vi.spyOn(process.stderr, "write").mockImplementation(say),
    ...(["log", "info", "warn", "error"] as const).map((name) => vi.spyOn(console, name).mockImplementation(say)),
    vi.spyOn(process, "exit").mockImplementation((code) => {
      exits.push(code);
      throw new Error("exit");
    }),
  ];
  const byNumber = recordFdWrites(pipes);
  return {
    byNumber,
    /** What was printed any other way than by file number. */
    other,
    exits,
    stop: () => {
      byNumber.undo();
      for (const spy of spies) spy.mockRestore();
    },
  };
}

function run(args: readonly string[], pipes: Pipes = {}): Run {
  const seen = watch(pipes);
  let code: unknown;
  try {
    code = runRetryDecision([...args]);
  } catch (error) {
    // A refusal may end the process itself instead of returning its code.
    if (seen.exits.length === 0) throw error;
    code = seen.exits[0];
  } finally {
    seen.stop();
  }
  expect(seen.other).toEqual([]);
  expect(seen.exits.length).toBeLessThan(2);
  return { code, stdout: seen.byNumber.text(1), stderr: seen.byNumber.text(2) };
}

const envelopeArgs = (paths: readonly string[]): string[] => paths.flatMap((path) => ["--envelope", path]);
/** Runs the command on this inventory and these envelopes, each written to a file of its own. */
function runOn(of: Purchase | string, envelopes: readonly (Stored | string)[] = []): Run {
  const text = typeof of === "string" ? of : inventoryText(of);
  return run(["--inventory", write(text), ...envelopeArgs(envelopes.map((one) => write(typeof one === "string" ? one : `${one.line}\n`)))]);
}
/** The same run, held to the whole line expected of it. */
function answers(of: Purchase, envelopes: readonly Stored[]): Json {
  const line = expectedLine(of, envelopes);
  expect(runOn(of, envelopes)).toEqual(success(line));
  return JSON.parse(line) as Json;
}
function permutations<T>(items: readonly T[]): T[][] {
  return items.length === 0 ? [[]] : items.flatMap((item, at) => permutations(items.filter((_, n) => n !== at)).map((rest) => [item, ...rest]));
}

const CLEAR = [stored(2, "job-a"), stored(3, "job-b")] as const;
const PAIR = purchase([listed("a1", CLEAR[0]), listed("a2", CLEAR[1])]);

// ---------------------------------------------------------------------------------------------
// Files the two readers refuse

const root = process.getuid?.() === 0;

/** Paths the loader refuses, each beside a copy of this text that it would read. */
function unloadable(text: string): [name: string, path: string][] {
  const good = write(text);
  const link = (target: string): string => {
    const path = `${write("")}.link`;
    symlinkSync(target, path);
    return path;
  };
  const folder = join(dir, "folder.json");
  mkdirSync(folder, { recursive: true });
  const closed = write(text);
  chmodSync(closed, 0);
  const inside = (...bad: number[]): Uint8Array => Buffer.concat([Buffer.from(text.slice(0, -1)), Buffer.from(',"x":"'), Buffer.from(bad), Buffer.from('"}')]);
  return [
    ["no path", ""], ["a missing file", join(dir, "absent.json")], ["a missing folder", join(dir, "absent", "file.json")], ["a path through a file", join(good, "file.json")],
    ["a name no file can have", join(dir, "n".repeat(300))], ["a zero byte in the path", `${good}\u0000`],
    ["a link to a file", link(good)], ["a link to nothing", link(join(dir, "absent.json"))], ["a link to a folder", link(folder)], ["a folder", folder], ["a device", "/dev/null"],
    ...(root ? [] : [["a file with no read permission", closed] as [string, string]]),
    ["one byte over the limit", write(pad(text, MAX_TOOL_JSON_BYTES + 1))],
    ["a byte order mark", write(`\ufeff${text}`)], ["a byte that is never UTF-8", write(inside(0xff))], ["a character cut short", write(inside(0xc3))],
    ["an overlong character", write(inside(0xc0, 0x80))], ["a surrogate as bytes", write(inside(0xed, 0xa0, 0x80))], ["UTF-16", write(Buffer.from(`\ufeff${text}`, "utf16le"))],
  ];
}

/** Copies of one JSON object that a strict reader refuses. */
function unreadable(text: string): string[] {
  const withKey = (value: string): string => `${text.slice(0, -1)},"x":${value}}`;
  return [
    "", " \n", text.slice(0, -1), `${text}x`, text + text, `${text}\u0000`, withKey("NaN"), withKey("01"), withKey('"\n"'), withKey('"\\ud800"'), withKey('{"\\udc00":1}'),
    `{"x":1,${text.slice(1, -1)},"x":1}`, withKey('[{"a":1,"a":1}]'), withKey("[".repeat(64) + "]".repeat(64)),
  ];
}

describe("the arguments", () => {
  const files = ["--inventory", write(inventoryText(PAIR)), ...envelopeArgs(CLEAR.map(({ line }) => write(line)))];
  const [inventory, envelopes] = [files.slice(0, 2), files.slice(2)];
  const absent = join(dir, "absent.json");

  it("are refused with no inventory or two, a flag with no value, and anything else, before a file is opened", () => {
    expect(run(files)).toEqual(success(expectedLine(PAIR, CLEAR)));
    for (const absentToo of [false, true]) {
      const [i, e] = absentToo ? [["--inventory", absent], ["--envelope", absent]] : [inventory, envelopes];
      const all = [...i, ...e];
      const cases: string[][] = [
        [], [""], [i[1]!], e, ["--inventory"], ["--envelope"], [...e, "--inventory"], [...i, "--envelope"], [...all, "--envelope"],
        [...all, ...i], [...i, ...i], [...i, ...e, ...i], ["--inventory", "", ...i], [...i, "--inventory", ""],
        [...all, "extra"], ["extra", ...all], [...i, "extra", ...e], [...i, ""], [...all, "--"], ["--", ...all], ["-"],
        ["--inventory", "--x"], ["--inventory", "--"], ["--inventory", ...e], [...i, "--envelope", "--x"], [...i, "--envelope", "--envelope"], [...i, "--envelope", "--inventory"], ["--envelope", ...i],
        [`--inventory=${i[1]}`], [`--inventory=${i[1]}`, ...e], [...i, `--envelope=${e[1]}`], [`--inventory ${i[1]}`, ...e],
        ...[["--help"], ["-h"], ["--version"], ["--input", absent], ["--config", absent], ["--digest", "0"], ["--scope", "x"], ["--json", "yes"], ["--sealed", "true"]].flatMap((more) => [more, [...all, ...more], [...more, ...all]]),
      ];
      for (const args of cases) expect(run(args), JSON.stringify(args)).toEqual(refusal("usage"));
    }
  });

  it("are refused for a flag spelled in any other way, alone, beside the right one and in its place", () => {
    const names = [...otherSpellings("--inventory"), ...otherSpellings("--envelope")];
    expect(names.length).toBeGreaterThan(5000);
    const taken: string[] = [];
    for (const [at, name] of names.entries()) {
      const args = at % 3 === 0 ? [name, absent] : at % 3 === 1 ? [...files, name, absent] : name.includes("inv") ? [name, inventory[1]!, ...envelopes] : [...inventory, name, envelopes[1]!];
      if (JSON.stringify(run(args)) !== JSON.stringify(refusal("usage"))) taken.push(JSON.stringify(args));
    }
    expect(taken.slice(0, 5)).toEqual([]);
  });

  it("may give the inventory at any place among the envelopes", () => {
    const [first, second] = [envelopes.slice(0, 2), envelopes.slice(2)];
    for (const args of [[...envelopes, ...inventory], [...first, ...inventory, ...second], [...inventory, ...second, ...first]]) expect(run(args)).toEqual(success(expectedLine(PAIR, CLEAR)));
  });

  it("take 64 envelopes, and refuse 65 before a file is opened", () => {
    const many = (count: number): string[] => envelopeArgs(Array.from({ length: count }, () => absent));
    expect(run([...inventory, ...many(64)])).toEqual(refusal("loader"));
    for (const i of [inventory, ["--inventory", absent]]) {
      expect(run([...i, ...many(65)])).toEqual(refusal("usage"));
      expect(run([...many(65), ...i])).toEqual(refusal("usage"));
    }
  });

  it("read any value that does not start with two hyphens as a path", () => {
    for (const path of ["", " ", "-", "-x.json", " --x", "\u2010\u2010x", "x=y"]) {
      expect(run(["--inventory", path]), JSON.stringify(path)).toEqual(refusal("loader"));
      expect(run([...inventory, "--envelope", path]), JSON.stringify(path)).toEqual(refusal("loader"));
    }
  });
});

describe("the files", () => {
  it("are refused by the loader, by the strict reader, then for what they say, the inventory before any envelope", () => {
    const text = inventoryText(PAIR);
    const envelopes = CLEAR.map(({ line }) => line);
    for (const [name, path] of unloadable(text)) {
      expect(run(["--inventory", path]), name).toEqual(refusal("loader"));
      expect(run(["--inventory", path, "--envelope", write("{")]), name).toEqual(refusal("loader"));
    }
    for (const bad of unreadable(text)) {
      expect(runOn(bad, envelopes), bad.slice(-40)).toEqual(refusal("file"));
      expect(run(["--inventory", write(bad), "--envelope", ""]), bad.slice(-40)).toEqual(refusal("file"));
    }
    for (const bad of ["null", "[]", "{}", CLEAR[0].line, text.replace('"sealed":true,', ""), `${text.slice(0, -1)},"scope":{}}`, `${text.slice(0, -1)},"presignReports":[]}`, `${text.slice(0, -1)},"unitAccounting":{}}`, `${text.slice(0, -1)},"x":1e999}`]) {
      expect(runOn(bad, envelopes), bad.slice(-40)).toEqual(refusal("schema"));
      expect(run(["--inventory", write(bad), "--envelope", ""]), bad.slice(-40)).toEqual(refusal("schema"));
    }
  });

  it("are read up to 4194304 bytes, and the inventory is hashed as it is on disk", () => {
    expect(MAX_TOOL_JSON_BYTES).toBe(4_194_304);
    const text = inventoryText(PAIR);
    for (const other of [text, `${text}\n`, `\r\n\t${JSON.stringify(JSON.parse(text), null, 2)}`, pad(text, MAX_TOOL_JSON_BYTES)]) expect(runOn(other, CLEAR)).toEqual(success(expectedLine(PAIR, CLEAR, other)));
  });

  it("are refused in the order the envelopes are given, by the first that fails, listed or not", () => {
    const { line } = CLEAR[0];
    const bad: [Problem, string][] = [
      ["loader", ""], ["loader", join(dir, "absent.json")], ["loader", write(`\ufeff${line}`)], ["file", write("{")], ["file", write(line.replace('"offline":true', '"offline":true,"offline":true'))],
      ["schema", write("{}")], ["schema", write(line.replace('"offline":true', '"offline":false'))],
    ];
    const good = write(line);
    const one = purchase([listed("a1", CLEAR[0])]);
    const inventory = ["--inventory", write(inventoryText(one))];
    expect(run([...inventory, "--envelope", good])).toEqual(success(expectedLine(one, CLEAR)));
    for (const [first, path] of bad) {
      expect(run([...inventory, "--envelope", path]), path).toEqual(refusal(first));
      expect(run([...inventory, ...envelopeArgs([path, good])]), path).toEqual(refusal(first));
      expect(run([...inventory, ...envelopeArgs([good, path])]), path).toEqual(refusal(first));
      // Every file is checked before any two are compared: the good one stands here twice.
      expect(run([...inventory, ...envelopeArgs([good, good, path])]), path).toEqual(refusal(first));
      for (const [, second] of bad) expect(run([...inventory, ...envelopeArgs([path, second])]), `${path} ${second}`).toEqual(refusal(first));
    }
  });

  it("hold a stored envelope to its exact bytes, less one last line feed", () => {
    const { line, digest } = CLEAR[0];
    const one = purchase([listed("a1", CLEAR[0])]);
    for (const text of [line, `${line}\n`]) expect(runOn(one, [text])).toEqual(success(expectedLine(one, CLEAR)));
    const embedded = JSON.stringify({ ...(JSON.parse(line) as Json), digest });
    const reversed = JSON.stringify(Object.fromEntries(Object.entries(JSON.parse(line) as Json).reverse()));
    for (const text of [`${line}\n\n`, `${line}\r\n`, ` ${line}`, `${line} `, JSON.stringify(JSON.parse(line), null, 2), reversed, embedded, canonicalText(JSON.parse(embedded)), line.replace("evidence-envelope/2", "evidence-envelope/1")]) {
      expect(runOn(one, [text]), text.slice(0, 60)).toEqual(refusal("schema"));
      // It is refused as well when the inventory lists the digest of just those bytes.
      expect(runOn(purchase([{ ...listed("a1", CLEAR[0]), envelopeDigest: sha256(text.replace(/\n$/, "")) }]), [text]), text.slice(0, 60)).toEqual(refusal("schema"));
    }
    for (const [name, path] of unloadable(line)) expect(run(["--inventory", write(inventoryText(one)), "--envelope", path]), name).toEqual(refusal("loader"));
    for (const text of unreadable(line)) expect(runOn(one, [text]), text.slice(-40)).toEqual(refusal("file"));
  });
});

describe("the envelopes and the attempts", () => {
  it("are matched by digest in any order, and one fault at any place refuses the run", () => {
    const spare = stored(4, "job-c");
    for (let count = 0; count <= 2; count += 1) {
      const envelopes = CLEAR.slice(0, count);
      const of = purchase(envelopes.map((one, at) => listed(`a${at}`, one)));
      for (const order of permutations(envelopes)) {
        expect(runOn(of, order)).toEqual(success(expectedLine(of, envelopes)));
        for (let at = 0; at <= count; at += 1) {
          const extra = (more: Stored | string): (Stored | string)[] => [...order.slice(0, at), more, ...order.slice(at)];
          expect(runOn(of, extra(spare))).toEqual(refusal("schema"));
          for (const again of order) for (const text of [again.line, `${again.line}\n`]) expect(runOn(of, extra(text))).toEqual(refusal("schema"));
          const paths = order.map(({ line }) => write(line));
          for (const path of paths) expect(run(["--inventory", write(inventoryText(of)), ...envelopeArgs([...paths.slice(0, at), path, ...paths.slice(at)])])).toEqual(refusal("schema"));
        }
        for (let at = 0; at < count; at += 1) {
          expect(runOn(of, order.filter((_, n) => n !== at))).toEqual(refusal("schema"));
          expect(runOn(of, order.map((one, n) => (n === at ? spare : one)))).toEqual(refusal("schema"));
        }
      }
    }
  });

  it("may be of version 2 and version 3 together: one that paid holds the purchase beside one that is clear", () => {
    const read = readVerdictInput({ text: JSON.stringify(documentOf(job(REFUND, { id: "job-b" }))), maxBytes: MAX_TOOL_JSON_BYTES });
    const made = read.ok ? verdictLines(read.input) : read;
    if (!made.ok) throw new Error(made.reason);
    const line = made.lines[0]!;
    const third = { attemptId: "a2", rail: "flop", envelopeDigest: sha256(line) };
    for (const [row, state, decision] of [[1, "PAID", "HOLD"], [2, "CLEAR", "ELIGIBLE_FOR_OWNER_REVIEW"]] as const) {
      const second = stored(row, "job-a");
      const got = runOn(purchase([listed("a1", second), third]), [line, second]);
      expect(got).toMatchObject({ code: 0, stderr: WARNING });
      expect(JSON.parse(got.stdout)).toMatchObject({ decision, attemptCount: "2", attempts: [{ attemptId: "a1", state }, { attemptId: "a2", state: "CLEAR", jobId: "job-b" }] });
    }
    // The same line with one digit of its refund changed to no amount, under its own new digest.
    const wrong = line.replace('"paidRaw":"50"', '"paidRaw":"050"');
    expect(wrong).not.toBe(line);
    expect(runOn(purchase([{ ...third, envelopeDigest: sha256(wrong) }]), [wrong])).toEqual(refusal("schema"));
  });

  it("are of one rail, for each of the six other pairs of rails", () => {
    const rows = { flop: stored(2), x402: stored(12), tempo: stored(18) };
    for (const rail of RAILS) for (const other of RAILS) {
      const of = purchase([listed("a1", CLEAR[1]), { ...listed("a2", rows[rail]), rail: other }]);
      expect(runOn(of, [CLEAR[1], rows[rail]]), `${rail} ${other}`).toEqual(rail === other ? success(expectedLine(of, [CLEAR[1], rows[rail]])) : refusal("schema"));
    }
  });

  it("give the whole line for each row of the verdict table, with the ids and words of each in their places", () => {
    for (const row of ROWS) {
      const one = stored(row, `job.${row}`);
      for (const [sealed, reserved] of FLAGS) {
        const got = answers(purchase([listed(`try-${row}`, one)], { sealed, reserved, invocationId: `Order:${row}` }), [one]);
        expect(got.decision, String(row)).toBe(sealed && !reserved && (row === 2 || row === 3) ? "ELIGIBLE_FOR_OWNER_REVIEW" : "HOLD");
      }
    }
  });

  it("keep the inventory's order in every order of a paid, a clear, a live and an unknown attempt, with and without one that has no envelope", () => {
    const four = [1, 2, 4, 11].map((row) => stored(row, `job-${row}`));
    for (const order of permutations(four)) {
      const attempts = order.map((one) => listed(`a${one.row}`, one));
      answers(purchase(attempts), four);
      answers(purchase([attempts[0]!, unread("none", "tempo"), ...attempts.slice(1)]), four);
    }
    answers(purchase([unread("n1"), listed("a1", CLEAR[0]), unread("n2", "x402"), listed("a2", CLEAR[1]), unread("n3")]), CLEAR);
  });

  it("hold two clear attempts that share a job of one rail, and not two of other jobs", () => {
    for (const first of [2, 3]) for (const second of [2, 3]) for (const [a, b] of [["job-7", "job-7"], ["job-7", "JOB-7"], ["Job-7", "job-7"], ["job-7", "job-8"]] as const) {
      const two = [stored(first, a, "one"), stored(second, b, "two")];
      const got = answers(purchase([listed("a1", two[0]!), listed("a2", two[1]!)]), two);
      expect([got.decision, got.couldPayTwice, got.inventoryBlocks, got.outcome, got.reasonCode]).toEqual(
        b === "job-8" ? ["ELIGIBLE_FOR_OWNER_REVIEW", false, [], "VERIFIED", "track2b.eligible_for_owner_review"] : ["HOLD", false, ["attempts_share_job"], "UNVERIFIABLE", "track2b.attempts_share_job"],
      );
    }
  });

  it("hold two clear attempts that share a job, and name that block, wherever attempts with no envelope stand", () => {
    const two = [stored(2, "Job-7", "one"), stored(3, "job-7", "two")];
    const [a, b] = [listed("a1", two[0]!), listed("a2", two[1]!)];
    for (const rail of RAILS) {
      const [n1, n2] = [unread("n1", rail), unread("n2", rail)];
      for (const attempts of [[a, n1, b], [n1, a, b], [a, b, n1], [n1, a, n2, b], [a, n1, n2, b], [n1, a, b, n2]]) {
        const got = answers(purchase(attempts), two);
        expect([got.decision, got.couldPayTwice, got.inventoryBlocks, got.outcome, got.reasonCode]).toEqual(["HOLD", true, ["attempts_share_job"], "UNVERIFIABLE", "track2b.attempts_share_job"]);
      }
    }
  });

  it("hold an empty list, and a purchase with any x402 or tempo attempt", () => {
    for (const [sealed, reserved] of FLAGS) expect(answers(purchase([], { sealed, reserved }), []).decision).toBe("HOLD");
    for (const row of ROWS.slice(11)) {
      const other = stored(row, "job-x");
      expect(["x402", "tempo"]).toContain(other.rail);
      expect(answers(purchase([listed("a1", CLEAR[0]), listed("a2", other)]), [CLEAR[0], other]).decision, String(row)).toBe("HOLD");
    }
  });

  it("are up to 64 of each", () => {
    const all = Array.from({ length: 65 }, (_, at) => stored(at % 2 === 0 ? 2 : 3, `job-${at}`));
    const attempts = all.map((one, at) => listed(`a${at}`, one));
    expect(answers(purchase(attempts.slice(0, 64)), all.slice(0, 64))).toMatchObject({ decision: "ELIGIBLE_FOR_OWNER_REVIEW", attemptCount: "64" });
    expect(runOn(purchase(attempts), all.slice(0, 64))).toEqual(refusal("schema"));
  });
});

describe("a run that succeeds", () => {
  const eligible = ["--inventory", write(inventoryText(PAIR)), ...envelopeArgs(CLEAR.map(({ line }) => write(line)))];
  const held = purchase([unread("a1")], { sealed: false, reserved: true });
  const RUNS: [args: string[], line: string][] = [[eligible, expectedLine(PAIR, CLEAR)], [["--inventory", write(inventoryText(held))], expectedLine(held, [])]];

  it("prints one line and then one warning, with exit 0 for either answer", () => {
    expect(RUNS.map(([, line]) => (JSON.parse(line) as Json).decision)).toEqual(["ELIGIBLE_FOR_OWNER_REVIEW", "HOLD"]);
    for (const [args, line] of RUNS) {
      const seen = watch();
      let code: unknown;
      try {
        code = runRetryDecision(args);
      } finally {
        seen.stop();
      }
      expect({ code, stdout: seen.byNumber.text(1), stderr: seen.byNumber.text(2) }).toEqual(success(line));
      expect([seen.other, seen.exits]).toEqual([[], []]);
      const order = seen.byNumber.writes.map(([fd]) => fd);
      expect(order.lastIndexOf(1)).toBeLessThan(order.indexOf(2));
      expect(line).toMatch(/^[ -~]+$/);
      // No number, and the keys of every object in order: the line is its own canonical form.
      expect(line.replace(/"(?:[^"\\]|\\.)*"/g, "")).not.toMatch(/[0-9]/);
      expect(canonicalText(JSON.parse(line))).toBe(line);
    }
  });

  it("is written out here in full once", () => {
    const of = purchase([unread("try-1", "x402")], { invocationId: "Order.9" });
    expect(runOn(of).stdout).toBe(
      '{"attemptCount":"1","attempts":[{"attemptId":"try-1","checkReason":"no_envelope","envelopeDigest":null,"jobId":null,"rail":"x402","state":"UNKNOWN","verdict":null,"verdictBasis":null}],' +
        '"autoRetry":false,"blockingAttempts":[{"attemptId":"try-1","checkReason":"no_envelope","envelopeDigest":null,"jobId":null,"rail":"x402","state":"UNKNOWN","verdict":null,"verdictBasis":null}],' +
        '"couldPayTwice":true,"decision":"HOLD","disclosure":"Offline read-only retry check only. GarageSwarm does not enforce ERC-8409 single-use consumption or duplicate-payment prevention. ' +
        "sealed, reserved, and the bindings of envelopes to invocationId are the host's own statements. CLEAR rests on fixture_trusted, which is the input file's own claim. " +
        "No x402 or Tempo envelope reaches CLEAR without an independent verifier. Neither ELIGIBLE_FOR_OWNER_REVIEW nor HOLD grants spending authority; autoRetry is always false.\"," +
        `"inventoryBlocks":[],"inventorySha256":"${sha256('{"v":"gs-retry-inventory/1","invocationId":"Order.9","sealed":true,"reserved":false,"attempts":[{"attemptId":"try-1","rail":"x402","envelopeDigest":null}]}')}",` +
        '"invocationId":"Order.9","offline":true,"outcome":"UNVERIFIABLE","reasonCode":"track2b.prior_attempt_unknown","reserved":false,"rules":"track2b-rules/1","sealed":true,"v":"gs-retry/0-draft"}\n',
    );
  });

  it("prints all of it to a pipe that takes a part of each write or is full at first", () => {
    for (const pipe of [{ takes: 1 }, { again: 1 }, { takes: 7, again: 3 }]) {
      for (const [args, line] of RUNS) for (const both of [{ 1: pipe }, { 2: pipe }, { 1: pipe, 2: pipe }]) expect(run(args, both)).toEqual(success(line));
      expect(run([], { 2: pipe })).toEqual(refusal("usage"));
    }
  });

  it("exits 1 with the one internal line and no warning when stdout closes", () => {
    const { stderr } = refusal("internal");
    for (const [args, line] of RUNS) {
      for (const closesAfter of [0, 1, line.length - 1, line.length]) expect(run(args, { 1: { closesAfter } })).toEqual({ code: 1, stdout: line.slice(0, closesAfter), stderr });
      expect(run(args, { 1: { closesAfter: line.length + 1 } })).toEqual(success(line));
    }
  });

  it("exits 1 when the warning cannot be written whole, with the line already out and nothing after the warning", () => {
    for (const [args, line] of RUNS) {
      for (const closesAfter of [0, 5, WARNING.length - 1]) expect(run(args, { 2: { closesAfter } })).toEqual({ code: 1, stdout: `${line}\n`, stderr: WARNING.slice(0, closesAfter) });
      expect(run(args, { 1: { closesAfter: 0 }, 2: { closesAfter: 0 } })).toEqual({ code: 1, stdout: "", stderr: "" });
    }
  });

  it("writes nothing after a warning that broke off, though stderr would take more", () => {
    const files = createRequire(import.meta.url)("node:fs") as typeof import("node:fs");
    const [args, line] = RUNS[0]!;
    const seen = watch({ 2: { takes: 5 } });
    const recorded = files.writeSync as (...given: unknown[]) => number;
    let tries = 0;
    let code: unknown;
    try {
      files.writeSync = ((fd: number, ...rest: unknown[]) => {
        if (fd === 2 && ++tries === 2) throw Object.assign(new Error("ENOSPC: write"), { code: "ENOSPC" });
        return recorded(fd, ...rest);
      }) as typeof files.writeSync;
      syncBuiltinESMExports();
      code = runRetryDecision(args);
    } finally {
      files.writeSync = recorded as typeof files.writeSync;
      seen.stop();
    }
    expect({ code, stdout: seen.byNumber.text(1), stderr: seen.byNumber.text(2) }).toEqual({ code: 1, stdout: `${line}\n`, stderr: WARNING.slice(0, 5) });
    expect([tries, seen.exits, seen.other]).toEqual([2, [], []]);
  });

  it("answers the same when it is started by its own path, through a linked file or a linked folder", async () => {
    const scripts = fileURLToPath(new URL("../scripts", import.meta.url));
    const script = join(scripts, "retry-decision.mjs");
    const area = join(dir, "links");
    mkdirSync(area);
    symlinkSync(script, join(area, "file.mjs"));
    symlinkSync(scripts, join(area, "folder"));
    for (const started of [script, join(area, "file.mjs"), join(area, "folder", "retry-decision.mjs")]) {
      for (const [args, want] of [[eligible, success(RUNS[0]![1])], [["--inventory", ""], refusal("loader")]] as const) {
        const { argv, exitCode } = process;
        const seen = watch();
        let code: unknown;
        try {
          process.exitCode = undefined;
          process.argv = [process.execPath, started, ...args];
          vi.resetModules();
          await import(/* @vite-ignore */ pathToFileURL(script).href);
          code = process.exitCode ?? 0;
        } catch (error) {
          if (seen.exits.length === 0) throw error;
          code = seen.exits[0];
        } finally {
          process.argv = argv;
          process.exitCode = exitCode;
          seen.stop();
        }
        expect({ code, stdout: seen.byNumber.text(1), stderr: seen.byNumber.text(2) }, started).toEqual(want);
      }
    }
  });
});

describe("a refusal", () => {
  it("keeps its exit code when stderr is closed", () => {
    for (const [args, code] of [[[], 2], [["--inventory", ""], 4], [["--inventory", write("{")], 4], [["--inventory", write("{}")], 4]] as const) expect(run(args, { 2: { closesAfter: 0 } })).toEqual({ code, stdout: "", stderr: "" });
  });

  it("is the internal one for anything that is thrown", () => {
    const seen = watch();
    try {
      expect(() => runRetryDecision({ get length() { throw new Error("read"); } })).toThrow("exit");
    } finally {
      seen.stop();
    }
    expect([seen.exits, seen.byNumber.text(1), seen.byNumber.text(2), seen.other]).toEqual([[1], "", refusal("internal").stderr, []]);
  });

  it("says its kind through the shared writer, which takes three kinds and no other word", () => {
    expect((["strict", "verdict", "retry"] as const).map((kind) => strictRefusal('a"b', kind))).toEqual(["strict", "verdict", "retry"].map((kind) => `flop-observatory: ${kind} diagnostic: "a\\"b"\n`));
    const seen = watch();
    try {
      expect(() => refuseStrict(4, "x\ny", "retry")).toThrow("exit");
    } finally {
      seen.stop();
    }
    expect([seen.exits, seen.byNumber.text(2)]).toEqual([[4], 'flop-observatory: retry diagnostic: "x\\u000ay"\n']);
    // The type check, not the run, holds these two.
    void [
      // @ts-expect-error Only the three kinds are taken.
      () => strictRefusal("x", "other"),
      // @ts-expect-error Only the three kinds are taken.
      () => refuseStrict(4, "x", "other"),
    ];
  });

  it("never prints a path or a word of a file, and nor does an answer", () => {
    const HOSTILE = "\u001b[31mHOSTILE\r\nwarning: x\"'\\<b>\u2028";
    const name = `${HOSTILE}.json`;
    const text = inventoryText(PAIR);
    const envelopes = envelopeArgs(CLEAR.map(({ line }) => write(line, name)));
    const cases: [args: string[], want: Run][] = [
      [["--inventory", write(text, name), ...envelopes], success(expectedLine(PAIR, CLEAR))],
      [["--inventory", HOSTILE], refusal("loader")], [["--inventory", write(text), "--envelope", HOSTILE], refusal("loader")],
      [["--inventory", write("{", name)], refusal("file")], [["--inventory", write(JSON.stringify({ [HOSTILE]: HOSTILE }), name)], refusal("schema")],
      [["--inventory", write(text), "--envelope", write(JSON.stringify(HOSTILE), name)], refusal("schema")],
      [[HOSTILE], refusal("usage")], [["--inventory", write(text), `--${HOSTILE}`, "x"], refusal("usage")],
      ...(["invocationId", "v", "sealed"] as const).map((key): [string[], Run] => [["--inventory", write(JSON.stringify({ ...(JSON.parse(text) as Json), [key]: HOSTILE }))], refusal("schema")]),
      ...(["attemptId", "rail", "envelopeDigest"] as const).map((key): [string[], Run] => [["--inventory", write(inventoryText(purchase([{ ...unread("a1"), [key]: HOSTILE } as Listed])))], refusal("schema")]),
    ];
    for (const [args, want] of cases) {
      const got = run(args);
      expect(got).toEqual(want);
      expect(got.stdout + got.stderr).not.toMatch(/HOSTILE/i);
      expect(got.stdout + got.stderr).toMatch(/^[ -~\n]+$/);
    }
  });
});

describe("what the command and its module can reach", () => {
  it("is the loader, the reader of one stored envelope, one hash and the shared writer: no other file, no network, clock or environment", () => {
    const sourceOf = (path: string): string => readFileSync(new URL(path, import.meta.url), "utf8");
    const importsOf = (source: string): [from: string, names: string][] => Array.from(source.matchAll(/^import (?:type )?\{ (.+) \} from "(.+)";$/gm), ([, names = "", from = ""]) => [from, names]);
    const script = sourceOf("../scripts/retry-decision.mjs");
    const module = sourceOf("../src/retry-decision.ts");
    expect(importsOf(script)).toEqual([
      ["./bounded-json.mjs", "MAX_TOOL_JSON_BYTES, readBoundedText"], ["./is-main.mjs", "isMain"], ["./verdict-envelopes.mjs", "validateVerdictEnvelopeFile"],
      ["../dist/retry-decision.js", "MAX_ATTEMPTS, RETRY_WARNING, readInventory, refused, retryLine"], ["../dist/strict-refusal.js", "refuseStrict, writeWhole"],
    ]);
    expect(importsOf(module)).toEqual([
      ["node:crypto", "createHash"], ["./job-shape.js", "sameKeys"], ["./run-command.js", "EXIT"], ["./store.js", "canonicalJson"], ["./strict-json.js", "readStrictJson"],
      ["./verdict-envelopes.js", "LoadedText, VerdictEnvelope"],
    ]);
    for (const source of [script, module]) {
      expect(source.match(/\bimport\b(?!\.meta)/g)).toHaveLength(importsOf(source).length);
      expect(source).toMatch(/^[ -~\n]+$/);
      expect(source).not.toMatch(/\b(?:fetch|WebSocket|require|eval|Function|getBuiltinModule|globalThis|Date|performance|setTimeout)\b|process\.(?!argv|exitCode)|console\./);
    }
  });
});
