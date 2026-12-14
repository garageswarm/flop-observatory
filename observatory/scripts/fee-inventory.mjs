// Offline inventory for fee-rule review. Usage: node scripts/fee-inventory.mjs ROOT [ROOT ...]
import { readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join, resolve } from "node:path";
import { readAnsweredRecording } from "../dist/recording-reader.js";
import { decodeBlockEvents, runtimeOfBlock } from "../dist/scale/block.js";
import { UPGRADE_KEYS } from "../dist/upgrade-watch.js";
import { SYSTEM_EVENTS_KEY } from "../dist/channel-cost/recordings.js";
import { readBlocks } from "../dist/channel-cost/recordings.js";
import { distinctFees, feeInventory, feeKey, runtimeReplay } from "../dist/channel-cost/fee-projection.js";
import {
  assertBoundedJsonText,
  BOUNDED_JSON_REFUSAL,
  BoundedJsonRefusal,
  MAX_TOOL_JSON_BYTES,
  readBoundedText,
} from "./bounded-json.mjs";

const roots = process.argv.slice(2);
if (!roots.length) throw Error("supply the recording roots to inventory");
const inputs = [], refusals = [], rows = [];
const scanned = [];
function scanWindow(dir, label, entries) {
  // The note replay uses the same contiguous-window evidence: a reviewed head
  // marker and metadata, with no System.CodeUpdated event through the window.
  const read = path => {
    const text = readBoundedText(path, { maxBytes: MAX_TOOL_JSON_BYTES });
    if (path.endsWith(".json")) assertBoundedJsonText(text, { maxBytes: MAX_TOOL_JSON_BYTES });
    return text;
  };
  function run(name, prefix = "") {
    const where = join(dir, prefix, name);
    const files = Object.fromEntries(["run.json", "tape.jsonl", "SHA256SUMS"].map(f => [f, read(join(where, f))]));
    const r = readAnsweredRecording(files, read(join(dir, "lists", name + ".json")), "rpc wss://testnet.flop.network",
      [label, prefix, name].filter(Boolean).join("/"));
    if (!r.usable) throw Error(name + ": " + r.refused.join(", "));
    return r.calls;
  }
  function one(calls, method, params) {
    const matches = calls.filter(c => c.method === method && JSON.stringify(c.params) === JSON.stringify(params));
    if (matches.length !== 1) throw Error("missing or ambiguous " + method);
    return matches[0];
  }
  const names = readdirSync(join(dir, "scan")).filter(n => /^batch-\d+-events$/.test(n)).sort();
  if (!names.length) throw Error("no answered scan batches");
  const firstHash = run(names[0].replace("-events", "-hashes"), "scan")[0].result;
  const anchors = entries.filter(e => /^(?:r\d+-)?anchor$/.test(e.name)).map(e => ({ name: e.name, calls: run(e.name) }));
  const anchor = anchors.find(a => one(a.calls, "chain_getFinalizedHead", []).result === firstHash);
  if (!anchor) throw Error("no scan anchor at first hash");
  const genesis = one(anchor.calls, "chain_getBlockHash", [0]).result;
  const head = run(anchor.name.replace("anchor", "head"));
  const marker = one(head, "state_getStorage", [UPGRADE_KEYS.lastRuntimeUpgrade, firstHash]);
  const meta = one(head, "state_getMetadata", [firstHash]);
  const bytes = value => Buffer.from(value.slice(2), "hex");
  const lastRuntimeUpgrade = bytes(marker.result), runtime = runtimeOfBlock(lastRuntimeUpgrade, genesis);
  if (!runtime.found || runtime.reviewed.specName !== "flop-testnet") throw Error("unreviewed scan head");
  const { specName, specVersion, shapeFile } = runtime.reviewed;
  const shapeText = read(fileURLToPath(new URL("../" + shapeFile, import.meta.url)));
  const pin = { genesisHash: genesis, specName, specVersion, shapeText, lastRuntimeUpgrade, metadata: bytes(meta.result) };
  let cursor = Number(one(head, "chain_getHeader", [firstHash]).result.number);
  const seen = new Set();
  for (const name of names) {
    const hashes = run(name.replace("-events", "-hashes"), "scan"), vectors = run(name, "scan");
    if (hashes.length !== vectors.length) throw Error("scan hash/vector counts disagree at " + name);
    for (const c of hashes) {
      if (c.method !== "chain_getBlockHash" || c.params.length !== 1 || c.params[0] !== cursor || seen.has(c.result))
        throw Error("scan no longer contiguous at " + name + "; remaining execution markers unproved");
      const v = one(vectors, "state_getStorage", [SYSTEM_EVENTS_KEY, c.result]);
      const decoded = decodeBlockEvents({ ...pin, events: bytes(v.result) });
      if (!decoded.decoded || decoded.events.some(e => e.pallet === "System" && e.event === "CodeUpdated"))
        throw Error("scan runtime boundary or undecodable vector at " + cursor);
      const fees = feeInventory([{ genesis, specName, specVersion, height: cursor, hash: c.result,
        run: v.attemptName, seq: v.seq, events: decoded.events, exactParent: false,
        metadataSource: { run: meta.attemptName, seq: meta.seq, at: firstHash } }]);
      scanned.push(...fees);
      seen.add(c.result);
      cursor--;
    }
  }
  inputs.push({ bundle: label, scanBlocks: seen.size, basis: "contiguous window from reviewed head without a code update" });
}
function assertBoundedTree(root) {
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const full = join(root, entry.name);
    if (entry.isDirectory()) assertBoundedTree(full);
    else {
      const text = readBoundedText(full, { maxBytes: MAX_TOOL_JSON_BYTES });
      if (entry.name.endsWith(".json")) assertBoundedJsonText(text, { maxBytes: MAX_TOOL_JSON_BYTES });
    }
  }
}

function visit(dir, label) {
  const entries = readdirSync(dir, { withFileTypes: true }).filter(e => e.isDirectory());
  if (entries.some(e => e.name === "lists")) {
    if (!entries.some(e => e.name === "runs")) {
      if (entries.some(e => e.name === "scan")) {
        try { scanWindow(dir, label, entries); } catch (e) {
          if (e instanceof BoundedJsonRefusal) throw e;
          refusals.push({ bundle: label, reason: e.message });
        }
      } else refusals.push({ bundle: label, reason: "lists without a runs directory; session layout requires separate verification" });
    } else {
      try {
        assertBoundedTree(join(dir, "lists"));
        assertBoundedTree(join(dir, "runs"));
        const blocks = readBlocks(dir, true, true);
        const list = feeInventory(blocks);
        inputs.push({ bundle: label, blocks: blocks.length, fees: list.length });
        rows.push(...list.map(r => ({ ...r, source: label + "/runs/" + r.source,
          bodySource: r.bodySource && label + "/runs/" + r.bodySource,
          levelSource: r.levelSource && label + "/runs/" + r.levelSource,
          metadata: r.metadata && { ...r.metadata, run: label + "/runs/" + r.metadata.run } })));
      } catch (e) {
        if (e instanceof BoundedJsonRefusal) throw e;
        refusals.push({ bundle: label, reason: e.message });
      }
    }
  }
  for (const e of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (e.name !== "runs" && e.name !== "lists") visit(join(dir, e.name), label + "/" + e.name);
  }
}
try {
  roots.forEach((p, i) => visit(resolve(p), "input-" + (i + 1)));
} catch (e) {
  if (e instanceof BoundedJsonRefusal) {
    process.stderr.write(`${BOUNDED_JSON_REFUSAL}\n`);
    process.exit(2);
  }
  throw e;
}
const unique = new Map(), conflicts = [];
for (const row of rows) {
  const key = feeKey(row);
  const old = unique.get(key);
  if (!old) unique.set(key, row);
  else {
    try { distinctFees([old, row]); } catch (e) { conflicts.push({ key, reason: e.message }); }
  }
}
// Scan-only rows supply observed fees. Prefer a complete bundle from one session
// when both have the same event. Never import missing terms into that session.
for (const r of scanned) {
  const key = feeKey(r), old = unique.get(key);
  if (!old) unique.set(key, r);
  else if (old.height !== r.height || old.feeRaw !== r.feeRaw || old.tipRaw !== r.tipRaw ||
    old.outcomeEvent !== r.outcomeEvent || old.refTime !== r.refTime || old.proofSize !== r.proofSize ||
    old.dispatchClass !== r.dispatchClass || old.paysFee !== r.paysFee || old.reason !== r.reason ||
    JSON.stringify(old.names) !== JSON.stringify(r.names))
    conflicts.push({ key, first: old.source, second: r.source, reason: "conflicting scan observation" });
}
const fees = [...unique.values()];
const summaries = [...new Set(fees.map(r => r.spec))].sort().map(spec => {
  const found = fees.filter(r => r.spec === spec);
  const audits = runtimeReplay(found, found[0].genesis, spec);
  return { spec, total: found.length, withLength: found.filter(r => r.length !== null).length,
    withMultiplier: found.filter(r => r.multiplier !== null).length,
    knownOrPossibleCapOrRefund: found.filter(r => r.reason?.includes("capped or refunded")).length,
    distinctLevels: [...new Set(found.map(r => r.multiplier).filter(v => v !== null))],
    audits, ...(audits.length ? {} : { matched: 0, missingRule: found.length, mismatched: null,
      firstUnpriced: found[0].source + " event " + found[0].event, reason: "no reviewed fee-rule profile for this corpus" }),
    status: !conflicts.length && !refusals.length && audits.some(a => a.admitted) ? "replayed" : "UNKNOWN" };
});
console.log(JSON.stringify({ inputs, refusals, conflicts, summaries, fees }, null, 2));
