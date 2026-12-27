import {
  existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync,
} from "node:fs";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as faucet from "../scripts/faucet-limits.mjs";
import { runPurchaseLedger } from "../scripts/purchase-ledger.mjs";

let area: string, ledger: string, limits: string;
const validChannel = "0x" + "ab".repeat(32);
const bannedChannel = "0x" + "cd".repeat(32);
const fixture = {
  claimService: { genesisHash: bannedChannel, rpc: "synthetic-rpc" },
  faucet: {
    signer: "synthetic-faucet-signer",
    balanceFlop: "synthetic-balance",
    minBalanceFlop: "synthetic-min-balance",
    dailyCap: { limitFlop: "synthetic-limit", usedFlop: "synthetic-used", remainingFlop: "synthetic-remaining" },
    agent: {
      minimumRefillSpendFlop: "0.425",
      refillFlop: 37,
      refillSpendMultiplier: 61,
      rewardGuidance: "synthetic-guidance",
      pools: {
        ordinaryStarter: { limitFlop: "synthetic-ordinary-pool" },
        refill: { remainingFlop: "synthetic-refill-pool", nextFreeAt: null },
        chatStarter: { usedFlop: "synthetic-chat-pool" },
      },
      chatStarter: { sitekey: "synthetic-sitekey" },
    },
  },
  sponsor: {
    miner: {
      signer: "synthetic-miner-signer",
      spendableFlop: "synthetic-miner-spendable",
      dailyStakeBudget: { limitFlop: "synthetic-miner-budget" },
      automatic: { stakeAtRisk: { usedFlop: "synthetic-miner-risk" } },
    },
    validator: {
      signer: "synthetic-validator-signer",
      spendableFlop: "synthetic-validator-spendable",
      dailyStakeBudget: { usedFlop: "synthetic-validator-budget" },
    },
  },
};

beforeEach(() => {
  area = realpathSync(mkdtempSync(join(tmpdir(), "purchase-ledger-")));
  ledger = join(area, "purchase-ledger.txt");
  limits = join(area, "limits.json");
  writeFileSync(limits, JSON.stringify(fixture));
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(area, { recursive: true, force: true });
});

function run(args: string[]) {
  let stdout = "", stderr = "";
  const exit = runPurchaseLedger(
    args,
    { write: (text: string) => { stdout += text; } },
    { write: (text: string) => { stderr += text; } },
  );
  return { exit, stdout, stderr };
}

function assertPrivate(value: unknown, contents: string[], path = "") {
  if (value !== null && typeof value === "object") {
    for (const [name, part] of Object.entries(value)) {
      assertPrivate(part, contents, path ? path + "." + name : name);
    }
  } else if (typeof value === "string" && (value.startsWith("synthetic-") || value === bannedChannel)) {
    if (contents.some(content => content.includes(value))) throw Error("private field in output: " + path);
  }
}

describe("private offline purchase ledger", () => {
  it("appends when spend is omitted, empty or UNKNOWN without calling the reader", () => {
    const reader = vi.spyOn(faucet, "renderFaucetLimits");
    const initial = "UNKNOWN\tUNKNOWN\tUNKNOWN\tUNKNOWN\n";
    for (const [index, spend] of [[], ["--spend", ""], ["--spend", "UNKNOWN"]].entries()) {
      expect(run(["--data-dir", area, ...spend])).toEqual({ exit: 0, stdout: "", stderr: "" });
      expect(readFileSync(ledger, "utf8")).toBe(initial.repeat(index + 1));
    }
    expect(reader).not.toHaveBeenCalled();
  });

  it("keeps earlier bytes and writes exact blocks, spend and reader text", () => {
    const block = "8".repeat(311);
    expect(run(["--data-dir", area, "--settlement-block", block,
      "--channel", validChannel, "--spend", "0.424"])).toEqual({ exit: 0, stdout: "", stderr: "" });
    const first = `${block}\t${validChannel}\t0.424\tFLOOR SHORT SHORTFALL 0.001 GRANT UNKNOWN\n`;
    expect(readFileSync(ledger, "utf8")).toBe(first);
    expect(run(["--data-dir", area, "--spend", "0"]).exit).toBe(0);
    expect(readFileSync(ledger, "utf8")).toBe(first + "UNKNOWN\tUNKNOWN\t0\tFLOOR SHORT SHORTFALL 0.425 GRANT UNKNOWN\n");
    rmSync(limits);
    expect(run(["--data-dir", area, "--spend", "0.123456789012345678"]).exit).toBe(0);
    expect(readFileSync(ledger, "utf8"))
      .toBe(first + "UNKNOWN\tUNKNOWN\t0\tFLOOR SHORT SHORTFALL 0.425 GRANT UNKNOWN\n" +
        "UNKNOWN\tUNKNOWN\t0.123456789012345678\tUNKNOWN\n");
  });

  it("keeps every ledger line, stdout and stderr free of restricted values", () => {
    const before = readFileSync(limits, "utf8");
    for (const spend of ["0.6", "0.424", "UNKNOWN"]) {
      const result = run(["--data-dir", area, "--spend", spend]);
      const stored = readFileSync(ledger, "utf8");
      assertPrivate(fixture, [stored, result.stdout, result.stderr]);
      expect(result).toEqual({ exit: 0, stdout: "", stderr: "" });
    }
    const stored = readFileSync(ledger, "utf8");
    const malformedChannel = "synthetic-invalid-channel-\t";
    for (const [field, value] of [["--channel", bannedChannel], ["--channel", malformedChannel],
      ["--channel", "UNKNOWN"], ["--channel", validChannel.toUpperCase()], ["--spend", "synthetic-invalid-spend"],
      ["--settlement-block", "synthetic-invalid-block"]]) {
      const result = run(["--data-dir", area, field!, value!]);
      const after = readFileSync(ledger, "utf8");
      assertPrivate(fixture, [after, result.stdout, result.stderr]);
      if (result.stdout.includes(value!) || result.stderr.includes(value!)) throw Error("refused value in output: " + field);
      expect(result.exit).toBe(2);
      expect(result.stdout).toBe("");
      expect(after).toBe(stored);
    }
    expect(readFileSync(limits, "utf8")).toBe(before);
  });

  it("refuses a restricted exact numeric value and a valid-shaped channel anywhere in the limits pools", () => {
    const spend = "0.123456789012345678";
    const inputs = JSON.stringify(fixture)
      .replace('"synthetic-validator-budget"', "9007199254740993")
      .replace('"synthetic-ordinary-pool"', JSON.stringify(validChannel))
      .replace('"synthetic-used"', spend);
    writeFileSync(limits, inputs);
    for (const args of [["--settlement-block", "9007199254740993"], ["--channel", validChannel], ["--spend", spend]]) {
      const result = run(["--data-dir", area, ...args]);
      if ((result.stdout + result.stderr).includes(args[1]!)) throw Error("blocked field echoed: " + args[0]);
      expect(result.exit).toBe(2);
      expect(existsSync(ledger)).toBe(false);
    }
  });

  it("refuses physically contained ledger paths and aliases without writing", () => {
    const root = fileURLToPath(new URL("../../", import.meta.url));
    const inside = root;
    const exportDir = join(area, "known-export");
    mkdirSync(exportDir);
    writeFileSync(join(exportDir, "package.json"), '{"name":"flop-observatory"}');
    const alias = join(area, "alias");
    symlinkSync(exportDir, alias, "dir");
    const externalExport = join(area, "custom-export");
    mkdirSync(externalExport);
    for (const args of [
      [inside],
      [alias],
      [exportDir],
      [externalExport, "--export-root", externalExport],
    ]) {
      expect(run(["--data-dir", ...args]).exit).toBe(2);
      expect(existsSync(join(args[0]!, "purchase-ledger.txt"))).toBe(false);
    }
    const destination = join(area, "original");
    writeFileSync(destination, "keep\n");
    symlinkSync(destination, ledger);
    expect(run(["--data-dir", area]).exit).toBe(2);
    rmSync(ledger);
    linkSync(destination, ledger);
    expect(run(["--data-dir", area]).exit).toBe(2);
    expect(readFileSync(destination, "utf8")).toBe("keep\n");
  });

  it("distinguishes malformed inputs and guards an incomplete prior line", () => {
    for (const [flag, bad] of [
      ["--settlement-block", "-1"], ["--settlement-block", "1e3"], ["--settlement-block", "1.5"],
      ["--channel", ""], ["--channel", validChannel + "\n"], ["--spend", "-1"], ["--spend", "0.1234567890123456789"],
    ]) expect(run(["--data-dir", area, flag!, bad!]).exit).toBe(2);
    expect(existsSync(ledger)).toBe(false);
    writeFileSync(limits, "{");
    expect(run(["--data-dir", area, "--spend", "1"])).toEqual({
      exit: 2, stdout: "", stderr: "Refused: limits.\n",
    });
    expect(existsSync(ledger)).toBe(false);
    rmSync(limits);
    writeFileSync(ledger, "tail", { mode: 0o600 });
    expect(run(["--data-dir", area])).toEqual({ exit: 2, stdout: "", stderr: "Refused: ledger tail.\n" });
    expect(readFileSync(ledger, "utf8")).toBe("tail");
  });

  it("exercises every refill outcome using only offline code", () => {
    for (const [body, expected] of [
      ['{"faucet":{"agent":{"minimumRefillSpendFlop":"0.425"}}}', "FLOOR MET GRANT UNKNOWN"],
      ["{}", "UNKNOWN minimum missing GRANT UNKNOWN"],
      ['{"faucet":{"agent":{"minimumRefillSpendFlop":0.425}}}', "UNKNOWN minimum unparsed GRANT UNKNOWN"],
    ]) {
      writeFileSync(limits, body!);
      expect(run(["--data-dir", area, "--spend", "1"]).exit).toBe(0);
      expect(readFileSync(ledger, "utf8").endsWith(`UNKNOWN\tUNKNOWN\t1\t${expected}\n`)).toBe(true);
    }
    const script = readFileSync(resolve(fileURLToPath(new URL("../scripts/purchase-ledger.mjs", import.meta.url))), "utf8");
    expect([...script.matchAll(/ from "([^"]+)";/g)].map(match => match[1])).toEqual([
      "node:fs", "node:path", "node:url", "./bounded-json.mjs", "./exact-integer-json.mjs", "./faucet-limits.mjs", "./is-main.mjs",
    ]);
    expect(script).not.toMatch(/\b(?:fetch|WebSocket)\s*\(|https?:\/\/|@flop-labs|import\s*\(|flopstar/);
  });
});

describe("directory identity, export root and private withholding hardening", () => {
  const cjsRequire = createRequire(import.meta.url);

  function callWithHook(args: string[], between?: () => void) {
    let stdout = "", stderr = "";
    const exit = between === undefined
      ? runPurchaseLedger(args,
          { write: (text: string) => { stdout += text; } },
          { write: (text: string) => { stderr += text; } })
      : runPurchaseLedger(args,
          { write: (text: string) => { stdout += text; } },
          { write: (text: string) => { stderr += text; } },
          between);
    return { exit, stdout, stderr };
  }

  it("refuses project markers added in the data directory after the initial check before reading limits", () => {
    const dir = join(area, "marker-leaf-dir");
    mkdirSync(dir, { mode: 0o700 });
    expect(callWithHook(["--data-dir", dir, "--spend", "1.25"], () => {
      writeFileSync(join(dir, "package.json"), "{}\n");
      mkdirSync(join(dir, ".git"));
    })).toEqual({ exit: 2, stdout: "", stderr: "Refused: data directory.\n" });
    expect(existsSync(join(dir, "purchase-ledger.txt"))).toBe(false);

    const preLimitsDir = join(area, "marker-pre-limits");
    mkdirSync(join(preLimitsDir, "limits.json"), { recursive: true, mode: 0o700 });
    expect(callWithHook(["--data-dir", preLimitsDir, "--spend", "1.25"], () => {
      mkdirSync(join(preLimitsDir, ".git"));
    })).toEqual({ exit: 2, stdout: "", stderr: "Refused: data directory.\n" });
  });

  it("refuses a project marker added in an ancestor directory after the initial check", () => {
    const parent = join(area, "marker-ancestor-parent");
    const leaf = join(parent, "leaf");
    mkdirSync(leaf, { recursive: true, mode: 0o700 });
    expect(callWithHook(["--data-dir", leaf, "--spend", "1.25"], () => {
      writeFileSync(join(parent, "package.json"), "{}\n");
    })).toEqual({ exit: 2, stdout: "", stderr: "Refused: data directory.\n" });
    expect(existsSync(join(leaf, "purchase-ledger.txt"))).toBe(false);
  });

  it("refuses a nested observatory package marker added after the initial check", () => {
    const dir = join(area, "marker-nested-obs");
    mkdirSync(dir, { mode: 0o700 });
    expect(callWithHook(["--data-dir", dir, "--spend", "1.25"], () => {
      mkdirSync(join(dir, "observatory"), { mode: 0o700 });
      writeFileSync(join(dir, "observatory", "package.json"), "{}\n");
    })).toEqual({ exit: 2, stdout: "", stderr: "Refused: data directory.\n" });
    expect(existsSync(join(dir, "purchase-ledger.txt"))).toBe(false);
  });

  it("refuses an ancestor symlink replacement with saved limits as data directory rather than limits", () => {
    const parent = join(area, "anc-limits-parent");
    const leaf = join(parent, "leaf");
    const moved = join(area, "anc-limits-moved");
    mkdirSync(leaf, { recursive: true, mode: 0o700 });
    writeFileSync(join(leaf, "limits.json"), '{"faucet":{"agent":{"minimumRefillSpendFlop":"1.00"}}}\n');
    expect(callWithHook(["--data-dir", leaf, "--spend", "2.00"], () => {
      renameSync(parent, moved);
      symlinkSync(moved, parent);
    })).toEqual({ exit: 2, stdout: "", stderr: "Refused: data directory.\n" });
    expect(existsSync(join(moved, "leaf", "purchase-ledger.txt"))).toBe(false);

    const midParent = join(area, "anc-mid-parent");
    const midLeaf = join(midParent, "leaf");
    const midMoved = join(area, "anc-mid-moved");
    mkdirSync(midLeaf, { recursive: true, mode: 0o700 });
    writeFileSync(join(midLeaf, "limits.json"), '{"faucet":{"agent":{"minimumRefillSpendFlop":"1.00"}}}\n');
    const fsMutable = cjsRequire("node:fs") as { lstatSync: typeof lstatSync };
    const origLstat = fsMutable.lstatSync;
    let swapped = false;
    fsMutable.lstatSync = ((path: Parameters<typeof lstatSync>[0], opts?: Parameters<typeof lstatSync>[1]) => {
      const st = origLstat(path, opts as never);
      if (!swapped && String(path) === join(midLeaf, "limits.json")) {
        swapped = true;
        renameSync(midParent, midMoved);
        symlinkSync(midMoved, midParent);
      }
      return st;
    }) as typeof lstatSync;
    syncBuiltinESMExports();
    try {
      expect(callWithHook(["--data-dir", midLeaf, "--spend", "2.00"]))
        .toEqual({ exit: 2, stdout: "", stderr: "Refused: data directory.\n" });
    } finally {
      fsMutable.lstatSync = origLstat;
      syncBuiltinESMExports();
    }
  });

  it("refuses an ancestor symlink replacement without saved limits as data directory rather than file identity", () => {
    const parent = join(area, "anc-nolimits-parent");
    const leaf = join(parent, "leaf");
    const moved = join(area, "anc-nolimits-moved");
    mkdirSync(leaf, { recursive: true, mode: 0o700 });
    expect(callWithHook(["--data-dir", leaf, "--spend", "2.00"], () => {
      renameSync(parent, moved);
      symlinkSync(moved, parent);
    })).toEqual({ exit: 2, stdout: "", stderr: "Refused: data directory.\n" });
    expect(existsSync(join(moved, "leaf", "purchase-ledger.txt"))).toBe(false);
  });

  it("refuses real directory replacement before, during and after ledger open without writing any row", () => {
    const fsMutable = cjsRequire("node:fs") as {
      lstatSync: typeof lstatSync;
      openSync: typeof openSync;
      readSync: typeof readSync;
    };

    // Subcase 1: directory replaced right after 3rd lstatSync(dir).
    const thirdDir = join(area, "swap-third-lstat");
    const thirdAside = join(area, "swap-third-aside");
    mkdirSync(thirdDir, { mode: 0o700 });
    writeFileSync(join(thirdDir, "limits.json"), '{"faucet":{"agent":{"minimumRefillSpendFlop":"1.00"}}}\n');
    const origLstat = fsMutable.lstatSync;
    const origOpen = fsMutable.openSync;
    let hits = 0;
    let ledgerOpens = 0;
    fsMutable.lstatSync = ((path: Parameters<typeof lstatSync>[0], opts?: Parameters<typeof lstatSync>[1]) => {
      const st = origLstat(path, opts as never);
      if (String(path) === thirdDir) {
        hits += 1;
        if (hits === 3) {
          renameSync(thirdDir, thirdAside);
          mkdirSync(thirdDir, { mode: 0o700 });
          writeFileSync(join(thirdDir, "package.json"), "{}\n");
        }
      }
      return st;
    }) as typeof lstatSync;
    fsMutable.openSync = ((...openArgs: Parameters<typeof openSync>) => {
      if (String(openArgs[0]) === join(thirdDir, "purchase-ledger.txt")) ledgerOpens += 1;
      return origOpen(...openArgs);
    }) as typeof openSync;
    syncBuiltinESMExports();
    try {
      expect(callWithHook(["--data-dir", thirdDir, "--spend", "1.50"]))
        .toEqual({ exit: 2, stdout: "", stderr: "Refused: data directory.\n" });
    } finally {
      fsMutable.lstatSync = origLstat;
      fsMutable.openSync = origOpen;
      syncBuiltinESMExports();
    }
    expect(ledgerOpens).toBe(0);
    expect(existsSync(join(thirdDir, "purchase-ledger.txt"))).toBe(false);

    // Subcase 2: directory changed during limits read while an invalid-mode ledger sits at ledger path.
    const postReadDir = join(area, "swap-post-read");
    mkdirSync(postReadDir, { mode: 0o700 });
    writeFileSync(join(postReadDir, "limits.json"), '{"faucet":{"agent":{"minimumRefillSpendFlop":"1.00"}}}\n');
    writeFileSync(join(postReadDir, "purchase-ledger.txt"), "UNKNOWN\tUNKNOWN\tUNKNOWN\tUNKNOWN\n", { mode: 0o644 });
    const origRead = fsMutable.readSync;
    let marked = false;
    fsMutable.readSync = ((...readArgs: Parameters<typeof readSync>) => {
      const n = origRead(...readArgs);
      if (!marked) {
        marked = true;
        writeFileSync(join(postReadDir, "package.json"), "{}\n");
      }
      return n;
    }) as typeof readSync;
    syncBuiltinESMExports();
    try {
      expect(callWithHook(["--data-dir", postReadDir, "--spend", "1.50"]))
        .toEqual({ exit: 2, stdout: "", stderr: "Refused: data directory.\n" });
    } finally {
      fsMutable.readSync = origRead;
      syncBuiltinESMExports();
    }

    // Subcase 3: pre-open check inside openChecked catches a swap right after appendLine's initial fileInfo(ledger).
    const preOpenDir = join(area, "swap-pre-open");
    const preOpenAside = join(area, "swap-pre-open-aside");
    mkdirSync(preOpenDir, { mode: 0o700 });
    let preOpenLedgerCalls = 0;
    let swappedBeforeOpen = false;
    fsMutable.lstatSync = ((path: Parameters<typeof lstatSync>[0], opts?: Parameters<typeof lstatSync>[1]) => {
      const st = origLstat(path, opts as never);
      if (!swappedBeforeOpen && String(path) === join(preOpenDir, "purchase-ledger.txt")) {
        swappedBeforeOpen = true;
        renameSync(preOpenDir, preOpenAside);
        mkdirSync(preOpenDir, { mode: 0o700 });
      }
      return st;
    }) as typeof lstatSync;
    fsMutable.openSync = ((...openArgs: Parameters<typeof openSync>) => {
      if (String(openArgs[0]) === join(preOpenDir, "purchase-ledger.txt")) preOpenLedgerCalls += 1;
      return origOpen(...openArgs);
    }) as typeof openSync;
    syncBuiltinESMExports();
    try {
      expect(callWithHook(["--data-dir", preOpenDir, "--spend", "1.50"]))
        .toEqual({ exit: 2, stdout: "", stderr: "Refused: data directory.\n" });
    } finally {
      fsMutable.lstatSync = origLstat;
      fsMutable.openSync = origOpen;
      syncBuiltinESMExports();
    }
    expect(preOpenLedgerCalls).toBe(0);
    expect(existsSync(join(preOpenDir, "purchase-ledger.txt"))).toBe(false);

    // Subcase 4: post-open check inside openChecked catches a swap between pre-open check and openSync before any writeSync.
    const duringCreateDir = join(area, "swap-during-create");
    const duringCreateAside = join(area, "swap-during-create-aside");
    mkdirSync(duringCreateDir, { mode: 0o700 });
    fsMutable.openSync = ((...openArgs: Parameters<typeof openSync>) => {
      if (String(openArgs[0]) === join(duringCreateDir, "purchase-ledger.txt")) {
        renameSync(duringCreateDir, duringCreateAside);
        mkdirSync(duringCreateDir, { mode: 0o700 });
      }
      return origOpen(...openArgs);
    }) as typeof openSync;
    syncBuiltinESMExports();
    try {
      expect(callWithHook(["--data-dir", duringCreateDir, "--spend", "1.50"]))
        .toEqual({ exit: 2, stdout: "", stderr: "Refused: data directory.\n" });
    } finally {
      fsMutable.openSync = origOpen;
      syncBuiltinESMExports();
    }
    expect(readFileSync(join(duringCreateDir, "purchase-ledger.txt"), "utf8")).toBe("");
    expect(existsSync(join(duringCreateAside, "purchase-ledger.txt"))).toBe(false);

    // Subcase 5: missing directory right at openSync is classified as data directory rather than ledger file.
    const enoentDir = join(area, "swap-open-enoent");
    const enoentAside = join(area, "swap-open-enoent-aside");
    mkdirSync(enoentDir, { mode: 0o700 });
    writeFileSync(join(enoentDir, "purchase-ledger.txt"), "UNKNOWN\tUNKNOWN\tUNKNOWN\tUNKNOWN\n", { mode: 0o600 });
    let threwEnoent = false;
    fsMutable.openSync = ((...openArgs: Parameters<typeof openSync>) => {
      if (!threwEnoent && String(openArgs[0]) === join(enoentDir, "purchase-ledger.txt")) {
        threwEnoent = true;
        renameSync(enoentDir, enoentAside);
      }
      return origOpen(...openArgs);
    }) as typeof openSync;
    syncBuiltinESMExports();
    try {
      expect(callWithHook(["--data-dir", enoentDir, "--spend", "1.50"]))
        .toEqual({ exit: 2, stdout: "", stderr: "Refused: data directory.\n" });
    } finally {
      fsMutable.openSync = origOpen;
      syncBuiltinESMExports();
    }
  });

  it("refuses a missing or non-directory export root as data directory while accepting a disjoint export root", () => {
    const dir = join(area, "export-check-dir");
    const fileRoot = join(area, "export-file-root");
    const disjointExport = join(area, "export-disjoint");
    mkdirSync(dir, { mode: 0o700 });
    writeFileSync(fileRoot, "not-a-directory\n");
    mkdirSync(disjointExport, { mode: 0o700 });

    expect(callWithHook(["--data-dir", dir, "--export-root", join(area, "missing-export-root")]))
      .toEqual({ exit: 2, stdout: "", stderr: "Refused: data directory.\n" });
    expect(callWithHook(["--data-dir", dir, "--export-root", fileRoot]))
      .toEqual({ exit: 2, stdout: "", stderr: "Refused: data directory.\n" });
    expect(existsSync(join(dir, "purchase-ledger.txt"))).toBe(false);

    expect(callWithHook(["--data-dir", dir, "--export-root", disjointExport, "--spend", "1.00"]))
      .toEqual({ exit: 0, stdout: "", stderr: "" });
  });

  it("refuses an empty export root as arguments rather than resolving it to the working directory", () => {
    const dir = join(area, "export-empty-dir");
    mkdirSync(dir, { mode: 0o700 });
    expect(callWithHook(["--data-dir", dir, "--export-root", ""]))
      .toEqual({ exit: 2, stdout: "", stderr: "Refused: arguments.\n" });
    expect(existsSync(join(dir, "purchase-ledger.txt"))).toBe(false);
  });

  it("refuses a throwing fourth callback as callback and malformed argument shapes as arguments rather than ledger file", () => {
    const dir = join(area, "callback-args-dir");
    mkdirSync(dir, { mode: 0o700 });
    expect(callWithHook(["--data-dir", dir, "--spend", "1.00"], () => {
      throw new TypeError("synthetic-private-callback-error");
    })).toEqual({ exit: 2, stdout: "", stderr: "Refused: callback.\n" });
    expect(existsSync(join(dir, "purchase-ledger.txt"))).toBe(false);

    let errNonFn = "";
    expect(runPurchaseLedger(["--data-dir", dir], { write() {} }, { write: (s: string) => { errNonFn += s; } },
      "not-a-function" as unknown as () => void)).toBe(2);
    expect(errNonFn).toBe("Refused: arguments.\n");

    let errNonArray = "";
    expect(runPurchaseLedger({ length: 2, 0: "--data-dir", 1: dir } as unknown as string[],
      { write() {} }, { write: (s: string) => { errNonArray += s; } })).toBe(2);
    expect(errNonArray).toBe("Refused: arguments.\n");

    let errNonString = "";
    expect(runPurchaseLedger(["--data-dir", dir, "--channel", { toString: () => validChannel } as unknown as string],
      { write() {} }, { write: (s: string) => { errNonString += s; } })).toBe(2);
    expect(errNonString).toBe("Refused: arguments.\n");

    const hostileArgs = new Proxy(["--data-dir", dir], {
      get(_target, prop) {
        if (prop === "length") throw new RangeError("synthetic-hostile-args");
        return undefined;
      },
    });
    let errHostile = "";
    expect(runPurchaseLedger(hostileArgs, { write() {} }, { write: (s: string) => { errHostile += s; } })).toBe(2);
    expect(errHostile).toBe("Refused: arguments.\n");
  });

  it("withholds equal-valued numeric private figures across trailing-zero, leading-zero, signed and scientific spellings", () => {
    const dir = join(area, "numeric-tokens-dir");
    mkdirSync(dir, { mode: 0o700 });
    for (const secret of ["12.50", "012.500", "+12.50", "1.25e1"]) {
      writeFileSync(join(dir, "limits.json"),
        JSON.stringify({ faucet: { balanceFlop: secret, agent: { minimumRefillSpendFlop: "1.00" } } }) + "\n");
      expect(callWithHook(["--data-dir", dir, "--spend", "12.5"]))
        .toEqual({ exit: 2, stdout: "", stderr: "Refused: private value.\n" });
      expect(existsSync(join(dir, "purchase-ledger.txt"))).toBe(false);
    }

    // Distinct negative sign is not equal to positive 12.5.
    writeFileSync(join(dir, "limits.json"),
      JSON.stringify({ faucet: { balanceFlop: "-12.50", agent: { minimumRefillSpendFlop: "1.00" } } }) + "\n");
    expect(callWithHook(["--data-dir", dir, "--spend", "12.5"]))
      .toEqual({ exit: 0, stdout: "", stderr: "" });

    // Whole-token decimal rule: a shorter decimal substring ("2.5") does not block a distinct spend ("12.50"), while equal "2.50" is withheld.
    const wholeTokenDir = join(area, "whole-token-decimal-dir");
    mkdirSync(wholeTokenDir, { mode: 0o700 });
    writeFileSync(join(wholeTokenDir, "limits.json"),
      JSON.stringify({ faucet: { balanceFlop: "2.5", agent: { minimumRefillSpendFlop: "1.00" } } }) + "\n");
    expect(callWithHook(["--data-dir", wholeTokenDir, "--spend", "2.50"]))
      .toEqual({ exit: 2, stdout: "", stderr: "Refused: private value.\n" });
    expect(existsSync(join(wholeTokenDir, "purchase-ledger.txt"))).toBe(false);
    expect(callWithHook(["--data-dir", wholeTokenDir, "--spend", "12.50"]))
      .toEqual({ exit: 0, stdout: "", stderr: "" });
    expect(readFileSync(join(wholeTokenDir, "purchase-ledger.txt"), "utf8")).toContain("12.50\t");
  });

  it("withholds uppercase, mixed-case, and prefix 0x-hex private identifiers as substrings and keeps plain text case-sensitive", () => {
    const dir = join(area, "hex-substring-dir");
    mkdirSync(dir, { mode: 0o700 });
    for (const signer of ["0x" + "ab".repeat(20), "0x" + "AB".repeat(20), "0x" + "AB".repeat(32)]) {
      writeFileSync(join(dir, "limits.json"), JSON.stringify({
        faucet: { signer, agent: { minPurchaseFlop: "1.00", minimumRefillSpendFlop: "1.00" } },
      }) + "\n");
      expect(callWithHook(["--data-dir", dir, "--channel", validChannel, "--spend", "2.00"]))
        .toEqual({ exit: 2, stdout: "", stderr: "Refused: private value.\n" });
      expect(existsSync(join(dir, "purchase-ledger.txt"))).toBe(false);
    }

    writeFileSync(join(dir, "limits.json"), JSON.stringify({
      faucet: { agent: { minimumRefillSpendFlop: "1.00", rewardGuidance: "FLOOR MET" } },
    }) + "\n");
    expect(callWithHook(["--data-dir", dir, "--spend", "2.00"]))
      .toEqual({ exit: 2, stdout: "", stderr: "Refused: private value.\n" });
    expect(existsSync(join(dir, "purchase-ledger.txt"))).toBe(false);

    writeFileSync(join(dir, "limits.json"), JSON.stringify({
      faucet: { agent: { minimumRefillSpendFlop: "1.00", rewardGuidance: "floor met" } },
    }) + "\n");
    expect(callWithHook(["--data-dir", dir, "--spend", "2.00"]))
      .toEqual({ exit: 0, stdout: "", stderr: "" });
  });

  it("withholds uppercase 0X-prefixed hex private identifiers as substrings", () => {
    const dir = join(area, "hex-upper-prefix-dir");
    mkdirSync(dir, { mode: 0o700 });
    for (const signer of ["0X" + "ab".repeat(20), "0X" + "AB".repeat(20), "0X" + "AB".repeat(32)]) {
      writeFileSync(join(dir, "limits.json"), JSON.stringify({
        faucet: { signer, agent: { minPurchaseFlop: "1.00", minimumRefillSpendFlop: "1.00" } },
      }) + "\n");
      expect(callWithHook(["--data-dir", dir, "--channel", validChannel, "--spend", "2.00"]))
        .toEqual({ exit: 2, stdout: "", stderr: "Refused: private value.\n" });
      expect(existsSync(join(dir, "purchase-ledger.txt"))).toBe(false);
    }
  });

  it("allows zero spend and zero settlement block when saved limits hold zero pool figures", () => {
    const dir = join(area, "zero-pool-dir");
    mkdirSync(dir, { mode: 0o700 });
    writeFileSync(join(dir, "limits.json"), JSON.stringify({
      faucet: {
        dailyCap: { usedFlop: "0.00" },
        agent: { minimumRefillSpendFlop: "1.00", pools: { idlePool: { usedFlop: "0" } } },
      },
    }) + "\n");
    expect(callWithHook(["--data-dir", dir, "--spend", "0"]))
      .toEqual({ exit: 0, stdout: "", stderr: "" });
    expect(callWithHook(["--data-dir", dir, "--spend", "0.0"]))
      .toEqual({ exit: 0, stdout: "", stderr: "" });
    expect(callWithHook(["--data-dir", dir, "--settlement-block", "0"]))
      .toEqual({ exit: 0, stdout: "", stderr: "" });
  });

  it("refuses top-level arrays and primitive JSON values in saved limits", () => {
    const dir = join(area, "limits-shape-dir");
    mkdirSync(dir, { mode: 0o700 });
    for (const nonObject of ["[]\n", "null\n", '"string"\n', "123\n", "true\n"]) {
      writeFileSync(join(dir, "limits.json"), nonObject);
      expect(callWithHook(["--data-dir", dir, "--spend", "1.00"]))
        .toEqual({ exit: 2, stdout: "", stderr: "Refused: limits.\n" });
      expect(existsSync(join(dir, "purchase-ledger.txt"))).toBe(false);
    }
  });
});

describe("restricted values in isolated limits fields", () => {
  const paths = [
    "claimService.rpc", "faucet.signer", "faucet.balanceFlop", "faucet.minBalanceFlop",
    "faucet.agent.chatStarter.sitekey", "faucet.agent.rewardGuidance", "sponsor.miner.signer",
    "sponsor.validator.signer", "sponsor.validator.spendableFlop",
    "sponsor.validator.automatic.stakeAtRisk.usedFlop", "faucet.agent.pools.refill.height.synthetic",
  ];
  for (const [index, field] of paths.entries()) {
    it(`withholds a matching value from ${field} without echo`, () => {
      const spend = "0." + (721 + index);
      const body = field.split(".").reduceRight<unknown>((value, key) => ({ [key]: value }), spend);
      writeFileSync(limits, JSON.stringify(body));
      const result = run(["--data-dir", area, "--spend", spend]);
      if (result.stdout.includes(spend) || result.stderr.includes(spend)) {
        throw Error("restricted value echoed: " + field);
      }
      expect(result).toEqual({ exit: 2, stdout: "", stderr: "Refused: private value.\n" });
      expect(existsSync(ledger)).toBe(false);
    });
  }
});
