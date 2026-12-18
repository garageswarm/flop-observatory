// Reader paths once flop-testnet 1014057 is on the reviewed list.
// Carrier 1497059 still reads as 1014049. Blocks from 1497060 read as 1014057.
// The fixture note says the answers come from one node and are no consensus proof.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { view } from "../src/channel-cost/index.js";
import type { CostBlock, CostEvent } from "../src/channel-cost/recordings.js";
import { outcomeOf } from "../src/channel-cost/outcomes.js";
import { observedStep } from "../src/channel-cost/wallet.js";
import { analyzeEvidenceFees, type EvidenceEvent } from "../src/evidence-fee.js";
import { boardOf } from "../src/miner-board.js";
import { collectVoucherContext } from "../src/record-payment.js";
import { decodeBlockEvents, runtimeOfBlock } from "../src/scale/block.js";
import { parseMetadata, type Metadata } from "../src/scale/metadata.js";
import { cat, compact, le, u32, u8 } from "./helpers/scale-write.js";

const pkgUrl = new URL("../", import.meta.url);
const readPkg = (rel: string): string => readFileSync(new URL(rel, pkgUrl), "utf8");
const hexBytes = (hex: string): Uint8Array => Uint8Array.from(Buffer.from(hex.slice(2), "hex"));
const sha256 = (data: Uint8Array | string): string => createHash("sha256").update(data).digest("hex");
const fill = (byte: number) => new Uint8Array(32).fill(byte);
const hex32 = (byte: number) => "0x" + byte.toString(16).padStart(2, "0").repeat(32);

const NOTE = "These answers come from one node. They are no consensus proof.";
const CHANNEL = hex32(0xab);
const MINER = "11".repeat(32);
const AGENT = "22".repeat(32);

const candidateDir = "fixtures/testnet-1014057-candidate/";
const switch57 = JSON.parse(readPkg(`${candidateDir}switch.json`)) as {
  carrier: { height: number; lastRuntimeUpgrade: string };
  firstExecution: { height: number; lastRuntimeUpgrade: string };
};
const meta57 = Uint8Array.from(readFileSync(new URL(`${candidateDir}metadata.scale`, pkgUrl)));
const shape57 = readPkg("shapes/flop-testnet-1014057.json");
const meta49 = Uint8Array.from(readFileSync(new URL("fixtures/testnet-1014049-candidate/metadata.scale", pkgUrl)));
const shape49 = readPkg("shapes/flop-testnet-1014049.json");
const switch49 = JSON.parse(readPkg("fixtures/testnet-1014049-candidate/switch.json")) as {
  seq: number;
  answer?: { result: string };
}[];
const upgrade49 = switch49.find((r) => r.seq === 8)!.answer!.result;
const head49 = switch49.find((r) => r.seq === 10)!.answer!.result;
const row49 = {
  specName: "flop-testnet",
  specVersion: 1014049,
  genesisHash: "0x918abd58fb16306b30ef3886514cfaebffecb4de43e82b6f8ec4795c43cfd800",
};
const row57 = {
  specName: "flop-testnet",
  specVersion: 1014057,
  genesisHash: row49.genesisHash,
};

const LATER = ["1497292", "1508032", "1518642"] as const;

function palletVariant(md: Metadata, palletName: string, eventName: string): { palletIndex: number; eventIndex: number } | undefined {
  const pallet = md.pallets.find((p) => p.name === palletName);
  if (!pallet || pallet.event === null) return undefined;
  const evDef = md.types.at(pallet.event)?.def;
  if (evDef?.kind !== "variant") return undefined;
  const variant = evDef.variants.find((v) => v.name === eventName);
  return variant ? { palletIndex: pallet.index, eventIndex: variant.index } : undefined;
}

function phaseBytes(md: Metadata): Uint8Array {
  const eventsEntry = md.pallets.find((p) => p.name === "System")?.storage?.entries.find((e) => e.name === "Events");
  const seqDef = eventsEntry ? md.types.at(eventsEntry.value)?.def : undefined;
  const recDef = seqDef?.kind === "sequence" ? md.types.at(seqDef.type)?.def : undefined;
  const phaseType = recDef?.kind === "composite" ? recDef.fields.find((f) => f.name === "phase")?.type : undefined;
  const phaseDef = phaseType !== undefined ? md.types.at(phaseType)?.def : undefined;
  const apply = phaseDef?.kind === "variant" ? phaseDef.variants.find((v) => v.name === "ApplyExtrinsic") : undefined;
  if (!apply) throw new Error("missing Phase.ApplyExtrinsic");
  return cat(u8(apply.index), u32(0));
}

function project(events: { pallet: string; palletIndex: number; event: string; eventIndex: number; fields: unknown; phase: unknown; topics: unknown }[]) {
  return events.map((e) => ({
    pallet: e.pallet,
    palletIndex: e.palletIndex,
    event: e.event,
    eventIndex: e.eventIndex,
    fields: e.fields,
    phase: e.phase,
    topics: e.topics,
  }));
}

function decode(spec: typeof row57, metadata: Uint8Array, shapeText: string, upgrade: string, events: Uint8Array) {
  return decodeBlockEvents({
    specName: spec.specName,
    specVersion: spec.specVersion,
    genesisHash: spec.genesisHash,
    metadata,
    shapeText,
    lastRuntimeUpgrade: hexBytes(upgrade),
    events,
  });
}

const phase = { variant: "ApplyExtrinsic", fields: 0 };
const costEvent = (name: string, fields: Record<string, unknown>, index: number): CostEvent => ({
  index,
  pallet: "ComputeChannel",
  event: name,
  phase,
  fields,
});

describe("flop-testnet 1014057 reader paths", () => {
  it("scale/block.ts reads 1497060 onward as 1014057 and the carrier 1497059 as 1014049", () => {
    expect(switch57.carrier.height).toBe(1497059);
    expect(switch57.firstExecution.height).toBe(1497060);
    const carrier = runtimeOfBlock(hexBytes(switch57.carrier.lastRuntimeUpgrade), row57.genesisHash);
    const first = runtimeOfBlock(hexBytes(switch57.firstExecution.lastRuntimeUpgrade), row57.genesisHash);
    expect(carrier).toMatchObject({ found: true, reviewed: { specName: "flop-testnet", specVersion: 1014049 } });
    expect(first).toMatchObject({ found: true, reviewed: { specName: "flop-testnet", specVersion: 1014057 } });
    const carrierEvents = decode(row49, meta49, shape49, switch57.carrier.lastRuntimeUpgrade, Uint8Array.of(0));
    expect(carrierEvents).toMatchObject({ decoded: true, reviewed: { specVersion: 1014049 }, events: [] });
    for (const height of LATER) {
      const bytes = Uint8Array.from(readFileSync(new URL(`${candidateDir}${height}.events`, pkgUrl)));
      const later = decode(row57, meta57, shape57, switch57.firstExecution.lastRuntimeUpgrade, bytes);
      expect(later.decoded, height).toBe(true);
      if (later.decoded) expect(later.reviewed.specVersion).toBe(1014057);
    }
  });

  it("scale/events.ts decodes the larger enum and keeps existing variants byte for byte", () => {
    const md57 = parseMetadata(meta57);
    const md49 = parseMetadata(meta49);
    for (const name of ["CooperativeSettleCreditUpdated", "CooperativeCreditRecorded", "CooperativeCreditSkipped"] as const) {
      expect(palletVariant(md57, "ComputeChannel", name)).toBeDefined();
      expect(palletVariant(md49, "ComputeChannel", name)).toBeUndefined();
    }
    const oldBytes = hexBytes(head49);
    const as49 = decode(row49, meta49, shape49, upgrade49, oldBytes);
    const as57 = decode(row57, meta57, shape57, switch57.firstExecution.lastRuntimeUpgrade, oldBytes);
    expect(as49.decoded).toBe(true);
    expect(as57.decoded).toBe(true);
    if (!as49.decoded || !as57.decoded) return;
    expect(as49.events.length).toBe(113);
    expect(project(as57.events)).toEqual(project(as49.events));
    expect(sha256(JSON.stringify(project(as57.events)))).toBe(sha256(JSON.stringify(project(as49.events))));
    for (const height of LATER) {
      const bytes = Uint8Array.from(readFileSync(new URL(`${candidateDir}${height}.events`, pkgUrl)));
      const captured49 = decode(row49, meta49, shape49, upgrade49, bytes);
      const captured57 = decode(row57, meta57, shape57, switch57.firstExecution.lastRuntimeUpgrade, bytes);
      expect(captured49.decoded, height).toBe(true);
      expect(captured57.decoded, height).toBe(true);
      if (!captured49.decoded || !captured57.decoded) return;
      expect(project(captured57.events), height).toEqual(project(captured49.events));
    }
  });

  it("channel-cost/wallet.ts refuses a wallet step that also emits CooperativeCreditRecorded or CooperativeCreditSkipped", () => {
    const block: CostBlock = {
      escrowAccount: "escrow",
      height: 1497060,
      hash: CHANNEL,
      run: "fixture",
      seq: 1,
      exactParent: false,
      events: [],
    };
    const settled = costEvent("Settled", { channel_id: CHANNEL, cooperative: true }, 1);
    const recorded = costEvent("CooperativeCreditRecorded", { channel_id: CHANNEL, miner: hex32(0x33), weight: "1" }, 2);
    const skipped = costEvent("CooperativeCreditSkipped", { channel_id: CHANNEL, miner: hex32(0x33), reason: { variant: "ZeroWeight", fields: null } }, 3);
    expect(() => observedStep(block, 0, [settled], [settled], true)).not.toThrow();
    for (const extra of [recorded, skipped]) {
      expect(() => observedStep(block, 0, [settled, extra], [settled, extra], true)).toThrow(
        /block 1497060 extrinsic 0: mixed channel or step events; wallet fee attribution refused/,
      );
    }
  });

  it("channel-cost/index.ts leaves the fee unattributed when the phase holds CooperativeSettleCreditUpdated", () => {
    const opened = costEvent("ChannelOpened", { channel_id: CHANNEL, miner: MINER, agent: AGENT }, 1);
    const bare = costEvent("CooperativeSettleCreditUpdated", { enabled: true }, 2);
    const fee: CostEvent = {
      index: 3,
      pallet: "TransactionPayment",
      event: "TransactionFeePaid",
      phase,
      fields: { who: AGENT, actual_fee: "12", tip: "0" },
    };
    const block: CostBlock = {
      escrowAccount: "escrow",
      height: 1497060,
      hash: CHANNEL,
      run: "fixture",
      seq: 1,
      exactParent: false,
      events: [opened, bare, fee],
    };
    const result = view([block], CHANNEL);
    expect(result.counts.channelId).toBe(0);
    expect(result.transactions[0]!.fees).toEqual([]);
    expect(result.unattributed).toEqual({ count: 1, amount: "12" });
    expect(result.feeReason).toBe("fee in a phase without a unique channel");
  });

  it("evidence-fee.ts drops an extrinsic that also emits an added event", () => {
    const payer = hex32(0x44);
    const base: EvidenceEvent[] = [
      { index: 0, pallet: "Balances", event: "Withdraw", phase, fields: { who: payer, amount: "20" } },
      { index: 1, pallet: "DaRegistry", event: "BlobRegistered", phase, fields: { who: payer } },
      { index: 2, pallet: "ComputeChannel", event: "SessionEvidenceRegistered", phase, fields: { channel_id: CHANNEL } },
      { index: 3, pallet: "Balances", event: "Deposit", phase, fields: { who: payer, amount: "8" } },
      { index: 4, pallet: "TransactionPayment", event: "TransactionFeePaid", phase, fields: { who: payer, actual_fee: "12", tip: "0" } },
      { index: 5, pallet: "System", event: "ExtrinsicSuccess", phase, fields: { dispatch_info: { weight: { ref_time: "1", proof_size: "1" } } } },
    ];
    expect(analyzeEvidenceFees(base, 1497060).rows).toHaveLength(1);
    const added: EvidenceEvent = {
      index: 6,
      pallet: "ComputeChannel",
      event: "CooperativeCreditRecorded",
      phase,
      fields: { channel_id: CHANNEL, miner: hex32(0x33), weight: "1" },
    };
    expect(analyzeEvidenceFees([...base, added], 1497060).rows).toEqual([]);
  });

  it("outcomes.ts still names Settled when a cooperative credit event is in the same extrinsic", () => {
    const settled = costEvent("Settled", { channel_id: CHANNEL, cooperative: true }, 1);
    const extra = costEvent("CooperativeCreditRecorded", { channel_id: CHANNEL, miner: hex32(0x33), weight: "1" }, 2);
    expect(outcomeOf([settled, extra], CHANNEL)).toEqual(outcomeOf([settled], CHANNEL));
    expect(outcomeOf([settled], CHANNEL)).toEqual({ status: "settled", extrinsic: 0, reason: null });
    expect(outcomeOf([extra], CHANNEL).status).toBe("UNKNOWN");
  });

  it("record-payment.ts keeps the named voucher events and ignores a cooperative credit event", () => {
    const md = parseMetadata(meta57);
    const apply = phaseBytes(md);
    const settled = palletVariant(md, "ComputeChannel", "Settled");
    const issued = palletVariant(md, "Ledger", "Issued");
    const credit = palletVariant(md, "ComputeChannel", "CooperativeCreditRecorded");
    expect(settled).toBeDefined();
    expect(issued).toBeDefined();
    expect(credit).toBeDefined();
    if (!settled || !issued || !credit) return;
    const u128 = (n: bigint) => le(n, 16);
    const settledFields = cat(fill(0x11), u128(0n), u128(0n), u128(0n), u8(1));
    const issuedFields = cat(fill(0x55), fill(0x44), u128(1n));
    const creditFields = cat(fill(0x11), fill(0x33), le(1n, 8));
    const one = (v: { palletIndex: number; eventIndex: number }, fields: Uint8Array) =>
      cat(apply, u8(v.palletIndex), u8(v.eventIndex), fields, compact(0));
    const named = cat(compact(2), one(settled, settledFields), one(issued, issuedFields));
    const withCredit = cat(compact(3), one(settled, settledFields), one(issued, issuedFields), one(credit, creditFields));
    const pin = {
      specName: row57.specName,
      specVersion: row57.specVersion,
      genesisHash: row57.genesisHash,
      metadata: meta57,
      lastRuntimeUpgrade: hexBytes(switch57.firstExecution.lastRuntimeUpgrade),
      shapeText: shape57,
    };
    const ask = (events: Uint8Array) =>
      collectVoucherContext(1497060, pin, events, hex32(0x11), null, null, [], "0x01", "0x02", hex32(0x00));
    const plain = ask(named);
    const mixed = ask(withCredit);
    expect(plain.instruments).toEqual([hex32(0x55)]);
    expect(plain.accounts).toEqual([hex32(0x44)]);
    expect(mixed).toEqual(plain);
    expect(mixed.accounts).not.toContain(hex32(0x33));
  });

  it("miner-board.ts counts the named lifecycle and ignores the added cooperative credit events", () => {
    const opened = costEvent("ChannelOpened", { channel_id: CHANNEL, miner: MINER, agent: AGENT, escrow: "100" }, 0);
    const settled = costEvent("Settled", { channel_id: CHANNEL, cooperative: true }, 1);
    const extras = [
      costEvent("CooperativeSettleCreditUpdated", { enabled: true }, 2),
      costEvent("CooperativeCreditRecorded", { channel_id: CHANNEL, miner: "33".repeat(32), weight: "1" }, 3),
      costEvent("CooperativeCreditSkipped", { channel_id: CHANNEL, miner: "33".repeat(32) }, 4),
    ];
    const base = (events: CostEvent[]): CostBlock => ({
      escrowAccount: "escrow",
      height: 1497060,
      hash: CHANNEL,
      run: "fixture",
      seq: 1,
      exactParent: false,
      events,
    });
    const plain = boardOf([base([opened, settled])], "fixture", new Set());
    const mixed = boardOf([base([opened, settled, ...extras])], "fixture", new Set());
    expect(mixed).toEqual(plain);
    expect(plain.rows[0]!.settled).toBe(1);
    expect(plain.rows[0]!.cooperative).toBe(1);
  });

  it("the branch note says the answers come from one node and are no consensus proof", () => {
    expect(readPkg(`${candidateDir}README.md`)).toContain(NOTE);
    expect(readPkg("README.md")).toContain(NOTE);
    expect(readPkg("RULES.md")).toContain(NOTE);
  });
});
