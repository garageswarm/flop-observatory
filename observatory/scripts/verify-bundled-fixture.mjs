import { createHash } from "node:crypto";
import { readdirSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const fixtureRel = "fixtures/payment-456258-with-channel";
const schema = "flop-observatory/requests@0";
const pins = {
  "fixtures/payment-456258-with-channel/lists/anchor-456258.json": "2b2acd289805a10deb4f07de36d93f91a32b4174a937998947e950484a554228",
  "fixtures/payment-456258-with-channel/lists/block-456258.json": "513e23d8df461c06cbf2a7f99d0d1e95edbb3488686d482fd0c39dfe54ab22cd",
  "fixtures/payment-456258-with-channel/lists/channel-456258.json": "0aeba51e2244d2da349578bd37566928c01b9e22f31c9e55b1795d94e34c5164",
  "fixtures/payment-456258-with-channel/lists/parent-metadata-456258.json": "3e7255b1ab22eb081976750ccacddefd587e3fedda61fb39ff9af50319b97ae3",
  "fixtures/payment-456258-with-channel/runs/anchor-456258/SHA256SUMS": "da8949c76739a94804a35da33e0f119a9ce948fe94ed6dc272c9e776fc519c04",
  "fixtures/payment-456258-with-channel/runs/anchor-456258/run.json": "64835acd7adb0334fec23b5747372deb5e8b22c6452cf0796ced95384ced9204",
  "fixtures/payment-456258-with-channel/runs/anchor-456258/tape.jsonl": "40b54df83a101b728dcd63ed657501b6589988b55ff20b7cd2740edb9f42fe50",
  "fixtures/payment-456258-with-channel/runs/block-456258/SHA256SUMS": "1e819763880a2b4be4efc63edeede15fb13d411e2c2e192658f4ea521cc1e763",
  "fixtures/payment-456258-with-channel/runs/block-456258/run.json": "d6487ed71e17b32d8b236ae0feac36016df1fcc4b6f29a58efd7f2f8060bd328",
  "fixtures/payment-456258-with-channel/runs/block-456258/tape.jsonl": "3eb2eeb796fb8169f6bfb3ebf61fa360a0f11fba50036787b2137531b9fb6bc6",
  "fixtures/payment-456258-with-channel/runs/channel-456258/SHA256SUMS": "f9ad65e9451ce62fc99419693ded5706d1a00f4d3084a24169f45fbcbba794f5",
  "fixtures/payment-456258-with-channel/runs/channel-456258/run.json": "81e8fe27d62824991c2e8b2d8269d1b64e946028782d1a14adabe2d4c1a78496",
  "fixtures/payment-456258-with-channel/runs/channel-456258/tape.jsonl": "e04859fcca7c82d59cf0e810ebded2fa43234443b38d486f1f3239c75e9bba67",
  "fixtures/payment-456258-with-channel/runs/parent-metadata-456258/SHA256SUMS": "d770129dcd16e28f988e33e0b529169820968b087740fc293d9fcbf07a371a4d",
  "fixtures/payment-456258-with-channel/runs/parent-metadata-456258/run.json": "d96a12b0a22d54000ffbef2149fa6c763023b61fe791545e56e75d82fd947813",
  "fixtures/payment-456258-with-channel/runs/parent-metadata-456258/tape.jsonl": "7c05fa0e78a38f6334783e8fb116490aa1fde0336917887b7e97fe26dbbb9d14"
};
const expectedCalls = {
  "fixtures/payment-456258-with-channel/lists/anchor-456258.json": [
    {
      "method": "chain_getBlockHash",
      "params": [
        0
      ],
      "why": "Read the genesis hash, so the recording names its chain."
    },
    {
      "method": "chain_getFinalizedHead",
      "params": [],
      "why": "Hold the head reported by this node."
    },
    {
      "method": "chain_getBlockHash",
      "params": [
        456258
      ],
      "why": "Read the hash this node gives for height 456258."
    }
  ],
  "fixtures/payment-456258-with-channel/lists/block-456258.json": [
    {
      "method": "chain_getHeader",
      "params": [
        "0xd79651942198bfeb8359517df918caa50ca9b6d89c676982accfd631d4048107"
      ],
      "why": "Read the header for its number and parent."
    },
    {
      "method": "chain_getBlock",
      "params": [
        "0xd79651942198bfeb8359517df918caa50ca9b6d89c676982accfd631d4048107"
      ],
      "why": "Read all extrinsics in order."
    },
    {
      "method": "state_getStorage",
      "params": [
        "0x26aa394eea5630e07c48ae0c9558cef780d41e5e16056765bc8461851072c9d7",
        "0xd79651942198bfeb8359517df918caa50ca9b6d89c676982accfd631d4048107"
      ],
      "why": "Read the full event vector including phase and fees."
    },
    {
      "method": "state_getStorage",
      "params": [
        "0x26aa394eea5630e07c48ae0c9558cef7f9cce9c888469bb1a0dceaa129672ef8",
        "0xd79651942198bfeb8359517df918caa50ca9b6d89c676982accfd631d4048107"
      ],
      "why": "Read LastRuntimeUpgrade."
    },
    {
      "method": "state_getRuntimeVersion",
      "params": [
        "0xd79651942198bfeb8359517df918caa50ca9b6d89c676982accfd631d4048107"
      ],
      "why": "Identify the runtime at this state."
    }
  ],
  "fixtures/payment-456258-with-channel/lists/channel-456258.json": [
    {
      "method": "state_getStorage",
      "params": [
        "0x130ba67ef498736437f36679a246a7547759ccc18de172078306ca5973251a7b53fb5c29c9f984502c5e538c680d76e3b9cf90c5cbe33c93aa50e8d97bb270efb78a38e130cfa8ff4095f572aea7f6ba",
        "0xe4d8ecaf9b66593a944026a5de53ce25ac824d049ff2c41c50524741c88f7e86"
      ],
      "why": "Read ComputeChannel.Channels before block 456258 extrinsic 5 for channel 0xb9cf90c5cbe33c93aa50e8d97bb270efb78a38e130cfa8ff4095f572aea7f6ba."
    },
    {
      "method": "state_getStorage",
      "params": [
        "0x130ba67ef498736437f36679a246a7547759ccc18de172078306ca5973251a7b53fb5c29c9f984502c5e538c680d76e3b9cf90c5cbe33c93aa50e8d97bb270efb78a38e130cfa8ff4095f572aea7f6ba",
        "0xd79651942198bfeb8359517df918caa50ca9b6d89c676982accfd631d4048107"
      ],
      "why": "Read ComputeChannel.Channels after block 456258 extrinsic 5 for channel 0xb9cf90c5cbe33c93aa50e8d97bb270efb78a38e130cfa8ff4095f572aea7f6ba."
    }
  ],
  "fixtures/payment-456258-with-channel/lists/parent-metadata-456258.json": [
    {
      "method": "state_getMetadata",
      "params": [
        "0xe4d8ecaf9b66593a944026a5de53ce25ac824d049ff2c41c50524741c88f7e86"
      ],
      "why": "Read metadata at this exact state."
    },
    {
      "method": "state_getRuntimeVersion",
      "params": [
        "0xe4d8ecaf9b66593a944026a5de53ce25ac824d049ff2c41c50524741c88f7e86"
      ],
      "why": "Identify the runtime at this state."
    }
  ]
};

function mismatch(path) {
  const err = new Error("mismatch");
  err.mismatchPath = path;
  throw err;
}

function canon(value) {
  if (Array.isArray(value)) return "[" + value.map(canon).join(",") + "]";
  if (value !== null && typeof value === "object") {
    const keys = Object.keys(value).sort();
    return "{" + keys.map((key) => JSON.stringify(key) + ":" + canon(value[key])).join(",") + "}";
  }
  return JSON.stringify(value);
}

function digest(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function abs(packageRoot, rel) {
  return join(packageRoot, ...rel.split("/"));
}

function walk(dir, rel, files, dirs) {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    mismatch(rel);
  }
  entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  for (const entry of entries) {
    const child = rel + "/" + entry.name;
    if (entry.isSymbolicLink()) mismatch(child);
    if (entry.isDirectory()) {
      dirs.push(child);
      walk(join(dir, entry.name), child, files, dirs);
    } else if (entry.isFile()) {
      files.push(child);
    } else {
      mismatch(child);
    }
  }
}

function sameSet(got, expected, path) {
  const left = [...got].sort();
  const right = [...expected].sort();
  if (left.join("\n") !== right.join("\n")) mismatch(path);
}

function callsMatch(doc, expected) {
  if (doc === null || typeof doc !== "object" || Array.isArray(doc)) return false;
  if (Object.keys(doc).sort().join("\n") !== "calls\nschema") return false;
  if (doc.schema !== schema) return false;
  return canon(doc.calls) === canon(expected);
}

export function verifyFixture(packageRoot) {
  try {
    const files = [];
    const dirs = [];
    walk(abs(packageRoot, fixtureRel), fixtureRel, files, dirs);
    const expectedFiles = Object.keys(pins);
    sameSet(files, expectedFiles, fixtureRel);
    const expectedDirs = new Set();
    const fixtureDepth = fixtureRel.split("/").length;
    for (const rel of expectedFiles) {
      const parts = rel.split("/");
      for (let i = fixtureDepth + 1; i < parts.length; i += 1) expectedDirs.add(parts.slice(0, i).join("/"));
    }
    sameSet(dirs, expectedDirs, fixtureRel);
    let listCount = 0;
    for (const rel of expectedFiles.sort()) {
      let bytes;
      try {
        bytes = readFileSync(abs(packageRoot, rel));
      } catch {
        mismatch(rel);
      }
      if (Object.prototype.hasOwnProperty.call(expectedCalls, rel)) {
        listCount += 1;
        let doc;
        try {
          doc = JSON.parse(bytes.toString("utf8"));
        } catch {
          mismatch(rel);
        }
        if (!callsMatch(doc, expectedCalls[rel])) mismatch(rel);
      }
      if (digest(bytes) !== pins[rel]) mismatch(rel);
    }
    const runCount = dirs.filter((rel) => rel.startsWith(fixtureRel + "/runs/")).length;
    const text =
      "fixture " + fixtureRel + "\n" +
      "lists " + listCount + "\n" +
      "runs " + runCount + "\n" +
      "files " + expectedFiles.length + "\n" +
      "result FIXTURE MATCH\n";
    return { ok: true, text };
  } catch (err) {
    if (err && typeof err.mismatchPath === "string") {
      return { ok: false, text: "result MISMATCH\npath " + err.mismatchPath + "\n" };
    }
    throw err;
  }
}

function invokedDirectly() {
  const arg = process.argv[1];
  if (!arg) return false;
  try {
    return import.meta.url === pathToFileURL(realpathSync(arg)).href;
  } catch {
    return false;
  }
}

if (invokedDirectly()) {
  const root = dirname(dirname(fileURLToPath(import.meta.url)));
  const out = verifyFixture(root);
  process.stdout.write(out.text);
  if (!out.ok) process.exit(1);
}
