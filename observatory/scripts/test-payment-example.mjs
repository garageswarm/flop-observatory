import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { it } from "node:test";
import assert from "node:assert/strict";

it("runs the documented example and finds the recorded settlement", () => {
  const cwd = fileURLToPath(new URL("../", import.meta.url));
  const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");
  const command = readme.match(/^node (dist\/cli\.js check-payment --recording fixtures\/payment-318078 .+)$/m);
  assert.ok(command);
  const result = JSON.parse(execFileSync(process.execPath, command[1].split(" "), {cwd, encoding:"utf8"}));
  assert.deepEqual([result.height, result.status, result.reportedMinerRaw], [318078, "settled", "85000000000000000"]);
});
