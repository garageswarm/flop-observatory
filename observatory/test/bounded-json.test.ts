import {
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runAdFields } from "../scripts/ad-fields.mjs";
import { renderSavedChannels, runChannelsReader } from "../scripts/channels-reader.mjs";
import { runDryRunStatus } from "../scripts/dry-run-status.mjs";
import { exactInteger, hasUnparsed, parseExactJSON, UNPARSED } from "../scripts/exact-integer-json.mjs";
import { renderFaucetGuidance, runFaucetGuidanceCli } from "../scripts/faucet-guidance.mjs";
import { renderFaucetLimits, runFaucetLimitsCli } from "../scripts/faucet-limits.mjs";
import { runOfferFit } from "../scripts/offer-fit.mjs";
import * as offerFreshnessMod from "../scripts/offer-freshness.mjs";
import { runOffersReader } from "../scripts/offers-reader.mjs";
import { runPurchaseLedger } from "../scripts/purchase-ledger.mjs";
import { runRecognitionGate } from "../scripts/recognition-gate.mjs";
import { main as runShapeDiff, readShape, shapeDiff, structure } from "../scripts/shape-diff.mjs";
import * as timingsMod from "../scripts/timings.mjs";

const REFUSAL_LINE = "Refused: saved JSON file rejected by bounded loader.";
const REFUSAL_STDERR = `${REFUSAL_LINE}\n`;
const SAVED_CAP = 65_536;
const TOOL_CAP = 4_194_304;
const DEPTH_CAP = 64;
const OBS_DIR = fileURLToPath(new URL("..", import.meta.url));
const deepArray = (depth: number) => "[".repeat(depth) + "0" + "]".repeat(depth);
const deepWitness30k = deepArray(30_000);
const deepWitness30k60007 = `${"[".repeat(30_000)} 00000 ${"]".repeat(30_000)}`;
const validFloor = '{"faucet":{"agent":{"minimumRefillSpendFlop":"0.425"}}}';

let area: string;

beforeEach(() => {
  area = realpathSync(mkdtempSync(join(tmpdir(), "bounded-json-test-")));
});

afterEach(() => {
  rmSync(area, { recursive: true, force: true });
});

async function loadBoundedModule() {
  return await import("../scripts/bounded-json.mjs");
}

function runDirectCli(
  runner: (args: string[], stdout: { write: (s: string) => void }, stderr: { write: (s: string) => void }) => number,
  args: string[],
) {
  let stdout = "";
  let stderr = "";
  const status = runner(
    args,
    { write: (chunk: string) => { stdout += chunk; } },
    { write: (chunk: string) => { stderr += chunk; } },
  );
  return { status, stdout, stderr };
}

describe("shared bounded loader unit contract", () => {
  it("exports documented caps, depth bound, refusal text, and BoundedJsonRefusal", async () => {
    const mod = await loadBoundedModule();
    expect(mod.MAX_SAVED_JSON_BYTES).toBe(SAVED_CAP);
    expect(mod.MAX_TOOL_JSON_BYTES).toBe(TOOL_CAP);
    expect(mod.MAX_JSON_DEPTH).toBe(DEPTH_CAP);
    expect(mod.BOUNDED_JSON_REFUSAL).toBe(REFUSAL_LINE);
    const err = new mod.BoundedJsonRefusal();
    expect(err).toBeInstanceOf(Error);
    expect(err.name).toBe("BoundedJsonRefusal");
    expect(err.message).toBe(REFUSAL_LINE);
  });

  it("measures iterative nesting depth across objects, arrays, escapes, and leading closers", async () => {
    const mod = await loadBoundedModule();
    expect(mod.jsonNestingDepth("7")).toBe(0);
    expect(mod.jsonNestingDepth("[]")).toBe(1);
    expect(mod.jsonNestingDepth("{}")).toBe(1);
    expect(mod.jsonNestingDepth('{"a":[{"b":"[[[}}}"}]}')).toBe(3);
    expect(mod.jsonNestingDepth('["\\\\", "\\"{{[[", 1]')).toBe(1);
    expect(mod.jsonNestingDepth("[".repeat(DEPTH_CAP) + "0" + "]".repeat(DEPTH_CAP))).toBe(DEPTH_CAP);
    expect(mod.jsonNestingDepth("[".repeat(DEPTH_CAP + 1) + "0" + "]".repeat(DEPTH_CAP + 1))).toBe(DEPTH_CAP + 1);
    expect(mod.jsonNestingDepth("]".repeat(100) + "[".repeat(DEPTH_CAP + 1))).toBe(DEPTH_CAP + 1);
    expect(mod.jsonNestingDepth(deepWitness30k)).toBe(30_000);
  });

  it("enforces exact byte and depth boundaries before invoking the parser", async () => {
    const mod = await loadBoundedModule();
    const parseSpy = vi.fn((s: string) => JSON.parse(s));

    const atDepth = deepArray(DEPTH_CAP);
    expect(mod.parseBoundedJson(atDepth, { parse: parseSpy })).toBeTruthy();
    expect(parseSpy).toHaveBeenCalledTimes(1);

    parseSpy.mockClear();
    for (const badText of [
      deepArray(DEPTH_CAP + 1),
      `${"{\"a\":".repeat(DEPTH_CAP + 1)}0${"}".repeat(DEPTH_CAP + 1)}`,
      "[".repeat(DEPTH_CAP + 1),
      `${"]".repeat(100)}${"[".repeat(DEPTH_CAP + 1)}0`,
      deepWitness30k,
      deepWitness30k60007,
      "{}" + " ".repeat(SAVED_CAP - 1),
      `{"s":"${"\u00e9".repeat(32_769)}"}`,
    ]) {
      expect(() => mod.parseBoundedJson(badText, { parse: parseSpy })).toThrow(mod.BoundedJsonRefusal);
    }
    expect(parseSpy).not.toHaveBeenCalled();

    const exactSaved = "{}" + " ".repeat(SAVED_CAP - 2);
    expect(mod.parseBoundedJson(exactSaved, { maxBytes: SAVED_CAP })).toEqual({});

    const exactTool = "{}" + " ".repeat(TOOL_CAP - 2);
    expect(mod.parseBoundedJson(exactTool, { maxBytes: TOOL_CAP })).toEqual({});
    expect(() => mod.parseBoundedJson(`${exactTool} `, { maxBytes: TOOL_CAP })).toThrow(mod.BoundedJsonRefusal);
  });

  it("checks file type, symlinks, link count, directory resolution, size, BOM, and strict UTF-8", async () => {
    const mod = await loadBoundedModule();
    const regular = join(area, "ok.json");
    writeFileSync(regular, '{"ok":1}');
    expect(mod.loadBoundedJson(regular)).toEqual({ ok: 1 });

    const dir = join(area, "folder");
    mkdirSync(dir);
    expect(() => mod.readBoundedText(dir)).toThrow(mod.BoundedJsonRefusal);

    const link = join(area, "link.json");
    symlinkSync(regular, link);
    expect(() => mod.readBoundedText(link)).toThrow(mod.BoundedJsonRefusal);

    const hard = join(area, "hard.json");
    linkSync(regular, hard);
    expect(() => mod.readBoundedText(hard, { requireSingleLink: true })).toThrow(mod.BoundedJsonRefusal);
    expect(() => mod.readBoundedText(regular, { requireSingleLink: true })).toThrow(mod.BoundedJsonRefusal);

    const realSub = join(area, "real-sub");
    const linkSub = join(area, "link-sub");
    mkdirSync(realSub);
    const subFile = join(realSub, "sub.json");
    writeFileSync(subFile, "{}");
    symlinkSync(realSub, linkSub);
    expect(() => mod.readBoundedText(join(linkSub, "sub.json"), { requireRealDir: true })).toThrow(mod.BoundedJsonRefusal);
    expect(mod.readBoundedText(subFile, { requireRealDir: true })).toBe("{}");

    const badUtf8 = join(area, "bad-utf8.json");
    writeFileSync(badUtf8, Buffer.from([0x7b, 0xff, 0x7d]));
    expect(() => mod.readBoundedText(badUtf8)).toThrow(mod.BoundedJsonRefusal);

    const bom = join(area, "bom.json");
    writeFileSync(bom, Buffer.from([0xef, 0xbb, 0xbf, 0x7b, 0x7d]));
    expect(() => mod.readBoundedText(bom)).toThrow(mod.BoundedJsonRefusal);
    expect(mod.readBoundedText(bom, { keepMark: true })).toBe("\ufeff{}");
    expect(() => mod.loadBoundedJson(bom)).toThrow(mod.BoundedJsonRefusal);
    expect(() => mod.parseBoundedJson("\ufeff{}")).toThrow(mod.BoundedJsonRefusal);
    expect(() => parseExactJSON("\ufeff{}")).toThrow(mod.BoundedJsonRefusal);

    const missing = join(area, "absent-sentinel.json");
    expect(mod.readBoundedText(missing, { allowMissing: true })).toBeUndefined();
    let caught: unknown;
    try {
      mod.readBoundedText(missing);
    } catch (e) {
      caught = e;
    }
    expect((caught as { code?: string })?.code).toBe("ENOENT");
    expect((caught as Error)?.message).not.toContain("absent-sentinel.json");

    const bigSaved = join(area, "big-saved.json");
    writeFileSync(bigSaved, "{}" + " ".repeat(SAVED_CAP - 1));
    expect(() => mod.readBoundedText(bigSaved, { maxBytes: SAVED_CAP })).toThrow(mod.BoundedJsonRefusal);

    const exactSaved = join(area, "exact-saved.json");
    writeFileSync(exactSaved, "{}" + " ".repeat(SAVED_CAP - 2));
    expect(mod.readBoundedText(exactSaved, { maxBytes: SAVED_CAP })!.length).toBe(SAVED_CAP);
  });
});

describe("exact-integer-json pre-parse bounds and iterative traversal", () => {
  it("refuses deep 30,000-array and 65-array payloads with BoundedJsonRefusal instead of RangeError", async () => {
    const mod = await loadBoundedModule();
    expect(parseExactJSON(deepArray(DEPTH_CAP))).toBeTruthy();
    for (const witness of [deepArray(DEPTH_CAP + 1), deepWitness30k, deepWitness30k60007]) {
      expect(() => parseExactJSON(witness)).toThrow(mod.BoundedJsonRefusal);
    }
    expect(() => parseExactJSON("{}" + " ".repeat(SAVED_CAP - 1))).toThrow(mod.BoundedJsonRefusal);
  });

  it("checks hasUnparsed iteratively even across 30,000 nested arrays without RangeError", () => {
    let clean: unknown = 1n;
    let dirty: unknown = UNPARSED;
    for (let i = 0; i < 30_000; i++) {
      clean = [clean];
      dirty = [dirty];
    }
    expect(hasUnparsed(clean)).toBe(false);
    expect(hasUnparsed(dirty)).toBe(true);
    expect(exactInteger("123")).toBe(123n);
  });
});

describe("all 10 saved-response readers reject deep, oversized, and symlinked inputs via the shared loader", () => {
  it("refuses 30,000-deep arrays, 65-deep arrays, 65,537-byte files, and symlinks uniformly", () => {
    const deep30kFile = join(area, "deep30k.json");
    const deep65File = join(area, "deep65.json");
    const oversizeFile = join(area, "oversize.json");
    const symlinkTarget = join(area, "target.json");
    const symlinkFile = join(area, "symlink.json");
    writeFileSync(deep30kFile, deepWitness30k);
    writeFileSync(deep65File, deepArray(DEPTH_CAP + 1));
    writeFileSync(oversizeFile, "{}" + " ".repeat(SAVED_CAP - 1));
    writeFileSync(symlinkTarget, validFloor);
    symlinkSync(symlinkTarget, symlinkFile);

    const witnessFiles = [deep30kFile, deep65File, oversizeFile, symlinkFile];

    for (const file of witnessFiles) {
      expect(runDirectCli(runAdFields, [file]), `ad-fields ${file}`).toEqual({
        status: 2,
        stdout: "",
        stderr: REFUSAL_STDERR,
      });
      expect(runDirectCli(runChannelsReader, [file, "4"]), `channels-reader ${file}`).toEqual({
        status: 2,
        stdout: "",
        stderr: REFUSAL_STDERR,
      });
      expect(runDirectCli((args, out) => runDryRunStatus(args, out), ["--ask", "--file", file]), `dry-run-status ${file}`).toEqual({
        status: 2,
        stdout: "status: error\naudit: dry-run-status\n",
        stderr: "",
      });
      expect(runDirectCli(runFaucetLimitsCli, [file, "0.6"]), `faucet-limits ${file}`).toEqual({
        status: 2,
        stdout: "",
        stderr: REFUSAL_STDERR,
      });
      expect(runDirectCli(runOfferFit, [file, "10"]), `offer-fit ${file}`).toEqual({
        status: 2,
        stdout: "",
        stderr: REFUSAL_STDERR,
      });
      expect(runDirectCli(runOffersReader, [file, "100", "10", "blocks"]), `offers-reader ${file}`).toEqual({
        status: 2,
        stdout: "",
        stderr: REFUSAL_STDERR,
      });
      expect(runDirectCli(runRecognitionGate, [file, "4"]), `recognition-gate ${file}`).toEqual({
        status: 2,
        stdout: "",
        stderr: REFUSAL_STDERR,
      });

      const guidanceDoc = join(area, "guidance.txt");
      writeFileSync(guidanceDoc, "Empty guidance.");
      expect(runDirectCli(runFaucetGuidanceCli, [guidanceDoc, file]), `faucet-guidance limits ${file}`).toEqual({
        status: 2,
        stdout: "",
        stderr: REFUSAL_STDERR,
      });
    }

    // offer-freshness CLI and helpers on deep/oversize capture files
    const freshEarly = join(area, "fresh-early");
    const freshLate = join(area, "fresh-late");
    mkdirSync(freshEarly);
    mkdirSync(freshLate);
    writeFileSync(join(freshEarly, "ad.raw"), "{}");
    writeFileSync(join(freshLate, "ad.raw"), deepWitness30k);
    const runFreshCli = (offerFreshnessMod as Record<string, unknown>).runOfferFreshnessCli as
      | ((args: string[], out: { write: (s: string) => void }, err: { write: (s: string) => void }) => number)
      | undefined;
    expect(typeof runFreshCli).toBe("function");
    expect(runDirectCli(runFreshCli!, [freshEarly, freshLate])).toEqual({
      status: 2,
      stdout: "",
      stderr: REFUSAL_STDERR,
    });
    expect(() => offerFreshnessMod.renderOfferFreshness({ "ad.raw": "{}" }, { "ad.raw": deepWitness30k })).toThrow(REFUSAL_LINE);

    // String API helpers enforce depth/size bounds before parsing
    expect(() => renderSavedChannels(deepWitness30k, "4")).toThrow(REFUSAL_LINE);
    expect(() => renderFaucetLimits(deepWitness30k, "0.6")).toThrow(REFUSAL_LINE);
    expect(() => renderFaucetGuidance("Empty guidance.", deepWitness30k)).toThrow(REFUSAL_LINE);

    // purchase-ledger limits.json (deep 30k, deep 65, oversize, symlink)
    for (const [label, bodyOrLink] of [
      ["deep30k", deepWitness30k],
      ["deep65", deepArray(DEPTH_CAP + 1)],
      ["oversize", "{}" + " ".repeat(SAVED_CAP - 1)],
      ["symlink", null],
    ] as const) {
      const dataDir = join(area, `pl-${label}`);
      mkdirSync(dataDir);
      const limitsPath = join(dataDir, "limits.json");
      if (bodyOrLink === null) {
        symlinkSync(symlinkTarget, limitsPath);
      } else {
        writeFileSync(limitsPath, bodyOrLink);
      }
      expect(runDirectCli(runPurchaseLedger, ["--data-dir", dataDir]), `purchase-ledger ${label}`).toEqual({
        status: 2,
        stdout: "",
        stderr: REFUSAL_STDERR,
      });
    }
  });
});

describe("tooling JSON readers reject deep and oversized inputs via the shared loader", () => {
  it("rejects deep and oversized witnesses in shape-diff and timings", () => {
    const assertBoundedThrow = (fn: () => unknown) => {
      try {
        fn();
      } catch (e) {
        expect((e as Error)?.name).toBe("BoundedJsonRefusal");
        expect((e as Error)?.message).toBe(REFUSAL_LINE);
        return;
      }
      throw new Error("expected BoundedJsonRefusal");
    };

    // 1. shape-diff
    assertBoundedThrow(() => readShape(deepWitness30k, "shape.json"));
    const deepShape = join(area, "deep-shape.json");
    writeFileSync(deepShape, deepWitness30k);
    expect(runShapeDiff([deepShape, deepShape])).toEqual({
      code: 2,
      stdout: "",
      stderr: REFUSAL_STDERR,
    });

    // 2. timings
    const deepVitest = join(area, "deep-vitest.json");
    const timingsOut = join(area, "timings-out.json");
    writeFileSync(deepVitest, deepWitness30k);
    const runTimingsCli = (timingsMod as Record<string, unknown>).runTimingsCli as
      | ((args: string[], err: { write: (s: string) => void }) => number)
      | undefined;
    expect(typeof runTimingsCli).toBe("function");
    let timingsErr = "";
    const timingsStatus = runTimingsCli!([deepVitest, timingsOut, "abc123"], {
      write: (chunk: string) => { timingsErr += chunk; },
    });
    expect(timingsStatus).toBe(2);
    expect(timingsErr).toBe(REFUSAL_STDERR);
  });
});

describe("structural wiring and RULES.md documentation contract", () => {
  it("imports ./bounded-json.mjs in every caller-input JSON reader and documents caps in RULES.md", () => {
    const scripts = [
      "ad-fields.mjs",
      "channels-reader.mjs",
      "dry-run-status.mjs",
      "exact-integer-json.mjs",
      "faucet-guidance.mjs",
      "faucet-limits.mjs",
      "fee-inventory.mjs",
      "mutate.mjs",
      "offer-fit.mjs",
      "offer-freshness.mjs",
      "offers-reader.mjs",
      "purchase-ledger.mjs",
      "recognition-gate.mjs",
      "reconcile-jobs.mjs",
      "shape-diff.mjs",
      "timings.mjs",
    ];
    for (const script of scripts) {
      const src = readFileSync(join(OBS_DIR, "scripts", script), "utf8");
      expect(src, `${script} must import ./bounded-json.mjs`).toContain('from "./bounded-json.mjs"');
      if (script !== "dry-run-status.mjs" && script !== "exact-integer-json.mjs") {
        expect(src, `${script} must surface BOUNDED_JSON_REFUSAL`).toContain("BOUNDED_JSON_REFUSAL");
      }
    }
    for (const rawBanned of [
      "mutate.mjs",
      "shape-diff.mjs",
      "timings.mjs",
    ]) {
      const src = readFileSync(join(OBS_DIR, "scripts", rawBanned), "utf8");
      expect(src, `${rawBanned} must not bypass bounded loader with raw JSON.parse(`).not.toMatch(/\bJSON\.parse\s*\(/);
    }
    for (const internalScript of [
      "attempts-check.mjs",
      "check-release-cut.mjs",
      "consistency.mjs",
      "mcp-transcript.mjs",
    ]) {
      const src = readFileSync(join(OBS_DIR, "scripts", internalScript), "utf8");
      expect(src, `${internalScript} reads lab-internal files and must not import bounded-json.mjs`).not.toContain("bounded-json.mjs");
    }
    const invSrc = readFileSync(join(OBS_DIR, "scripts", "fee-inventory.mjs"), "utf8");
    expect(invSrc).toContain('assertBoundedTree(join(dir, "runs"))');
    const rules = readFileSync(join(OBS_DIR, "RULES.md"), "utf8");
    expect(rules).toContain("scripts/bounded-json.mjs");
    expect(rules).toContain("caller's saved file");
    expect(rules).toContain("65,536");
    expect(rules).toContain("4,194,304");
    expect(rules).toContain("64");
    expect(rules).toContain(REFUSAL_LINE);
  });
});

describe("hostile input sweep: size over cap, depth over cap, both at cap, BOM, and trailing garbage", () => {
  it("enforces all five hostile categories in bounded-json and parseExactJSON without crashing", async () => {
    const mod = await loadBoundedModule();
    const parseSpy = vi.fn((s: string) => JSON.parse(s));

    // 1. Size over cap.
    expect(() => mod.parseBoundedJson("{}" + " ".repeat(SAVED_CAP - 1), { parse: parseSpy })).toThrow(mod.BoundedJsonRefusal);
    expect(() => mod.parseBoundedJson("{}" + " ".repeat(TOOL_CAP - 1), { maxBytes: TOOL_CAP, parse: parseSpy })).toThrow(mod.BoundedJsonRefusal);
    expect(parseSpy).not.toHaveBeenCalled();

    // 2. Depth over cap.
    for (const deep of [deepArray(DEPTH_CAP + 1), deepWitness30k]) {
      expect(() => mod.parseBoundedJson(deep, { parse: parseSpy })).toThrow(mod.BoundedJsonRefusal);
      expect(() => parseExactJSON(deep)).toThrow(mod.BoundedJsonRefusal);
    }
    expect(parseSpy).not.toHaveBeenCalled();

    // 3. Both at cap (exact byte cap AND exact depth cap 64): valid parses without crash;
    //    exact byte+depth with BOM or trailing garbage refuses cleanly.
    const nestedSaved = deepArray(DEPTH_CAP);
    const bothAtSavedCap = nestedSaved + " ".repeat(SAVED_CAP - Buffer.byteLength(nestedSaved, "utf8"));
    expect(Buffer.byteLength(bothAtSavedCap, "utf8")).toBe(SAVED_CAP);
    expect(mod.jsonNestingDepth(bothAtSavedCap)).toBe(DEPTH_CAP);
    const savedAtCapFile = join(area, "both-at-saved-cap.json");
    writeFileSync(savedAtCapFile, bothAtSavedCap);
    expect(mod.loadBoundedJson(savedAtCapFile, { parse: parseSpy })).toBeTruthy();
    expect(parseExactJSON(bothAtSavedCap)).toBeTruthy();
    expect(parseSpy).toHaveBeenCalledTimes(1);

    const bothAtToolCap = nestedSaved + " ".repeat(TOOL_CAP - Buffer.byteLength(nestedSaved, "utf8"));
    expect(Buffer.byteLength(bothAtToolCap, "utf8")).toBe(TOOL_CAP);
    expect(mod.jsonNestingDepth(bothAtToolCap)).toBe(DEPTH_CAP);
    const toolAtCapFile = join(area, "both-at-tool-cap.json");
    writeFileSync(toolAtCapFile, bothAtToolCap);
    expect(mod.loadBoundedJson(toolAtCapFile, { maxBytes: TOOL_CAP })).toBeTruthy();

    const bothOverSavedCap = deepArray(DEPTH_CAP + 1) + " ".repeat(SAVED_CAP - Buffer.byteLength(deepArray(DEPTH_CAP + 1), "utf8") + 1);
    expect(Buffer.byteLength(bothOverSavedCap, "utf8")).toBeGreaterThan(SAVED_CAP);
    expect(() => mod.parseBoundedJson(bothOverSavedCap)).toThrow(mod.BoundedJsonRefusal);

    // 4. BOM (both leading UTF-8 bytes in file and U+FEFF code point in text).
    for (const bomInput of ["\ufeff{}", `\ufeff${bothAtSavedCap.slice(1)}`]) {
      expect(() => mod.parseBoundedJson(bomInput)).toThrow(mod.BoundedJsonRefusal);
      expect(() => parseExactJSON(bomInput)).toThrow(mod.BoundedJsonRefusal);
    }
    const bomAtCapFile = join(area, "bom-at-cap.json");
    writeFileSync(bomAtCapFile, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(bothAtSavedCap.slice(3))]));
    expect(() => mod.loadBoundedJson(bomAtCapFile)).toThrow(mod.BoundedJsonRefusal);

    // 5. Trailing garbage after every completed JSON value form.
    for (const trailing of [
      '{"a":1} trailing',
      "[1, 2] extra",
      "{} []",
      '"ok" extra',
      "0 trailing",
      "true false",
      "null 1",
      "0{}",
      '{"x":"a\\"b"} junk',
      `${nestedSaved}${" ".repeat(SAVED_CAP - Buffer.byteLength(nestedSaved, "utf8") - 4)}junk`,
    ]) {
      expect(() => mod.parseBoundedJson(trailing)).toThrow(mod.BoundedJsonRefusal);
      expect(() => parseExactJSON(trailing)).toThrow(mod.BoundedJsonRefusal);
    }
    expect(() => mod.loadBoundedJson(savedAtCapFile)).not.toThrow();
  });

  it("sweeps saved-response and tooling readers across size over cap, depth over cap, both at cap, BOM, and trailing garbage", async () => {
    const nestedSaved = deepArray(DEPTH_CAP);
    const bothAtSavedCap = nestedSaved + " ".repeat(SAVED_CAP - Buffer.byteLength(nestedSaved, "utf8"));
    const cases: Record<string, Buffer> = {
      "size-over-cap": Buffer.from("{}" + " ".repeat(SAVED_CAP - 1)),
      "depth-over-cap": Buffer.from(deepArray(DEPTH_CAP + 1)),
      bom: Buffer.from([0xef, 0xbb, 0xbf, 0x7b, 0x7d]),
      "trailing-garbage": Buffer.from('{"a":1} trailing'),
    };
    const plDir = join(area, "pl-sweep");
    mkdirSync(plDir);
    const plLimits = join(plDir, "limits.json");
    const guidanceDoc = join(area, "sweep-guidance.txt");
    writeFileSync(guidanceDoc, "Empty guidance.");
    const sweepFreshEarly = join(area, "sweep-fresh-early");
    const sweepFreshLate = join(area, "sweep-fresh-late");
    mkdirSync(sweepFreshEarly);
    mkdirSync(sweepFreshLate);
    writeFileSync(join(sweepFreshEarly, "ad.raw"), "{}");
    const runFreshCli = (offerFreshnessMod as Record<string, unknown>).runOfferFreshnessCli as
      | ((args: string[], out: { write: (s: string) => void }, err: { write: (s: string) => void }) => number)
      | undefined;
    expect(typeof runFreshCli).toBe("function");
    const readers: Array<{ name: string; runWith: (f: string) => { status: number; stdout: string; stderr: string } }> = [
      { name: "ad-fields", runWith: (f) => runDirectCli(runAdFields, [f]) },
      { name: "channels-reader", runWith: (f) => runDirectCli(runChannelsReader, [f, "4"]) },
      { name: "faucet-guidance", runWith: (f) => runDirectCli(runFaucetGuidanceCli, [guidanceDoc, f]) },
      { name: "faucet-limits", runWith: (f) => runDirectCli(runFaucetLimitsCli, [f, "0.6"]) },
      { name: "offer-fit", runWith: (f) => runDirectCli(runOfferFit, [f, "10"]) },
      {
        name: "offer-freshness",
        runWith: (f) => {
          writeFileSync(join(sweepFreshLate, "ad.raw"), readFileSync(f));
          return runDirectCli(runFreshCli!, [sweepFreshEarly, sweepFreshLate]);
        },
      },
      { name: "offers-reader", runWith: (f) => runDirectCli(runOffersReader, [f, "100", "10", "blocks"]) },
      {
        name: "purchase-ledger",
        runWith: (f) => {
          writeFileSync(plLimits, readFileSync(f));
          return runDirectCli(runPurchaseLedger, [
            "--data-dir",
            plDir,
            "--settlement-block",
            "1",
            "--channel",
            "0x" + "11".repeat(32),
            "--spend",
            "10",
          ]);
        },
      },
      { name: "recognition-gate", runWith: (f) => runDirectCli(runRecognitionGate, [f, "4"]) },
    ];

    const exactCapFile = join(area, "sweep-exact-cap.json");
    writeFileSync(exactCapFile, bothAtSavedCap);
    for (const reader of readers) {
      const atCapRes = reader.runWith(exactCapFile);
      expect([0, 2]).toContain(atCapRes.status);
      for (const [label, bytes] of Object.entries(cases)) {
        const hostileFile = join(area, `${reader.name}-${label}.json`);
        writeFileSync(hostileFile, bytes);
        const res = reader.runWith(hostileFile);
        expect(res.status, `${reader.name} ${label}`).toBe(2);
        expect(res.stderr, `${reader.name} ${label}`).toBe(REFUSAL_STDERR);
      }
    }

    // dry-run-status emits pinned stdout on exit 2 across all hostile categories and does not crash at cap.
    {
      let out = "";
      expect(runDryRunStatus(["--file", exactCapFile, "--ask"], { write: (s: string) => { out += s; } })).toBe(2);
      expect(out).toBe("status: error\naudit: dry-run-status\n");
      for (const [label, bytes] of Object.entries(cases)) {
        const hostileFile = join(area, `dry-run-${label}.json`);
        writeFileSync(hostileFile, bytes);
        let dryOut = "";
        expect(runDryRunStatus(["--file", hostileFile, "--ask"], { write: (s: string) => { dryOut += s; } }), label).toBe(2);
        expect(dryOut, label).toBe("status: error\naudit: dry-run-status\n");
      }
    }

    // shape-diff exact cap (no crash) plus BOM and trailing garbage.
    expect([0, 2]).toContain(runShapeDiff([exactCapFile, exactCapFile]).code);
    for (const [label, bytes] of [
      ["bom", Buffer.from([0xef, 0xbb, 0xbf, 0x7b, 0x7d])],
      ["trailing", Buffer.from('{"a":1} trailing')],
    ] as const) {
      const f = join(area, `shape-${label}.json`);
      writeFileSync(f, bytes);
      expect(runShapeDiff([f, f]), label).toEqual({
        code: 2,
        stdout: "",
        stderr: REFUSAL_STDERR,
      });
    }
  });
});

function buildShapeWithTypeChain(chainLength: number, leafPrimitive: "u8" | "u16" = "u8") {
  const base = JSON.parse(readFileSync(join(OBS_DIR, "shapes", "tzkv-runtime-1014014.json"), "utf8"));
  const types: Record<string, unknown> = { ...base.types };
  for (let i = 0; i < chainLength; i++) {
    types[String(i)] = { kind: "sequence", element: String(i + 1), path: [] };
  }
  types[String(chainLength)] = { kind: "primitive", primitive: leafPrimitive, path: [] };
  return {
    ...base,
    system: { ...base.system, version: "0" },
    types,
  };
}

function buildCycleShape(prefix: string, cycleLen: number) {
  const base = JSON.parse(readFileSync(join(OBS_DIR, "shapes", "tzkv-runtime-1014014.json"), "utf8"));
  const types: Record<string, unknown> = { ...base.types };
  for (let i = 0; i < cycleLen; i++) {
    types[`${prefix}${i}`] = { kind: "sequence", element: `${prefix}${(i + 1) % cycleLen}`, path: [] };
  }
  return {
    ...base,
    system: { ...base.system, version: `${prefix}0` },
    types,
  };
}

describe("shape-diff semantic type-reference recursion bound", () => {
  it("accepts a 64-link semantic type chain and rejects a 65-link chain and 30,000-link witness", () => {
    const assertBoundedThrow = (fn: () => unknown) => {
      try {
        fn();
      } catch (e) {
        expect((e as Error)?.name).toBe("BoundedJsonRefusal");
        expect((e as Error)?.message).toBe(REFUSAL_LINE);
        return;
      }
      throw new Error("expected BoundedJsonRefusal");
    };

    const atCap = buildShapeWithTypeChain(DEPTH_CAP);
    expect(() => structure(atCap.types)("0")).not.toThrow();
    expect(() => shapeDiff(atCap, atCap)).not.toThrow();
    const atCapFile = join(area, "semantic-depth-64.json");
    writeFileSync(atCapFile, JSON.stringify(atCap));
    expect(runShapeDiff([atCapFile, atCapFile]).code).toBe(0);

    const overCap = buildShapeWithTypeChain(DEPTH_CAP + 1);
    assertBoundedThrow(() => structure(overCap.types)("0"));
    assertBoundedThrow(() => shapeDiff(overCap, overCap));
    const overCapFile = join(area, "semantic-depth-65.json");
    writeFileSync(overCapFile, JSON.stringify(overCap));
    expect(runShapeDiff([overCapFile, overCapFile])).toEqual({
      code: 2,
      stdout: "",
      stderr: REFUSAL_STDERR,
    });

    const chain30k = buildShapeWithTypeChain(30_000);
    const chain30kText = JSON.stringify(chain30k);
    expect(Buffer.byteLength(chain30kText, "utf8")).toBeLessThan(TOOL_CAP);
    const chain30kFile = join(area, "semantic-depth-30k.json");
    writeFileSync(chain30kFile, chain30kText);
    expect(runShapeDiff([chain30kFile, chain30kFile])).toEqual({
      code: 2,
      stdout: "",
      stderr: REFUSAL_STDERR,
    });
  });

  it("enforces MAX_JSON_DEPTH across memoized type subtrees and recursive typeDiff", () => {
    const assertBoundedThrow = (fn: () => unknown) => {
      try {
        fn();
      } catch (e) {
        expect((e as Error)?.name).toBe("BoundedJsonRefusal");
        expect((e as Error)?.message).toBe(REFUSAL_LINE);
        return;
      }
      throw new Error("expected BoundedJsonRefusal");
    };

    const memoTypes: Record<string, unknown> = {};
    for (let i = 0; i < 10; i++) {
      memoTypes[`mid${i}`] = { kind: "sequence", element: i === 9 ? "leaf" : `mid${i + 1}` };
    }
    memoTypes.leaf = { kind: "primitive", primitive: "u8" };
    for (let i = 0; i < 55; i++) {
      memoTypes[`top${i}`] = { kind: "sequence", element: i === 54 ? "mid0" : `top${i + 1}` };
    }
    memoTypes.ok0 = { kind: "sequence", element: "top2" };
    // ok0 -> top2..top54 (54 links) -> mid0..mid9 (10 links) -> leaf: total height 64.
    // top0 -> top1..top54 (55 links) -> mid0..mid9 (10 links) -> leaf: total height 65.
    const measure = structure(memoTypes);
    expect(() => measure("mid0")).not.toThrow();
    expect(() => measure("ok0")).not.toThrow();
    assertBoundedThrow(() => measure("top0"));

    // Cross-cycle typeDiff depth boundary: LCM = 63 passes; LCM = 65 refuses; 61 vs 63 refuses.
    const cycle7 = buildCycleShape("c", 7);
    const cycle9 = buildCycleShape("d", 9);
    expect(() => shapeDiff(cycle7, cycle9)).not.toThrow();

    const cycle5 = buildCycleShape("e", 5);
    const cycle13 = buildCycleShape("f", 13);
    assertBoundedThrow(() => shapeDiff(cycle5, cycle13));

    const cycleA = buildCycleShape("a", 61);
    const cycleB = buildCycleShape("b", 63);
    expect(() => structure(cycleA.types)("a0")).not.toThrow();
    expect(() => structure(cycleB.types)("b0")).not.toThrow();
    assertBoundedThrow(() => shapeDiff(cycleA, cycleB));
    const cycleAFile = join(area, "cycle-61.json");
    const cycleBFile = join(area, "cycle-63.json");
    writeFileSync(cycleAFile, JSON.stringify(cycleA));
    writeFileSync(cycleBFile, JSON.stringify(cycleB));
    expect(runShapeDiff([cycleAFile, cycleBFile])).toEqual({
      code: 2,
      stdout: "",
      stderr: REFUSAL_STDERR,
    });
  });
});
