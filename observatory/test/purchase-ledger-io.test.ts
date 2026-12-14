import { constants, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as integers from "../scripts/exact-integer-json.mjs";
import { runPurchaseLedger } from "../scripts/purchase-ledger.mjs";

const trace = vi.hoisted(() => ({ active: false, files: [] as [string, ...unknown[]][], external: [] as string[],
  hooks: new Map<string, (args: unknown[], original: () => unknown) => unknown>() }));
vi.mock("node:fs", async importActual => {
  const fs = await importActual<typeof import("node:fs")>();
  const names = ["openSync", "readSync", "readFileSync", "writeSync", "writeFileSync", "appendFileSync",
    "existsSync", "lstatSync", "fstatSync", "realpathSync",
    "truncateSync", "ftruncateSync", "renameSync", "unlinkSync", "copyFileSync", "rmSync"] as const;
  const observed = Object.fromEntries(names.map(name => [name, (...args: unknown[]) => {
    const original = () => Reflect.apply(fs[name], fs, args);
    if (!trace.active) return original();
    trace.files.push([name, ...args]);
    const hook = trace.hooks.get(name);
    return hook ? hook(args, original) : original();
  }]));
  return { ...fs, ...observed, default: { ...fs, ...observed } };
});
vi.mock("node:os", async importActual => {
  const os = await importActual<typeof import("node:os")>();
  const observed = Object.fromEntries(["homedir", "userInfo"].map(name => [name, () => {
    trace.external.push(name);
    throw Error("unexpected credential discovery");
  }]));
  return { ...os, ...observed, default: { ...os, ...observed } };
});
vi.mock("node:child_process", () => {
  const blocked = Object.fromEntries(["spawn", "spawnSync", "exec", "execSync", "execFile", "execFileSync", "fork"].map(
    name => [name, () => { trace.external.push(name); throw Error("unexpected child process"); }],
  ));
  return { ...blocked, default: blocked };
});
vi.mock("node:net", () => {
  const blocked = () => { trace.external.push("net"); throw Error("unexpected network call"); };
  return { connect: blocked, createConnection: blocked, Socket: blocked, default: { connect: blocked, createConnection: blocked, Socket: blocked } };
});
vi.mock("node:http", () => {
  const blocked = () => { trace.external.push("http"); throw Error("unexpected network call"); };
  return { get: blocked, request: blocked, default: { get: blocked, request: blocked } };
});
vi.mock("node:https", () => {
  const blocked = () => { trace.external.push("https"); throw Error("unexpected network call"); };
  return { get: blocked, request: blocked, default: { get: blocked, request: blocked } };
});

let area: string, ledger: string, limits: string;
const previous = "UNKNOWN\tUNKNOWN\t0\tUNKNOWN\n";
const newRow = "UNKNOWN\tUNKNOWN\tUNKNOWN\tUNKNOWN\n";
const floor = '{"faucet":{"agent":{"minimumRefillSpendFlop":"0.425"}}}';

beforeEach(() => {
  area = realpathSync(mkdtempSync(join(tmpdir(), "purchase-ledger-io-")));
  ledger = join(area, "purchase-ledger.txt");
  limits = join(area, "limits.json");
  trace.external.length = 0;
});
afterEach(() => {
  trace.hooks.clear();
  vi.restoreAllMocks();
  rmSync(area, { recursive: true, force: true });
});

function capture<T>(run: () => T) {
  trace.files.length = 0;
  trace.active = true;
  try {
    const value = run();
    return { value, events: [...trace.files] };
  } finally {
    trace.active = false;
  }
}

function invoke(args: string[]) {
  let stdout = "", stderr = "";
  const env = process.env;
  const accesses: string[] = [];
  process.env = new Proxy(env, {
    get(target, name) {
      if (typeof name === "string" && /(?:^HOME$|CREDENTIAL|WALLET|PASSWORD|SECRET|MNEMONIC|API_KEY|ACCESS_KEY|AUTH_TOKEN|SSH)/i.test(name)) {
        accesses.push(name);
      }
      return Reflect.get(target, name);
    },
  });
  const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(() => {
    trace.external.push("fetch");
    throw Error("unexpected fetch");
  });
  try {
    const exit = runPurchaseLedger(
      args,
      { write: (text: string) => { stdout += text; } },
      { write: (text: string) => { stderr += text; } },
    );
    expect(accesses).toEqual([]);
    expect(trace.external).toEqual([]);
    expect(fetch).not.toHaveBeenCalled();
    return { exit, stdout, stderr };
  } finally {
    process.env = env;
    fetch.mockRestore();
  }
}

function assertAppend(events: [string, ...unknown[]][], row: string) {
  const writes = events.filter(([name]) => name === "writeSync");
  expect(events.filter(([name]) => /^(writeFile|appendFile|copyFile|rename|unlink|truncate|ftruncate|rm)Sync$/.test(name))).toEqual([]);
  expect(events.filter(([name]) => name === "openSync").map(([, name, flags]) => {
    expect(name).toBe(ledger);
    expect(typeof flags).toBe("number");
    return Number(flags) & (constants.O_WRONLY | constants.O_RDWR | constants.O_APPEND | constants.O_TRUNC |
      constants.O_NOFOLLOW | constants.O_NONBLOCK);
  })).toEqual([
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    constants.O_WRONLY | constants.O_APPEND | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  ]);
  expect(events.filter(([name]) => name === "readSync").map(([, , , , length]) => length)).toEqual([1]);
  expect(writes).toHaveLength(1);
  expect(writes[0]).toHaveLength(3);
  expect(String(writes[0]?.[2])).toBe(row);
  expect(row.split("\n")).toHaveLength(2);
  expect(row.trimEnd().split("\t")).toHaveLength(4);
}

function openedPaths(events: [string, ...unknown[]][]) {
  return events.filter(([name, file]) => (name === "openSync" || name === "readFileSync") && typeof file === "string")
    .map(([, file]) => file);
}

describe("ledger file access boundary", () => {
  it("uses append-only write access on the same file and detects a byte-equivalent rewrite", () => {
    writeFileSync(ledger, previous, { mode: 0o600 });
    const identity = lstatSync(ledger);
    const appended = capture(() => invoke(["--data-dir", area]));
    expect(appended.value).toEqual({ exit: 0, stdout: "", stderr: "" });
    assertAppend(appended.events, newRow);
    const after = lstatSync(ledger);
    expect([after.dev, after.ino]).toEqual([identity.dev, identity.ino]);
    expect(readFileSync(ledger, "utf8")).toBe(previous + newRow);
    writeFileSync(ledger, previous);
    const rewritten = capture(() => writeFileSync(ledger, readFileSync(ledger, "utf8") + newRow));
    expect(readFileSync(ledger, "utf8")).toBe(previous + newRow);
    expect(() => assertAppend(rewritten.events, newRow)).toThrow();
  });

  it("opens only the designated fixture and ledger on success, never an unrelated file", () => {
    writeFileSync(limits, floor);
    // A would-be repository metadata read must not even open this file.
    const metadata = join(area, "package.json");
    writeFileSync(metadata, '{"name":"unrelated-synthetic"}');
    const refused = capture(() => invoke(["--data-dir", area, "--spend", "0.6"]));
    expect(refused.value.exit).toBe(2);
    expect(openedPaths(refused.events)).toEqual([]);
    rmSync(metadata);
    writeFileSync(join(area, "unrelated-sentinel"), "inert marker");
    writeFileSync(join(area, ".unrelated-dotfile"), "inert marker");
    const saved = capture(() => invoke(["--data-dir", area, "--spend", "0.6"]));
    expect(saved.value).toEqual({ exit: 0, stdout: "", stderr: "" });
    expect(openedPaths(saved.events)).toEqual([limits, ledger]);
    const opens = saved.events.filter(([name]) => name === "openSync");
    expect(opens[0]).toEqual(["openSync", limits, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK]);
    expect(opens[1]).toEqual(["openSync", ledger,
      constants.O_WRONLY | constants.O_APPEND | constants.O_NOFOLLOW | constants.O_NONBLOCK |
      constants.O_CREAT | constants.O_EXCL, 0o600]);
    expect(readFileSync(ledger, "utf8")).toBe("UNKNOWN\tUNKNOWN\t0.6\tFLOOR MET GRANT UNKNOWN\n");
  });

  it("refuses direct and aliased unrelated inputs before any file opens", () => {
    const sentinel = join(area, "unrelated-sentinel");
    writeFileSync(sentinel, '{"synthetic":"inert marker"}');
    const explicit = capture(() => invoke(["--data-dir", area, "--limits", sentinel]));
    expect(openedPaths(explicit.events)).toEqual([]);
    expect(explicit.value).toEqual({ exit: 2, stdout: "", stderr: "Refused: arguments.\n" });
    symlinkSync(sentinel, limits);
    const alias = capture(() => invoke(["--data-dir", area, "--spend", "0.6"]));
    expect(openedPaths(alias.events)).toEqual([]);
    expect(alias.value).toEqual({ exit: 2, stdout: "", stderr: "Refused: saved JSON file rejected by bounded loader.\n" });
    expect(existsSync(ledger)).toBe(false);
    rmSync(limits);
    linkSync(sentinel, limits);
    const hardlink = capture(() => invoke(["--data-dir", area]));
    expect(openedPaths(hardlink.events)).toEqual([]);
    expect(hardlink.value.exit).toBe(2);
    const unknown = capture(() => invoke(["--data-dir", area, "--credential", sentinel]));
    expect(openedPaths(unknown.events)).toEqual([]);
    expect(unknown.value.exit).toBe(2);
    expect(existsSync(ledger)).toBe(false);
  });

  it("checks a torn tail read-only and refuses bad arguments before file access", () => {
    writeFileSync(ledger, "interrupted", { mode: 0o600 });
    writeFileSync(limits, floor);
    const invalid = capture(() => invoke(["--data-dir", area, "--spend", "1e2"]));
    expect(openedPaths(invalid.events)).toEqual([]);
    expect(invalid.value.exit).toBe(2);
    rmSync(limits);
    const torn = capture(() => invoke(["--data-dir", area]));
    expect(torn.events.filter(([name]) => name === "openSync")).toEqual([
      ["openSync", ledger, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK],
    ]);
    expect(torn.events.filter(([name]) => name === "writeSync")).toEqual([]);
    expect(torn.value).toEqual({ exit: 2, stdout: "", stderr: "Refused: ledger tail.\n" });
    expect(readFileSync(ledger, "utf8")).toBe("interrupted");
  });
});

function dataTransfers(events: [string, ...unknown[]][]) {
  return events.filter(([name]) => name === "readSync" || name === "readFileSync" || name === "writeSync");
}

function withMetadata(value: unknown, fields: Record<string, bigint>) {
  if (value === undefined) return value;
  return Object.assign(Object.create(value as object), fields);
}

describe("ledger refusal branches", () => {
  it("rejects malformed arguments, block figures and channel wire forms before any open", () => {
    const cases = [
      { args: ["--data-dir", area, "--spend"], reason: "arguments" },
      { args: ["--data-dir", area, "--spend", "1", "--spend", "2"], reason: "arguments" },
      { args: ["--spend", "1"], reason: "arguments" },
      { args: ["--data-dir", ""], reason: "arguments" },
      { args: ["--data-dir", area, "--settlement-block", "1.5"], reason: "settlement block" },
      { args: ["--data-dir", area, "--channel", "0x" + "a".repeat(63)], reason: "channel" },
      { args: ["--data-dir", area, "--channel", "0x" + "A".repeat(64)], reason: "channel" },
    ];
    for (const { args, reason } of cases) {
      const result = capture(() => invoke(args));
      expect(result.value).toEqual({ exit: 2, stdout: "", stderr: `Refused: ${reason}.\n` });
      expect(openedPaths(result.events)).toEqual([]);
      expect(existsSync(ledger)).toBe(false);
    }
  });

  it("appends to an empty private ledger when the named limits file is absent", () => {
    writeFileSync(ledger, "", { mode: 0o600 });
    const identity = lstatSync(ledger);
    const result = capture(() => invoke(["--data-dir", area, "--spend", "0.6"]));
    const row = "UNKNOWN\tUNKNOWN\t0.6\tUNKNOWN\n";
    expect(result.value).toEqual({ exit: 0, stdout: "", stderr: "" });
    expect(readFileSync(ledger, "utf8")).toBe(row);
    expect(openedPaths(result.events)).toEqual([ledger, ledger]);
    expect(dataTransfers(result.events)).toEqual([["writeSync", expect.any(Number), Buffer.from(row)]]);
    expect(lstatSync(ledger).ino).toBe(identity.ino);
  });

  it("refuses a new file when the entry and descriptor device or inode differ", () => {
    for (const key of ["dev", "ino"] as const) {
      trace.hooks.set("lstatSync", ([path], original) => {
        const value = original() as Record<string, bigint> | undefined;
        return path === ledger && value ? withMetadata(value, { [key]: value[key]! + 1n }) : value;
      });
      const result = capture(() => invoke(["--data-dir", area]));
      expect(result.value).toEqual({ exit: 2, stdout: "", stderr: "Refused: file identity.\n" });
      expect(dataTransfers(result.events)).toEqual([]);
      expect(readFileSync(ledger, "utf8")).toBe("");
      rmSync(ledger);
    }
  });

  it("refuses a descriptor or entry with an unexpected link count, before data transfer", () => {
    for (const operation of ["fstatSync", "lstatSync"]) {
      trace.hooks.clear();
      trace.hooks.set(operation, (args, original) => {
        const value = original();
        return operation === "fstatSync" || args[0] === ledger ? withMetadata(value, { nlink: 2n }) : value;
      });
      const result = capture(() => invoke(["--data-dir", area]));
      expect(result.value).toEqual({ exit: 2, stdout: "", stderr: "Refused: file identity.\n" });
      expect(dataTransfers(result.events)).toEqual([]);
      expect(readFileSync(ledger, "utf8")).toBe("");
      rmSync(ledger);
    }
  });

  it("refuses when matching descriptor and entry identities differ from the earlier snapshot", () => {
    writeFileSync(ledger, previous, { mode: 0o600 });
    let first = true;
    trace.hooks.set("lstatSync", ([path], original) => {
      const value = original() as { ino: bigint };
      if (path !== ledger || !first) return value;
      first = false;
      return withMetadata(value, { ino: value.ino + 1n });
    });
    const result = capture(() => invoke(["--data-dir", area]));
    expect(result.value).toEqual({ exit: 2, stdout: "", stderr: "Refused: file identity.\n" });
    expect(dataTransfers(result.events)).toEqual([]);
    expect(readFileSync(ledger, "utf8")).toBe(previous);
  });

  it("rejects a synthetic physical parent change before open or before any data transfer", () => {
    for (const [mismatchAt, opened] of [[2, []], [3, []], [4, []], [5, [ledger]]] as const) {
      let calls = 0;
      trace.hooks.set("realpathSync", ([path], original) =>
        path === area && ++calls === mismatchAt ? join(area, "synthetic-other-parent") : original());
      const result = capture(() => invoke(["--data-dir", area]));
      expect(result.value).toEqual({ exit: 2, stdout: "", stderr: "Refused: data directory.\n" });
      expect(openedPaths(result.events)).toEqual(opened);
      expect(dataTransfers(result.events)).toEqual([]);
      if (existsSync(ledger)) {
        expect(readFileSync(ledger, "utf8")).toBe("");
        rmSync(ledger);
      }
    }
  });

  it("refuses aliases to the private data directory before any file opens", () => {
    const directory = join(area, "private-directory");
    const alias = join(area, "directory-alias");
    mkdirSync(directory);
    symlinkSync(directory, alias, "dir");
    mkdirSync(join(directory, "nested"));
    for (const path of [alias, join(alias, "nested")]) {
      const result = capture(() => invoke(["--data-dir", path]));
      expect(result.value).toEqual({ exit: 2, stdout: "", stderr: "Refused: data directory.\n" });
      expect(openedPaths(result.events)).toEqual([]);
    }
    expect(existsSync(join(directory, "purchase-ledger.txt"))).toBe(false);
    expect(existsSync(join(directory, "nested", "purchase-ledger.txt"))).toBe(false);
  });

  it("rejects a free ledger path and keeps every project marker and reader-root refusal pre-open", () => {
    const distinct = capture(() => invoke(["--ledger", limits]));
    expect(distinct.value).toEqual({ exit: 2, stdout: "", stderr: "Refused: arguments.\n" });
    expect(openedPaths(distinct.events)).toEqual([]);
    for (const marker of [".git", join("observatory", "package.json")]) {
      const dir = join(area, "marker-root");
      mkdirSync(join(dir, "observatory"), { recursive: true });
      writeFileSync(join(dir, marker), "inert");
      const result = capture(() => invoke(["--data-dir", dir]));
      expect(result.value.exit).toBe(2);
      expect(openedPaths(result.events)).toEqual([]);
      rmSync(dir, { recursive: true });
    }
    trace.hooks.set("existsSync", () => false);
    trace.hooks.set("openSync", () => { throw Error("test guard blocks file access"); });
    const insideReader = fileURLToPath(new URL("../", import.meta.url));
    const reader = capture(() => invoke(["--data-dir", insideReader]));
    expect(reader.value).toEqual({ exit: 2, stdout: "", stderr: "Refused: data directory.\n" });
    expect(openedPaths(reader.events)).toEqual([]);
  });

  it("refuses linked and nonprivate ledgers before opening them", () => {
    const other = join(area, "second-name");
    writeFileSync(ledger, previous, { mode: 0o600 });
    linkSync(ledger, other);
    const linked = capture(() => invoke(["--data-dir", area]));
    expect(linked.value.exit).toBe(2);
    expect(openedPaths(linked.events)).toEqual([]);
    rmSync(ledger);
    writeFileSync(ledger, previous, { mode: 0o640 });
    const exposed = capture(() => invoke(["--data-dir", area]));
    expect(exposed.value.exit).toBe(2);
    expect(openedPaths(exposed.events)).toEqual([]);
    expect(readFileSync(ledger, "utf8")).toBe(previous);
  });

  it("refuses a nonprivate created descriptor and detects a positive short write", () => {
    trace.hooks.set("fstatSync", (_args, original) => {
      const value = original() as { mode: bigint };
      return withMetadata(value, { mode: value.mode | 0o040n });
    });
    const mode = capture(() => invoke(["--data-dir", area]));
    expect(mode.value).toEqual({ exit: 2, stdout: "", stderr: "Refused: ledger file.\n" });
    expect(dataTransfers(mode.events)).toEqual([]);
    expect(readFileSync(ledger, "utf8")).toBe("");
    rmSync(ledger);
    trace.hooks.clear();
    trace.hooks.set("writeSync", ([, bytes]) => (bytes as Buffer).length - 1);
    const partial = capture(() => invoke(["--data-dir", area]));
    expect(partial.value).toEqual({ exit: 2, stdout: "", stderr: "Refused: ledger write.\n" });
    expect(dataTransfers(partial.events)).toHaveLength(1);
    expect(readFileSync(ledger, "utf8")).toBe("");
  });
});

describe("saved limits byte cap", () => {
  const cap = 65_536;

  it("rejects an oversized file before opening it and accepts exactly the cap", () => {
    writeFileSync(limits, floor.padEnd(cap + 1, " "));
    const refused = capture(() => invoke(["--data-dir", area]));
    expect(refused.value).toEqual({ exit: 2, stdout: "", stderr: "Refused: saved JSON file rejected by bounded loader.\n" });
    expect(openedPaths(refused.events)).toEqual([]);
    expect(existsSync(ledger)).toBe(false);

    writeFileSync(limits, floor.padEnd(cap, " "));
    const accepted = capture(() => invoke(["--data-dir", area, "--spend", "0.6"]));
    expect(accepted.value.exit).toBe(0);
    expect(openedPaths(accepted.events)).toEqual([limits, ledger]);
    const reads = accepted.events.filter(([name]) => name === "readSync");
    expect(reads.map(([, , , , length]) => length)).toEqual([cap]);
    expect(readFileSync(ledger, "utf8")).toBe("UNKNOWN\tUNKNOWN\t0.6\tFLOOR MET GRANT UNKNOWN\n");
  });

  it("refuses limits growth after open without reading past the cap or parsing a prefix", () => {
    writeFileSync(limits, floor.padEnd(cap, " "));
    const parser = vi.spyOn(integers, "parseExactJSON");
    for (const [growthAt, readsExpected] of [[1, []], [2, [cap]]] as const) {
      let checks = 0;
      trace.hooks.set("fstatSync", (_args, original) => {
        const actual = original();
        return ++checks === growthAt ? withMetadata(actual, { size: BigInt(cap + 1) }) : actual;
      });
      const refused = capture(() => invoke(["--data-dir", area]));
      expect(refused.value).toEqual({ exit: 2, stdout: "", stderr: "Refused: saved JSON file rejected by bounded loader.\n" });
      expect(openedPaths(refused.events)).toEqual([limits]);
      expect(refused.events.filter(([name]) => name === "readSync").map(([, , , , length]) => length))
        .toEqual(readsExpected);
      expect(parser).not.toHaveBeenCalled();
      expect(existsSync(ledger)).toBe(false);
    }
  });
});

function deliverLimitsInChunks(firstChunk: number) {
  const input = Buffer.from(floor);
  writeFileSync(limits, input);
  trace.hooks.set("readSync", ([, bytes, offset, length, position]) => {
    const start = Number(position);
    const cap = start === 0 ? firstChunk : input.length;
    const count = Math.min(Number(length), cap, input.length - start);
    return input.copy(bytes as Buffer, Number(offset), start, start + count);
  });
}

function readPositions(events: [string, ...unknown[]][]) {
  return events.filter(([op]) => op === "readSync").map(([, , , offset, , position]) => [offset, position]);
}

describe("saved limits reads and ledger directory boundaries", () => {
  const metRow = "UNKNOWN\tUNKNOWN\t0.6\tFLOOR MET GRANT UNKNOWN\n";

  it("refuses a free ledger flag even when the data directory is valid", () => {
    const other = join(area, "unrelated.tsv");
    const result = capture(() => invoke(["--data-dir", area, "--ledger", other]));
    expect(result.value).toEqual({ exit: 2, stdout: "", stderr: "Refused: arguments.\n" });
    expect(openedPaths(result.events)).toEqual([]);
    expect(existsSync(ledger)).toBe(false);
    expect(existsSync(other)).toBe(false);
  });

  it("continues after a short positive read and uses the complete limits body", () => {
    deliverLimitsInChunks(13);
    const result = capture(() => invoke(["--data-dir", area, "--spend", "0.6"]));
    expect(readPositions(result.events)).toContainEqual([13, 13]);
    expect(result.value).toEqual({ exit: 0, stdout: "", stderr: "" });
    expect(readFileSync(ledger, "utf8")).toBe(metRow);
  });

  it("places each limits chunk after the preceding bytes before parsing", () => {
    deliverLimitsInChunks(19);
    const parser = vi.spyOn(integers, "parseExactJSON");
    const result = capture(() => invoke(["--data-dir", area, "--spend", "0.6"]));
    expect(readPositions(result.events).slice(0, 2)).toEqual([[0, 0], [19, 19]]);
    expect(parser).toHaveBeenCalledWith(floor, { preserveNumberText: true });
    expect(result.value.exit).toBe(0);
    expect(readFileSync(ledger, "utf8")).toBe(metRow);
  });

  it("continues when the first limits read transfers exactly one byte", () => {
    deliverLimitsInChunks(1);
    const result = capture(() => invoke(["--data-dir", area, "--spend", "0.6"]));
    expect(readPositions(result.events)).toContainEqual([1, 1]);
    expect(result.value).toEqual({ exit: 0, stdout: "", stderr: "" });
    expect(readFileSync(ledger, "utf8")).toBe(metRow);
  });

  it("refuses when descriptor size shrinks after a complete limits read", () => {
    writeFileSync(limits, floor);
    const parser = vi.spyOn(integers, "parseExactJSON");
    let checks = 0;
    trace.hooks.set("fstatSync", (_args, original) => {
      const info = original() as { size: bigint };
      return ++checks === 2 ? withMetadata(info, { size: info.size - 1n }) : info;
    });
    const result = capture(() => invoke(["--data-dir", area]));
    expect(readPositions(result.events)).toEqual([[0, 0], [floor.length, floor.length]]);
    expect(result.value).toEqual({ exit: 2, stdout: "", stderr: "Refused: saved JSON file rejected by bounded loader.\n" });
    expect(openedPaths(result.events)).toEqual([limits]);
    expect(parser).not.toHaveBeenCalled();
    expect(existsSync(ledger)).toBe(false);

    trace.hooks.clear();
    let eofSent = false;
    trace.hooks.set("readSync", ([, bytes, offset, _len, position]) => {
      if (Number(position) > 0 || eofSent) return 0;
      eofSent = true;
      return Buffer.from(floor.slice(0, 5)).copy(bytes as Buffer, Number(offset));
    });
    const shortEof = capture(() => invoke(["--data-dir", area]));
    expect(shortEof.value).toEqual({ exit: 2, stdout: "", stderr: "Refused: saved JSON file rejected by bounded loader.\n" });
    expect(parser).not.toHaveBeenCalled();
    expect(existsSync(ledger)).toBe(false);
  });

  it("refuses a file supplied as the data directory before resolution or open", () => {
    const file = join(area, "synthetic-file");
    writeFileSync(file, "inert marker");
    const result = capture(() => invoke(["--data-dir", file]));
    expect(result.value).toEqual({ exit: 2, stdout: "", stderr: "Refused: data directory.\n" });
    expect(openedPaths(result.events)).toEqual([]);
    expect(result.events.filter(([op]) => op === "realpathSync")).toEqual([]);
    expect(readFileSync(file, "utf8")).toBe("inert marker");
  });

  it("refuses a data directory below each project marker before any open", () => {
    const parent = join(area, "parent");
    const child = join(parent, "data");
    for (const marker of [".git", "package.json", join("observatory", "package.json")]) {
      mkdirSync(join(parent, "observatory"), { recursive: true });
      mkdirSync(child);
      writeFileSync(join(parent, marker), "inert marker");
      const result = capture(() => invoke(["--data-dir", child]));
      expect(result.value).toEqual({ exit: 2, stdout: "", stderr: "Refused: data directory.\n" });
      expect(openedPaths(result.events)).toEqual([]);
      expect(existsSync(join(child, "purchase-ledger.txt"))).toBe(false);
      rmSync(parent, { recursive: true });
    }
  });

  it("refuses an unsafe tail position before issuing a read or opening the writer", () => {
    writeFileSync(ledger, previous, { mode: 0o600 });
    trace.hooks.set("fstatSync", (_args, original) =>
      withMetadata(original(), { size: 9007199254740993n }));
    trace.hooks.set("readSync", () => { throw Error("unexpected synthetic large-offset read"); });
    const result = capture(() => invoke(["--data-dir", area]));
    expect(openedPaths(result.events)).toEqual([ledger]);
    expect(dataTransfers(result.events)).toEqual([]);
    expect(result.value).toEqual({ exit: 2, stdout: "", stderr: "Refused: ledger tail.\n" });
    expect(readFileSync(ledger, "utf8")).toBe(previous);
  });
});
