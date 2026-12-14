import { lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runPurchaseLedger } from "../scripts/purchase-ledger.mjs";

const trace = vi.hoisted(() => ({
  opens: [] as unknown[],
  observe: false,
  directory: "",
  identity: "same" as "same" | "missing" | "different" | "stat error",
  changeAfterRead: false,
  failLedgerOpen: false,
}));
vi.mock("node:fs", async actual => {
  const fs = await actual<typeof import("node:fs")>();
  return {
    ...fs,
    openSync: (...args: Parameters<typeof fs.openSync>) => {
      if (trace.observe) {
        trace.opens.push(args[0]);
        if (trace.failLedgerOpen && args[0] === join(trace.directory, "purchase-ledger.txt")) {
          throw new Error(`synthetic-private-open-error ${String(args[0])}`);
        }
      }
      return fs.openSync(...args);
    },
    lstatSync: (...args: unknown[]) => {
      const current = Reflect.apply(fs.lstatSync, fs, args);
      if (!trace.observe || args[0] !== trace.directory || trace.identity === "same") return current;
      if (trace.identity === "missing") return undefined;
      if (trace.identity === "stat error") throw new Error("synthetic-private-stat-error");
      return Object.assign(Object.create(Object.getPrototypeOf(current)), current, { ino: current.ino + 1n });
    },
    readSync: (...args: unknown[]) => {
      const count = Reflect.apply(fs.readSync, fs, args);
      if (trace.observe && trace.changeAfterRead) trace.identity = "different";
      return count;
    },
  };
});

const fixture = readFileSync(new URL("fixtures/purchase-ledger-ideas/synthetic-input.json", import.meta.url), "utf8");
const token = "synthetic-private-ledger-boundary";
const digits = "8123456789".repeat(4);
const previous = "UNKNOWN\tUNKNOWN\tUNKNOWN\tUNKNOWN\n";
let area: string, ledger: string, limits: string;

beforeEach(() => {
  area = realpathSync(mkdtempSync(join(tmpdir(), "purchase-ledger-ideas-")));
  ledger = join(area, "purchase-ledger.txt");
  limits = join(area, "limits.json");
  trace.directory = area;
  trace.opens.length = 0;
  trace.identity = "same";
  trace.changeAfterRead = false;
  trace.failLedgerOpen = false;
});
afterEach(() => {
  trace.observe = false;
  rmSync(area, { recursive: true, force: true });
});

function snapshot() {
  return readdirSync(area).sort().map(name => {
    const full = join(area, name);
    const info = lstatSync(full);
    return { name, mode: info.mode, inode: info.ino, bytes: info.isFile() ? readFileSync(full) : undefined };
  });
}

function invoke(args: string[] = [], between?: () => void) {
  let stdout = "", stderr = "";
  trace.opens.length = 0;
  trace.observe = true;
  let status: number;
  try {
    status = runPurchaseLedger(["--data-dir", area, ...args],
      { write: (text: string) => { stdout += text; } },
      { write: (text: string) => { stderr += text; } }, between);
  } finally {
    trace.observe = false;
  }
  return { status, stdout, stderr };
}

function refusal(reason: string, args: string[] = [], between?: () => void) {
  const before = snapshot();
  const { status, stdout, stderr } = invoke(args, between);
  expect({ status, stdout, stderr }).toEqual({ status: 2, stdout: "", stderr: `Refused: ${reason}.\n` });
  for (const value of [token, digits, area, "synthetic-private-stat-error", "synthetic-private-open-error"]) {
    expect(stdout).not.toContain(value);
    expect(stderr).not.toContain(value);
  }
  expect(snapshot()).toEqual(before);
}

describe("offline purchase ledger refusals", () => {
  it("refuses a credential-shaped flag before opening any file", () => {
    writeFileSync(ledger, previous, { mode: 0o600 });
    refusal("arguments", ["--credential", token]);
    expect(trace.opens).toEqual([]);
  });

  it("refuses a repeated data directory before opening any file", () => {
    writeFileSync(ledger, previous, { mode: 0o600 });
    refusal("arguments", ["--data-dir", token]);
    expect(trace.opens).toEqual([]);
  });

  it("refuses a directory at the limits filename", () => {
    mkdirSync(limits);
    writeFileSync(ledger, previous, { mode: 0o600 });
    refusal("saved JSON file rejected by bounded loader");
    expect(trace.opens).toEqual([]);
  });

  it("refuses a directory or a nonprivate regular file at the ledger filename", () => {
    mkdirSync(ledger);
    refusal("ledger file");
    expect(trace.opens).toEqual([]);
    rmSync(ledger, { recursive: true });
    writeFileSync(ledger, previous, { mode: 0o640 });
    refusal("ledger file");
    expect(trace.opens).toEqual([]);
  });

  it("refuses malformed limits without printing the long numeric sentinel", () => {
    writeFileSync(limits, `{"private":${digits},"unfinished":`);
    writeFileSync(ledger, previous, { mode: 0o600 });
    refusal("limits");
    expect(trace.opens).toEqual([limits]);
    expect(readFileSync(ledger, "utf8")).toBe(previous);
  });

  it("refuses missing or different directory metadata before any ledger open", () => {
    writeFileSync(limits, fixture);
    // Model filesystem metadata responses in memory. No directory is removed or replaced.
    for (const identity of ["missing", "different", "different after limits"] as const) {
      trace.identity = "same";
      trace.changeAfterRead = false;
      refusal("data directory", [], () => {
        if (identity === "different after limits") trace.changeAfterRead = true;
        else trace.identity = identity;
      });
      expect(trace.opens).toEqual(identity === "different after limits" ? [limits] : []);
    }
  });

  it("refuses a directory metadata error before opening either file", () => {
    writeFileSync(limits, fixture);
    refusal("data directory", [], () => { trace.identity = "stat error"; });
    expect(trace.opens).toEqual([]);
  });

  it("omits a raw open error and path from the ledger refusal", () => {
    writeFileSync(ledger, previous, { mode: 0o600 });
    trace.failLedgerOpen = true;
    refusal("ledger file");
    expect(trace.opens).toEqual([ledger]);
  });

  it("refuses an unknown private flag name without echoing it or creating a ledger", () => {
    refusal("arguments", [`--${token}`, digits]);
    expect(trace.opens).toEqual([]);
  });
});
