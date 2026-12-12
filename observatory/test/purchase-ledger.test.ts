import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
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
      "node:fs", "node:path", "node:url", "./exact-integer-json.mjs", "./faucet-limits.mjs",
    ]);
    expect(script).not.toMatch(/\b(?:fetch|WebSocket)\s*\(|https?:\/\/|@flop-labs|import\s*\(|flopstar/);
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
