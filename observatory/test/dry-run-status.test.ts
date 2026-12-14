import { constants, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync, type BigIntStats } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runDryRunStatus } from "../scripts/dry-run-status.mjs";

const trace = vi.hoisted(() => ({
  active: false,
  paths: [] as [string, unknown][],
  openFlags: [] as unknown[],
  metadataReads: 0,
  byteReads: 0,
  closes: 0,
  metadataOverride: undefined as ((actual: BigIntStats, call: number) => Partial<BigIntStats>) | undefined,
}));
vi.mock("node:fs", async actual => {
  const fs = await actual<typeof import("node:fs")>();
  const calls = Object.fromEntries(["lstatSync", "statSync", "openSync", "readFileSync", "writeFileSync", "appendFileSync"].map(name =>
    [name, (...args: unknown[]) => {
      if (trace.active) {
        trace.paths.push([name, args[0]]);
        if (name === "openSync") trace.openFlags.push(args[1]);
      }
      return Reflect.apply(fs[name as keyof typeof fs] as (...args: unknown[]) => unknown, fs, args);
    }],
  ));
  return {
    ...fs,
    ...calls,
    fstatSync: (fd: number, options: { bigint: true }) => {
      const actual = fs.fstatSync(fd, options);
      if (!trace.active) return actual;
      trace.metadataReads++;
      return Object.assign(actual, trace.metadataOverride?.(actual, trace.metadataReads));
    },
    readSync: (...args: unknown[]) => {
      if (trace.active) trace.byteReads++;
      return Reflect.apply(fs.readSync, fs, args);
    },
    closeSync: (fd: number) => {
      if (trace.active) trace.closes++;
      return fs.closeSync(fd);
    },
  };
});

const fixture = readFileSync(new URL("fixtures/dry-run-status/synthetic-input.json", import.meta.url), "utf8");
const sentinel = "synthetic-private-path-token";
const flag = "synthetic-private-flag-token";
const field = "synthetic-private-input-field";
const tokens = [...fixture.matchAll(/"(synthetic-[^"]+)"/g)].map(match => match[1]!);
let folder: string, file: string;

beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), "dry-run-status-"));
  file = join(folder, sentinel);
});
afterEach(() => {
  trace.active = false;
  trace.metadataOverride = undefined;
  rmSync(folder, { recursive: true, force: true });
});

function check(args: string[], label: "done" | "blocked" | "error") {
  const original = readdirSync(folder).sort();
  let stdout = "", stderr = "";
  trace.paths.length = 0;
  trace.openFlags.length = 0;
  trace.metadataReads = 0;
  trace.byteReads = 0;
  trace.closes = 0;
  trace.active = true;
  const errors = vi.spyOn(process.stderr, "write").mockImplementation(chunk => {
    stderr += String(chunk);
    return true;
  });
  let exit: number;
  try {
    exit = runDryRunStatus(args, { write: (s: string) => { stdout += s; } });
  } finally {
    errors.mockRestore();
    trace.active = false;
  }
  const accepted = { done: " --file --ask", blocked: " --file", error: "" };
  expect({ exit, stdout, stderr }).toEqual({
    exit: label === "error" ? 2 : 0,
    stdout: `status: ${label}\naudit: dry-run-status${accepted[label]}\n`,
    stderr: "",
  });
  for (const token of [sentinel, flag, field, folder, ...tokens]) {
    expect(stdout).not.toContain(token);
    expect(stderr).not.toContain(token);
  }
  expect(readdirSync(folder).sort()).toEqual(original);
  expect(trace.paths.filter(([name]) => /write|append/.test(name))).toEqual([]);
}

describe("dry run status", () => {
  it("blocks without the ask flag and never queries the path", () => {
    writeFileSync(file, fixture);
    check(["--file", file], "blocked");
    expect(trace.paths).toEqual([]);
    expect(readFileSync(file, "utf8")).toBe(fixture);
  });

  it("reads one asked object, emits only fixed audit words, and keeps the input unchanged", () => {
    const text = fixture.trimEnd().slice(0, -1) + `,"extra":"${field}","figure":90341234567890123456789}`;
    writeFileSync(file, text);
    check(["--ask", "--file", file], "done");
    expect(trace.paths.filter(([name]) => name === "openSync")).toHaveLength(1);
    expect(trace.paths.every(([, path]) => path === file)).toBe(true);
    expect(readFileSync(file, "utf8")).toBe(text);
  });

  it("opens the requested file read-only, without following links or waiting on the file type", () => {
    writeFileSync(file, fixture);
    check(["--file", file, "--ask"], "done");
    expect(trace.openFlags).toEqual([constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK]);
    expect(trace.closes).toBe(1);
    expect(readFileSync(file, "utf8")).toBe(fixture);
  });

  it.each([
    { problem: "a non-regular descriptor", metadata: () => ({ isFile: () => false }) },
    { problem: "a different device", metadata: (actual: BigIntStats) => ({ dev: actual.dev + 1n }) },
    { problem: "a different inode", metadata: (actual: BigIntStats) => ({ ino: actual.ino + 1n }) },
    { problem: "a size beyond the cap", metadata: () => ({ size: 65_537n }) },
  ])("refuses $problem after opening and before reading bytes", ({ metadata }) => {
    writeFileSync(file, fixture);
    trace.metadataOverride = (actual, call) => call === 1 ? metadata(actual) : {};
    check(["--file", file, "--ask"], "error");
    expect(trace.metadataReads).toBe(1);
    expect(trace.byteReads).toBe(0);
    expect(trace.closes).toBe(1);
    expect(readFileSync(file, "utf8")).toBe(fixture);
  });

  it.each([
    { change: "larger", delta: 1n },
    { change: "smaller", delta: -1n },
  ])("refuses when the final descriptor size is $change than the bytes read", ({ delta }) => {
    writeFileSync(file, fixture);
    trace.metadataOverride = (actual, call) => call === 2 ? { size: actual.size + delta } : {};
    check(["--file", file, "--ask"], "error");
    expect(trace.metadataReads).toBe(2);
    expect(trace.byteReads).toBeGreaterThan(0);
    expect(trace.closes).toBe(1);
    expect(readFileSync(file, "utf8")).toBe(fixture);
  });

  it("rejects missing files, directories, symlinks and oversized files without opening them", () => {
    const directory = join(folder, "directory");
    mkdirSync(directory);
    const target = join(folder, "target");
    writeFileSync(target, fixture);
    const link = join(folder, "link");
    symlinkSync(target, link);
    const tooBig = join(folder, "oversized");
    writeFileSync(tooBig, "{}" + " ".repeat(65_535));
    for (const path of [file, directory, link, tooBig]) {
      check(["--file", path, "--ask"], "error");
      expect(trace.paths.filter(([event]) => event === "openSync" || event === "readFileSync")).toEqual([]);
    }
  });

  it("accepts an object at the cap and rejects nonobjects and invalid JSON", () => {
    writeFileSync(file, "{}" + " ".repeat(65_534));
    check(["--file", file, "--ask"], "done");
    for (const bad of ["null", "[]", "1", '{"x":', '{"x":1,"x":2}', '{"x":"synthetic-private-input-field",}']) {
      writeFileSync(file, bad);
      check(["--file", file, "--ask"], "error");
    }
  });

  it("rejects unknown, repeated or missing flags before any file query", () => {
    writeFileSync(file, fixture);
    for (const args of [
      ["--file", file, "--ask", "--" + flag],
      ["--file", file, "--file", file],
      ["--file", file, "--ask", "--ask"],
      ["--file", "--ask"],
      ["--ask"],
      ["--file", ""],
    ]) {
      check(args, "error");
      expect(trace.paths).toEqual([]);
    }
  });

  it("uses read-only dependencies and has no ledger, child or network call", () => {
    const source = readFileSync(new URL("../scripts/dry-run-status.mjs", import.meta.url), "utf8");
    expect([...source.matchAll(/^import .+ from "([^"]+)";$/gm)].map(match => match[1])).toEqual([
      "node:path", "node:url", "./bounded-json.mjs", "./exact-integer-json.mjs",
    ]);
    expect(source).not.toMatch(/purchase-ledger|\b(?:fetch|WebSocket|writeFileSync|spawnSync)\s*\(|\bimport\s*\(/);
  });
});
