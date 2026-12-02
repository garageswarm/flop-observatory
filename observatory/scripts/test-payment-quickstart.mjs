import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

test("the three README commands work from a clean package directory", () => {
  const root = fileURLToPath(new URL("../", import.meta.url));
  const dir = mkdtempSync(join(tmpdir(), "payment-quickstart-"));
  try {
    cpSync(root, dir, {recursive:true, filter:path => ![".git","node_modules","dist","check-runs"].includes(basename(path))});
    const readme = readFileSync(join(dir, "README.md"), "utf8");
    const block = readme.split("## Try a payment check")[1]?.match(/```sh\n([^`]+)\n```/);
    assert.ok(block);
    const commands = block[1].split("\n").map(line => line.split(" "));
    assert.deepEqual(commands.slice(0, 2), [["npm","ci"], ["npm","run","build"]]);
    assert.equal(commands.length, 3);
    assert.deepEqual(commands[2].slice(0,3), ["node","dist/cli.js","check-payment"]);
    let output;
    for (const [tool, ...args] of commands) {
      output = execFileSync(tool, args, {cwd:dir, encoding:"utf8", env:{...process.env,npm_config_offline:"true"}});
    }
    const receipt = JSON.parse(output);
    assert.deepEqual([receipt.height, receipt.status, receipt.reportedMinerRaw], [318078,"settled","85000000000000000"]);
  } finally {
    rmSync(dir,{recursive:true,force:true});
  }
});
