import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { readBlocks } from "../dist/channel-cost/index.js";

const root = new URL("../", import.meta.url);
const read = file => readFileSync(new URL(file,root), "utf8");
const [present, absent] = JSON.parse(read("fixtures/issue-1987-ids.json"));
const args = id => ["dist/cli.js","channel-cost","--recordings","fixtures/issue-1987-first","--channel",id];
const cli = (id, ...extra) => execFileSync(process.execPath,[...args(id),...extra],{cwd:root,encoding:"utf8"});
const result = JSON.parse(cli(present,"--format","json"));
const other = JSON.parse(cli(absent,"--format","json"));
const text = cli(present);
const readme = read("README.md");
test("4: fees in phases without a unique channel are credited to no party and printed under their own label, whatever channel is asked", () => {
  assert.deepEqual(result.unattributed,other.unattributed);
  assert.ok(result.counts.fees>result.counts.channelId); assert.equal(result.unattributed.count,result.counts.fees-result.counts.channelId);
  assert.ok(text.includes("Fees without a unique channel: "+result.unattributed.count+" totaling "+(result.unattributed.amount ?? "UNKNOWN (a fee amount is not a canonical integer)")));
});
test("5: fee counts are of the recorded window, and a fee line prints actual_fee alone: the tip stays in the JSON, never added", () => {
  assert.deepEqual(result.counts,other.counts);
  const blocks = readBlocks(new URL("fixtures/issue-1987-first",root).pathname);
  const fees = result.transactions.flatMap(t => t.fees.map(f => [t,f]));
  assert.ok(fees.length>0);
  for (const [t,f] of fees) {
    const e = blocks.find(b => b.height===t.height).events.find(e => e.index===f.eventIndex);
    assert.equal(e.event,"TransactionFeePaid"); assert.equal(typeof f.tip,"string"); assert.equal(f.tip,e.fields.tip);
  }
  assert.doesNotMatch(text,/tip/);
});
test("8: text and JSON say no header was rehashed: the header hash check is UNKNOWN", () => {
  assert.equal(result.coverage.headerRehashed,false); assert.match(text,/Header hash check: UNKNOWN\./);
});
test("9: fallback reads cite their metadata call and hash", () => {
  assert.equal(result.coverage.decoding.filter(b => !b.exactParent).length,4);
  for (const b of result.coverage.decoding) {
    assert.equal(b.metadata.run,"parent-metadata-317951"); assert.equal(b.metadata.seq,0);
    assert.match(b.metadata.at,/^0x[0-9a-f]{64}$/); assert.ok(text.includes(b.metadata.at));
  }
});
test("10: runtime name and version are printed", () => {
  assert.equal(result.coverage.decoding[0].specName,"flop-testnet"); assert.match(text,/flop-testnet 1014040/);
});
test("11: the CLI accepts testnet and refuses devnet", () => {
  assert.equal(cli(present,"--network","testnet"),text);
  const bad=spawnSync(process.execPath,[...args(present),"--network","devnet"],{cwd:root,encoding:"utf8"});
  assert.equal(bad.status,2); assert.match(bad.stderr,/requires a testnet recording/);
});
test("12: the cost example names a descriptive shipped fixture", () => {
  assert.doesNotMatch(readme,/fixtures\/issue-1987/); assert.match(readme,/fixtures\/testnet-1014040-window/);
});
test("13: an absent channel has no transaction, and its no unique channel line is the window's", () => {
  assert.equal(other.transactions.length,0);
  assert.ok(cli(absent).includes("Fees without a unique channel: "+other.unattributed.count+" totaling "));
});
test("14: signer and call are null, and no line names a signer", () => {
  for(const t of result.transactions) { assert.equal(t.signer,null); assert.equal(t.call,null); }
  assert.doesNotMatch(text,/signer|signed by/i);
});
test("15: the decoder and local import are named directly", () => {
  assert.doesNotMatch(read("src/channel-cost/recordings.ts"),/the one door/);
  assert.match(readme,/\.\/dist\/channel-cost\/index\.js/);
});
test("17: the cost recipe builds the CLI first", () => {
  const recipe=readme.split("## Channel cost")[1]; assert.match(recipe,/npm run build\nnode dist\/cli\.js channel-cost/);
});
test("19: JSON and text give the recorded genesis hash", () => {
  const genesis=JSON.parse(read("fixtures/issue-1987-first/runs/anchor/tape.jsonl").split("\n")[1]).answer.result;
  assert.equal(result.coverage.genesis,genesis); assert.ok(text.includes(genesis));
});
