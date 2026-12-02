import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

test("top README guide builds and exercises both CLI commands offline against recorded files", () => {
  const obsRoot = fileURLToPath(new URL("../", import.meta.url));
  const readme = readFileSync(join(obsRoot, "README.md"), "utf8");
  const topSection = readme.split("\n## Check your own job\n")[1]?.split("\n## Try a payment check\n")[0];
  assert.ok(topSection, "missing ## Check your own job section before ## Try a payment check");

  const fence = topSection.match(/```sh\n([^`]+)\n```/);
  assert.ok(fence, "missing fenced sh block in ## Check your own job");
  const commands = fence[1]
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => line.split(/\s+/));

  assert.equal(commands.length, 4);
  assert.deepEqual(commands[0], ["npm", "ci"]);
  assert.deepEqual(commands[1], ["npm", "run", "build"]);
  assert.deepEqual(commands[2].slice(0, 3), ["node", "dist/cli.js", "record-payment"]);
  assert.deepEqual(commands[3].slice(0, 3), ["node", "dist/cli.js", "check-payment"]);
  assert.ok(existsSync(join(obsRoot, "package-lock.json")));

  const outIdx = commands[2].indexOf("--out");
  assert.notEqual(outIdx, -1, "record-payment command must pass --out");
  const outName = commands[2][outIdx + 1];
  const recIdx = commands[3].indexOf("--recording");
  assert.notEqual(recIdx, -1, "check-payment command must pass --recording");
  assert.equal(commands[3][recIdx + 1], outName);

  const workDir = mkdtempSync(join(tmpdir(), "first-five-minutes-"));
  try {
    execFileSync("npm", ["run", "build"], {
      cwd: obsRoot,
      encoding: "utf8",
      env: { ...process.env, npm_config_offline: "true" },
    });

    const bundleDir = join(workDir, outName);
    cpSync(join(obsRoot, "fixtures", "payment-456258-with-channel"), bundleDir, { recursive: true });

    const cliAbs = join(obsRoot, "dist/cli.js");
    // Running record-payment with the exact README flags against a populated --out stops before any network transport.
    const recordProbe = spawnSync(process.execPath, [cliAbs, ...commands[2].slice(2)], {
      cwd: workDir,
      encoding: "utf8",
    });
    assert.equal(recordProbe.status, 2);
    assert.doesNotMatch(recordProbe.stderr, /is not a flag/);
    assert.match(recordProbe.stderr, /not empty|already holds files/i);

    const checkOutput = execFileSync(process.execPath, [cliAbs, ...commands[3].slice(2)], {
      cwd: workDir,
      encoding: "utf8",
    });

    assert.match(checkOutput, /^Channel 0xb9cf90c5cbe33c93aa50e8d97bb270efb78a38e130cfa8ff4095f572aea7f6ba/m);
    assert.match(checkOutput, /^Recorded block 456258 /m);
    assert.match(checkOutput, /^Buyer 0x/m);
    assert.match(checkOutput, /^Miner 0x/m);
    assert.match(checkOutput, /^Channel after block: record present; state Closed; opening deposit /m);
    assert.match(checkOutput, /^Verified miner transfer matches caller amount true$/m);
    assert.match(checkOutput, /^Ancestry to reported finalized head UNKNOWN/m);
    assert.match(checkOutput, /Consensus finality was not checked\.$/m);

    const movedBlock = readme.split("## Try a payment check")[1]?.match(/```sh\n([^`]+)\n```/);
    assert.ok(movedBlock);
    assert.equal(movedBlock[1].trim().split("\n").length, 3);
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
});
