// The verdict command, run in process with its writes to stdout and stderr recorded by file number,
// and the reader of one stored envelope. A named pipe as a file is not tried here, because making one
// takes a child process.
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, describe, expect, it, vi } from "vitest";
import { MAX_SAVED_JSON_BYTES, MAX_TOOL_JSON_BYTES } from "../scripts/bounded-json.mjs";
import { runVerdictEnvelopes, validateVerdictEnvelopeFile } from "../scripts/verdict-envelopes.mjs";
import { canonicalJson } from "../src/store.js";
import { type Pipe, recordFdWrites } from "./helpers/fd-writes.js";
import { CHANNEL as CHANNEL_V3, REFUND, documentOf, job as job3, settlement } from "./helpers/job-v3-events.js";

type Json = Record<string, unknown>;
type Pipes = { readonly 1?: Pipe; readonly 2?: Pipe };

const dir = realpathSync(mkdtempSync(join(tmpdir(), "verdict-command-")));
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

const size = (text: string): number => Buffer.byteLength(text, "utf8");
const sha256 = (data: string | Uint8Array): string => createHash("sha256").update(data).digest("hex");
const pad = (text: string, total: number): string => text + " ".repeat(total - size(text));

// ---------------------------------------------------------------------------------------------
// The command and what it writes

const WARNING = "warning: replay across files is not checked\n";
const diagnostic = (reason: string): string => `flop-observatory: verdict diagnostic: "${reason}"\n`;

/** Every check of the command in its order, with its exit code and its fixed reason. */
const CHECKS = [
  ["flags", 2, "track2: usage"],
  ["input load", 4, "track2: loader"],
  ["input text", 4, "track2: file"],
  ["input shape", 4, "track2: schema"],
  ["config pairing", 2, "track2: usage"],
  ["config load", 4, "track2: loader"],
  ["config text", 4, "track2: config"],
  ["records", 4, "track2: file"],
  ["jobs", 4, "track2: schema"],
] as const;
type Check = (typeof CHECKS)[number][0];

interface Run {
  readonly code: unknown;
  readonly stdout: string;
  readonly stderr: string;
}

/** What the command gives when this check refuses. */
function refusal(check: Check): Run {
  const [, code, reason] = CHECKS.find(([name]) => name === check)!;
  return { code, stdout: "", stderr: diagnostic(reason) };
}
const INTERNAL = diagnostic("track2: internal");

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
    code = runVerdictEnvelopes([...args]);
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

// ---------------------------------------------------------------------------------------------
// One small valid input of each kind, with the lines it gives

const CHANNEL = "0x" + "11".repeat(32);
const view = (state: "Open" | "Closed", receipts: readonly Json[] = []): Json => ({ now: "10", channel: { id: CHANNEL, state, expiry: "100", escrow: "50" }, receipts });
const OPEN = view("Open");
const SETTLED = view("Closed", [{ name: "Settled", channelId: CHANNEL, amount: "50" }]);

const NET = "eip155:8453";
const ASSET = "0x" + "a1".repeat(20);
const PAY = "0x" + "b2".repeat(20);
const PAYER = "0x" + "c3".repeat(20);
const nonce = (n: string): string => "0x" + n.repeat(32);
const TX = "0x" + "e5".repeat(32);
const X402_CONFIG = JSON.stringify({ network: NET, asset: ASSET, payTo: PAY });
const payload = (n: string, over: Json = {}, extra: Json = {}): Json => ({
  x402Version: 2,
  accepted: { scheme: "exact", network: NET, asset: ASSET, amount: "1000", payTo: PAY, maxTimeoutSeconds: 60, extra },
  payload: { authorization: { from: PAYER, to: PAY, value: "1000", validAfter: "0", validBefore: "1760000000", nonce: nonce(n) } },
  ...over,
});
const settle = (job: string, n: string): Json => ({ job, kind: "settle", paymentPayload: payload(n), settleResponse: { success: true, transaction: TX, network: NET } });
const settleEvent: Json = {
  kind: "settle", pendingId: `x402:${NET}:${PAYER}:${nonce("22")}`, settledId: `x402:${NET}:${TX}`,
  amount: "1000", validAfter: "0", deadline: "1760000000", to: PAY, asset: ASSET, resourceSha256: null, settledAmount: null,
};

const hex = (n: string): string => "0x" + n.repeat(32);
const TEMPO_CONFIG = JSON.stringify({ chainId: "1" });
const encode = (receipt: Json): string => Buffer.from(JSON.stringify(receipt)).toString("base64url");
const RECEIPT = { method: "tempo", reference: hex("a1"), status: "success", timestamp: "t" };
const charge = (job: string, receipt: Json = {}, credentialType = "transaction"): Json => ({ job, intent: "charge", credentialType, receipt: encode({ ...RECEIPT, ...receipt }) });

interface Kind {
  readonly job: Json;
  readonly verdict: string;
  readonly verdictBasis: string;
  readonly charge: readonly [charged: string, basis: string];
}
const UNFINISHED: Json = { finished: false, paidTo: null, paidRaw: null, terminal: null, hold: null, needsChecking: true, state: null };
const unfinished = (job: Json, verdict: string, verdictBasis: string): Kind => ({ job: { ...UNFINISHED, ...job }, verdict, verdictBasis, charge: ["0", "not-finished"] });
const KINDS = {
  settled: {
    job: { finished: true, paidTo: "miner", paidRaw: "50", terminal: "ComputeChannel.Settled", hold: null, checkReason: null, needsChecking: false, state: "Closed" },
    verdict: "COULD_PAY_TWICE", verdictBasis: "settled_trusted", charge: ["50", "settled-final"],
  },
  open: unfinished({ checkReason: "open-view", state: "Open" }, "COULD_PAY_TWICE", "open"),
  unreadable: unfinished({ hold: "unreadable", checkReason: "unreadable" }, "COULD_PAY_TWICE", "hold"),
  asserted: unfinished({ checkReason: "asserted" }, "UNKNOWN", "asserted"),
  missing: unfinished({ checkReason: "missing" }, "UNKNOWN", "missing"),
  pending: unfinished({ checkReason: "settlement_pending" }, "COULD_PAY_TWICE", "pending_authorization"),
  proof: unfinished({ checkReason: "proof-no-payment" }, "UNKNOWN", "proof_no_payment"),
  claimed: {
    job: { ...UNFINISHED, finished: "UNKNOWN", paidTo: "UNKNOWN", paidRaw: "UNKNOWN", terminal: "UNKNOWN", checkReason: "finality" },
    verdict: "COULD_PAY_TWICE", verdictBasis: "unverified_claim", charge: ["0", "unknown"],
  },
} as const satisfies Record<string, Kind>;

interface Row {
  readonly id: string;
  readonly kind: keyof typeof KINDS;
  readonly finality?: string;
}

interface Sample {
  readonly name: string;
  readonly rail: "flop" | "x402" | "tempo";
  readonly v: string;
  readonly items: readonly Json[];
  readonly config: string | null;
  readonly rows: readonly Row[];
}

const V1 = "job-reconciliation/1";
const V2 = "job-reconciliation/2";
const flopJobs = (more: Json): Json[] => [
  { id: "z1", ...more, origin: "observed", events: [SETTLED], finality: "fixture_trusted" },
  { id: "a2", ...more, origin: "observed", events: [OPEN] },
  { id: "m3", ...more, origin: "asserted", events: [] },
];
const flopRows: Row[] = [{ id: "z1", kind: "settled", finality: "fixture_trusted" }, { id: "a2", kind: "open" }, { id: "m3", kind: "asserted" }];

// The ids are in no sorted order, so lines in another order than the file's do not match.
const SAMPLES: readonly Sample[] = [
  { name: "a flop document of version 1", rail: "flop", v: V1, items: flopJobs({}), config: null, rows: flopRows },
  { name: "a flop document of version 2", rail: "flop", v: V2, items: flopJobs({ rail: "flop" }), config: null, rows: flopRows },
  {
    name: "an x402 evidence file", rail: "x402", v: "x402-evidence/1", config: X402_CONFIG,
    items: [settle("j2", "22"), { job: "b1", kind: "authorization", paymentPayload: payload("33") }],
    rows: [{ id: "j2", kind: "claimed" }, { id: "b1", kind: "pending" }],
  },
  {
    name: "an x402 document", rail: "x402", v: V2, config: X402_CONFIG,
    items: [
      { id: "j2", rail: "x402", origin: "observed", events: [settleEvent] },
      { id: "b1", rail: "x402", origin: "asserted", events: [] },
      { id: "c0", rail: "x402", origin: "observed", events: [] },
    ],
    rows: [{ id: "j2", kind: "claimed" }, { id: "b1", kind: "asserted" }, { id: "c0", kind: "missing" }],
  },
  {
    name: "a tempo evidence file", rail: "tempo", v: "tempo-evidence/1", config: TEMPO_CONFIG,
    items: [charge("t2"), charge("a1", { reference: "ch_1" }, "proof")],
    rows: [{ id: "t2", kind: "claimed" }, { id: "a1", kind: "proof" }],
  },
  {
    name: "a tempo document", rail: "tempo", v: V2, config: TEMPO_CONFIG,
    items: [
      { id: "t2", rail: "tempo", origin: "observed", events: [{ kind: "charge", id: "tempo:1:charge:" + hex("a1"), credentialType: "hash" }] },
      { id: "a1", rail: "tempo", origin: "observed", events: [{ kind: "proof" }] },
      { id: "b0", rail: "tempo", origin: "observed", events: [] },
    ],
    rows: [{ id: "t2", kind: "claimed" }, { id: "a1", kind: "proof" }, { id: "b0", kind: "missing" }],
  },
];
const sampleOf = (rail: Sample["rail"], v = V2): Sample => SAMPLES.find((s) => s.rail === rail && s.v === v)!;
const CONFIGURED = SAMPLES.filter((s) => s.config !== null);
const evidence = (s: Sample): boolean => s.v.endsWith("-evidence/1");
const listOf = (s: Sample): "records" | "jobs" => (evidence(s) ? "records" : "jobs");
const textOf = (s: Sample): string => JSON.stringify({ v: s.v, [listOf(s)]: s.items });
const configArgs = (s: Sample): string[] => (s.config === null ? [] : ["--config", write(s.config)]);
/** The arguments of a run on these input bytes, with the sample's own configuration. */
const argsOf = (s: Sample, input: string | Uint8Array = textOf(s)): string[] => ["--input", write(input), ...configArgs(s)];

const DISCLOSURE =
  "Offline single-file verdict only. Replay across separate files is not checked. Origin and finality repeat the input file " +
  "(unrecognized FLOP finality values normalize to UNKNOWN) and are not checked. Independent verifier is none on x402 and Tempo; " +
  "fixture_trusted on FLOP is an input assumption, not consensus finality. Charged 0 is a decision not to charge, not a payment fact. " +
  "UNKNOWN is not a lower risk than COULD_PAY_TWICE and never means safe to retry.";

/** The lines of a run on these files, without their newlines: the envelope is written out here in full. */
function linesOf(s: Sample, input: string | Uint8Array = textOf(s), config = s.config): string[] {
  const jobs = s.rows.map(({ id, kind }) => ({ id, ...(s.v === V1 ? {} : { rail: s.rail }), ...KINDS[kind].job }));
  const report = { v: s.v === V1 ? V1 : V2, offline: true, retry: "not_inferred", newPaidRequest: false, jobs };
  return s.rows.map(({ id, kind, finality }) => {
    const { job, verdict, verdictBasis, charge: [charged, basis] } = KINDS[kind];
    return canonicalJson({
      v: "evidence-envelope/2", offline: true, retry: "not_inferred", newPaidRequest: false, verdict, verdictBasis, rail: s.rail,
      source: {
        inputSchema: s.v, reportSchema: report.v, rules: "track2-rules/1",
        inputSha256: sha256(input), configSha256: config === null ? null : sha256(config), reportSha256: sha256(canonicalJson(report)),
        origin: kind === "asserted" ? "asserted" : "observed", finality: finality ?? null, independentVerifier: "none",
      },
      job: { id, rail: s.rail, ...job },
      charge: { schema: "job-charge/1", charged, basis },
      disclosure: DISCLOSURE,
    });
  });
}
const joined = (lines: readonly string[]): string => lines.map((line) => line + "\n").join("");
const success = (stdout: string): Run => ({ code: 0, stdout, stderr: WARNING });

// ---------------------------------------------------------------------------------------------
// Files the loader refuses

const root = process.getuid?.() === 0;

/** Paths the loader refuses, each beside a copy of this text that it would read. */
function unloadable(text: string, maxBytes: number): [name: string, path: string][] {
  const good = write(text);
  const link = (target: string): string => {
    const path = write("") + ".link";
    symlinkSync(target, path);
    return path;
  };
  const folder = join(dir, "folder.json");
  mkdirSync(folder, { recursive: true });
  const closed = write(text);
  chmodSync(closed, 0);
  const bytes = Buffer.from(text, "utf8");
  // One more key holds the text, so a reader that let the file through would name another problem.
  const wide = text.slice(0, -1) + ',"wide":"' + "\u00e9".repeat(maxBytes / 2) + '"}';
  expect(wide.length).toBeLessThan(maxBytes);
  const inside = (...bad: number[]): Uint8Array => Buffer.concat([bytes.subarray(0, -1), Buffer.from(',"x":"'), Buffer.from(bad), Buffer.from('"}')]);
  return [
    ["no path", ""],
    ["a missing file", join(dir, "absent.json")],
    ["a missing folder", join(dir, "absent", "file.json")],
    ["a path through a file", join(good, "file.json")],
    ["a name no file can have", join(dir, "n".repeat(300))],
    ["a link to a file", link(good)],
    ["a link to nothing", link(join(dir, "absent.json"))],
    ["a link to a folder", link(folder)],
    ["a folder", folder],
    ["a device", "/dev/null"],
    ...(root ? [] : [["a file with no read permission", closed] as [string, string]]),
    ["one byte over the limit", write(pad(text, maxBytes + 1))],
    ["over the limit in bytes, under it in characters", write(wide)],
    ["a byte order mark", write("\ufeff" + text)],
    ["a byte that is never UTF-8", write(inside(0xff))],
    ["a character cut short", write(inside(0xc3))],
    ["an overlong character", write(inside(0xc0, 0x80))],
    ["a surrogate as bytes", write(inside(0xed, 0xa0, 0x80))],
    ["UTF-16", write(Buffer.from("\ufeff" + text, "utf16le"))],
  ];
}

/** One JSON object with the faults a strict reader refuses. Each copy but the fault is a text with one more key. */
function badJson(text: string): [name: string, text: string][] {
  const withValue = (value: string): string => `${text.slice(0, -1)},"x":${value}}`;
  return [
    ["an empty file", ""], ["spaces only", " \n"], ["a text cut short", text.slice(0, -1)],
    ["a letter after it", text + "x"], ["two values", text + text], ["a zero byte after it", text + "\u0000"], ["a no-break space after it", text + "\u00a0"],
    ["NaN", withValue("NaN")], ["Infinity", withValue("Infinity")], ["-Infinity", withValue("-Infinity")], ["01", withValue("01")],
    ["a comma too many", text.slice(0, -1) + ",}"], ["a comment", "/* */" + text], ["single quotes", withValue("'x'")],
    ["a line break in a string", withValue('"\n"')],
    ["a repeated key", `{"x":1,${text.slice(1, -1)},"x":1}`], ["a repeated key spelled with an escape", `{"x":1,${text.slice(1, -1)},"\\u0078":1}`],
    ["a repeated key further in", withValue('[{"y":{"a":1,"a":1}}]')],
    ["a lone surrogate", withValue('"\\ud800"')], ["a surrogate pair the wrong way round", withValue('"\\ude00\\ud83d"')], ["a lone surrogate in a key", withValue('{"\\udc00":1}')],
    ["65 levels", withValue("[".repeat(64) + "]".repeat(64))],
  ];
}
/** The same text with one more key that a strict reader takes. */
const goodJson = (text: string): string[] => ["1", '"\\ud83d\\ude00"', "[".repeat(63) + "]".repeat(63), "1e999", "9".repeat(400), '{"a":1,"A":1}'].map((value) => `${text.slice(0, -1)},"x":${value}}`);

// ---------------------------------------------------------------------------------------------

describe("the arguments", () => {
  // Each list is tried with paths that do not exist, so a command that opened one would name the loader
  // instead, and with the files of a run that succeeds.
  const absent = join(dir, "absent.json");
  const [flop, x402] = [argsOf(sampleOf("flop")), argsOf(sampleOf("x402"))];
  const files: [i: string[], c: string[]][] = [[["--input", absent], ["--config", absent]], [flop, ["--config", x402.at(-1)!]], [x402.slice(0, 2), x402.slice(2)]];

  it("refuses a missing, unknown, repeated or incomplete flag and any other argument, and opens no file", () => {
    for (const [i, c] of files) {
      const path = i[1]!;
      const both = [...i, ...c];
      const cases: string[][] = [
        [], [""], [path], c, ["--input"], ["--config"], [...c, "--input"], [...i, "--config"],
        [...both, ...i], [...both, ...c], [...i, ...i], [...i, ...i, ...c], [...c, ...c], ["--input", "", ...i],
        [...both, "extra"], ["extra", ...both], [...i, "extra", ...c], [...i, ""], [...both, "--"], ["--", ...both], ["-"],
        ["--input", "--x"], ["--input", "--x", ...c], ["--input", "--"], ["--input", ...c], ["--input", "---x"], [...i, "--config", "--x"], [...i, "--config", "--input"], ["--config", ...i],
        ...[["--commit"], ["--commit", "0"], ["--rail"], ["--rail", "x402"], ["--help"], ["-h"], ["--version"], ["--digest", "0"], ["--no-config"]].flatMap((more) => [more, [...both, ...more], [...more, ...both]]),
        ["--input=" + path], ["--input=" + path, ...c], [...i, "--config=" + path], ["--input=", path], [`--input ${path}`],
        ...["-input", "input", "--Input", "--INPUT", "--inpu", "--inputs", " --input", "--input ", "--input\n", "--input\u200b", "--\u0131nput", "\u2010\u2010input", "\uff0d\uff0dinput", "--in\u0070\u0301ut"].flatMap((name) => [[name, path, ...c], [...both, name, path], [name, path, ...both]]),
        ...["-config", "config", "--Config", "--conf", "--config\u00a0", "--c\u043enfig"].flatMap((name) => [[...i, name, c[1]!], [...both, name, c[1]!], [name, c[1]!, ...both]]),
      ];
      for (const args of cases) expect(run(args), JSON.stringify(args)).toEqual(refusal("flags"));
    }
  });

  it("takes the two flags in either order", () => {
    const sample = sampleOf("x402");
    const [i, input, c, config] = argsOf(sample) as [string, string, string, string];
    expect(run([i, input, c, config])).toEqual(success(joined(linesOf(sample))));
    expect(run([c, config, i, input])).toEqual(success(joined(linesOf(sample))));
  });

  it("reads any value that does not start with two hyphens as a path", () => {
    for (const path of ["", " ", "-", "-x.json", " --x", "\u2010\u2010x", "x=y"]) {
      expect(run(["--input", path]), JSON.stringify(path)).toEqual(refusal("input load"));
      expect(run([...x402.slice(0, 2), "--config", path]), JSON.stringify(path)).toEqual(refusal("config load"));
      expect(run([...flop, "--config", path]), JSON.stringify(path)).toEqual(refusal("config pairing"));
    }
  });
});

describe("the input file", () => {
  it.each(SAMPLES)("$name: every file the loader refuses is named so", (sample) => {
    for (const [name, path] of unloadable(textOf(sample), MAX_TOOL_JSON_BYTES)) expect(run(["--input", path, ...configArgs(sample)]), name).toEqual(refusal("input load"));
  });

  it.each(SAMPLES)("$name: reads up to 4194304 bytes, spaces around it, and hashes the bytes as they are on disk", (sample) => {
    expect(MAX_TOOL_JSON_BYTES).toBe(4_194_304);
    const text = textOf(sample);
    for (const input of [text, `\n\t${text}\r\n`, JSON.stringify(JSON.parse(text), null, 2), pad(text, MAX_TOOL_JSON_BYTES)]) {
      expect(run(argsOf(sample, input))).toEqual(success(joined(linesOf(sample, input))));
    }
  });

  it("counts bytes, not characters, up to the last one", () => {
    const sample: Sample = { ...sampleOf("x402", "x402-evidence/1"), rows: [{ id: "j2", kind: "claimed" }] };
    const wide = (count: number, tail = ""): string => {
      const record = settle("j2", "22");
      return textOf({ ...sample, items: [{ ...record, paymentPayload: payload("22", {}, { note: "\u00e9".repeat(count) + tail }) }] });
    };
    const left = MAX_TOOL_JSON_BYTES - size(wide(0));
    const at = wide(Math.floor(left / 2), "a".repeat(left % 2));
    expect(size(at)).toBe(MAX_TOOL_JSON_BYTES);
    expect(run(argsOf(sample, at))).toEqual(success(joined(linesOf(sample, at))));
    expect(run(argsOf(sample, at + " "))).toEqual(refusal("input load"));
  });

  it.each(SAMPLES)("$name: refuses text that is not strict JSON, and takes a number of any size", (sample) => {
    for (const [name, text] of badJson(textOf(sample))) expect(run(argsOf(sample, text)), name).toEqual(refusal("input text"));
    // These read as JSON, so the key that no input has is what refuses them.
    for (const text of goodJson(textOf(sample))) expect(run(argsOf(sample, text)), text.slice(-20)).toEqual(refusal("input shape"));
  });

  it.each(SAMPLES)("$name: refuses a repeated key that the last or the first copy would hide", (sample) => {
    const text = textOf(sample);
    const list = listOf(sample);
    const id = evidence(sample) ? '"job":' : '"id":';
    const repeated = [
      `{"v":"${sample.v}",${text.slice(1)}`, `{"v":"other",${text.slice(1)}`, `{"\\u0076":"${sample.v}",${text.slice(1)}`,
      text.replace(`"${list}":`, `"${list}":[],"${list}":`), text.slice(0, -1) + `,"${list}":[]}`,
      text.replace(id, `${id}"other",${id}`), text.replace(id, `${id.replace("d", "\\u0064").replace("j", "\\u006a")}"other",${id}`),
      ...(sample.rail === "flop" ? [text.replace('"finality":', '"finality":null,"finality":'), text.replace('"fixture_trusted"', '"fixture_trusted","finality":"fixture_trusted"')] : []),
      ...(sample.v === V2 ? [text.replace('"rail":', '"rail":"other","rail":')] : []),
    ];
    for (const input of repeated) {
      expect(input).not.toBe(text);
      expect(() => JSON.parse(input), input).not.toThrow();
      expect(run(argsOf(sample, input)), input.slice(0, 80)).toEqual(refusal("input text"));
    }
  });

  it("leaves a number that no double holds to the rail that reads it", () => {
    const held = (s: Sample, items: string): Run => {
      const input = `{"v":"${s.v}","${listOf(s)}":[${items}]}`;
      return run(argsOf(s, input));
    };
    const unreadable = (s: Sample, items: string): Run => success(joined(linesOf({ ...s, rows: [{ id: "a", kind: "unreadable" }] }, `{"v":"${s.v}","${listOf(s)}":[${items}]}`)));
    for (const number of ["1e999", "-1e999", "9".repeat(400)]) {
      const job = (rail: string): string => `{"id":"a",${rail}"origin":"observed","events":[${number}]}`;
      for (const [s, item] of [[sampleOf("flop", V1), job("")], [sampleOf("flop"), job('"rail":"flop",')], [sampleOf("tempo"), job('"rail":"tempo",')], [sampleOf("tempo", "tempo-evidence/1"), `{"job":"a","units":${number}}`]] as const) {
        expect(held(s, item), s.name).toEqual(unreadable(s, item));
      }
      expect(held(sampleOf("x402"), job('"rail":"x402",'))).toEqual(refusal("jobs"));
      expect(held(sampleOf("x402", "x402-evidence/1"), `{"job":"a","units":${number}}`)).toEqual(refusal("records"));
    }
  });

  /** An input is refused for its shape whether a configuration is given or not. */
  function shapeless(input: string): void {
    const path = write(input);
    for (const config of [[], ["--config", write(X402_CONFIG)], ["--config", write(TEMPO_CONFIG)], ["--config", join(dir, "absent.json")]]) {
      expect(run(["--input", path, ...config]), input.slice(0, 120)).toEqual(refusal("input shape"));
    }
  }

  it("refuses any other version, any other set of top level keys and a list that is no list, before it asks for a configuration", () => {
    const wrong: unknown[] = [
      null, true, 1, "x", [], {}, [{ v: V1, jobs: [] }], { jobs: [] }, { records: [] }, { v: V1 }, { v: "x402-evidence/1" },
      ...["job-reconciliation/4", "job-reconciliation/01", "job-reconciliation/1 ", " job-reconciliation/1", "Job-Reconciliation/1", "job-reconciliation/\uff11", "x402-evidence/2", "X402-evidence/1", "tempo-evidence/2", "tempo-evidence", "evidence-envelope/2", "track2-calls/1", "toString", "", null, 1, true, ["job-reconciliation/1"], { v: V1 }]
        .flatMap((v) => [{ v, jobs: [] }, { v, records: [] }]),
      ...[V1, V2].flatMap((v) => [{ v, records: [] }, { v, jobs: [], records: [] }, { v, jobs: [], rail: "flop" }, { V: v, jobs: [] }, { v, Jobs: [] }, ...[null, {}, "x", 1, { length: 0 }].map((jobs) => ({ v, jobs }))]),
      ...["x402-evidence/1", "tempo-evidence/1"].flatMap((v) => [{ v, jobs: [] }, { v, jobs: [], records: [] }, { v, records: [], config: {} }, ...[null, {}, "x", 1].map((records) => ({ v, records }))]),
    ];
    for (const value of wrong) shapeless(JSON.stringify(value));
    for (const text of [`{"v":"${V1}","jobs":[],"__proto__":{}}`, `{"__proto__":{"v":"${V1}","jobs":[]}}`]) shapeless(text);
  });

  it("refuses a version 2 document with a job that is no object, names no rail or names another rail than the rest", () => {
    const job = (rail: unknown, id = "a"): Json => ({ id, rail, origin: "observed", events: [] });
    const wrong: unknown[][] = [
      ...[null, 1, "flop", [], [job("flop")]].flatMap((item) => [[item], [job("flop"), item], [item, job("x402")], [job("tempo"), item]]),
      [{ id: "a", origin: "observed", events: [] }],
      ...["", "FLOP", "Flop", "flop ", "xs402", "x402/1", "X402", "Tempo", "bitcoin", "toString", null, 1, true, ["flop"], {}].map((rail) => [job(rail)]),
      ...(["flop", "x402", "tempo"] as const).flatMap((a) => (["flop", "x402", "tempo"] as const).filter((b) => b !== a).flatMap((b) => [[job(a), job(b, "b")], [job(a), job(a, "b"), job(b, "c")]])),
    ];
    for (const jobs of wrong) shapeless(JSON.stringify({ v: V2, jobs }));
  });

  it("refuses a printed report on every rail", () => {
    for (const s of SAMPLES) {
      const jobs = s.rows.map(({ id, kind }) => ({ id, ...(s.v === V1 ? {} : { rail: s.rail }), ...KINDS[kind].job }));
      const report = { v: s.v === V1 ? V1 : V2, offline: true, retry: "not_inferred", newPaidRequest: false, jobs };
      shapeless(JSON.stringify(report, null, 2) + "\n");
      for (const line of linesOf(s)) shapeless(line + "\n");
    }
  });
});

describe("the configuration", () => {
  it("is refused on a flop input and on an input with no rail, whatever it holds, and is needed on the two others", () => {
    const configs = [X402_CONFIG, TEMPO_CONFIG, "{}", "", "\ufeff", "x".repeat(MAX_SAVED_JSON_BYTES + 1)].map((text) => write(text));
    const flop = SAMPLES.filter((s) => s.rail === "flop").map(textOf);
    for (const input of [...flop, JSON.stringify({ v: V1, jobs: [] }), JSON.stringify({ v: V1, jobs: [null] }), JSON.stringify({ v: V2, jobs: [] })]) {
      for (const path of [...configs, join(dir, "absent.json"), dir, ""]) expect(run(["--input", write(input), "--config", path]), input.slice(0, 40)).toEqual(refusal("config pairing"));
    }
    for (const s of CONFIGURED) {
      expect(run(["--input", write(textOf(s))]), s.name).toEqual(refusal("config pairing"));
      if (evidence(s)) expect(run(["--input", write(textOf({ ...s, items: [] }))]), s.name).toEqual(refusal("config pairing"));
    }
  });

  it.each(CONFIGURED)("$name: every configuration the loader refuses is named so", (sample) => {
    const input = write(textOf(sample));
    for (const [name, path] of unloadable(sample.config!, MAX_SAVED_JSON_BYTES)) expect(run(["--input", input, "--config", path]), name).toEqual(refusal("config load"));
  });

  it.each(CONFIGURED)("$name: reads a configuration up to 65536 bytes and hashes its bytes as they are on disk", (sample) => {
    expect(MAX_SAVED_JSON_BYTES).toBe(65_536);
    const input = write(textOf(sample));
    for (const config of [sample.config!, `\n${sample.config!}\n`, pad(sample.config!, MAX_SAVED_JSON_BYTES)]) {
      expect(run(["--input", input, "--config", write(config)])).toEqual(success(joined(linesOf(sample, undefined, config))));
    }
    // At the limit in bytes the loader reads it, and its extra key is what refuses it.
    const empty = sample.config!.slice(0, -1) + ',"wide":""}';
    const left = MAX_SAVED_JSON_BYTES - size(empty);
    const wide = empty.replace('""', `"${"\u00e9".repeat(Math.floor(left / 2))}${"a".repeat(left % 2)}"`);
    expect(size(wide)).toBe(MAX_SAVED_JSON_BYTES);
    expect(run(["--input", input, "--config", write(wide)])).toEqual(refusal("config text"));
    expect(run(["--input", input, "--config", write(wide + " ")])).toEqual(refusal("config load"));
  });

  it.each(CONFIGURED)("$name: refuses a configuration that is not strict JSON or not the rail's own", (sample) => {
    const input = write(textOf(sample));
    const good = sample.config!;
    const x402 = JSON.parse(X402_CONFIG) as Json;
    const bound = `"${NET}:${ASSET}":"2000"`;
    const other: string[] =
      sample.rail === "x402"
        ? [
            TEMPO_CONFIG, ...["network", "asset", "payTo"].map((key) => JSON.stringify({ ...x402, [key]: undefined })),
            ...["eip155:0", "eip155:01", "8453", "", null, 8453].map((network) => JSON.stringify({ ...x402, network })),
            ...["0x", ASSET + "0", ASSET.slice(2), null, 1].flatMap((value) => [JSON.stringify({ ...x402, asset: value }), JSON.stringify({ ...x402, payTo: value })]),
            ...[null, [], { x: "1" }, { [`${NET}:${ASSET}`]: 2000 }, { [`${NET}:${ASSET}`]: "0" }].map((assetBounds) => JSON.stringify({ ...x402, assetBounds })),
            good.slice(0, -1) + `,"assetBounds":{${bound},${bound}}}`,
          ]
        : [X402_CONFIG, ...["0", "01", "-1", "", " 1", 1, null, ["1"]].map((chainId) => JSON.stringify({ chainId })), ...["v3", "V1", "", null, 1].map((sessionProtocol) => JSON.stringify({ chainId: "1", sessionProtocol }))];
    const key = sample.rail === "x402" ? "network" : "chainId";
    const value = String((JSON.parse(good) as Json)[key]);
    const repeated = [`{"${key}":"${value}",${good.slice(1)}`, `{"${key}":"0",${good.slice(1)}`, good.slice(0, -1) + `,"\\u00${key.charCodeAt(0).toString(16)}${key.slice(1)}":"${value}"}`];
    for (const text of [...badJson(good).map(([, bad]) => bad), ...goodJson(good), ...other, ...repeated, "null", "[]", '"x"', "1", "{}", `[${good}]`]) {
      expect(run(["--input", input, "--config", write(text)]), text.slice(0, 120)).toEqual(refusal("config text"));
    }
  });
});

describe("the order of the checks", () => {
  /** A run taken apart, so that each check can be made to fail on its own. */
  interface Parts {
    readonly sample: Sample;
    readonly flags: readonly string[];
    readonly mark: string;
    readonly tail: string;
    readonly keys: Json;
    readonly items: readonly unknown[];
    readonly config: { readonly mark: string; readonly text: string } | null;
  }
  const whole = (sample: Sample): Parts => ({ sample, flags: [], mark: "", tail: "", keys: {}, items: sample.items, config: sample.config === null ? null : { mark: "", text: sample.config } });

  /** How each check is made to fail, or null where no input of the sample's kind can reach it. */
  const BREAK: Readonly<Record<Check, (p: Parts) => Parts | null>> = {
    "flags": (p) => ({ ...p, flags: ["--commit", "0"] }),
    "input load": (p) => ({ ...p, mark: "\ufeff" }),
    "input text": (p) => ({ ...p, tail: "x" }),
    "input shape": (p) => ({ ...p, keys: { offline: true } }),
    "config pairing": (p) => ({ ...p, config: p.sample.rail === "flop" ? { mark: "", text: TEMPO_CONFIG } : null }),
    "config load": (p) => p.config && { ...p, config: { ...p.config, mark: "\ufeff" } },
    "config text": (p) => p.config && { ...p, config: { ...p.config, text: "{}" } },
    "records": (p) => (evidence(p.sample) ? { ...p, items: [...p.items, null] } : null),
    "jobs": (p) => (evidence(p.sample) ? null : { ...p, items: [...p.items, p.items[0]] }),
  };
  const broken = (sample: Sample, checks: readonly Check[]): Parts | null => checks.reduce<Parts | null>((p, check) => p && BREAK[check](p), whole(sample));
  function answer({ sample, flags, mark, tail, keys, items, config }: Parts): Run {
    const input = mark + JSON.stringify({ v: sample.v, [listOf(sample)]: items, ...keys }) + tail;
    return run(["--input", write(input), ...(config === null ? [] : ["--config", write(config.mark + config.text)]), ...flags]);
  }
  const names = CHECKS.map(([name]) => name);
  const pairs = names.flatMap((first, at) => names.slice(at + 1).map((second) => [first, second] as const));

  it.each(SAMPLES)("$name: when two checks fail at once, the earlier one answers", (sample) => {
    expect(answer(whole(sample))).toEqual(success(joined(linesOf(sample))));
    for (const check of names) {
      const parts = broken(sample, [check]);
      if (parts !== null) expect(answer(parts), check).toEqual(refusal(check));
    }
    for (const [first, second] of pairs) {
      const parts = broken(sample, [first, second]);
      if (parts !== null) expect(answer(parts), `${first}, then ${second}`).toEqual(refusal(first));
    }
  });

  it("tries every pair of checks but those that no one input can fail", () => {
    // Evidence files have records and documents have jobs. Neither can fail both checks.
    const untried = pairs.filter((pair) => SAMPLES.every((sample) => broken(sample, pair) === null));
    expect(untried).toEqual([["records", "jobs"]]);
  });

  it("answers each of these runs by its first fault", () => {
    const absent = join(dir, "absent.json");
    const x402Evidence = sampleOf("x402", "x402-evidence/1");
    const flop = write(textOf(sampleOf("flop")));
    const good = write(textOf(x402Evidence));
    const config = write(X402_CONFIG);
    const badRecords = write(textOf({ ...x402Evidence, items: [{}] }));
    const many = (count: number): Json[] => Array.from({ length: count }, (_, n) => ({ ...x402Evidence.items[0], job: "j" + n }));
    const report = write(JSON.stringify({ v: V2, offline: true, retry: "not_inferred", newPaidRequest: false, jobs: [] }));
    const cases: [args: string[], check: Check][] = [
      [["--input", flop, "--commit", "0"], "flags"],
      [["--help"], "flags"],
      [["--input=" + flop], "flags"],
      [["--input", "--x"], "flags"],
      [["--input", "--config", config], "flags"],
      [["--input", ""], "input load"],
      [["--config", absent], "flags"],
      [["--input", absent], "input load"],
      [["--input", write("{")], "input text"],
      [["--input", write(JSON.stringify({ v: "other", jobs: [] })), "--config", config], "input shape"],
      [["--input", report], "input shape"],
      [["--input", write(JSON.stringify({ v: "x402-evidence/1", records: [], extra: 1 })), "--config", config], "input shape"],
      [["--input", flop, "--config", write("\ufeff{")], "config pairing"],
      [["--input", write(JSON.stringify({ v: V2, jobs: [] })), "--config", absent], "config pairing"],
      [["--input", badRecords], "config pairing"],
      [["--input", good, "--config", write("{".repeat(MAX_SAVED_JSON_BYTES + 1))], "config load"],
      [["--input", badRecords, "--config", write(JSON.stringify({ network: "eip155:0", asset: ASSET, payTo: PAY }))], "config text"],
      [["--input", write(textOf({ ...x402Evidence, items: many(65) })), "--config", config], "records"],
      // The limit on jobs and events is read with the jobs, after the configuration.
      ...[Array.from({ length: 65 }, (_, n) => ({ id: "j" + n, events: [] })), [{ id: "a", events: Array.from({ length: 65 }, () => null) }]].flatMap((jobs): [string[], Check][] => {
        const over = (rail: string): string => write(JSON.stringify({ v: V2, jobs: jobs.map((job) => ({ ...job, rail, origin: "observed" })) }));
        const first = write(JSON.stringify({ v: V1, jobs: jobs.map((job) => ({ ...job, origin: "observed" })) }));
        return [
          [["--input", first, "--config", config], "config pairing"], [["--input", over("flop"), "--config", config], "config pairing"], [["--input", over("x402")], "config pairing"],
          [["--input", over("tempo"), "--config", absent], "config load"], [["--input", over("x402"), "--config", write("{}")], "config text"], [["--input", over("x402"), "--config", config], "jobs"],
        ];
      }),
    ];
    for (const [args, check] of cases) expect(run(args), JSON.stringify(args).slice(0, 200)).toEqual(refusal(check));
  });
});

describe("the refusals of the rail's own readers", () => {
  const job = (s: Sample, over: Json = {}): Json => ({ id: "a", ...(s.v === V1 ? {} : { rail: s.rail }), origin: "observed", events: [], ...over });

  it.each(SAMPLES.filter((s) => !evidence(s)))("$name: one bad job, 65 jobs or 65 events refuse the whole run", (s) => {
    const good = job(s, { id: "good" });
    const wrong: unknown[][] = [
      ...["", "-a", "a b", "a".repeat(65), null, 1].map((id) => [good, job(s, { id })]),
      ...["", "Observed", null].map((origin) => [good, job(s, { origin })]),
      ...[null, {}, "x", Array.from({ length: 65 }, () => null)].map((events) => [good, job(s, { events })]),
      [good, job(s, { extra: 1 })], [good, good],
      Array.from({ length: 65 }, (_, n) => job(s, { id: "j" + n })),
      ...(s.v === V1 ? [[good, null], [good, job(s, { rail: "flop" })]] : [[job(s, { id: "Job" }), job(s, { id: "job" })]]),
      ...(s.rail === "flop" ? [] : [[good, job(s, { finality: null })]]),
    ];
    for (const items of wrong) expect(run(argsOf(s, textOf({ ...s, items: items as Json[] }))), JSON.stringify(items).slice(0, 160)).toEqual(refusal("jobs"));
    const most = Array.from({ length: 64 }, (_, n) => job(s, { id: "j" + n, events: n === 0 ? Array.from({ length: 64 }, () => null) : [] }));
    const rows = most.map(({ id }, n): Row => ({ id: String(id), kind: n === 0 ? "unreadable" : "missing" }));
    const input = textOf({ ...s, items: most });
    expect(run(argsOf(s, input))).toEqual(success(joined(linesOf({ ...s, rows }, input))));
  });

  it("refuses repeated job IDs in a version 1 document at schema validation", () => {
    const s = sampleOf("flop", V1);
    for (const ids of [["Job1", "jOB1"], ["job1", "x", "JOB1"], ["Job1", "Job1"]]) {
      const items = ids.map((id) => job(s, { id }));
      expect(run(argsOf(s, textOf({ ...s, items }))), ids.join()).toEqual(refusal("jobs"));
    }
  });

  it.each(SAMPLES.filter(evidence))("$name: one bad record or 65 records refuse the whole run", (s) => {
    const [good] = s.items as [Json];
    const wrong: unknown[][] = [
      ...[null, 1, "x", [], {}, { ...good, job: undefined }].map((bad) => [good, bad]),
      ...["", "-a", "a b", "a".repeat(65), null, 1].map((name) => [good, { ...good, job: name }]),
      [good, { ...good, job: String(good.job).toUpperCase() }],
      Array.from({ length: 65 }, () => good), Array.from({ length: 65 }, (_, n) => ({ job: "j" + n })),
    ];
    for (const items of wrong) expect(run(argsOf(s, textOf({ ...s, items: items as Json[] }))), JSON.stringify(items).slice(0, 160)).toEqual(refusal("records"));
    const input = textOf({ ...s, items: Array.from({ length: 64 }, (_, n) => ({ job: "j" + n })) });
    const rows = Array.from({ length: 64 }, (_, n): Row => ({ id: "j" + n, kind: "unreadable" }));
    expect(run(argsOf(s, input))).toEqual(success(joined(linesOf({ ...s, rows }, input))));
  });
});

describe("a run that succeeds", () => {
  it.each(SAMPLES)("$name: prints one line for each job in file order, then the warning, and each line reads back", (sample) => {
    const lines = linesOf(sample);
    const args = argsOf(sample);
    const seen = watch();
    let code: unknown;
    try {
      code = runVerdictEnvelopes(args);
    } finally {
      seen.stop();
    }
    expect({ code, stdout: seen.byNumber.text(1), stderr: seen.byNumber.text(2) }).toEqual(success(joined(lines)));
    expect(seen.other).toEqual([]);
    const order = seen.byNumber.writes.map(([fd]) => fd);
    expect(order.lastIndexOf(1)).toBeLessThan(order.indexOf(2));
    expect(joined(lines)).toMatch(/^[ -~\n]+$/);
    for (const line of lines) {
      for (const stored of [line, line + "\n"]) expect(validateVerdictEnvelopeFile(write(stored), sha256(line))).toEqual({ ok: true, digest: sha256(line), envelope: JSON.parse(line) });
    }
  });

  it("prints nothing but the warning for no jobs", () => {
    const none = SAMPLES.filter((s) => s.v === V1 || evidence(s) || s.rail === "flop").map((s) => ({ ...s, items: [], rows: [] }));
    expect(none.map((s) => s.v)).toEqual([V1, V2, "x402-evidence/1", "tempo-evidence/1"]);
    for (const s of none) expect(run(argsOf(s)), s.v).toEqual(success(""));
  });

  it("prints all of it to a pipe that takes a part of each write or is full at first", () => {
    const pipes: Pipe[] = [{ takes: 1 }, { again: 1 }, { takes: 7, again: 3 }];
    for (const sample of SAMPLES) {
      const args = argsOf(sample);
      for (const pipe of pipes) for (const both of [{ 1: pipe }, { 2: pipe }, { 1: pipe, 2: pipe }]) expect(run(args, both), sample.name).toEqual(success(joined(linesOf(sample))));
    }
    for (const pipe of pipes) expect(run([], { 2: pipe })).toEqual(refusal("flags"));
  });

  it("exits 1 with the one internal line and no warning when stdout closes, also after some lines", () => {
    for (const sample of SAMPLES) {
      const args = argsOf(sample);
      const stdout = joined(linesOf(sample));
      const first = stdout.indexOf("\n");
      for (const closesAfter of [0, 1, first, first + 1, first + 2, stdout.length - 1]) {
        expect(run(args, { 1: { closesAfter } }), `${sample.name} ${closesAfter}`).toEqual({ code: 1, stdout: stdout.slice(0, closesAfter), stderr: INTERNAL });
      }
      expect(run(args, { 1: { closesAfter: first + 1, takes: 5, again: 1 }, 2: { takes: 1, again: 1 } })).toEqual({ code: 1, stdout: stdout.slice(0, first + 1), stderr: INTERNAL });
      expect(run(args, { 1: { closesAfter: stdout.length } })).toEqual(success(stdout));
    }
  });

  it("exits 1 with the one internal line for anything that is thrown before a line is out", () => {
    const seen = watch();
    try {
      expect(() => runVerdictEnvelopes({ get length() { throw new Error("read"); } })).toThrow("exit");
    } finally {
      seen.stop();
    }
    expect([seen.exits, seen.byNumber.text(1), seen.byNumber.text(2), seen.other]).toEqual([[1], "", INTERNAL, []]);
  });

  it("exits 1 when the warning cannot be written whole, with every line already out", () => {
    for (const sample of SAMPLES) {
      const args = argsOf(sample);
      const stdout = joined(linesOf(sample));
      for (const closesAfter of [0, 5, WARNING.length - 1]) expect(run(args, { 2: { closesAfter } }), sample.name).toEqual({ code: 1, stdout, stderr: WARNING.slice(0, closesAfter) });
      expect(run(args, { 1: { closesAfter: 0 }, 2: { closesAfter: 0 } }), sample.name).toEqual({ code: 1, stdout: "", stderr: "" });
    }
  });

  it("keeps a refusal's exit code when stderr is closed", () => {
    const absent = join(dir, "absent.json");
    for (const [args, code] of [[[], 2], [["--input", absent], 4], [["--input", write("{")], 4]] as const) expect(run(args, { 2: { closesAfter: 0 } })).toEqual({ code, stdout: "", stderr: "" });
  });

  it("answers the same when it is started by its own path, through a linked file or a linked folder", async () => {
    const scripts = fileURLToPath(new URL("../scripts", import.meta.url));
    const script = join(scripts, "verdict-envelopes.mjs");
    const area = join(dir, "links");
    mkdirSync(area);
    symlinkSync(script, join(area, "file.mjs"));
    symlinkSync(scripts, join(area, "folder"));
    const sample = sampleOf("tempo", "tempo-evidence/1");
    const args = argsOf(sample);
    for (const started of [script, join(area, "file.mjs"), join(area, "folder", "verdict-envelopes.mjs")]) {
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
        code = seen.exits[0] ?? 0;
      } finally {
        process.argv = argv;
        process.exitCode = exitCode;
        seen.stop();
      }
      expect({ code, stdout: seen.byNumber.text(1), stderr: seen.byNumber.text(2) }, started).toEqual(success(joined(linesOf(sample))));
    }
  });
});

describe("a job file of version 3", () => {
  const text = JSON.stringify(documentOf(job3(settlement(), { id: "z1" }), job3(REFUND, { id: "a2" })));

  it("gives one version 3 line for each job, each of which the reader of a stored line takes", () => {
    const got = run(["--input", write(text)]);
    expect(got).toMatchObject({ code: 0, stderr: WARNING });
    const lines = got.stdout.split("\n");
    expect(lines.pop()).toBe("");
    expect(lines.map((line) => JSON.parse(line) as Json)).toMatchObject([
      { v: "evidence-envelope/3", source: { channelId: CHANNEL_V3 }, job: { id: "z1", paidRaw: "40", grossSettledRaw: "50" }, charge: { charged: "50" }, verdictBasis: "settled_trusted" },
      { v: "evidence-envelope/3", source: { channelId: CHANNEL_V3 }, job: { id: "a2", paidRaw: "50", grossSettledRaw: null }, charge: { charged: "0" }, verdictBasis: "refunded_trusted" },
    ]);
    for (const line of lines) expect(validateVerdictEnvelopeFile(write(line + "\n"), sha256(line))).toMatchObject({ ok: true, digest: sha256(line) });
  });

  it("takes no configuration, also with no jobs, and prints nothing for a wrong job", () => {
    for (const input of [text, JSON.stringify(documentOf())]) expect(run(["--input", write(input), "--config", write("{}")])).toEqual(refusal("config pairing"));
    expect(run(["--input", write(JSON.stringify(documentOf(job3(settlement()), { id: "b" })))])).toEqual(refusal("jobs"));
  });
});

describe("what the command and its module can reach", () => {
  it("is the loader, the merged readers, one hash and the shared writer: no other file, no network, clock or environment", () => {
    const sourceOf = (path: string): string => readFileSync(new URL(path, import.meta.url), "utf8");
    const importsOf = (source: string): Map<string, string> => new Map(Array.from(source.matchAll(/^import \{ (.+) \} from "(.+)";$/gm), ([, names = "", from = ""]) => [from, names]));
    const script = sourceOf("../scripts/verdict-envelopes.mjs");
    const module = sourceOf("../src/verdict-envelopes.ts");
    expect(new Set(importsOf(script).keys())).toEqual(new Set(["./bounded-json.mjs", "./is-main.mjs", "../dist/strict-refusal.js", "../dist/verdict-envelopes.js", "../dist/x402.js"]));
    const modules = [...importsOf(module)];
    expect(modules.filter(([from]) => !from.startsWith("./"))).toEqual([["node:crypto", "createHash"]]);
    expect(modules.filter(([from]) => from === "./store.js")).toEqual([["./store.js", "canonicalJson"]]);
    expect(modules.filter(([from]) => from === "./run-command.js")).toEqual([["./run-command.js", "EXIT"]]);
    expect(modules.filter(([from]) => /net|live|record-|requests|transport|feed|strict-refusal/.test(from))).toEqual([]);
    for (const source of [script, module]) {
      // Every import is one of the plain lines read above, or takes a type only.
      expect(source.match(/\bimport\b(?!\.meta| type )/g)).toHaveLength(importsOf(source).size);
      expect(source).toMatch(/^[ -~\n]+$/);
      expect(source).not.toMatch(/\b(?:fetch|WebSocket|require|eval|Function|getBuiltinModule|globalThis|Date|performance)\b|process\.(?!argv|exitCode)|console\./);
    }
  });
});

describe("text from the caller", () => {
  // A terminal code, a carriage return, a line break, quotes, a backslash, a tag and a line separator.
  const HOSTILE = "\u001b[31mHOSTILE\r\nwarning: x\"'\\<b>\u2028";
  const clean = (got: Run): void => {
    expect(got.stdout + got.stderr).not.toMatch(/HOSTILE/i);
    expect(got.stdout + got.stderr).toMatch(/^[ -~\n]*$/);
  };

  it("in a path is never printed, whether the file reads or not", () => {
    const name = HOSTILE + ".json";
    const absent = join(dir, name);
    for (const sample of SAMPLES) {
      const [input, config] = [write(textOf(sample), name), sample.config === null ? null : write(sample.config, name)];
      const withConfig = (path: string | null): string[] => (path === null ? [] : ["--config", path]);
      const runs: [args: string[], want: Run][] = [
        [["--input", input, ...withConfig(config)], success(joined(linesOf(sample)))],
        [["--input", absent, ...withConfig(config)], refusal("input load")],
        [["--input", HOSTILE], refusal("input load")],
        [["--input", write("{", name), ...withConfig(config)], refusal("input text")],
        [["--input", write("{}", name), ...withConfig(config)], refusal("input shape")],
        [["--input", input, "--config", absent], refusal(config === null ? "config pairing" : "config load")],
        [["--input", input, "--config", write("{", name)], refusal(config === null ? "config pairing" : "config text")],
        [["--input", input, HOSTILE], refusal("flags")],
        [["--input", input, "--" + HOSTILE, "x"], refusal("flags")],
      ];
      for (const [args, want] of runs) {
        const got = run(args);
        expect(got).toEqual(want);
        clean(got);
      }
    }
  });

  it("in a field that no envelope carries is never printed", () => {
    const bag = { [HOSTILE]: HOSTILE };
    const x402: Sample = {
      ...sampleOf("x402", "x402-evidence/1"),
      items: [{
        job: "x", kind: "settle",
        paymentPayload: payload("22", { resource: { url: HOSTILE, description: HOSTILE, mimeType: HOSTILE, serviceName: HOSTILE, tags: [HOSTILE], iconUrl: HOSTILE }, extensions: bag }, bag),
        settleResponse: { success: true, transaction: TX, network: NET, errorReason: HOSTILE, errorMessage: HOSTILE, extensions: bag, extensionResponses: HOSTILE, extra: bag },
      }, {
        job: "y", kind: "settle", paymentPayload: payload("33"), settleResponse: { success: false, transaction: HOSTILE, network: NET, errorReason: HOSTILE, errorMessage: HOSTILE },
      }],
      rows: [{ id: "x", kind: "claimed" }, { id: "y", kind: "unreadable" }],
    };
    const channel = hex("b2");
    const session = { ...RECEIPT, reference: channel, channelId: channel, intent: "session", challengeId: HOSTILE, acceptedCumulative: "5", spent: "1", timestamp: HOSTILE };
    const tempo: Sample = {
      ...sampleOf("tempo", "tempo-evidence/1"),
      items: [
        charge("c", { externalId: HOSTILE, timestamp: HOSTILE }), { job: "s", intent: "session", receipt: encode(session) },
        { job: "u", intent: "subscription", receipt: encode({ ...RECEIPT, reference: hex("c3"), subscriptionId: HOSTILE, externalId: HOSTILE }) },
        charge("p", { reference: HOSTILE }, "proof"),
      ],
      rows: [{ id: "c", kind: "claimed" }, { id: "s", kind: "claimed" }, { id: "u", kind: "unreadable" }, { id: "p", kind: "proof" }],
    };
    const flop = [V1, V2].map((v): Sample => {
      const more = v === V1 ? {} : { rail: "flop" };
      return {
        ...sampleOf("flop", v),
        items: [{ id: "o", ...more, origin: "observed", events: [OPEN], finality: HOSTILE }, { id: "e", ...more, origin: "observed", events: [{ error: HOSTILE }] }],
        rows: [{ id: "o", kind: "open", finality: "UNKNOWN" }, { id: "e", kind: "unreadable" }],
      };
    });
    for (const sample of [x402, tempo, ...flop]) {
      const got = run(argsOf(sample));
      expect(got, sample.name).toEqual(success(joined(linesOf(sample))));
      clean(got);
    }
  });

  it("in a job id, a version, a rail, a key or a configuration refuses the run and is never printed", () => {
    for (const sample of SAMPLES) {
      const key = evidence(sample) ? "job" : "id";
      for (const id of ["a\nb", "a".repeat(65), HOSTILE, "HOSTILE\n", "\u0430"]) {
        const items = sample.items.map((item, n) => (n === 0 ? { ...item, [key]: id } : item));
        const got = run(argsOf(sample, textOf({ ...sample, items })));
        expect(got, sample.name + JSON.stringify(id)).toEqual(refusal(evidence(sample) ? "records" : "jobs"));
        clean(got);
      }
      for (const text of [JSON.stringify({ v: HOSTILE, jobs: [] }), textOf(sample).slice(0, -1) + `,${JSON.stringify(HOSTILE)}:1}`, JSON.stringify({ v: V2, jobs: [{ id: "a", rail: HOSTILE, origin: "observed", events: [] }] })]) {
        const got = run(argsOf(sample, text));
        expect(got, sample.name).toEqual(refusal("input shape"));
        clean(got);
      }
      if (sample.config === null) continue;
      const got = run(["--input", write(textOf(sample)), "--config", write(JSON.stringify({ [HOSTILE]: HOSTILE }))]);
      expect(got, sample.name).toEqual(refusal("config text"));
      clean(got);
    }
  });
});

describe("the reader of one stored envelope", () => {
  const LINE = linesOf(sampleOf("x402"))[0]!;
  const DIGEST = sha256(LINE);
  const problem = (name: "loader" | "file" | "digest_mismatch" | "schema") => ({ ok: false, problem: name });
  const accepted = { ok: true, digest: DIGEST, envelope: JSON.parse(LINE) };

  /** The answer, which comes with nothing printed and no exit. */
  function read(path: unknown, ...digest: unknown[]): unknown {
    const seen = watch();
    let answer: unknown;
    try {
      answer = validateVerdictEnvelopeFile(path as string, ...(digest as [string?]));
    } finally {
      seen.stop();
    }
    expect([seen.other, seen.exits, seen.byNumber.tries]).toEqual([[], [], { 1: 0, 2: 0 }]);
    return answer;
  }

  it("gives the digest and the envelope, with or without the digest to compare and one last newline", () => {
    for (const text of [LINE, LINE + "\n"]) {
      const path = write(text);
      for (const digest of [[], [undefined], [DIGEST]]) expect(read(path, ...digest)).toEqual(accepted);
    }
  });

  it("names the loader for every file it refuses, whatever the digest", () => {
    for (const [name, path] of unloadable(LINE, MAX_TOOL_JSON_BYTES)) {
      for (const digest of [[], [DIGEST], ["x"], [null]]) expect(read(path, ...digest), name).toEqual(problem("loader"));
    }
    expect(read(write(pad(LINE, MAX_TOOL_JSON_BYTES)))).toEqual(problem("schema"));
  });

  it("names the loader for a path that is no text or that no file can have, and never throws", () => {
    const path = write(LINE);
    const throwing = { toString: () => { throw new Error("read"); }, valueOf: () => { throw new Error("read"); } };
    for (const bad of [undefined, null, 0, 1, 1n, true, {}, [], [path], Symbol("x"), () => path, pathToFileURL(path), Buffer.from(path), new String(path), throwing, Object.create(null), "\u0000", path + "\u0000", "a".repeat(100_000)]) {
      for (const digest of [[], [DIGEST], [null]]) expect(read(bad, ...digest)).toEqual(problem("loader"));
    }
  });

  it("names the file for text that is not strict JSON, whatever the digest", () => {
    for (const [name, text] of [...badJson(LINE), ["a key twice", LINE.replace('"offline":true', '"offline":true,"offline":true')] as const]) {
      for (const digest of [[], [sha256(text)], [DIGEST], [null]]) expect(read(write(text), ...digest), name).toEqual(problem("file"));
    }
  });

  it("names the digest for any but the 64 lower case hex digits of the bytes it read, and never throws", () => {
    const path = write(LINE + "\n");
    const other = DIGEST.replace(/^./, (c) => (c === "0" ? "1" : "0"));
    const throwing = { toString: () => { throw new Error("read"); } };
    const bad: unknown[] = [
      "", other, "0".repeat(64), DIGEST.toUpperCase(), DIGEST.slice(1), DIGEST + "0", DIGEST + "\n", " " + DIGEST, "0x" + DIGEST, "sha256:" + DIGEST, sha256(LINE + "\n"),
      null, 0, 1, 1n, true, false, {}, [], [DIGEST], new String(DIGEST), Buffer.from(DIGEST, "hex"), Symbol("x"), () => DIGEST, throwing, Object.create(null),
    ];
    for (const digest of bad) expect(read(path, digest)).toEqual(problem("digest_mismatch"));
  });

  it("names the digest before the schema, and strips one last newline only", () => {
    const reordered = JSON.stringify(Object.fromEntries(Object.entries(JSON.parse(LINE) as Json).reverse()));
    const texts = ["{}", "null", "[]", LINE + "\n\n", LINE + "\r\n", "\n" + LINE, LINE + " ", JSON.stringify(JSON.parse(LINE), null, 2), reordered, ...goodJson(LINE), LINE.replace('"offline":true', '"offline":1e999'), LINE.replace('"unverified_claim"', '"hold"')];
    for (const text of texts) {
      const path = write(text);
      const stripped = text.endsWith("\n") ? text.slice(0, -1) : text;
      expect(read(path), text.slice(0, 40)).toEqual(problem("schema"));
      expect(read(path, sha256(stripped)), text.slice(0, 40)).toEqual(problem("schema"));
      for (const digest of [DIGEST, "x", null]) expect(read(path, digest), text.slice(0, 40)).toEqual(problem("digest_mismatch"));
    }
    expect(read(write(LINE + "\n\n"), sha256(LINE + "\n\n"))).toEqual(problem("digest_mismatch"));
  });
});
