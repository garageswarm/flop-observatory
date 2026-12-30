// Runtime-scoped shape tables, storage keys, differential SCALE decoding, and pre-1014042
// compatibility checks for flop-testnet >= 1014042 voucher, timestamp, and pause state:
// 1. All nine pre-1014042 shapes/*.json files and all eight pre-1014042 shapes/diff-*.txt files
//    remain identical byte for byte, and available pre-1014042 metadata fixtures re-derive their
//    committed shape files byte for byte.
// 2. SCOPED_TABLES, statesTestnetVoucher, tablesFor, and shape-diff.mjs scope the thirteen voucher,
//    timestamp, and pause storage entries and Ledger.MaxInstruments constant to flop-testnet >= 1014042
//    (including future flop-testnet upgrades >= 1014043) while excluding pre-1014042 testnet and
//    all tzkv-runtime versions.
// 3. All nine full storage keys and five map prefixes are derived by code from pallet and item names
//    and match the candidate 1014042 metadata and literal hex keys byte for byte.
// 4. Every scoped storage entry and constant decodes identically against polkadot-api, with null
//    answers kept as stored: false (null for Optional entries, never 0) and wrong keys refused.
// 5. Recordings from flop-testnet 1014040, 1014039, and 1014035 decode as before, keep missing
//    values as null / UNKNOWN (never 0), and refuse 1014042-scoped storage entries and constants.
import { createHash } from "node:crypto";
import { readFileSync, rmSync } from "node:fs";
import { getDynamicBuilder, getLookupFn } from "@polkadot-api/metadata-builders";
import { decAnyMetadata, unifyMetadata } from "@polkadot-api/substrate-bindings";
import { describe, expect, it, onTestFinished } from "vitest";
import { ShapeRefused, checkShape, readShape, shapeDiff, shapeDiffText } from "../scripts/shape-diff.mjs";
import { checkPayment, renderPayment } from "../src/payment-check.js";
import {
  decodeBlockEvents,
  decodeConstantValue,
  decodeStorageValue,
  isStatedConstantFor,
  isStatedEntryFor,
  runtimeOfBlock,
  statesTestnetVoucher,
  storageKeyOf,
} from "../src/scale/block.js";
import { type Metadata, parseMetadata } from "../src/scale/metadata.js";
import { ScaleError, toHex } from "../src/scale/reader.js";
import {
  type ReviewedShape,
  REVIEWED,
  SCOPED_TABLES,
  type ShapeValue,
  STATED_CONSTANTS,
  STATED_ENTRIES,
  deriveShape,
  isScopedConstant,
  isScopedEntry,
  pinShape,
  shapeText,
  statedConstantsOf,
  statedEntriesOf,
  statesMarketPrice,
  tablesFor,
  transitionDifferences,
} from "../src/scale/shape.js";
import { storageEntryOf, storageKey, twox128 } from "../src/scale/storage-key.js";
import { DEVNET_GENESIS } from "../src/status.js";
import { UPGRADE_KEYS, watchUpgrade } from "../src/upgrade-watch.js";
import { sample } from "./helpers/payment-sample.js";
import { plain } from "./helpers/plain.js";
import { bodyAt, executingMetadata, recordedBoundary } from "./helpers/recorded-testnet-boundary.js";
import { recordedRun1 } from "./helpers/recorded-testnet-run1.js";
import { referenceShape } from "./helpers/reference-shape.js";
import { cat, compact, str, u32 } from "./helpers/scale-write.js";

const UTF8 = new TextEncoder();
const pkgUrl = new URL("../", import.meta.url);
const readPkg = (rel: string): string => readFileSync(new URL(rel, pkgUrl), "utf8");
const hexBytes = (hex: string): Uint8Array => Uint8Array.from(Buffer.from(hex.slice(2), "hex"));
const sha256 = (data: Uint8Array | string): string => createHash("sha256").update(data).digest("hex");

const TESTNET_GENESIS = "0x918abd58fb16306b30ef3886514cfaebffecb4de43e82b6f8ec4795c43cfd800";

const candidateDir = "fixtures/testnet-1014042-candidate/";
const meta42Bytes = Uint8Array.from(readFileSync(new URL(`${candidateDir}metadata.scale`, pkgUrl)));
const shape42Text = readPkg("shapes/flop-testnet-1014042.json");
const md42 = parseMetadata(meta42Bytes);
const ref42 = decAnyMetadata(meta42Bytes);
const builder42 = getDynamicBuilder(getLookupFn(unifyMetadata(ref42)));
const upgrade42Bytes = cat(compact(1014042), str("flop-testnet"));

const pin42 = {
  specName: "flop-testnet",
  specVersion: 1014042,
  genesisHash: TESTNET_GENESIS,
  lastRuntimeUpgrade: upgrade42Bytes,
  metadata: meta42Bytes,
  shapeText: shape42Text,
} as const;

const windowMetaLine = readPkg("fixtures/testnet-1014040-window/runs/meta-304224/tape.jsonl").trim().split("\n")[1]!;
const meta40Bytes = hexBytes((JSON.parse(windowMetaLine) as { answer: { result: string } }).answer.result);
const shape40Text = readPkg("shapes/flop-testnet-1014040.json");
const meta14Line = readPkg("fixtures/recording-20261111160917-3c228907aa129a01/tape.jsonl")
  .trim()
  .split("\n")
  .find((l) => l.includes('"state_getMetadata"'))!;
const meta14Bytes = hexBytes((JSON.parse(meta14Line) as { answer: { result: string } }).answer.result);
const shape14Text = readPkg("shapes/tzkv-runtime-1014014.json");
const upgrade40Bytes = cat(compact(1014040), str("flop-testnet"));

const pin40 = {
  specName: "flop-testnet",
  specVersion: 1014040,
  genesisHash: TESTNET_GENESIS,
  lastRuntimeUpgrade: upgrade40Bytes,
  metadata: meta40Bytes,
  shapeText: shape40Text,
} as const;

const VOUCHER_SCOPED_ENTRIES: readonly (readonly [pallet: string, entry: string])[] = [
  ["Assets", "Asset"],
  ["Assets", "Account"],
  ["Assets", "Metadata"],
  ["Holder", "BalancesOnHold"],
  ["Ledger", "Instruments"],
  ["Campaign", "Campaign"],
  ["Campaign", "ObservedTime"],
  ["RetainedBootstrap", "Configuration"],
  ["RetainedBootstrap", "BootstrappedAt"],
  ["RetainedMint", "Cutoff"],
  ["Timestamp", "Now"],
  ["EmergencyPause", "GlobalPause"],
  ["EmergencyPause", "PausedPallets"],
];

function leUnsigned(value: bigint, width: number): Uint8Array {
  const out = new Uint8Array(width);
  let rest = value;
  for (let i = 0; i < width; i++) {
    out[i] = Number(rest & 0xffn);
    rest >>= 8n;
  }
  if (rest !== 0n) throw new Error(`overflow encoding width ${width}`);
  return out;
}

/** Mutates the SCALE-encoded specName and specVersion inside System.Version constant on a parsed Metadata copy. */
function withSpec(md: Metadata, specName: string, specVersion: number): Metadata {
  const sn = str(specName);
  const pallets = md.pallets.map((p) => {
    if (p.name !== "System") return p;
    return {
      ...p,
      constants: p.constants.map((c) => {
        if (c.name !== "Version") return c;
        // RuntimeVersion starts with spec_name: String, impl_name: String, authoring_version: u32, spec_version: u32.
        const specLen = Number(c.value[0]! >> 2);
        const implOffset = 1 + specLen;
        const implLen = Number(c.value[implOffset]! >> 2);
        const afterImpl = implOffset + 1 + implLen;
        const nextVal = cat(
          sn,
          c.value.slice(implOffset, afterImpl),
          c.value.slice(afterImpl, afterImpl + 4),
          u32(specVersion),
          c.value.slice(afterImpl + 8),
        );
        return { ...c, value: nextVal };
      }),
    };
  });
  return { ...md, pallets };
}

function withSpecVersion(md: Metadata, specVersion: number): Metadata {
  return withSpec(md, "flop-testnet", specVersion);
}

describe("pre-1014042 shape files and committed diffs stay byte-for-byte identical", () => {
  const PRE_1014042_SHAPES: readonly (readonly [shapeFile: string, expectedSha256: string])[] = [
    ["shapes/tzkv-runtime-1014014.json", "f9dd5460506e98041f6f92681272ead299fca33f553f055fbc322039d7fdc513"],
    ["shapes/tzkv-runtime-1014020.json", "59ff2f5a1f5c384053d5a9265d57ba64e00c0805867cfc1b42f5c7925baba0f2"],
    ["shapes/tzkv-runtime-1014027.json", "c3dd4cb7cea4cfbc69cebfb1e2e6be4e286e03d6a81863618e4dc61f95762960"],
    ["shapes/tzkv-runtime-1014029.json", "11203cea268625b03b627a2851e389498ab6e1f347b11235ecaeb92976ffe587"],
    ["shapes/tzkv-runtime-1014031.json", "de2e8b641a567c8bbc4a96b222ea7e0d03d7d214d7da997a001cfb7f584380ba"],
    ["shapes/flop-testnet-1014035.json", "99c388da8a15cfbdaa0dca1cdd0654486c6cca41c685f9679dedca2120f17578"],
    ["shapes/tzkv-runtime-1014038.json", "40d339fa9c82db584cf936de5292d2d09628de10fcf662abb3977c423349a28c"],
    ["shapes/flop-testnet-1014039.json", "d4f5d6579eea631633f8702a187db816fe4b5c7fe34fb05b73d9d80f6622154d"],
    ["shapes/flop-testnet-1014040.json", "40bd7ea5c03f35758ad922b4e889e2f438a0c94ef3574466ec9c393d814db36e"],
  ];

  it("holds every pre-1014042 shapes/*.json file and REVIEWED row byte for byte", () => {
    expect(REVIEWED.slice(0, 9).map((r) => [r.shapeFile, r.shapeSha256])).toEqual(PRE_1014042_SHAPES);
    for (const [shapeFile, expectedSha] of PRE_1014042_SHAPES) {
      const raw = readPkg(shapeFile);
      expect(sha256(raw), shapeFile).toBe(expectedSha);
      const parsed = readShape(raw, shapeFile);
      expect(parsed.assets, `${shapeFile} must not carry voucher pallets`).toBeUndefined();
      expect(parsed.ledger, `${shapeFile} must not carry ledger pallet`).toBeUndefined();
    }
  });

  it("re-derives identical shape files from committed 1014014, 1014039, and 1014040 metadata and holds all eight pre-1014042 diffs", () => {
    expect(shapeText(deriveShape(parseMetadata(meta14Bytes)))).toBe(shape14Text);

    const boundary = recordedBoundary();
    const meta38Testnet = executingMetadata(
      boundary.facts,
      "0xcd5e70a3c16675e185895604befaa6f6f9e4b94643f0127a1a6f10f7ccbc7100",
    );
    expect(meta38Testnet).toBeDefined();
    const shape38TestnetText = shapeText(deriveShape(parseMetadata(meta38Testnet!.bytes)));

    const w39 = recordedRun1();
    expect(shapeText(deriveShape(parseMetadata(w39.executing.bytes)))).toBe(readPkg("shapes/flop-testnet-1014039.json"));
    expect(shapeText(deriveShape(parseMetadata(meta40Bytes)))).toBe(shape40Text);

    const committedDiffPairs: readonly (readonly [oldText: string, newText: string, diffFile: string])[] = [
      [readPkg("shapes/tzkv-runtime-1014014.json"), readPkg("shapes/tzkv-runtime-1014020.json"), "shapes/diff-tzkv-runtime-1014014-1014020.txt"],
      [readPkg("shapes/tzkv-runtime-1014020.json"), readPkg("shapes/tzkv-runtime-1014027.json"), "shapes/diff-tzkv-runtime-1014020-1014027.txt"],
      [readPkg("shapes/tzkv-runtime-1014027.json"), readPkg("shapes/tzkv-runtime-1014029.json"), "shapes/diff-tzkv-runtime-1014027-1014029.txt"],
      [readPkg("shapes/tzkv-runtime-1014029.json"), readPkg("shapes/tzkv-runtime-1014031.json"), "shapes/diff-tzkv-runtime-1014029-1014031.txt"],
      [readPkg("shapes/tzkv-runtime-1014031.json"), readPkg("shapes/tzkv-runtime-1014038.json"), "shapes/diff-tzkv-runtime-1014031-1014038.txt"],
      [readPkg("shapes/tzkv-runtime-1014031.json"), readPkg("shapes/flop-testnet-1014035.json"), "shapes/diff-tzkv-runtime-1014031-flop-testnet-1014035.txt"],
      [shape38TestnetText, readPkg("shapes/flop-testnet-1014039.json"), "shapes/diff-flop-testnet-1014038-1014039.txt"],
      [readPkg("shapes/flop-testnet-1014039.json"), shape40Text, "shapes/diff-flop-testnet-1014039-1014040.txt"],
    ];
    for (const [oldText, newText, diffFile] of committedDiffPairs) {
      expect(shapeDiffText(oldText, newText), diffFile).toBe(readPkg(diffFile));
    }
  });
});

describe("declarative SCOPED_TABLES and shape-diff scoping for flop-testnet >= 1014042", () => {
  it("scopes voucher tables to flop-testnet >= 1014042 and never to earlier testnet or devnet tzkv-runtime", () => {
    expect([STATED_ENTRIES.length, STATED_CONSTANTS.length]).toEqual([25, 11]);
    expect(SCOPED_TABLES.map((t) => t.id)).toEqual(["devnet-1014038-market-state", "testnet-1014042-fee-multiplier", "testnet-1014042-existential-deposit", "testnet-1014042-voucher"]);
    expect(Object.isFrozen(SCOPED_TABLES)).toBe(true);
    for (const scoped of SCOPED_TABLES) {
      expect(Object.isFrozen(scoped)).toBe(true);
      expect(Object.isFrozen(scoped.entries)).toBe(true);
      expect(Object.isFrozen(scoped.constants)).toBe(true);
    }

    expect(statesMarketPrice("tzkv-runtime", 1014038)).toBe(true);
    expect(statesMarketPrice("tzkv-runtime", 1014042)).toBe(false);
    expect(statesMarketPrice("flop-testnet", 1014038)).toBe(false);

    expect(statesTestnetVoucher("flop-testnet", 1014035)).toBe(false);
    expect(statesTestnetVoucher("flop-testnet", 1014039)).toBe(false);
    expect(statesTestnetVoucher("flop-testnet", 1014040)).toBe(false);
    expect(statesTestnetVoucher("flop-testnet", 1014041)).toBe(false);
    expect(statesTestnetVoucher("flop-testnet", 1014042)).toBe(true);
    expect(statesTestnetVoucher("flop-testnet", 1014043)).toBe(true);
    expect(statesTestnetVoucher("flop-testnet", "1014042")).toBe(false);
    expect(statesTestnetVoucher("tzkv-runtime", 1014038)).toBe(false);
    expect(statesTestnetVoucher("tzkv-runtime", 1014042)).toBe(false);
    expect(statesTestnetVoucher("tzkv-runtime", 1014099)).toBe(false);

    const t40 = tablesFor("flop-testnet", 1014040);
    expect([statedEntriesOf(t40.entries).length, statedConstantsOf(t40.constants).length]).toEqual([25, 11]);

    const t42 = tablesFor("flop-testnet", 1014042);
    expect([statedEntriesOf(t42.entries).length, statedConstantsOf(t42.constants).length]).toEqual([39, 13]);

    const t43 = tablesFor("flop-testnet", 1014043);
    expect(statedEntriesOf(t43.entries)).toEqual(statedEntriesOf(t42.entries));
    expect(statedConstantsOf(t43.constants)).toEqual(statedConstantsOf(t42.constants));

    const dev38 = tablesFor("tzkv-runtime", 1014038);
    expect([statedEntriesOf(dev38.entries).length, statedConstantsOf(dev38.constants).length]).toEqual([26, 11]);

    const dev42 = tablesFor("tzkv-runtime", 1014042);
    expect([statedEntriesOf(dev42.entries).length, statedConstantsOf(dev42.constants).length]).toEqual([25, 11]);

    for (const [pallet, entry] of VOUCHER_SCOPED_ENTRIES) {
      expect(isScopedEntry(pallet, entry)).toBe(true);
      expect(isStatedEntryFor("flop-testnet", 1014042, pallet, entry)).toBe(true);
      expect(isStatedEntryFor("flop-testnet", 1014045, pallet, entry)).toBe(true);
      expect(isStatedEntryFor("flop-testnet", 1014040, pallet, entry)).toBe(false);
      expect(isStatedEntryFor("tzkv-runtime", 1014042, pallet, entry)).toBe(false);
    }
    expect(isScopedConstant("Ledger", "MaxInstruments")).toBe(true);
    expect(isStatedConstantFor("flop-testnet", 1014042, "Ledger", "MaxInstruments")).toBe(true);
    expect(isStatedConstantFor("flop-testnet", 1014045, "Ledger", "MaxInstruments")).toBe(true);
    expect(isStatedConstantFor("flop-testnet", 1014040, "Ledger", "MaxInstruments")).toBe(false);
    expect(isStatedConstantFor("tzkv-runtime", 1014042, "Ledger", "MaxInstruments")).toBe(false);
  });

  it("carries voucher sections forward to flop-testnet >= 1014043 in deriveShape and shapeDiff, and refuses mismatched shape sections", () => {
    const md43 = withSpecVersion(md42, 1014043);
    const shape43Text = shapeText(deriveShape(md43));
    const s42 = readShape(shape42Text, "flop-testnet-1014042.json");
    const s43 = readShape(shape43Text, "flop-testnet-1014043.json");
    expect(s43.spec_version).toBe(1014043);

    const diff42to43 = shapeDiff(s42, s43);
    expect(diff42to43[0]).toBe("specs: flop-testnet 1014042 to flop-testnet 1014043");
    for (const pallet of [
      "Assets",
      "Holder",
      "Ledger",
      "Campaign",
      "RetainedBootstrap",
      "RetainedMint",
      "Timestamp",
      "EmergencyPause",
    ]) {
      expect(diff42to43).toContain(`${pallet}: no difference in what the shapes state`);
    }

    // Mutate Ledger.MaxInstruments value in s43 and verify shapeDiff reports the voucher constant change.
    const s43Changed = structuredClone(s43) as Record<string, Record<string, Record<string, { value: string }>>>;
    s43Changed.ledger!.constants!.max_instruments!.value = "0x04000000";
    expect(shapeDiff(s42, s43Changed)).toContain(
      'Ledger.MaxInstruments constant value bytes: was "0x03000000", now "0x04000000"',
    );

    // A 1014042+ shape missing a voucher pallet or a 1014040 / tzkv-runtime shape carrying one is refused.
    const missingCampaign = structuredClone(s42) as Record<string, unknown>;
    delete missingCampaign.campaign;
    expect(() => checkShape(missingCampaign, "missing-campaign")).toThrow(ShapeRefused);

    const s40WithCampaign = { ...(JSON.parse(shape40Text) as Record<string, unknown>), campaign: s42.campaign };
    expect(() => checkShape(s40WithCampaign, "extra-campaign-1014040")).toThrow(ShapeRefused);

    const devnetWithVoucher = { ...structuredClone(s42), spec_name: "tzkv-runtime" };
    expect(() => checkShape(devnetWithVoucher, "devnet-1014042")).toThrow(ShapeRefused);
  });

  it("refuses non-integer, infinite, negative, and above-u32 specVersion values on voucher shapes", () => {
    const s42 = JSON.parse(shape42Text) as Record<string, unknown>;
    for (const invalidVer of [
      1014042.5,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      Number.NaN,
      -1,
      -0,
      4294967296,
      9007199254740992,
    ]) {
      expect(statesTestnetVoucher("flop-testnet", invalidVer), String(invalidVer)).toBe(false);
      expect(isStatedEntryFor("flop-testnet", invalidVer, "Campaign", "Campaign"), String(invalidVer)).toBe(false);
      expect(isStatedConstantFor("flop-testnet", invalidVer, "Ledger", "MaxInstruments"), String(invalidVer)).toBe(false);
      const tbl = tablesFor("flop-testnet", invalidVer);
      expect([statedEntriesOf(tbl.entries).length, statedConstantsOf(tbl.constants).length]).toEqual([25, 11]);
      expect(() => checkShape({ ...s42, spec_version: invalidVer }, `s42-${String(invalidVer)}`)).toThrow(ShapeRefused);
    }
    expect(statesTestnetVoucher("flop-testnet", 0xffffffff)).toBe(true);
    expect(isStatedEntryFor("flop-testnet", 0xffffffff, "Campaign", "Campaign")).toBe(true);
    expect(isStatedConstantFor("flop-testnet", 0xffffffff, "Ledger", "MaxInstruments")).toBe(true);
    expect(() => checkShape({ ...s42, spec_version: 0xffffffff }, "ver-u32-max")).not.toThrow();
  });

  it("refuses u32 overflow spec_version 4294967296 on non-voucher shapes in checkShape, readShape, and shapeDiff", () => {
    const s40 = JSON.parse(shape40Text) as Record<string, unknown>;
    const s42 = JSON.parse(shape42Text) as Record<string, unknown>;
    expect(() => checkShape({ ...s40, spec_version: 0x100000000 }, "u32-overflow")).toThrow(ShapeRefused);
    expect(() => readShape(JSON.stringify({ ...s40, spec_version: 0x100000000 }), "u32-overflow")).toThrow(ShapeRefused);
    expect(() => shapeDiff(s42, { ...s40, spec_version: 0x100000000 })).toThrow(ShapeRefused);
    expect(() => checkShape({ ...s40, spec_version: 0 }, "ver-zero")).not.toThrow();
    expect(() => checkShape({ ...s40, spec_version: 1014041 }, "ver-1014041")).not.toThrow();
  });

  it("refuses unsafe integer spec_version 9007199254740992 on non-voucher shapes in checkShape, readShape, and shapeDiff", () => {
    const s40 = JSON.parse(shape40Text) as Record<string, unknown>;
    const s42 = JSON.parse(shape42Text) as Record<string, unknown>;
    expect(() => checkShape({ ...s40, spec_version: 9007199254740992 }, "unsafe-int")).toThrow(ShapeRefused);
    expect(() => readShape(JSON.stringify({ ...s40, spec_version: 9007199254740992 }), "unsafe-int")).toThrow(ShapeRefused);
    expect(() => shapeDiff(s42, { ...s40, spec_version: 9007199254740992 })).toThrow(ShapeRefused);
  });

  it("refuses negative and negative-zero spec_version on non-voucher shapes in checkShape, readShape, and shapeDiff", () => {
    const s40 = JSON.parse(shape40Text) as Record<string, unknown>;
    const s42 = JSON.parse(shape42Text) as Record<string, unknown>;
    expect(() => checkShape({ ...s40, spec_version: -1 }, "neg-ver")).toThrow(ShapeRefused);
    expect(() => checkShape({ ...s40, spec_version: -0 }, "neg-zero")).toThrow(ShapeRefused);
    expect(() => readShape(JSON.stringify({ ...s40, spec_version: -1 }), "neg-ver")).toThrow(ShapeRefused);
    expect(() => shapeDiff(s42, { ...s40, spec_version: -1 })).toThrow(ShapeRefused);
  });

  it("reports newly stated voucher tables on flop-testnet 1014041 to 1014042 transition in transitionDifferences", () => {
    const md41NoCamp = withSpec(parseMetadata(meta42Bytes), "flop-testnet", 1014041);
    md41NoCamp.pallets = md41NoCamp.pallets.filter((p) => p.name !== "Campaign");
    expect(transitionDifferences(md41NoCamp, md42)).toEqual([
      "TransactionPayment.NextFeeMultiplier newly stated",
      "Balances.ExistentialDeposit newly stated",
      ...VOUCHER_SCOPED_ENTRIES.map(([pallet, entry]) => `${pallet}.${entry} newly stated`),
      "Ledger.MaxInstruments newly stated",
    ]);
  });

  it("reports no longer stated voucher tables on flop-testnet 1014042 to 1014041 transition in transitionDifferences", () => {
    const md41NoCamp = withSpec(parseMetadata(meta42Bytes), "flop-testnet", 1014041);
    md41NoCamp.pallets = md41NoCamp.pallets.filter((p) => p.name !== "Campaign");
    expect(transitionDifferences(md42, md41NoCamp)).toEqual([
      "TransactionPayment.NextFeeMultiplier no longer stated",
      "Balances.ExistentialDeposit no longer stated",
      ...VOUCHER_SCOPED_ENTRIES.map(([pallet, entry]) => `${pallet}.${entry} no longer stated`),
      "Ledger.MaxInstruments no longer stated",
    ]);
  });

  it("reports no longer stated voucher tables on flop-testnet 1014042 to tzkv-runtime 1014042 transition in transitionDifferences", () => {
    const dev42NoCamp = withSpec(parseMetadata(meta42Bytes), "tzkv-runtime", 1014042);
    dev42NoCamp.pallets = dev42NoCamp.pallets.filter((p) => p.name !== "Campaign");
    expect(transitionDifferences(md42, dev42NoCamp)).toEqual([
      "TransactionPayment.NextFeeMultiplier no longer stated",
      "Balances.ExistentialDeposit no longer stated",
      ...VOUCHER_SCOPED_ENTRIES.map(([pallet, entry]) => `${pallet}.${entry} no longer stated`),
      "Ledger.MaxInstruments no longer stated",
    ]);
  });

  it("reports one-sided ModelRegistry.MarketStates transition across tzkv-runtime 1014038 and 1014039 in transitionDifferences", () => {
    const dev38 = withSpec(parseMetadata(meta42Bytes), "tzkv-runtime", 1014038);
    const dev39NoMkt = withSpec(structuredClone(parseMetadata(meta42Bytes)), "tzkv-runtime", 1014039);
    const mrStorage = dev39NoMkt.pallets.find((p) => p.name === "ModelRegistry")!.storage!;
    mrStorage.entries = mrStorage.entries.filter((e) => e.name !== "MarketStates");
    expect(transitionDifferences(dev38, dev39NoMkt)).toEqual(["ModelRegistry.MarketStates no longer stated"]);
    expect(transitionDifferences(dev39NoMkt, dev38)).toEqual(["ModelRegistry.MarketStates newly stated"]);
  });

  it("checks SCOPED_TABLES moved pallet index in transitionDifferences from 1014042 onward", () => {
    const md43 = withSpecVersion(md42, 1014043);
    expect(transitionDifferences(md42, md42)).toEqual([]);
    expect(transitionDifferences(md42, md43)).toEqual([]);
    const movedCampaign = withSpecVersion(structuredClone(parseMetadata(meta42Bytes)), 1014043);
    movedCampaign.pallets.find((p) => p.name === "Campaign")!.index = 250;
    expect(transitionDifferences(md42, movedCampaign)).toEqual(["Campaign index"]);
    const sameVerMoved = structuredClone(parseMetadata(meta42Bytes));
    sameVerMoved.pallets.find((p) => p.name === "Campaign")!.index = 250;
    expect(transitionDifferences(md42, sameVerMoved)).toEqual(["Campaign index"]);
  });

  it("checks SCOPED_TABLES mutated storage value type in transitionDifferences from 1014042 onward", () => {
    const renamedState = withSpecVersion(structuredClone(parseMetadata(meta42Bytes)), 1014043);
    const campaignEntry = renamedState.pallets
      .find((p) => p.name === "Campaign")!
      .storage!.entries.find((e) => e.name === "Campaign")!;
    const stateDef = renamedState.types[campaignEntry.value]!.def;
    if (stateDef.kind !== "variant") throw new Error("expected Campaign.Campaign variant");
    stateDef.variants[0]!.name = "MutatedVariant";
    expect(transitionDifferences(md42, renamedState)).toEqual(["Campaign.Campaign value"]);
  });

  it("checks SCOPED_TABLES dropped storage entry in transitionDifferences from 1014042 onward", () => {
    const droppedAccount = withSpecVersion(structuredClone(parseMetadata(meta42Bytes)), 1014043);
    const assetsStorage = droppedAccount.pallets.find((p) => p.name === "Assets")!.storage!;
    assetsStorage.entries = assetsStorage.entries.filter((e) => e.name !== "Account");
    expect(transitionDifferences(md42, droppedAccount)).toEqual(["Assets.Account presence"]);
  });

  it("checks SCOPED_TABLES changed constant type in transitionDifferences from 1014042 onward", () => {
    const changedConst = withSpecVersion(structuredClone(parseMetadata(meta42Bytes)), 1014043);
    changedConst.pallets
      .find((p) => p.name === "Ledger")!
      .constants.find((c) => c.name === "MaxInstruments")!.type = 0;
    expect(transitionDifferences(md42, changedConst)).toEqual(["Ledger.MaxInstruments type"]);
  });

  it("checks SCOPED_TABLES changed constant value bytes and constant presence in transitionDifferences from 1014042 onward", () => {
    const changedConstVal = withSpecVersion(structuredClone(parseMetadata(meta42Bytes)), 1014043);
    changedConstVal.pallets
      .find((p) => p.name === "Ledger")!
      .constants.find((c) => c.name === "MaxInstruments")!.value = u32(4);
    expect(transitionDifferences(md42, changedConstVal)).toEqual(["Ledger.MaxInstruments value"]);

    const droppedConst = withSpecVersion(structuredClone(parseMetadata(meta42Bytes)), 1014043);
    const ledgerPallet = droppedConst.pallets.find((p) => p.name === "Ledger")!;
    ledgerPallet.constants = ledgerPallet.constants.filter((c) => c.name !== "MaxInstruments");
    expect(transitionDifferences(md42, droppedConst)).toEqual(["Ledger.MaxInstruments presence"]);
  });

  it("checks SCOPED_TABLES renamed pallet storage prefix in transitionDifferences from 1014042 onward", () => {
    const prefixV2 = withSpecVersion(structuredClone(parseMetadata(meta42Bytes)), 1014043);
    prefixV2.pallets.find((p) => p.name === "Campaign")!.storage!.prefix = "CampaignV2";
    expect(transitionDifferences(md42, prefixV2)).toEqual(["Campaign storage prefix"]);
  });

  it("checks SCOPED_TABLES changed map hashers in transitionDifferences from 1014042 onward", () => {
    const hasherChg = withSpecVersion(structuredClone(parseMetadata(meta42Bytes)), 1014043);
    hasherChg.pallets
      .find((p) => p.name === "Assets")!
      .storage!.entries.find((e) => e.name === "Account")!.hashers = ["Twox64Concat", "Twox64Concat"];
    expect(transitionDifferences(md42, hasherChg)).toEqual(["Assets.Account hashers"]);
  });

  it("checks SCOPED_TABLES changed storage entry modifier in transitionDifferences from 1014042 onward", () => {
    const modDefault = withSpecVersion(structuredClone(parseMetadata(meta42Bytes)), 1014043);
    modDefault.pallets
      .find((p) => p.name === "Campaign")!
      .storage!.entries.find((e) => e.name === "Campaign")!.modifier = "Default";
    expect(transitionDifferences(md42, modDefault)).toEqual(["Campaign.Campaign modifier"]);
  });

  it("checks SCOPED_TABLES changed storage entry fallback bytes in transitionDifferences from 1014042 onward", () => {
    const fbChg = withSpecVersion(structuredClone(parseMetadata(meta42Bytes)), 1014043);
    fbChg.pallets
      .find((p) => p.name === "Timestamp")!
      .storage!.entries.find((e) => e.name === "Now")!.fallback = Uint8Array.from([1, 0, 0, 0, 0, 0, 0, 0]);
    expect(transitionDifferences(md42, fbChg)).toEqual(["Timestamp.Now fallback"]);
  });

  it("reports System.Version type when the System.Version record layout changes in transitionDifferences", () => {
    const ctrl43 = withSpecVersion(parseMetadata(meta42Bytes), 1014043);
    const verChanged = withSpecVersion(structuredClone(parseMetadata(meta42Bytes)), 1014043);
    const verConst = verChanged.pallets
      .find((p) => p.name === "System")!
      .constants.find((c) => c.name === "Version")!;
    const verDef = verChanged.types[verConst.type]!.def;
    if (verDef.kind !== "composite") throw new Error("expected System.Version composite");
    const implField = verDef.fields.find((f) => f.name === "impl_name");
    if (implField === undefined) throw new Error("expected impl_name field on System.Version");
    implField.name = "impl_title";
    expect(sha256(shapeText(deriveShape(verChanged)))).not.toBe(sha256(shapeText(deriveShape(ctrl43))));
    expect(transitionDifferences(md42, verChanged)).toEqual(["System.Version type"]);
  });

  it("refuses a one-sided scoped pallet whose storage is null in transitionDifferences", () => {
    const md41NoCamp = withSpec(parseMetadata(meta42Bytes), "flop-testnet", 1014041);
    md41NoCamp.pallets = md41NoCamp.pallets.filter((p) => p.name !== "Campaign");
    const md42NullStorage = structuredClone(parseMetadata(meta42Bytes));
    md42NullStorage.pallets = md42NullStorage.pallets.map((p) =>
      p.name === "Campaign" ? { ...p, storage: null } : p,
    );
    expect(() => deriveShape(md42NullStorage)).toThrow(ScaleError);
    expect(() => deriveShape(md42NullStorage)).toThrow(/pallet Campaign has no storage/);
    expect(() => transitionDifferences(md41NoCamp, md42NullStorage)).toThrow(ScaleError);
    expect(() => transitionDifferences(md41NoCamp, md42NullStorage)).toThrow(/pallet Campaign has no storage/);
    expect(() => transitionDifferences(md42NullStorage, md41NoCamp)).toThrow(ScaleError);
    expect(() => transitionDifferences(md42NullStorage, md41NoCamp)).toThrow(/pallet Campaign has no storage/);
  });
});

describe("derived storage keys and map prefixes for candidate 1014042 metadata", () => {
  const EXPECTED_FULL_KEYS: readonly {
    pallet: string;
    entry: string;
    keyArg: string | null;
    hex: string;
  }[] = [
    {
      pallet: "Campaign",
      entry: "Campaign",
      keyArg: null,
      hex: "0x0e135795c9da461eb0a20bd9d52839000e135795c9da461eb0a20bd9d5283900",
    },
    {
      pallet: "Campaign",
      entry: "ObservedTime",
      keyArg: null,
      hex: "0x0e135795c9da461eb0a20bd9d5283900b41b3550ff4a530c561d166b2f0202d1",
    },
    {
      pallet: "Timestamp",
      entry: "Now",
      keyArg: null,
      hex: "0xf0c365c3cf59d671eb72da0e7a4113c49f1f0515f462cdcf84e0f1d6045dfcbb",
    },
    {
      pallet: "RetainedMint",
      entry: "Cutoff",
      keyArg: null,
      hex: "0x4be156727aed98a57fd6626a3e418260cb08be6e8c4af4b36d0b218bfec450c0",
    },
    {
      pallet: "RetainedBootstrap",
      entry: "Configuration",
      keyArg: null,
      hex: "0x7f0bd1f873927216105463642888e2af06de3d8a54d27e44a9d5ce189618f22d",
    },
    {
      pallet: "RetainedBootstrap",
      entry: "BootstrappedAt",
      keyArg: null,
      hex: "0x7f0bd1f873927216105463642888e2af4313f24f5786fb5e56e7ad2ce3808538",
    },
    {
      pallet: "EmergencyPause",
      entry: "GlobalPause",
      keyArg: null,
      hex: "0xd59e920472e662e0970602a893d489c0b85315461fe80879b1cb3cf51c729728",
    },
    {
      pallet: "EmergencyPause",
      entry: "PausedPallets",
      keyArg: "RetainedMint",
      hex: "0xd59e920472e662e0970602a893d489c09ed2e3bdb0c31197d4a2853dea92dc1e4c355669e11c06ba0575ae0aebcc6bf13052657461696e65644d696e74",
    },
    {
      pallet: "EmergencyPause",
      entry: "PausedPallets",
      keyArg: "Ledger",
      hex: "0xd59e920472e662e0970602a893d489c09ed2e3bdb0c31197d4a2853dea92dc1e8f13e019c72833de05b1e2f43cac0366184c6564676572",
    },
  ];

  const EXPECTED_MAP_PREFIXES: readonly {
    pallet: string;
    entry: string;
    sampleKeys: readonly Uint8Array[];
    hex: string;
  }[] = [
    {
      pallet: "Ledger",
      entry: "Instruments",
      sampleKeys: [new Uint8Array(32).fill(0x11)],
      hex: "0x422adb579f1dbf4f3886c5cfa3bb8cc4d068c0a1c60541255db53c2f2b0462a0",
    },
    {
      pallet: "Assets",
      entry: "Asset",
      sampleKeys: [new Uint8Array(32).fill(0x22)],
      hex: "0x682a59d51ab9e48a8c8cc418ff9708d2d34371a193a751eea5883e9553457b2e",
    },
    {
      pallet: "Assets",
      entry: "Metadata",
      sampleKeys: [new Uint8Array(32).fill(0x33)],
      hex: "0x682a59d51ab9e48a8c8cc418ff9708d2b5f3822e35ca2f31ce3526eab1363fd2",
    },
    {
      pallet: "Assets",
      entry: "Account",
      sampleKeys: [new Uint8Array(32).fill(0x44), new Uint8Array(32).fill(0x55)],
      hex: "0x682a59d51ab9e48a8c8cc418ff9708d2b99d880ec681799c0cf30e8886371da9",
    },
    {
      pallet: "Holder",
      entry: "BalancesOnHold",
      sampleKeys: [new Uint8Array(32).fill(0x66), new Uint8Array(32).fill(0x77)],
      hex: "0xc8eb592ac2d4d1733f5d34e439b13e4cea054aacc32ece6e888367287e12de1e",
    },
  ];

  it("derives all 9 storage keys and 5 map prefixes from pallet and item names byte-for-byte equal to candidate metadata", () => {
    expect(EXPECTED_FULL_KEYS).toHaveLength(9);
    for (const item of EXPECTED_FULL_KEYS) {
      const keys = item.keyArg === null ? [] : [str(item.keyArg)];
      const res = storageKeyOf({ ...pin42, pallet: item.pallet, entry: item.entry, keys });
      expect(res.derived, `${item.pallet}.${item.entry}`).toBe(true);
      if (!res.derived) continue;
      expect(toHex(res.key), `${item.pallet}.${item.entry}`).toBe(item.hex);
      expect(toHex(storageKey(md42, item.pallet, item.entry, keys))).toBe(item.hex);

      const papiStorage = builder42.buildStorage(item.pallet, item.entry);
      const papiHex = item.keyArg === null ? papiStorage.keys.enc() : papiStorage.keys.enc(UTF8.encode(item.keyArg));
      expect(papiHex, `${item.pallet}.${item.entry} vs polkadot-api`).toBe(item.hex);
    }

    expect(EXPECTED_MAP_PREFIXES).toHaveLength(5);
    for (const item of EXPECTED_MAP_PREFIXES) {
      const found = storageEntryOf(md42, item.pallet, item.entry);
      const prefixBytes = cat(twox128(UTF8.encode(found.prefix)), twox128(UTF8.encode(found.entry.name)));
      expect(toHex(prefixBytes), `${item.pallet}.${item.entry} prefix`).toBe(item.hex);

      const full = storageKeyOf({ ...pin42, pallet: item.pallet, entry: item.entry, keys: item.sampleKeys });
      expect(full.derived, `${item.pallet}.${item.entry} sample full key`).toBe(true);
      if (!full.derived) continue;
      expect(toHex(full.key.slice(0, 32)), `${item.pallet}.${item.entry} full key prefix`).toBe(item.hex);
      expect(full.key.length).toBeGreaterThan(32);
    }
  });
});

describe("differential SCALE decode of 1014042 scoped storage entries, constants, and null answers", () => {
  const h256 = (fill: number) => new Uint8Array(32).fill(fill);
  const h256Hex = (fill: number) => toHex(h256(fill));

  function encodeDescriptor(fill: number, sourceIdx: 0 | 1 | 2, modeIdx: 0 | 1): Uint8Array {
    return cat(
      h256(fill),
      h256(fill + 1),
      h256(fill + 2),
      h256(fill + 3),
      h256(fill + 4),
      u32(1),
      new Uint8Array([sourceIdx]),
      new Uint8Array([modeIdx]),
      h256(fill + 5),
      u32(2),
      h256(fill + 6),
      leUnsigned(1_000_000_000_000_000_000n, 16),
      h256(fill + 7),
      u32(3),
    );
  }

  function encodeDeployment(baseFill: number, envIdx: 0 | 1 | 2 | 3): Uint8Array {
    return cat(
      h256(baseFill),
      h256(baseFill + 1),
      new Uint8Array([envIdx]),
      h256(baseFill + 2),
      h256(baseFill + 3),
      h256(0xa1),
      h256(0xa2),
      h256(0xa3),
    );
  }

  it("decodes Ledger.MaxInstruments = 3 and all 13 scoped storage entries identically to polkadot-api, including all three EarningSource variants", () => {
    const maxInst = decodeConstantValue({ ...pin42, pallet: "Ledger", constant: "MaxInstruments" });
    expect(maxInst).toEqual({
      decoded: true,
      reviewed: expect.objectContaining({ specName: "flop-testnet", specVersion: 1014042 }),
      value: 3,
    });

    // Decode all three EarningSource variants (Agent, MinerBlockReward, MinerInferenceFee) under Ledger.Instruments.
    const instTypeId = storageEntryOf(md42, "Ledger", "Instruments").entry.value;
    const sources = [
      [0, 0, "Agent", "Fixed"],
      [1, 0, "MinerBlockReward", "Fixed"],
      [2, 1, "MinerInferenceFee", "Floating"],
    ] as const;
    for (const [srcIdx, modeIdx, srcName, modeName] of sources) {
      const instKey = h256(0xa1 + srcIdx);
      const keyRes = storageKeyOf({ ...pin42, pallet: "Ledger", entry: "Instruments", keys: [instKey] });
      expect(keyRes.derived).toBe(true);
      if (!keyRes.derived) continue;
      const answer = encodeDescriptor(0x10 + srcIdx * 0x10, srcIdx, modeIdx);
      const ours = decodeStorageValue({
        ...pin42,
        pallet: "Ledger",
        entry: "Instruments",
        keys: [instKey],
        key: keyRes.key,
        answer,
      });
      expect(ours.decoded).toBe(true);
      if (!ours.decoded) continue;
      expect(ours.stored).toBe(true);
      const oursPlain = plain(md42, "ours", instTypeId, ours.value);
      const refPlain = plain(md42, "reference", instTypeId, builder42.buildStorage("Ledger", "Instruments").value.dec(answer));
      expect(oursPlain).toEqual(refPlain);
      expect((ours.value as Record<string, unknown>).source).toEqual({ variant: srcName, fields: null });
      expect((ours.value as Record<string, unknown>).conversion_mode).toEqual({ variant: modeName, fields: null });
    }

    const cases: readonly {
      pallet: string;
      entry: string;
      keys: readonly Uint8Array[];
      answer: Uint8Array;
    }[] = [
      {
        pallet: "Assets",
        entry: "Asset",
        keys: [h256(0xa1)],
        answer: cat(
          h256(1),
          h256(2),
          h256(3),
          h256(4),
          leUnsigned(50_000_000_000_000_000_000n, 16),
          leUnsigned(0n, 16),
          leUnsigned(1n, 16),
          new Uint8Array([1]),
          u32(12),
          u32(12),
          u32(0),
          new Uint8Array([0]), // AssetStatus::Live
        ),
      },
      {
        pallet: "Assets",
        entry: "Account",
        keys: [h256(0xa1), h256(0xb1)],
        answer: cat(
          leUnsigned(2_975_000_000_000_000_000n, 16),
          new Uint8Array([1]), // AccountStatus::Frozen
          new Uint8Array([1]), // ExistenceReason::Sufficient
        ),
      },
      {
        pallet: "Assets",
        entry: "Metadata",
        keys: [h256(0xa1)],
        answer: cat(leUnsigned(0n, 16), str("Testnet Voucher"), str("TVCH"), new Uint8Array([18, 0])),
      },
      {
        pallet: "Holder",
        entry: "BalancesOnHold",
        keys: [h256(0xa1), h256(0xb1)],
        answer: leUnsigned(750_000_000_000_000_000n, 16),
      },
      {
        pallet: "Campaign",
        entry: "Campaign",
        keys: [],
        answer: cat(
          new Uint8Array([1]), // CampaignState::Active
          encodeDeployment(0x30, 3), // Environment::Testnet
          leUnsigned(1_700_000_000_000n, 8),
          leUnsigned(1_800_000_000_000n, 8),
        ),
      },
      {
        pallet: "Campaign",
        entry: "ObservedTime",
        keys: [],
        answer: cat(u32(461430), leUnsigned(1_700_050_000_000n, 8)),
      },
      {
        pallet: "RetainedBootstrap",
        entry: "Configuration",
        keys: [],
        answer: cat(
          encodeDeployment(0x30, 3),
          encodeDescriptor(0x10, 0, 0),
          encodeDescriptor(0x20, 1, 0),
          encodeDescriptor(0x30, 2, 1),
        ),
      },
      {
        pallet: "RetainedBootstrap",
        entry: "BootstrappedAt",
        keys: [],
        answer: u32(452449),
      },
      {
        pallet: "RetainedMint",
        entry: "Cutoff",
        keys: [],
        answer: u32(900000),
      },
      {
        pallet: "Timestamp",
        entry: "Now",
        keys: [],
        answer: leUnsigned(1_700_050_006_000n, 8),
      },
      {
        pallet: "EmergencyPause",
        entry: "GlobalPause",
        keys: [],
        answer: cat(str("scheduled maintenance"), u32(460000), u32(460600)),
      },
      {
        pallet: "EmergencyPause",
        entry: "PausedPallets",
        keys: [str("RetainedMint")],
        answer: cat(str("mint pause check"), u32(461000), u32(461300)),
      },
    ];

    for (const c of cases) {
      const keyRes = storageKeyOf({ ...pin42, pallet: c.pallet, entry: c.entry, keys: c.keys });
      expect(keyRes.derived, `${c.pallet}.${c.entry} key`).toBe(true);
      if (!keyRes.derived) continue;
      const ours = decodeStorageValue({
        ...pin42,
        pallet: c.pallet,
        entry: c.entry,
        keys: c.keys,
        key: keyRes.key,
        answer: c.answer,
      });
      expect(ours.decoded, `${c.pallet}.${c.entry} decode`).toBe(true);
      if (!ours.decoded) continue;
      expect(ours.stored).toBe(true);
      const valTypeId = storageEntryOf(md42, c.pallet, c.entry).entry.value;
      const oursPlain = plain(md42, "ours", valTypeId, ours.value);
      const rawRef = builder42.buildStorage(c.pallet, c.entry).value.dec(c.answer);
      const normalizedRef =
        c.pallet === "Assets" &&
        c.entry === "Account" &&
        rawRef !== null &&
        typeof rawRef === "object" &&
        !("extra" in rawRef)
          ? { ...(rawRef as Record<string, unknown>), extra: undefined }
          : rawRef;
      const refPlain = plain(md42, "reference", valTypeId, normalizedRef);
      expect(oursPlain, `${c.pallet}.${c.entry} matches polkadot-api`).toEqual(refPlain);
    }
    expect(h256Hex(0xa1)).toHaveLength(66);
  });

  it("keeps null storage answers as stored: false (null for Optional entries, never 0) and refuses wrong keys or unstated items", () => {
    const optionalChecks: readonly [pallet: string, entry: string, keys: readonly Uint8Array[]][] = [
      ["Assets", "Asset", [h256(0xa1)]],
      ["Assets", "Account", [h256(0xa1), h256(0xb1)]],
      ["Holder", "BalancesOnHold", [h256(0xa1), h256(0xb1)]],
      ["Ledger", "Instruments", [h256(0xa1)]],
      ["Campaign", "Campaign", []],
      ["Campaign", "ObservedTime", []],
      ["RetainedBootstrap", "Configuration", []],
      ["RetainedBootstrap", "BootstrappedAt", []],
      ["RetainedMint", "Cutoff", []],
      ["EmergencyPause", "GlobalPause", []],
      ["EmergencyPause", "PausedPallets", [str("Ledger")]],
    ];
    for (const [pallet, entry, keys] of optionalChecks) {
      const keyRes = storageKeyOf({ ...pin42, pallet, entry, keys });
      expect(keyRes.derived).toBe(true);
      if (!keyRes.derived) continue;
      const res = decodeStorageValue({ ...pin42, pallet, entry, keys, key: keyRes.key, answer: null });
      expect(res, `${pallet}.${entry} null answer`).toEqual({
        decoded: true,
        reviewed: expect.objectContaining({ specName: "flop-testnet", specVersion: 1014042 }),
        stored: false,
        value: null,
      });
    }

    // Default entries report stored: false so metadata fallback is never confused with a stored chain value.
    const tsKey = storageKeyOf({ ...pin42, pallet: "Timestamp", entry: "Now", keys: [] });
    expect(tsKey.derived).toBe(true);
    if (tsKey.derived) {
      const tsNull = decodeStorageValue({ ...pin42, pallet: "Timestamp", entry: "Now", keys: [], key: tsKey.key, answer: null });
      expect(tsNull).toEqual({
        decoded: true,
        reviewed: expect.objectContaining({ specName: "flop-testnet", specVersion: 1014042 }),
        stored: false,
        value: "0",
      });

      const wrongByte = tsKey.key.slice();
      wrongByte[0] = (wrongByte[0] ?? 0) ^ 0xff;
      expect(
        decodeStorageValue({ ...pin42, pallet: "Timestamp", entry: "Now", keys: [], key: wrongByte, answer: null }),
      ).toEqual({
        decoded: false,
        refused: "Timestamp.Now: the key asked is not the key of this entry and these key parts",
      });
    }

    expect(
      decodeStorageValue({ ...pin42, pallet: "Assets", entry: "Approvals", keys: [], key: new Uint8Array(32), answer: null }),
    ).toEqual({
      decoded: false,
      refused: 'not decoded: "Assets"."Approvals" is not a storage entry the reviewed shape states',
    });
    expect(decodeConstantValue({ ...pin42, pallet: "Ledger", constant: "UnknownConstant" })).toEqual({
      decoded: false,
      refused: 'not decoded: "Ledger"."UnknownConstant" is not a constant the reviewed shape states',
    });
  });
});

describe("pre-1014042 recordings (1014040, 1014039, 1014035) decode as before and keep UNKNOWN null", () => {
  it("decodes flop-testnet 1014040 fixtures identically and refuses 1014042 voucher entries under 1014040", () => {
    const ch396572 = "0x8ac17ccf172a18e70cf47e93b5885acfb48f21233b9fbbcef8f39b623ea414d9";
    const pay40 = checkPayment(
      new URL("../fixtures/payment-396572-with-channel", import.meta.url).pathname,
      ch396572,
      "2.975",
    );
    expect(pay40.status).toBe("settled");
    expect(pay40.height).toBe(396572);
    expect(pay40.minerPaidRaw).toBe("2975000000000000000");
    expect(pay40.reportedMinerRaw).toBe("2975000000000000000");
    expect(pay40.matchesExpected).toBe(true);
    expect(pay40.atOrUnderFinalizedHead).toBeNull();
    expect(pay40.runtime.specVersion).toBe(1014040);

    // Unjoined 1014040 payment recording without channel read keeps minerPaidRaw and matchesExpected null (UNKNOWN, never 0).
    const sampleDir = sample();
    onTestFinished(() => rmSync(sampleDir, { recursive: true, force: true }));
    const unjoined40 = checkPayment(sampleDir, ch396572, "2.975");
    expect(unjoined40.minerPaidRaw).toBeNull();
    expect(unjoined40.matchesExpected).toBeNull();
    expect(renderPayment(unjoined40)).toContain("UNKNOWN");
    expect(renderPayment(unjoined40)).not.toContain("Miner paid: 0");

    for (const [pallet, entry] of VOUCHER_SCOPED_ENTRIES) {
      expect(storageKeyOf({ ...pin40, pallet, entry, keys: [] })).toEqual({
        derived: false,
        refused: `not derived: ${pallet}.${entry} is outside this runtime’s reviewed shape`,
      });
      expect(
        decodeStorageValue({ ...pin40, pallet, entry, keys: [], key: new Uint8Array(32), answer: null }),
      ).toEqual({
        decoded: false,
        refused: `not decoded: ${pallet}.${entry} is outside this runtime’s reviewed shape`,
      });
    }
    expect(decodeConstantValue({ ...pin40, pallet: "Ledger", constant: "MaxInstruments" })).toEqual({
      decoded: false,
      refused: "not decoded: Ledger.MaxInstruments is outside this runtime’s reviewed shape",
    });
  });

  it("decodes flop-testnet 1014039 witness and boundary fixtures identically and refuses 1014042 voucher entries under 1014039", () => {
    const w39 = recordedRun1();
    const shape39Text = readPkg("shapes/flop-testnet-1014039.json");
    const rt39 = runtimeOfBlock(w39.lastRuntimeUpgrade, w39.genesis);
    expect(rt39).toEqual({
      found: true,
      reviewed: expect.objectContaining({
        specName: "flop-testnet",
        specVersion: 1014039,
        genesisHash: TESTNET_GENESIS,
      }),
    });

    const boundary = recordedBoundary();
    const hash144105 = "0x81b71605f8b057c041127250ed8fb910a0f80ee5830dbcd1650feda4828c0183";
    const eventsHex144105 = boundary.facts.answerTo("state_getStorage", [
      "0x26aa394eea5630e07c48ae0c9558cef780d41e5e16056765bc8461851072c9d7",
      hash144105,
    ]) as string;
    const lruHex144105 = boundary.facts.answerTo("state_getStorage", [UPGRADE_KEYS.lastRuntimeUpgrade, hash144105]) as string;
    const evRes = decodeBlockEvents({
      specName: "flop-testnet",
      specVersion: 1014039,
      genesisHash: TESTNET_GENESIS,
      lastRuntimeUpgrade: hexBytes(lruHex144105),
      metadata: w39.executing.bytes,
      shapeText: shape39Text,
      events: hexBytes(eventsHex144105),
    });
    expect(evRes.decoded).toBe(true);
    if (evRes.decoded) {
      expect(evRes.reviewed.specVersion).toBe(1014039);
      expect(evRes.events.length).toBeGreaterThan(0);
    }

    const pin39 = {
      specName: "flop-testnet",
      specVersion: 1014039,
      genesisHash: TESTNET_GENESIS,
      lastRuntimeUpgrade: w39.lastRuntimeUpgrade,
      metadata: w39.executing.bytes,
      shapeText: shape39Text,
    } as const;
    expect(storageKeyOf({ ...pin39, pallet: "Campaign", entry: "Campaign", keys: [] })).toEqual({
      derived: false,
      refused: "not derived: Campaign.Campaign is outside this runtime’s reviewed shape",
    });
    expect(decodeConstantValue({ ...pin39, pallet: "Ledger", constant: "MaxInstruments" })).toEqual({
      decoded: false,
      refused: "not decoded: Ledger.MaxInstruments is outside this runtime’s reviewed shape",
    });
  });

  it("decodes flop-testnet 1014035 upgrade-watch and runtimeOfBlock fixture as before, keeps absent fields null, and excludes voucher tables", () => {
    const upgrade35Hex = toHex(cat(compact(1014035), str("flop-testnet")));
    const rt35 = runtimeOfBlock(hexBytes(upgrade35Hex), TESTNET_GENESIS);
    expect(rt35).toEqual({
      found: true,
      reviewed: expect.objectContaining({
        specName: "flop-testnet",
        specVersion: 1014035,
        genesisHash: TESTNET_GENESIS,
        shapeFile: "shapes/flop-testnet-1014035.json",
      }),
    });
    // Foreign devnet genesis is refused for flop-testnet 1014035.
    expect(runtimeOfBlock(hexBytes(upgrade35Hex), DEVNET_GENESIS).found).toBe(false);

    const watch35 = watchUpgrade({
      genesis: TESTNET_GENESIS,
      earlier: [],
      reading: {
        hash: "0x" + "35".repeat(32),
        number: 12000,
        observedAt: "2026-11-24T12:00:00.000Z",
        trust: "fixture",
        lastRuntimeUpgrade: { result: upgrade35Hex },
        authorizedUpgrade: { result: null },
      },
    });
    expect(watch35.executing).toEqual({
      state: "reviewed",
      spec_name: "flop-testnet",
      spec_version: 1014035,
      detail: null,
    });
    expect(watch35.authorized).toEqual({
      state: "absent",
      bytes: null,
      length: null,
      sha256: null,
      detail: null,
    });

    const s35 = readShape(readPkg("shapes/flop-testnet-1014035.json"), "flop-testnet-1014035.json");
    expect(s35.spec_name).toBe("flop-testnet");
    expect(s35.spec_version).toBe(1014035);
    for (const [pallet, entry] of VOUCHER_SCOPED_ENTRIES) {
      expect(isStatedEntryFor("flop-testnet", 1014035, pallet, entry)).toBe(false);
    }
    expect(isStatedConstantFor("flop-testnet", 1014035, "Ledger", "MaxInstruments")).toBe(false);

    // Missing channel on a 1014042 payment recording keeps minerPaidRaw null and prints UNKNOWN, never 0.
    const missing42 = checkPayment(
      new URL("../fixtures/payment-456258-with-channel", import.meta.url).pathname,
      "0x" + "00".repeat(32),
      "2.975",
    );
    expect(missing42.status).toBe("not seen");
    expect(missing42.minerPaidRaw).toBeNull();
    expect(missing42.matchesExpected).toBeNull();
    expect(renderPayment(missing42)).toContain("UNKNOWN");
    expect(renderPayment(missing42)).not.toContain("Miner paid: 0");
  });
});

describe("flop-testnet 1014047 scoped voucher tables and recorded payment issuances", () => {
  const candidate47Dir = "fixtures/testnet-1014047-candidate/";
  const row47 = JSON.parse(readPkg(`${candidate47Dir}candidate.json`)) as ReviewedShape;
  const meta47Bytes = Uint8Array.from(readFileSync(new URL(`${candidate47Dir}metadata.scale`, pkgUrl)));
  const shape47Text = readPkg("shapes/flop-testnet-1014047.json");
  const md47 = parseMetadata(meta47Bytes);
  const ref47 = decAnyMetadata(meta47Bytes);
  const builder47 = getDynamicBuilder(getLookupFn(unifyMetadata(ref47)));
  const upgrade47Bytes = cat(compact(1014047), str("flop-testnet"));
  const pin47 = {
    specName: "flop-testnet",
    specVersion: 1014047,
    genesisHash: TESTNET_GENESIS,
    lastRuntimeUpgrade: upgrade47Bytes,
    metadata: meta47Bytes,
    shapeText: shape47Text,
  } as const;

  it("admits the multiplier on both reviewed runtimes and refuses earlier testnet and devnet scopes", () => {
    const entry = { pallet: "TransactionPayment", entry: "NextFeeMultiplier", keys: [],
      key: hexBytes("0x3f1467a096bcd71a5b6a0c8155e208103f2edf3bdf381debe331ab7446addfdc"),
      answer: leUnsigned(1234567890123456789n, 16) };
    for (const pin of [pin42, pin47])
      expect(decodeStorageValue({ ...pin, ...entry })).toMatchObject({ decoded: true, stored: true, value: "1234567890123456789" });
    for (const pin of [pin40, { ...pin40, specName: "tzkv-runtime", specVersion: 1014038, genesisHash: DEVNET_GENESIS }])
      expect(decodeStorageValue({ ...pin, ...entry })).toMatchObject({ decoded: false, refused: expect.stringContaining("not a storage entry") });
  });

  it("rejects a multiplier stored as u64 or a map during shape derivation", () => {
    for (const form of ["u64", "map"]) {
      const md = structuredClone(md42);
      const e = md.pallets.find(p => p.name === "TransactionPayment")!.storage!.entries.find(x => x.name === "NextFeeMultiplier")!;
      const u64 = md.types.find(t => t.def.kind === "primitive" && t.def.primitive === "u64")!.id;
      if (form === "map") { e.key = u64; e.hashers = ["Twox64Concat"]; }
      else e.value = u64;
      expect(() => deriveShape(md)).toThrow("TransactionPayment.NextFeeMultiplier must be a plain Default FixedU128");
    }
  });

  function historicalVoucherShape(text: string) {
    const shape = JSON.parse(text);
    delete shape.types[shape.transaction_payment.next_fee_multiplier.value];
    delete shape.transaction_payment;
    delete shape.balances;
    return shape;
  }

  it("reads the historical shape and reports every multiplier section change", () => {
    for (const text of [shape42Text, shape47Text]) {
      const current = JSON.parse(text);
      const old = historicalVoucherShape(text);
      expect(shapeDiff(old, current).filter(line => !line.endsWith("no difference in what the shapes state") && !line.startsWith("specs:")))
        .toEqual(["Balances.ExistentialDeposit constant: newly stated in the reviewed shape", "TransactionPayment.NextFeeMultiplier: newly stated in the reviewed shape"]);
      const changed = JSON.parse(text);
      changed.transaction_payment.index++;
      changed.transaction_payment.storage_prefix += "Changed";
      changed.transaction_payment.next_fee_multiplier.value = "u64";
      const lines = shapeDiff(current, changed);
      expect(lines.some(line => line.startsWith("TransactionPayment index:"))).toBe(true);
      expect(lines.some(line => line.startsWith("TransactionPayment storage prefix:"))).toBe(true);
      expect(lines.some(line => line.startsWith("TransactionPayment.NextFeeMultiplier value:"))).toBe(true);
    }
  });

  it("reads the recorded existential deposit only through a reviewed testnet pin", () => {
    const constant = { pallet: "Balances", constant: "ExistentialDeposit" };
    for (const pin of [pin42, pin47]) {
      expect(decodeConstantValue({ ...pin, ...constant })).toMatchObject({
        decoded: true, value: "10000000000000000",
      });
    }
    const unreviewed = { ...pin47, specVersion: 1014050, lastRuntimeUpgrade: cat(compact(1014050), str("flop-testnet")) };
    for (const pin of [pin40, unreviewed, { ...pin42, genesisHash: DEVNET_GENESIS }])
      expect(decodeConstantValue({ ...pin, ...constant })).toMatchObject({ decoded: false });
  });

  it("refuses a deposit with a different type even when it occupies sixteen bytes", () => {
    const md = structuredClone(md42);
    const ed = md.pallets.find(p => p.name === "Balances")!.constants.find(c => c.name === "ExistentialDeposit")!;
    ed.type = md.types.find(t => t.def.kind === "primitive" && t.def.primitive === "u64")!.id;
    expect(() => deriveShape(md)).toThrow("Balances.ExistentialDeposit must be a 16-byte u128");
  });

  it("refuses a missing or truncated existential deposit", () => {
    const md = structuredClone(md42);
    const pallet = md.pallets.find(p => p.name === "Balances")!;
    const ed = pallet.constants.find(c => c.name === "ExistentialDeposit")!;
    ed.value = ed.value.slice(0, 8);
    expect(() => deriveShape(md)).toThrow("Balances.ExistentialDeposit must be a 16-byte u128");
    pallet.constants = pallet.constants.filter(c => c !== ed);
    expect(() => deriveShape(md)).toThrow("Balances.ExistentialDeposit must be a 16-byte u128");
  });

  it("refuses a NextFeeMultiplier entry with wrong modifier hashers path or named field", () => {
    const getEntry = (md: Metadata) =>
      md.pallets.find(p => p.name === "TransactionPayment")!.storage!.entries.find(x => x.name === "NextFeeMultiplier")!;

    const badModifier = structuredClone(md42);
    getEntry(badModifier).modifier = "Optional";
    expect(() => deriveShape(badModifier)).toThrow("TransactionPayment.NextFeeMultiplier must be a plain Default FixedU128 containing one u128");

    const badHashers = structuredClone(md42);
    getEntry(badHashers).hashers = ["Twox64Concat"];
    expect(() => deriveShape(badHashers)).toThrow("TransactionPayment.NextFeeMultiplier must be a plain Default FixedU128 containing one u128");

    const badPath = structuredClone(md42);
    const pathType = badPath.types.at(getEntry(badPath).value)!;
    pathType.path = ["sp_arithmetic", "fixed_point", "Other"];
    expect(() => deriveShape(badPath)).toThrow("TransactionPayment.NextFeeMultiplier must be a plain Default FixedU128 containing one u128");

    const namedField = structuredClone(md42);
    const compType = namedField.types.at(getEntry(namedField).value)!;
    expect(compType.def.kind).toBe("composite");
    if (compType.def.kind === "composite") compType.def.fields[0]!.name = "inner";
    expect(() => deriveShape(namedField)).toThrow("TransactionPayment.NextFeeMultiplier must be a plain Default FixedU128 containing one u128");
  });

  it("accepts only the two historical voucher shape digests without transaction_payment", () => {
    for (const text of [shape42Text, shape47Text]) {
      const historical = historicalVoucherShape(text);
      expect(checkShape(historical, "historical")).toBe(historical);

      const withoutMultiplier = JSON.parse(text);
      delete withoutMultiplier.transaction_payment;
      expect(() => checkShape(withoutMultiplier, "changed")).toThrow(/^changed: the shape lacks transaction_payment$/);
    }
  });

  it("accepts only the two historical voucher shape digests without balances", () => {
    const historical = [
      [shape42Text, "422b9e05acabee4e4551c4772e775d85f9dc2466deba0f94111767eb2f0c8bbb"],
      [shape47Text, "7a42abfc94a6f24a81a58f894d18aac84d982a4f2b122ced9791eb9be4646453"],
    ] as const;
    for (const [text, digest] of historical) {
      const shape = historicalVoucherShape(text);
      expect(sha256(JSON.stringify(shape, null, 2) + "\n")).toBe(digest);
      expect(checkShape(shape, "historical")).toBe(shape);
    }

    // Keep the same voucher runtime and a valid prefix type, but change the digest.
    const changed = JSON.parse(shape47Text);
    delete changed.balances;
    changed.ledger.storage_prefix += "Changed";
    expect(() => checkShape(changed, "changed")).toThrow(/^changed: the shape lacks balances$/);
  });

  it("reports a newly stated deposit and changes to its type and its bytes", () => {
    for (const text of [shape42Text, shape47Text]) {
      const shape = JSON.parse(text);
      const historical = historicalVoucherShape(text);
      expect(shapeDiff(historical, shape)).toContain("Balances.ExistentialDeposit constant: newly stated in the reviewed shape");
      const changed = JSON.parse(text);
      changed.balances.constants.existential_deposit.type = "u64";
      changed.balances.constants.existential_deposit.value = "0x00";
      const lines = shapeDiff(shape, changed);
      expect(lines.some(line => line.startsWith("Balances.ExistentialDeposit constant type:"))).toBe(true);
      expect(lines.some(line => line.startsWith("Balances.ExistentialDeposit constant value bytes:"))).toBe(true);
    }
  });

  it("states flop-testnet 1014047 identically to 1014042 across all 13 scoped entries, Ledger.MaxInstruments, pallet indices, storage keys, and polkadot-api decode", () => {
    expect(statesTestnetVoucher("flop-testnet", 1014047)).toBe(true);
    const t42 = tablesFor("flop-testnet", 1014042);
    const t47 = tablesFor("flop-testnet", 1014047);
    expect(statedEntriesOf(t47.entries)).toEqual(statedEntriesOf(t42.entries));
    expect(statedConstantsOf(t47.constants)).toEqual(statedConstantsOf(t42.constants));
    for (const [pallet, entry] of VOUCHER_SCOPED_ENTRIES) {
      expect(isStatedEntryFor("flop-testnet", 1014047, pallet, entry)).toBe(true);
    }
    expect(isStatedConstantFor("flop-testnet", 1014047, "Ledger", "MaxInstruments")).toBe(true);

    expect(sha256(shape47Text)).toBe("893c673d88620dd88637143f088ffdf2c277c8adcf49c6d93fd041ad2c8bfd6a");
    expect(row47.shapeSha256).toBe("7a42abfc94a6f24a81a58f894d18aac84d982a4f2b122ced9791eb9be4646453");
    expect(REVIEWED.find((r) => r.specName === "flop-testnet" && r.specVersion === 1014047)).toEqual({ ...row47, shapeSha256: sha256(shape47Text) });
    expect(shapeText(deriveShape(md47))).toBe(shape47Text);
    expect(shapeText(referenceShape(meta47Bytes) as unknown as ShapeValue)).toBe(shape47Text);
    expect(shapeDiffText(shape42Text, shape47Text)).toBe(readPkg("shapes/diff-flop-testnet-1014042-1014047.txt"));
    expect(transitionDifferences(md42, md47)).toEqual(["System.Events value"]);

    const expectedPallets: readonly [string, number][] = [
      ["Timestamp", 3],
      ["EmergencyPause", 105],
      ["Assets", 150],
      ["Holder", 151],
      ["Ledger", 152],
      ["Campaign", 153],
      ["RetainedBootstrap", 154],
      ["RetainedMint", 156],
    ];
    for (const [name, idx] of expectedPallets) {
      expect(md47.pallets.find((p) => p.name === name)?.index, `${name} index`).toBe(idx);
      expect(md42.pallets.find((p) => p.name === name)?.index, `${name} 1014042 index`).toBe(idx);
    }
    expect(md47.pallets.find((p) => p.index === 155)).toBeUndefined();

    const fullKeys: readonly [string, string, readonly Uint8Array[], string][] = [
      ["Campaign", "Campaign", [], "0x0e135795c9da461eb0a20bd9d52839000e135795c9da461eb0a20bd9d5283900"],
      ["Campaign", "ObservedTime", [], "0x0e135795c9da461eb0a20bd9d5283900b41b3550ff4a530c561d166b2f0202d1"],
      ["Timestamp", "Now", [], "0xf0c365c3cf59d671eb72da0e7a4113c49f1f0515f462cdcf84e0f1d6045dfcbb"],
      ["RetainedMint", "Cutoff", [], "0x4be156727aed98a57fd6626a3e418260cb08be6e8c4af4b36d0b218bfec450c0"],
      ["RetainedBootstrap", "Configuration", [], "0x7f0bd1f873927216105463642888e2af06de3d8a54d27e44a9d5ce189618f22d"],
      ["RetainedBootstrap", "BootstrappedAt", [], "0x7f0bd1f873927216105463642888e2af4313f24f5786fb5e56e7ad2ce3808538"],
      ["EmergencyPause", "GlobalPause", [], "0xd59e920472e662e0970602a893d489c0b85315461fe80879b1cb3cf51c729728"],
      [
        "EmergencyPause",
        "PausedPallets",
        [str("RetainedMint")],
        "0xd59e920472e662e0970602a893d489c09ed2e3bdb0c31197d4a2853dea92dc1e4c355669e11c06ba0575ae0aebcc6bf13052657461696e65644d696e74",
      ],
      [
        "EmergencyPause",
        "PausedPallets",
        [str("Ledger")],
        "0xd59e920472e662e0970602a893d489c09ed2e3bdb0c31197d4a2853dea92dc1e8f13e019c72833de05b1e2f43cac0366184c6564676572",
      ],
    ];
    for (const [pallet, entry, keys, hex] of fullKeys) {
      const res = storageKeyOf({ ...pin47, pallet, entry, keys });
      expect(res.derived, `${pallet}.${entry} 1014047 key`).toBe(true);
      if (res.derived) expect(toHex(res.key)).toBe(hex);
    }

    const mapPrefixes: readonly [string, string, readonly Uint8Array[], string][] = [
      ["Ledger", "Instruments", [new Uint8Array(32).fill(0x11)], "0x422adb579f1dbf4f3886c5cfa3bb8cc4d068c0a1c60541255db53c2f2b0462a0"],
      ["Assets", "Asset", [new Uint8Array(32).fill(0x22)], "0x682a59d51ab9e48a8c8cc418ff9708d2d34371a193a751eea5883e9553457b2e"],
      ["Assets", "Metadata", [new Uint8Array(32).fill(0x33)], "0x682a59d51ab9e48a8c8cc418ff9708d2b5f3822e35ca2f31ce3526eab1363fd2"],
      [
        "Assets",
        "Account",
        [new Uint8Array(32).fill(0x44), new Uint8Array(32).fill(0x55)],
        "0x682a59d51ab9e48a8c8cc418ff9708d2b99d880ec681799c0cf30e8886371da9",
      ],
      [
        "Holder",
        "BalancesOnHold",
        [new Uint8Array(32).fill(0x66), new Uint8Array(32).fill(0x77)],
        "0xc8eb592ac2d4d1733f5d34e439b13e4cea054aacc32ece6e888367287e12de1e",
      ],
    ];
    for (const [pallet, entry, sampleKeys, prefixHex] of mapPrefixes) {
      const full47 = storageKeyOf({ ...pin47, pallet, entry, keys: sampleKeys });
      const full42 = storageKeyOf({ ...pin42, pallet, entry, keys: sampleKeys });
      expect(full47.derived).toBe(true);
      expect(full42.derived).toBe(true);
      if (full47.derived && full42.derived) {
        expect(toHex(full47.key.slice(0, 32))).toBe(prefixHex);
        expect(toHex(full47.key)).toBe(toHex(full42.key));
      }
    }

    expect(decodeConstantValue({ ...pin47, pallet: "Ledger", constant: "MaxInstruments" })).toEqual({
      decoded: true,
      reviewed: { ...row47, shapeSha256: sha256(shape47Text) },
      value: 3,
    });

    const h256 = (fill: number) => new Uint8Array(32).fill(fill);
    const descriptorBytes = cat(
      h256(0x21),
      h256(0x22),
      h256(0x23),
      h256(0x24),
      h256(0x25),
      u32(1),
      new Uint8Array([2]), // MinerInferenceFee
      new Uint8Array([1]), // Floating
      h256(0x26),
      u32(2),
      h256(0x27),
      leUnsigned(1_000_000_000_000_000_000n, 16),
      h256(0x28),
      u32(3),
    );
    const deploymentBytes = cat(h256(0x30), h256(0x31), new Uint8Array([3]), h256(0x32), h256(0x33), h256(0xa1), h256(0xa2), h256(0xa3));
    const decodeSamples: readonly [string, string, readonly Uint8Array[], Uint8Array][] = [
      [
        "Assets",
        "Asset",
        [h256(0xa1)],
        cat(
          h256(1),
          h256(2),
          h256(3),
          h256(4),
          leUnsigned(50_000_000_000_000_000_000n, 16),
          leUnsigned(0n, 16),
          leUnsigned(1n, 16),
          new Uint8Array([1]),
          u32(12),
          u32(12),
          u32(0),
          new Uint8Array([0]),
        ),
      ],
      ["Assets", "Account", [h256(0xa1), h256(0xb1)], cat(leUnsigned(2_975_000_000_000_000_000n, 16), new Uint8Array([1]), new Uint8Array([1]))],
      ["Assets", "Metadata", [h256(0xa1)], cat(leUnsigned(0n, 16), str("Testnet Voucher"), str("TVCH"), new Uint8Array([18, 0]))],
      ["Holder", "BalancesOnHold", [h256(0xa1), h256(0xb1)], leUnsigned(750_000_000_000_000_000n, 16)],
      ["Ledger", "Instruments", [h256(0xa3)], descriptorBytes],
      ["Campaign", "Campaign", [], cat(new Uint8Array([1]), deploymentBytes, leUnsigned(1_700_000_000_000n, 8), leUnsigned(1_800_000_000_000n, 8))],
      ["Campaign", "ObservedTime", [], cat(u32(755683), leUnsigned(1_700_050_000_000n, 8))],
      ["RetainedBootstrap", "Configuration", [], cat(deploymentBytes, descriptorBytes, descriptorBytes, descriptorBytes)],
      ["RetainedBootstrap", "BootstrappedAt", [], u32(452449)],
      ["RetainedMint", "Cutoff", [], u32(900000)],
      ["Timestamp", "Now", [], leUnsigned(1_700_050_006_000n, 8)],
      ["EmergencyPause", "GlobalPause", [], cat(str("scheduled maintenance"), u32(755000), u32(755600))],
      ["EmergencyPause", "PausedPallets", [str("RetainedMint")], cat(str("mint pause check"), u32(755100), u32(755300))],
    ];
    for (const [pallet, entry, keys, answer] of decodeSamples) {
      const k47 = storageKeyOf({ ...pin47, pallet, entry, keys });
      const k42 = storageKeyOf({ ...pin42, pallet, entry, keys });
      expect(k47.derived && k42.derived, `${pallet}.${entry} key`).toBe(true);
      if (!k47.derived || !k42.derived) continue;
      const d47 = decodeStorageValue({ ...pin47, pallet, entry, keys, key: k47.key, answer });
      const d42 = decodeStorageValue({ ...pin42, pallet, entry, keys, key: k42.key, answer });
      expect(d47.decoded && d42.decoded, `${pallet}.${entry} decode`).toBe(true);
      if (!d47.decoded || !d42.decoded) continue;
      expect(d47.value, `${pallet}.${entry} 1014047 equals 1014042`).toEqual(d42.value);
      const valTypeId = storageEntryOf(md47, pallet, entry).entry.value;
      const rawRef = builder47.buildStorage(pallet, entry).value.dec(answer);
      const normalizedRef =
        pallet === "Assets" && entry === "Account" && rawRef !== null && typeof rawRef === "object" && !("extra" in rawRef)
          ? { ...(rawRef as Record<string, unknown>), extra: undefined }
          : rawRef;
      expect(plain(md47, "ours", valTypeId, d47.value), `${pallet}.${entry} 1014047 matches polkadot-api`).toEqual(
        plain(md47, "reference", valTypeId, normalizedRef),
      );
    }
  });

  it("prints paired buyer and miner voucher issuances for all three recorded 1014047 payment fixtures and refuses unpinned 1014047 shapes", () => {
    const buyerAsset = "0x9eeb574d95c5fec6786b691f65a4b78ca519c5241883113a15418f44f7f076ee";
    const minerAsset = "0xc0c7530b3840cb2e29ac8714fda06d6c1f353bcc20e2dbb156693c772bb4ad14";
    const jobs = [
      {
        fixture: "../fixtures/payment-755675-with-channel",
        channel: "0xf3664ec245dbc1d4dba1be941c8ca61df4f9a805f30d4adc1c8b439f057d39d0",
        amount: "35.5555",
        grossRaw: "41830000000000000000",
        minerRaw: "35555500000000000000",
      },
      {
        fixture: "../fixtures/payment-755677-with-channel",
        channel: "0xa7e98f97918e112d9d9769918bb0d502568aeb0fee9481bd74835890db25c000",
        amount: "0.000061557000000002",
        grossRaw: "72420000000002",
        minerRaw: "61557000000002",
      },
      {
        fixture: "../fixtures/payment-755683-with-channel",
        channel: "0xa9a4bbb35c3bf299fd9e5f2efb04990cd3660e69d307e707d9204b51b1e3a6b4",
        amount: "4.4455",
        grossRaw: "5230000000000000000",
        minerRaw: "4445500000000000000",
      },
    ] as const;

    const stripped = JSON.parse(shape47Text) as Record<string, unknown>;
    delete stripped.assets;
    expect(pinShape({ ...pin47, shapeText: shapeText(stripped as ShapeValue) })).toMatchObject({
      pinned: false,
      refused: expect.stringContaining("shapes/flop-testnet-1014047.json"),
    });

    for (const job of jobs) {
      const payment = checkPayment(new URL(job.fixture, import.meta.url).pathname, job.channel, job.amount);
      expect(payment.runtime).toEqual({ specName: "flop-testnet", specVersion: 1014047 });
      expect(payment.issuances).toHaveLength(2);
      const [buyerIss, minerIss] = payment.issuances!;
      expect(buyerIss).toMatchObject({
        asset: buyerAsset,
        beneficiary: payment.buyer,
        beneficiaryRole: "buyer",
        unitsRaw: job.grossRaw,
        paired: true,
        pallets: ["Assets", "Ledger"],
      });
      expect(minerIss).toMatchObject({
        asset: minerAsset,
        beneficiary: payment.miner,
        beneficiaryRole: "miner",
        unitsRaw: job.minerRaw,
        paired: true,
        pallets: ["Assets", "Ledger"],
      });
      const text = renderPayment(payment);
      const issuanceLines = text.split("\n").filter((line) => line.startsWith("Issuance "));
      expect(issuanceLines).toEqual([
        `Issuance asset ${buyerAsset} beneficiary ${payment.buyer} (buyer (${buyerIss!.beneficiaryRoleEvidence})) units (raw) ${job.grossRaw} [paired] (${buyerIss!.evidence})`,
        `Issuance asset ${minerAsset} beneficiary ${payment.miner} (miner (${minerIss!.beneficiaryRoleEvidence})) units (raw) ${job.minerRaw} [paired] (${minerIss!.evidence})`,
      ]);
    }
  });
});

describe("a storage or constant read takes its input exactly and once, and refuses what is absent", () => {
  const nowKey = storageKey(md42, "Timestamp", "Now", []);
  const now = { ...pin42, pallet: "Timestamp", entry: "Now", keys: [] };

  it("refuses a key with a byte after the built key", () => {
    expect(decodeStorageValue({ ...now, key: cat(nowKey, Uint8Array.of(0)), answer: null })).toEqual({
      decoded: false,
      refused: "Timestamp.Now: the key asked is 33 bytes, more than the 32 of this entry and these key parts",
    });
  });

  it("reads an answer that is not null from its input once", () => {
    let reads = 0;
    const input = {
      ...now,
      key: nowKey,
      get answer() {
        reads += 1;
        return leUnsigned(reads === 1 ? 5n : 9n, 8);
      },
    };
    expect(decodeStorageValue(input)).toMatchObject({ decoded: true, stored: true, value: "5" });
    expect(reads).toBe(1);
  });

  it("refuses a constant the reviewed shape states absent, naming the spec and the constant", () => {
    const pin14 = {
      specName: "tzkv-runtime",
      specVersion: 1014014,
      genesisHash: DEVNET_GENESIS,
      lastRuntimeUpgrade: cat(compact(1014014), str("tzkv-runtime")),
      metadata: meta14Bytes,
      shapeText: shape14Text,
    };
    expect(decodeConstantValue({ ...pin14, pallet: "ComputeChannel", constant: "MaxCapacityReservationsPerMiner" })).toEqual({
      decoded: false,
      refused:
        'not decoded: spec "tzkv-runtime" 1014014 has no constant ComputeChannel.MaxCapacityReservationsPerMiner: ' +
        "the reviewed shape states it absent, so it has no value at this runtime, not even a default",
    });
  });
});

describe("the shape diff compares every stated list and entry, each on its own", () => {
  type Compared = {
    compute_channel: { channels: { fields: { name: string; type: string }[] } };
    miner_staking: { miners: { default: string } };
  };
  const copy = (): Compared => JSON.parse(shape14Text) as Compared;
  const differences = (old: Compared, changed: Compared): string[] =>
    shapeDiff(old, changed).filter((line) => !line.startsWith("specs:") && !line.endsWith("no difference in what the shapes state"));

  it("reports a change in the stated channel fields when nothing else differs", () => {
    const old = copy();
    const changed = copy();
    old.compute_channel.channels.fields = [{ name: "agent", type: "AccountId32" }];
    changed.compute_channel.channels.fields = [{ name: "buyer", type: "AccountId32" }];
    expect(differences(old, changed)).toEqual([
      "ComputeChannel.Channels fields: fields were (agent: AccountId32), now (buyer: AccountId32)",
    ]);
  });

  it("reports a change in the default bytes of MinerStaking.Miners", () => {
    const changed = copy();
    changed.miner_staking.miners.default = "0x01";
    expect(differences(copy(), changed)).toEqual(['MinerStaking.Miners default bytes: was "0x00", now "0x01"']);
  });
});

it("reads a recorded block body only under the block's own header", () => {
  const { head, parent, header } = recordedRun1();
  const body = { block: { header, extrinsics: [] } };
  const answered = (hash: string) => [{ tape: "planted/tape.jsonl", seq: 0, method: "chain_getBlock", params: [hash], result: body }];
  expect(bodyAt(answered(head), head)).toBe(body);
  expect(() => bodyAt(answered(parent), parent)).toThrow(`has the header of ${head}`);
});
