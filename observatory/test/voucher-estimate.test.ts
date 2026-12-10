import { fileURLToPath } from "node:url";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { readVoucherEstimate, voucherEstimate, type Scenario } from "../src/voucher-estimate.js";
import type { CostBlock, CostEvent } from "../src/channel-cost/recordings.js";

const miner = "0x" + "a".repeat(64), agent = "0x" + "b".repeat(64);
const id = (n: number) => "0x" + n.toString(16).padStart(64, "0");
const event = (index: number, name: string, fields: Record<string, unknown>): CostEvent => ({
  index, pallet: "ComputeChannel", event: name, phase: { variant: "ApplyExtrinsic", fields: 0 }, fields,
});
const block = (height: number, events: CostEvent[]): CostBlock => ({
  height, hash: id(height), genesis: id(99), specName: "flop-testnet", specVersion: 1014049,
  seq: height, run: "saved", events, exactParent: true,
});
const open = (index: number, channel: number, escrow: string, payer: string | null = agent) =>
  event(index, "ChannelOpened", { channel_id: id(channel), escrow, miner, agent: payer });
const settle = (index: number, channel: number, gn: string | null) =>
  event(index, "Settled", { channel_id: id(channel), aggregate_gn: gn });
const scenario: Scenario = { cutoff: 11, priceRawPerGn: "2" };

describe("voucher estimate scenario", () => {
  it("caps each session separately and distinguishes its subtotal from an official total", () => {
    const r = voucherEstimate([block(10, [open(0, 1, "5"), open(1, 2, "100"), open(2, 3, "6"), open(3, 4, "0", miner)]),
      block(11, [settle(0, 1, "4"), settle(1, 2, "4"), settle(2, 3, "3"), settle(3, 4, "4")])], scenario);
    expect(r.sessions.map(x => x.scenarioRaw)).toEqual(["5", "8", "6", "0"]);
    expect(r.miners[0]).toMatchObject({ knownSubtotalRaw: "19", unknownAmounts: 0, officialTotalRaw: null, equal: 1, different: 3, unknownParty: 0 });
    expect(r.officialTotalRaw).toBeNull();
  });
  it("keeps missing inputs, top-ups and unsettled openings unknown; counts unknown identities", () => {
    const r = voucherEstimate([block(10, [open(0, 1, "9", null), open(1, 2, "9"), open(2, 3, "9"), open(3, 4, "9")]),
      block(11, [settle(0, 1, "3"), settle(1, 2, null), event(2,"EscrowToppedUp",{channel_id:id(3),total:"20"}), settle(3,3,"3")])], scenario);
    expect(r.sessions.map(x=>x.scenarioRaw)).toEqual([null,null,null,null]);
    expect(r.miners[0]).toMatchObject({unknownAmounts:4, unknownParty:1, different:3, knownSubtotalRaw:null, officialTotalRaw:null});
  });
  it("uses the explicit inclusive settlement cutoff only as a scenario, deduplicates exact copies, and leaves gaps unknown", () => {
    const a=block(10,[open(0,1,"5")]), b=block(12,[settle(0,1,"3")]);
    expect(voucherEstimate([a,a,b],{...scenario,cutoff:12}).sessions[0]?.scenarioRaw).toBeNull();
    const good=block(11,[settle(0,1,"3")]);
    expect(voucherEstimate([a,good],{...scenario,cutoff:10}).sessions[0]?.scenarioRaw).toBeNull();
    expect(voucherEstimate([a,good],{...scenario,priceRawPerGn:null}).sessions[0]?.scenarioRaw).toBeNull();
    expect(()=>voucherEstimate([a,{...a,hash:id(100)}],scenario)).toThrow();
  });
  it("uses an exact fractional price and refuses invalid parameters", () => {
    const rows = [block(10,[open(0,1,"9")]),block(11,[settle(0,1,"3")])];
    expect(voucherEstimate(rows,{...scenario,priceRawPerGn:"1/2"}).sessions[0]?.scenarioRaw).toBe("3/2");
    expect(voucherEstimate(rows,{...scenario,cutoff:null}).sessions[0]?.scenarioRaw).toBeNull();
    expect(()=>voucherEstimate(rows,{...scenario,priceRawPerGn:"1/0"})).toThrow();
    expect(()=>voucherEstimate(rows,{...scenario,cutoff:1.5})).toThrow();
  });
  it("rejects a different runtime", () => {
    const a = block(10,[open(0,1,"9")]);
    const b = {...block(11,[settle(0,1,"3")]),specName:"flop-devnet"};
    expect(()=>voucherEstimate([a,b],scenario)).toThrow("matching testnet block identity");
  });
  it("rejects a different chain", () => {
    const a = block(10,[open(0,1,"9")]);
    const b = {...block(11,[settle(0,1,"3")]),genesis:id(98)};
    expect(()=>voucherEstimate([a,b],scenario)).toThrow("matching testnet block identity");
  });
  it("leaves noncanonical escrow and processed compute UNKNOWN", () => {
    const rows = [block(10,[open(0,1,"07"),open(1,2,"9")]),
      block(11,[settle(0,1,"3"),settle(1,2,"07")])];
    const result = voucherEstimate(rows,scenario);
    expect(result.sessions.map(x=>x.escrowRaw)).toEqual([null,"9"]);
    expect(result.sessions.map(x=>x.aggregateGn)).toEqual(["3",null]);
    expect(result.sessions.map(x=>x.scenarioRaw)).toEqual([null,null]);
  });
  it("keeps the known subtotal of a partially known miner apart from UNKNOWN complete total", () => {
    const rows = [block(10,[open(0,1,"9"),open(1,2,"9")]),
      block(11,[settle(0,1,"3"),settle(1,2,null)])];
    const result = voucherEstimate(rows,scenario);
    expect(result.sessions.map(x=>x.scenarioRaw)).toEqual(["6",null]);
    expect(result.miners[0]).toMatchObject({sessions:2,knownSubtotalRaw:"6",unknownAmounts:1,officialTotalRaw:null});
    expect(result.coverage.completeTotal).toBe("UNKNOWN");
  });
  it("never counts a force-open request as a session and does not invent parties for orphan settlements", () => {
    const r = voucherEstimate([block(10,[event(0,"ForceOpenRequested",{channel_id:id(1),miner,agent}),settle(1,2,"3")])], scenario);
    expect(r.sessions).toHaveLength(1);
    expect(r.sessions[0]).toMatchObject({miner:null,agent:null,scenarioRaw:null});
    expect(r.tally).toMatchObject({equal:0,different:0,unknownParty:1});
  });
});

it("replays the documented voucher scenario from the recorded window", () => {
  const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");
  const section = readme.split("### A voucher scenario from recorded testnet blocks\n")[1]?.split(/\n#{1,3} /)[0];
  expect(section, "missing voucher scenario example").toBeDefined();
  const command = section?.match(/```sh\n([^\n]+)\n```/)?.[1]?.split(" ");
  const args = ["dist/voucher-estimate-bin.js", "--recordings", "fixtures/testnet-1014040-window",
    "--cutoff", "304823", "--price-raw-per-gn", "1/2"];
  expect(command).toEqual(["node", ...args]);
  const result = readVoucherEstimate(fileURLToPath(new URL("../fixtures/testnet-1014040-window/", import.meta.url)),
    { cutoff: 304823, priceRawPerGn: "1/2" });
  expect(result.status).toBe("hypothetical scenario only");
  expect(result.officialTotalRaw).toBeNull();
  expect(section).toContain("`officialTotalRaw` is `null`");
  expect(section).toContain("`coverage.completeTotal` is `UNKNOWN`");
  expect(result.coverage.completeTotal).toBe("UNKNOWN");
  expect(section).toContain(`${result.coverage.recordedBlocks} blocks (${result.coverage.first}–${result.coverage.last})`);
  expect(section).toContain(`${result.sessions.length} session rows: ${result.tally.equal} equal, ${result.tally.different} different and ${result.tally.unknownParty} unknown`);
  const priced = result.sessions.filter(row => row.scenarioRaw !== null);
  expect(section).toContain(`amounts for ${priced.length} rows and leaves ${result.sessions.length - priced.length} unknown`);
  const fmt = (n: string) => BigInt(n).toLocaleString("en-US");
  const known = result.sessions.find(row => row.scenarioRaw !== null)!;
  expect(section).toContain(`opening escrow ${fmt(known.escrowRaw!)} raw units and ${fmt(known.aggregateGn!)} whole G_n give ${fmt(known.scenarioRaw!)} raw units`);
  for (const event of [known.opened!, known.settled!]) {
    expect(section).toContain(event.hash.slice(0, 14));
    expect(section).toContain(`block ${event.height}, ${event.run}/tape.jsonl sequence ${event.seq}, event ${event.event}`);
  }
  const miner = result.miners.find(row => row.miner === known.miner)!;
  expect(section).toContain(`known subtotal of ${fmt(miner.knownSubtotalRaw!)} raw units with ${miner.unknownAmounts} unknown`);
  const orphan = result.sessions.find(row => row.reason.includes("no matching recorded opening"))!;
  expect(orphan.scenarioRaw).toBeNull();
  expect(section).toContain(`block ${orphan.settled!.height}, event ${orphan.settled!.event}`);
});
