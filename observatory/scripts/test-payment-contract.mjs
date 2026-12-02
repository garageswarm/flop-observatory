import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const channel = "0xf7baf1ba6dbcedc32cf3a67e370c2260d295bc2a59539487811065c52f638179";
const read = file => readFileSync(new URL("../" + file, import.meta.url), "utf8");
function check(id) {
  return JSON.parse(execFileSync(process.execPath, ["dist/cli.js","check-payment","--recording","fixtures/payment-318078","--channel",id,"--amount","0.085"], {cwd:new URL("../",import.meta.url), encoding:"utf8"}));
}
test("not seen describes only the single recorded block", () => {
  const receipt = check("0x" + "0".repeat(64));
  assert.equal(receipt.status, "not seen");
  assert.match(receipt.evidence, /only the single recorded block/);
});
test("only fee events with a payer field expose payer", () => {
  const fees = check(channel).fees;
  assert.deepEqual(fees.map(f => [f.kind, Object.hasOwn(f,"payer")]), [["validator",false],["audit earmark",false],["transaction",true]]);
});
test("the recording reader explains its current file input", () => {
  assert.doesNotMatch(read("src/recording.ts").split("It is pure")[0], /old account|observatory-data/);
});
test("public product copy uses current product terms", () => {
  assert.doesNotMatch(JSON.parse(read("package.json")).description, /\bM0\b/);
  assert.doesNotMatch(read("README.md"), /mutants\/payment-check\.json|fixtures\/issue-1987/);
});
