import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { decodeBlockEvents, runtimeOfBlock } from "../dist/scale/block.js";
import { parseMetadata } from "../dist/scale/metadata.js";
import { deriveShape, shapeText } from "../dist/scale/shape.js";
import { readRegularFile } from "../dist/files.js";
import { feeLevel } from "../dist/fee-level.js";
import { NEXT_FEE_MULTIPLIER_KEY, SYSTEM_EVENTS_KEY } from "../dist/channel-cost/recordings.js";
import { UPGRADE_KEYS } from "../dist/upgrade-watch.js";
import { NATIVE_TOKEN_DECIMALS } from "../dist/units.js";
import { shapeDiffText } from "./shape-diff.mjs";
import { analyzeFees } from "./note-fees.mjs";
import { folder, readEvidence, requireFact, sha } from "./note-recordings.mjs";

const root = fileURLToPath(new URL("../", import.meta.url)).replace(/\/$/, "");
const beforeHeights = [755675, 755677, 755683];
const feeBase = folder + "/fees";
const switchBase = folder + "/switch";
const lru = UPGRADE_KEYS.lastRuntimeUpgrade;

function at(call) { return call.tape + " seq " + call.seq; }

function one(calls, method, params) {
  const hits = calls.filter(c => c.method === method && isDeepStrictEqual(c.params, params));
  requireFact(hits.length === 1, calls[0].tape + ": expected one " + method + " " + JSON.stringify(params));
  return hits[0];
}

function hex(call) {
  requireFact(typeof call.value === "string" && /^0x(?:[0-9a-f]{2})+$/.test(call.value), at(call) + ": invalid hex");
  return Buffer.from(call.value.slice(2), "hex");
}

function runtime(call, genesis) {
  const answer = runtimeOfBlock(hex(call), genesis);
  requireFact(answer.found, at(call) + ": " + answer.refused);
  return answer.reviewed;
}

function switchSummary(data, genesis) {
  const names = [...data.files.keys()].filter(p => p.startsWith(switchBase + "/lists/"))
    .map(p => p.split("/").at(-1).slice(0, -5));
  function stage(name) { return data.run(switchBase, name, switchBase + "/probes/" + name); }
  const points = [];
  for (const name of names.filter(n => n.endsWith("-hash"))) {
    const match = /^p\d+-h(\d+)-hash$/.exec(name);
    requireFact(match, "unrecognized switch probe " + name);
    const height = Number(match[1]);
    const hash = one(stage(name), "chain_getBlockHash", [height]);
    const upgrade = one(stage(name.replace(/-hash$/, "-lru")), "state_getStorage", [lru, hash.value]);
    const row = runtime(upgrade, genesis);
    points.push({ height, hash: hash.value, spec: row.specVersion, hashSource: at(hash), upgradeSource: at(upgrade) });
  }
  points.sort((a,b) => a.height - b.height);
  const changes = points.flatMap((p,i) => i && p.spec !== points[i-1].spec ? [[points[i-1],p]] : []);
  requireFact(points.length === 19 && changes.length === 1, "switch probes: incomplete or ambiguous transition");
  const [carrier, firstNew] = changes[0];
  requireFact(firstNew.height === carrier.height + 1, "switch probes do not bound adjacent blocks");
  const version = one(stage("corroborate-h" + carrier.height + "-rtv"), "state_getRuntimeVersion", [carrier.hash]);
  requireFact(version.value.specName === "flop-testnet" && version.value.specVersion === firstNew.spec, at(version) + ": post-state version disagrees");
  return { probes: names.length, carrier, firstNew, postState: version.value.specVersion, versionSource: at(version) };
}

function readShape(row, bytes, source) {
  requireFact(bytes.length === row.metadataBytes && sha(bytes) === row.metadataSha256, source + ": unreviewed metadata");
  const text = shapeText(deriveShape(parseMetadata(bytes)));
  requireFact(sha(text) === row.shapeSha256 && readRegularFile(join(root, row.shapeFile)).toString() === text,
    source + ": reviewed shape mismatch");
  return { pin: { ...row, metadata: bytes, shapeText: text }, source, bytes: bytes.length, digest: row.metadataSha256 };
}

function decode(shape, upgrade, vector, height, hash, side, callCount) {
  const answer = decodeBlockEvents({ ...shape.pin, lastRuntimeUpgrade: hex(upgrade), events: hex(vector) });
  requireFact(answer.decoded, at(vector) + ": " + answer.refused);
  return { height, hash, side, callCount, source: vector.tape, seq: vector.seq, events: answer.events };
}

function recordedMultipliers(data, transition, genesis) {
  const base = folder + "/bundles";
  function stage(bundle, name) {
    const path = base + "/" + bundle;
    return data.run(path, name, path + "/runs/" + name);
  }

  const carrier = transition.carrier;
  const carrierName = "fixed-" + carrier.height;
  const anchors = stage(carrierName, "anchor");
  const calls = stage(carrierName, "header-events");
  const header = one(calls, "chain_getHeader", [carrier.hash]);
  const events = one(calls, "state_getStorage", [SYSTEM_EVENTS_KEY, carrier.hash]);
  requireFact(one(anchors, "chain_getBlockHash", [0]).value === genesis &&
    one(anchors, "chain_getBlockHash", [carrier.height]).value === carrier.hash &&
    Number(header.value.number) === carrier.height &&
    one(anchors, "chain_getBlockHash", [carrier.height - 1]).value === header.value.parentHash,
    at(header) + ": carrier header disagrees with switch");
  hex(events);
  const carrierRow = { bundle: carrierName, height: carrier.height, block: carrier.hash, parent: header.value.parentHash,
    multiplier: "UNKNOWN (no exact-parent multiplier read for the carrier)", header: at(header), events: at(events) };

  function level(bundle, height) {
    const report = feeLevel(join(root, base, bundle));
    requireFact(report.height === height && report.spec === transition.firstNew.spec,
      bundle + ": unexpected block height or executing runtime");
    const read = one(stage(bundle, "parent-metadata"), "state_getStorage", [NEXT_FEE_MULTIPLIER_KEY, report.parent]);
    return { bundle, height, block: report.block, parent: report.parent, spec: report.spec,
      multiplier: report.multiplier, source: at(read) };
  }

  const first = level("fixed-" + transition.firstNew.height, transition.firstNew.height);
  requireFact(first.block === transition.firstNew.hash && first.parent === carrier.hash,
    first.bundle + ": first new block does not extend the recorded carrier");
  const settled = level("settle-1064136", 1064136);
  const opened = level("open-1064137", 1064137);
  const timeout = level("timeout-1064137", 1064137);
  requireFact(opened.parent === settled.block && timeout.block === opened.block && timeout.parent === opened.parent &&
    timeout.multiplier === opened.multiplier, "lifecycle bundles disagree on the recorded chain or multiplier");
  return [carrierRow, first, settled, opened, timeout];
}

function replay() {
  const data = readEvidence(root);
  const anchor = "fixtures/testnet-1014039-run1";
  const props = data.run(anchor, "anchor", anchor + "/runs/anchor");
  const unit = one(props, "system_properties", []);
  const feeStage = (name, dir) => data.run(feeBase, name, feeBase + "/" + dir);
  const chain = feeStage("anchor", "anchor");
  const genesis = one(chain, "chain_getBlockHash", [0]).value;
  requireFact(genesis === one(props, "chain_getBlockHash", [0]).value, "anchor genesis mismatch");
  requireFact(unit.value.tokenDecimals === NATIVE_TOKEN_DECIMALS && unit.value.tokenSymbol === "FLOP",
    at(unit) + ": unexpected native unit");
  const transition = switchSummary(data, genesis);
  const headHash = one(chain, "chain_getFinalizedHead", []).value;
  const head = feeStage("head", "head");
  const headHeader = one(head, "chain_getHeader", [headHash]);
  const top = Number(headHeader.value.number);
  const headUpgrade = one(head, "state_getStorage", [lru, headHash]);
  const headMetadata = one(head, "state_getMetadata", [headHash]);
  const after = readShape(runtime(headUpgrade, genesis), hex(headMetadata), at(headMetadata));
  requireFact(after.pin.specVersion === transition.firstNew.spec, "head metadata does not match the switch");
  let before;
  const blocks = [];
  for (const height of beforeHeights) {
    const base = "fixtures/payment-" + height + "-with-channel";
    const calls = data.run(base, "block", base + "/runs/block");
    const hash = calls[0].params[0];
    const header = one(calls, "chain_getHeader", [hash]);
    const block = one(calls, "chain_getBlock", [hash]).value.block;
    requireFact(Number(header.value.number) === height && isDeepStrictEqual(header.value, block.header),
      at(header) + ": before block height or header mismatch");
    const upgrade = one(calls, "state_getStorage", [lru, hash]);
    const version = one(calls, "state_getRuntimeVersion", [hash]);
    const row = runtime(upgrade, genesis);
    requireFact(row.specVersion === transition.carrier.spec && version.value.specVersion === row.specVersion &&
      version.value.specName === row.specName, at(upgrade) + ": before runtime mismatch");
    if (!before) {
      const source = "fixtures/testnet-" + row.specVersion + "-candidate/metadata.scale";
      before = readShape(row, data.bytes(source), source);
    }
    const vector = one(calls, "state_getStorage", [SYSTEM_EVENTS_KEY, hash]);
    blocks.push(decode(before, upgrade, vector, height, hash, "before", block.extrinsics.length));
  }
  const seen = new Set();
  for (let batch = 1; batch <= 14; batch++) {
    const id = "batch-" + String(batch).padStart(3, "0");
    const hashes = feeStage(id + "-hashes", "scan/" + id + "-hashes");
    const events = feeStage(id + "-events", "scan/" + id + "-events");
    requireFact(hashes.length === 16 && events.length === 16, id + ": incomplete batch");
    for (let offset = 0; offset < hashes.length; offset++) {
      const height = top - (batch - 1) * 16 - offset;
      const hash = one(hashes, "chain_getBlockHash", [height]).value;
      requireFact(/^0x[0-9a-f]{64}$/.test(hash) && !seen.has(hash) && (height !== top || hash === headHash),
        id + ": duplicate or mismatched hash at " + height);
      seen.add(hash);
      const vector = one(events, "state_getStorage", [SYSTEM_EVENTS_KEY, hash]);
      const block = decode(after, headUpgrade, vector, height, hash, "after");
      requireFact(!block.events.some(e => e.pallet === "System" && e.event === "CodeUpdated"),
        at(vector) + ": cannot use the head runtime across a code update");
      blocks.push(block);
    }
  }
  blocks.sort((a,b) => a.height - b.height);
  const later = blocks.filter(b => b.side === "after");
  requireFact(later[0].height > transition.firstNew.height, "later sample precedes the switch");
  const { fees, evidence } = analyzeFees(blocks);
  const metadata = { before: { bytes: before.bytes, sha256: before.digest, source: before.source },
    after: { bytes: after.bytes, sha256: after.digest, source: after.source },
    changes: shapeDiffText(before.pin.shapeText, after.pin.shapeText).trimEnd().split("\n")
      .filter(line => !line.startsWith("specs:") && !line.endsWith(": no difference in what the shapes state")) };
  return { switch: transition, metadata, sample: { before: beforeHeights, after: { first: later[0].height,
    last: top, count: seen.size, headSource: at(headHeader), runtimeSource: at(headUpgrade),
    runtimeBasis: "Head LastRuntimeUpgrade and the contiguous recorded window with no System.CodeUpdated event." },
    symbol: unit.value.tokenSymbol, decimals: unit.value.tokenDecimals, unitsSource: at(unit) }, fees, evidence,
    multipliers: recordedMultipliers(data, transition, genesis) };
}

try {
  const args = process.argv.slice(2);
  const data = replay();
  let selected;
  if (!args.length) selected = data;
  else if (args.length === 1 && ["switch","metadata","sample","evidence","multipliers"].includes(args[0])) selected = data[args[0]];
  else if (args.length === 2 && args[0] === "fee" && Object.hasOwn(data.fees,args[1])) selected = data.fees[args[1]];
  else throw new Error("usage: node scripts/replay-1014049-note.mjs [switch|metadata|sample|evidence|multipliers|fee opened|fee timeout|fee settled|fee evidence|fee upfront|fee transfer]");
  process.stdout.write(JSON.stringify(selected, null, 2) + "\n");
} catch (error) {
  process.stderr.write("Note replay refused: " + error.message + "\n");
  process.exitCode = 1;
}
