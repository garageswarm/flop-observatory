import { execFileSync, spawnSync } from "node:child_process";
import {
  copyFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync,
  rmSync, symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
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

const root = fileURLToPath(new URL("../", import.meta.url));
const folder = "fixtures/testnet-1014049-note";
const script = join(root, "scripts/replay-1014049-note.mjs");

it("the switch, fee examples and registration ranges reproduce the public runtime note", () => {
  const result = JSON.parse(execFileSync(process.execPath, [script], { encoding: "utf8" }));
  assert.deepEqual([result.switch.carrier.height, result.switch.carrier.spec, result.switch.postState,
    result.switch.firstNew.height, result.switch.firstNew.spec], [1024892, 1014047, 1014049, 1024893, 1014049]);
  assert.deepEqual([result.metadata.before.bytes, result.metadata.after.bytes], [503668, 507590]);
  assert.deepEqual(result.metadata.changes.map(s => /variant (\w+) added at index (\d+)/.exec(s).slice(1, 3)).sort(),
    [["ModelWeightSegmentsSet","35"],["WeightHoldReleased","37"],["WeightHoldRenewed","36"]]);
  assert.deepEqual(result.sample.before, [755675,755677,755683]);
  assert.deepEqual([result.sample.after.first,result.sample.after.last,result.sample.after.count], [1044046,1044269,224]);
  const pairs = {
    opened: ["0.678417897078249106", "0.004639025895", "755677/4/20", "1044047/3/17"],
    timeout: ["2.875331874027706686", "0.014032905705", "755675/74/557", "1044046/21/154"],
    settled: ["2.840179410490249448", "0.020101752995", "755683/8/46", "1044046/5/37"],
    evidence: ["0.012", "0.012", "755683/10/280", "1044046/2/10"],
    upfront: ["208.483423114226624892", "0.01444029595", "755683/10/280", "1044046/2/10"],
    transfer: ["0.351954132736038883", "0.00272354575", "755683/3/15", "1044096/25/201"],
  };
  for (const [kind, expected] of Object.entries(pairs)) {
    const { before, after } = result.fees[kind];
    const value = row => (kind === "upfront" ? row.upfrontExcludingTip : row.excludingTip).FLOP;
    const point = row => [row.height, row.extrinsic, row.feeEvent].join("/");
    assert.deepEqual([value(before), value(after), point(before), point(after)], expected, kind);
  }
  const [carrier, first, settled, opened, timeout] = result.multipliers;
  assert.deepEqual(result.multipliers.map(row => [row.bundle, row.height, row.multiplier]), [
    ["fixed-1024892", 1024892, "UNKNOWN (no exact-parent multiplier read for the carrier)"],
    ["fixed-1024893", 1024893, "1120.358805989020764336 (raw 1120358805989020764336, parent-metadata seq 2)"],
    ["settle-1064136", 1064136, "1.000009099964106518 (raw 1000009099964106518, parent-metadata seq 2)"],
    ["open-1064137", 1064137, "1 (raw 1000000000000000000, parent-metadata seq 2)"],
    ["timeout-1064137", 1064137, "1 (raw 1000000000000000000, parent-metadata seq 2)"],
  ]);
  assert.equal(carrier.block, result.switch.carrier.hash);
  assert.equal(first.parent, carrier.block);
  assert.equal(first.block, result.switch.firstNew.hash);
  assert.equal(settled.block, opened.parent);
  assert.equal(opened.block, timeout.block);
  for (const row of [first, settled, opened, timeout]) {
    assert.equal(row.source, folder + "/bundles/" + row.bundle + "/runs/parent-metadata/tape.jsonl seq 2");
  }
  const {before, after, count, withdrawalMinusRefundEqualsActualFee, finalFeesExcludingTip} = result.evidence;
  const extent = side => [side.count,side.minimum.upfrontExcludingTip.raw,side.maximum.upfrontExcludingTip.raw];
  assert.deepEqual(extent(before),[2,"208483423114226624892","208483423114241624892"]);
  assert.deepEqual(extent(after),[2102,"14440295885000000","14440295960000000"]);
  assert.equal(count,2104);
  assert.equal(withdrawalMinusRefundEqualsActualFee,count);
  assert.deepEqual(finalFeesExcludingTip,[{raw:"12000000000000000",FLOP:"0.012"}]);
});

function copyReplay(t) {
  const scratch = realpathSync(mkdtempSync(join(tmpdir(), "note-replay-")));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  cpSync(join(root, "scripts"), join(scratch, "scripts"), { recursive: true });
  symlinkSync(join(root, "dist"), join(scratch, "dist"), "dir");
  symlinkSync(join(root, "shapes"), join(scratch, "shapes"), "dir");
  const original = join(root, folder);
  const copy = join(scratch, folder);
  mkdirSync(copy, { recursive: true });
  copyFileSync(join(original, "SHA256SUMS"), join(copy, "SHA256SUMS"));
  const lines = readFileSync(join(original, "SHA256SUMS"), "utf8").trimEnd().split("\n");
  for (const line of lines) {
    const relative = line.split("  ")[1];
    const destination = join(copy, relative);
    mkdirSync(dirname(destination), { recursive: true });
    copyFileSync(join(original, relative), destination);
  }
  return scratch;
}

function expectRefusal(scratch, reason) {
  const result = spawnSync(process.execPath, ["scripts/replay-1014049-note.mjs", "sample"],
    { cwd: scratch, encoding: "utf8" });
  assert.ifError(result.error);
  assert.equal(result.status, 1, result.stderr);
  assert.equal(result.stdout, "");
  assert.match(result.stderr, reason);
}

it("refuses a missing batch, substituted hash list, changed tape and extra evidence", t => {
  const scratch = copyReplay(t);
  const tape = join(folder, "fees/scan/batch-004-events/tape.jsonl");
  renameSync(join(scratch,tape),join(scratch,tape+".held"));
  expectRefusal(scratch, /batch-004-events\/tape.jsonl: missing/);
  renameSync(join(scratch,tape+".held"),join(scratch,tape));
  const list = join(folder, "fees/lists/batch-002-hashes.json");
  copyFileSync(join(root,folder,"fees/lists/batch-001-hashes.json"),join(scratch,list));
  expectRefusal(scratch, /batch-002-hashes.json: wrong digest/);
  copyFileSync(join(root,list),join(scratch,list));
  writeFileSync(join(scratch,tape),"{}\n");
  expectRefusal(scratch, /batch-004-events\/tape.jsonl: wrong digest/);
  copyFileSync(join(root,tape),join(scratch,tape));
  const parentTape = join(folder, "bundles/fixed-1024893/runs/parent-metadata/tape.jsonl");
  copyFileSync(join(root, folder, "bundles/settle-1064136/runs/parent-metadata/tape.jsonl"), join(scratch, parentTape));
  expectRefusal(scratch, /fixed-1024893\/runs\/parent-metadata\/tape.jsonl: wrong digest/);
  copyFileSync(join(root, parentTape), join(scratch, parentTape));
  writeFileSync(join(scratch,folder,"summary.json"),"{}\n");
  expectRefusal(scratch, /summary.json: unexpected evidence/);
});

it("refuses a symlink to identical recorded bytes outside the note folder", t => {
  const scratch = copyReplay(t);
  const tape = join("fixtures", "payment-755675-with-channel", "runs", "block", "tape.jsonl");
  const copy = join(scratch, tape);
  renameSync(copy, copy + ".original");
  symlinkSync("tape.jsonl.original", copy);
  expectRefusal(scratch, /payment-755675-with-channel\/runs\/block\/tape.jsonl: expected regular file/);
});

it("refuses an unexpected empty directory inside the note folder", t => {
  const scratch = copyReplay(t);
  mkdirSync(join(scratch, folder, "empty"));
  expectRefusal(scratch, /testnet-1014049-note\/empty: unexpected directory/);
});
