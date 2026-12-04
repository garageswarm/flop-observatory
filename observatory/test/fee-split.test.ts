import { rmSync } from "node:fs";
import { sample } from "./helpers/payment-sample.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { compareFeeSplit, FEE_BASELINE, type SplitEvidence } from "../src/fee-split.js";
import { checkPayment, renderPayment } from "../src/payment-check.js";
import * as block from "../src/scale/block.js";
import type { BlockEvent } from "../src/scale/events.js";

const channels = {
  396572: "0x8ac17ccf172a18e70cf47e93b5885acfb48f21233b9fbbcef8f39b623ea414d9",
  456258: "0xb9cf90c5cbe33c93aa50e8d97bb270efb78a38e130cfa8ff4095f572aea7f6ba",
  461430: "0x39a494d0f666f033ab8f2a067b9e9791f930406d6db4d37e053a341c23416456",
};
function replay(height: keyof typeof channels) {
  return checkPayment("fixtures/payment-" + height + "-with-channel", channels[height], undefined, undefined, FEE_BASELINE);
}
const decode = block.decodeBlockEvents;
function edit(change: (events: BlockEvent[]) => BlockEvent[]) {
  vi.spyOn(block, "decodeBlockEvents").mockImplementation(input => {
    const decoded = decode(input);
    return decoded.decoded ? { ...decoded, events: change(decoded.events) } : decoded;
  });
}
afterEach(() => vi.restoreAllMocks());
const fields = (event: BlockEvent) => event.fields as Record<string, string>;
const unit = (value: string, offset: bigint) => String(BigInt(value) + offset);

describe("recorded settlement split", () => {
  it.each([396572,456258,461430] as const)("matches all four escrow legs at %i", height => {
    const p = replay(height);
    expect(p.feeSplit).toMatchObject({ baseline: FEE_BASELINE, verdict: "SAME", height, blockHash: p.hash,
      channel: p.channel, specVersion: p.runtime.specVersion, grossRaw: "3500000000000000000",
      legsRaw: { miner:"2975000000000000000", validator:"490000000000000000", audit:"35000000000000000", burn:"0" },
      ratios: { validator:"490000000000000000/3500000000000000000" } });
    expect(renderPayment(p).split("\n").at(-1)).toContain("Fee split testnet-1014042 SAME");
  });
  it("detects one raw unit moving between validator and audit", () => {
    edit(events => events.map(e => {
      const delta = e.event === "ValidatorFeeAccrued" ? 1n : e.event === "AuditFeeEarmarked" ? -1n : 0n;
      return delta ? { ...e, fields: { ...fields(e), amount: unit(fields(e).amount!,delta) } } : e;
    }));
    const payment = replay(456258);
    expect(renderPayment(payment)).toContain("Fee split testnet-1014042 CHANGED (Different share for validator, audit.)");
    expect(payment.feeSplit).toMatchObject({ verdict:"CHANGED", reason:"Different share for validator, audit." });
  });
  it("keeps an unverified miner transfer unknown", () => {
    edit(events => events.filter(e => e.pallet !== "Balances" || e.event !== "Transfer"));
    expect(replay(456258).feeSplit).toMatchObject({ verdict:"UNKNOWN", legsRaw:{miner:null} });
  });
  it.each(["AuditFeeEarmarked","ValidatorFeeAccrued"])("requires exactly one %s", name => {
    edit(events => events.flatMap(e => e.event === name ? [e,e] : [e]));
    expect(replay(456258).feeSplit?.verdict).toBe("UNKNOWN");
    vi.restoreAllMocks();
    edit(events => events.filter(e => e.event !== name));
    expect(replay(456258).feeSplit?.verdict).toBe("UNKNOWN");
  });
  it("refuses attribution to a shared extrinsic", () => {
    edit(events => events.flatMap(e => e.event === "ValidatorFeeAccrued" ? [e,{...e, fields:{...fields(e),channel_id:"0x"+"11".repeat(32)}}] : [e]));
    expect(replay(456258).feeSplit).toMatchObject({verdict:"UNKNOWN",reason:expect.stringContaining("another")});
  });
  it("reports an absent burn", () => {
    edit(events => events.map(e => e.event === "Settled" ? {...e,fields:{...fields(e),burned:null}} : e));
    expect(replay(456258).feeSplit).toMatchObject({verdict:"UNKNOWN",reason:"Missing settlement burn."});
  });
  it("keeps transaction fees and refunds outside the comparison", () => {
    edit(events => {
      const settled = events.find(e => e.event === "Settled")!;
      const refund = { ...settled, index: events.length, event: "TimedOutRefunded",
        fields: { channel_id: fields(settled).channel_id!, refunded: "12345" } };
      return [...events.map(e => e.event === "TransactionFeePaid"
        ? { ...e, fields: { ...fields(e), actual_fee: "9999999999999999999", tip: "100" } } : e), refund];
    });
    const payment = replay(456258);
    expect(payment.reportedRefundRaw).toBe("12345");
    expect(payment.fees.find(fee => fee.kind === "transaction")?.raw).toBe("9999999999999999999");
    expect(payment.feeSplit?.verdict).toBe("SAME");
  });
  it("requires the stored channel even if the block has a settlement", () => {
    const p=checkPayment("fixtures/payment-318078","0xf7baf1ba6dbcedc32cf3a67e370c2260d295bc2a59539487811065c52f638179",undefined,undefined,FEE_BASELINE);
    expect(p.feeSplit).toMatchObject({verdict:"UNKNOWN",reason:expect.stringContaining("exact parent")});
    expect(renderPayment(p)).toContain("Fee split testnet-1014042 UNKNOWN (" + p.feeSplit!.reason + ")");
  });
});

const clean: SplitEvidence = { height:1, blockHash:"block",channel:"channel",specVersion:1014042,settled:true,
  verifiedParent:true,mixed:false,grossRaw:"1000000000000000000",minerRaw:"850000000000000000",burnedRaw:"0",
  fees:[{kind:"validator",raw:"140000000000000000"},{kind:"audit earmark",raw:"10000000000000000"}] };
it("detects a raw unit moving between miner and burn above Number precision", () => {
  expect(compareFeeSplit({...clean,minerRaw:"849999999999999999",burnedRaw:"1"})).toMatchObject({verdict:"CHANGED",reason:"Different share for miner, burn."});
});
it("preserves measured ratios when the baseline is fractional in raw units", () => {
  const p=compareFeeSplit({...clean,minerRaw:unit(clean.minerRaw!,2n),grossRaw:unit(clean.grossRaw!,2n)});
  expect(p).toMatchObject({verdict:"UNKNOWN",reason:expect.stringContaining("rounding"),ratios:{miner:"850000000000000002/1000000000000000002"}});
});
it("requires positive gross, a closed sum and a recorded settlement", () => {
  expect(compareFeeSplit({...clean,grossRaw:"0"}).reason).toContain("zero");
  expect(compareFeeSplit({...clean,grossRaw:"100"}).reason).toContain("sum");
  expect(compareFeeSplit({...clean,settled:false}).reason).toContain("absent");
});

it("refuses unreviewed runtime 1014043 with the fee comparison requested", () => {
  const dir = sample("unreviewed");
  try {
    expect(() => checkPayment(dir, channels[396572], undefined, undefined, FEE_BASELINE))
      .toThrow(/no reviewed runtime: .*1014043/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it("refuses an unknown fee split baseline at the checker entry point", () => {
  expect(() => checkPayment("fixtures/payment-456258-with-channel", channels[456258], undefined, undefined, "unknown"))
    .toThrow("unknown fee split baseline");
});

it.each([
  ["-100", "-85", "-14", "-1", "0"],
  ["100", "-1", "100", "1", "0"],
  ["100", "100", "-1", "1", "0"],
  ["100", "100", "1", "-1", "0"],
  ["100", "85", "15", "1", "-1"],
])("returns UNKNOWN for signed amounts %s gross and legs %s/%s/%s/%s", (grossRaw, minerRaw, validator, audit, burnedRaw) => {
  const fees = [{ kind: "validator", raw: validator }, { kind: "audit earmark", raw: audit }];
  expect(compareFeeSplit({ ...clean, grossRaw, minerRaw, fees, burnedRaw }))
    .toMatchObject({ verdict: "UNKNOWN", ratios: null, reason: expect.stringMatching(/negative|positive/) });
});
