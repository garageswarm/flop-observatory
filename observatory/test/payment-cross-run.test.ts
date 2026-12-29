// A payment recording is several runs. Runs of another chain do not count, equal answers of separate runs count
// once, different ones leave the channel unknown, and a channel record is read under the runtime that wrote it.
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { readChannelOutcome, readStrictOutcome } from "../src/channel-cost/outcomes.js";
import { readBlocks, readFeeTarget, readFinalityWindow } from "../src/channel-cost/recordings.js";
import { resetAttempts } from "../src/guard.js";
import { checkPayment, renderPayment } from "../src/payment-check.js";
import { TESTNET_RPC_URL, defaultPlanner, runRecordPayment } from "../src/record-payment.js";
import { EXIT } from "../src/run-command.js";
import * as block from "../src/scale/block.js";
import { UPGRADE_KEYS } from "../src/upgrade-watch.js";
import { network } from "./helpers/answering.js";
import { type SavedCall, type SavedRun, readRuns, writeRuns } from "./helpers/payment-bundle.js";
import { markerOf } from "./helpers/scale-write.js";
import { NO_VALUE, STAGED, stage1014058, stagedApproval } from "./helpers/staged-1014058.js";
import { accepted } from "./helpers/accepted.js";

const FIXTURES = new URL("../fixtures/", import.meta.url).pathname;
const saved = readRuns(join(FIXTURES, "testnet-1014049-note/bundles/settle-1064136"));
const [parentRead, afterRead] = saved.get("channel")!.calls as [SavedCall, SavedCall];
const KEY = parentRead.params[0] as string;
const CHANNEL = "0x" + KEY.slice(-64);
const PARENT = parentRead.params[1] as string, BLOCK = afterRead.params[1] as string;
const G1 = saved.get("anchor")!.calls[0]!.result as string, G2 = G1.slice(0, -2) + "01";
const LRU = UPGRADE_KEYS.lastRuntimeUpgrade;

const roots: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  resetAttempts();
});
afterAll(() => {
  for (const dir of roots) rmSync(dir, { recursive: true, force: true });
});

type Runs = Map<string, SavedRun>;
function bundle(change: (runs: Runs) => void = () => {}): string {
  const runs = structuredClone(saved) as Runs;
  change(runs);
  const dir = mkdtempSync(join(tmpdir(), "cross-run-"));
  roots.push(dir);
  return writeRuns(dir, runs);
}
const check = (change?: (runs: Runs) => void) => checkPayment(bundle(change), CHANNEL);
const alone = check();
const genesis = (result: unknown): SavedCall => ({ method: "chain_getBlockHash", params: [0], why: "Genesis.", result });
const add = (runs: Runs, name: string, calls: SavedCall[]) => runs.set(name, { calls: structuredClone(calls), meta: { ...saved.get("channel")!.meta } });
/** The channel's bytes with one byte of its agent changed. */
const another = (read: SavedCall): SavedCall => ({ ...read, result: "0x" + ((read.result as string).startsWith("0x00") ? "11" : "00") + (read.result as string).slice(4) });
const absent = (read: SavedCall): SavedCall => ({ ...read, result: null });
/** A run's name before and after "channel", so each case is read in both orders. */
const ORDERS = ["a-run", "z-run"];

// The command line, in this process: src/cli.ts reads process.argv and runs as it loads, so it is loaded fresh with
// the arguments set, and process.exit, stdout and stderr are recorded, not acted on. No child process.
async function command(recording: string) {
  const saved = process.argv, out: string[] = [], err: string[] = [], exits: number[] = [];
  process.argv = [saved[0]!, "cli.js", "check-payment", "--recording", recording, "--channel", CHANNEL];
  const exit = vi.spyOn(process, "exit").mockImplementation(((c?: number) => { exits.push(c ?? 0); }) as never);
  const so = vi.spyOn(process.stdout, "write").mockImplementation(((t: unknown) => { out.push(String(t)); return true; }) as never);
  const se = vi.spyOn(process.stderr, "write").mockImplementation(((t: unknown) => { err.push(String(t)); return true; }) as never);
  try { vi.resetModules(); await import("../src/cli.js"); await new Promise((r) => setImmediate(r)); }
  finally { process.argv = saved; exit.mockRestore(); so.mockRestore(); se.mockRestore(); }
  return { out: out.join(""), err: err.join(""), exits };
}

function expectNoParentFacts(result: typeof alone, why: string): void {
  expect([result.buyer, result.miner, result.escrowRaw, result.minerPaidRaw]).toEqual([null, null, null, null]);
  for (const evidence of [result.fieldEvidence.buyer, result.fieldEvidence.miner, result.fieldEvidence.escrowRaw]) expect(evidence).toContain(why);
  expect(result.issuances!.map((i) => [i.beneficiaryRole, i.beneficiaryRoleEvidence])).toEqual([[null, why], [null, why]]);
  const fee = result.fees.find((f) => f.kind === "transaction")!;
  expect(fee).toMatchObject({ payerRole: null, payerRoleEvidence: why });
}
/** What the block's own events state, whatever the channel read gives. */
function expectSameEvents(result: typeof alone): void {
  for (const pick of [
    (r: typeof alone) => [r.status, r.hash, r.height, r.reportedMinerRaw, r.grossSettlementRaw, r.measuredCompute, r.cooperative, r.scoring],
    (r: typeof alone) => r.fees.map((f) => [f.kind, f.raw, f.event, f.payer]),
    (r: typeof alone) => r.issuances!.map((i) => [i.asset, i.beneficiary, i.unitsRaw, i.evidence]),
  ]) expect(pick(result)).toEqual(pick(alone));
}

describe("runs of another chain", () => {
  it("are left out whole, in either order, and neither fill a gap nor cause a conflict", () => {
    const cases: [string, (runs: Runs) => void][] = [
      ["the recording as it is", () => {}],
      ["no record at either block", (runs) => { runs.get("channel")!.calls = [absent(parentRead), absent(afterRead)]; }],
      ["no read after the block", (runs) => { runs.get("channel")!.calls = [parentRead]; }],
      ["no channel run", (runs) => { runs.delete("channel"); }],
    ];
    for (const [name, change] of cases) {
      const expected = check(change);
      for (const at of ORDERS) {
        for (const reads of [[another(parentRead), another(afterRead)], [parentRead, afterRead], [absent(parentRead), absent(afterRead)]]) {
          expect(check((runs) => { change(runs); add(runs, at, [genesis(G2), ...reads]); }), `${name}, ${at}`).toEqual(expected);
        }
      }
    }
    const gone = check(cases[1]![1]);
    expect(gone.channelAfter).toMatchObject({ recordPresent: false, state: null, openingDepositRaw: null, summary: "UNKNOWN (record absent at block hash)" });
    expectNoParentFacts(gone, `ComputeChannel.Channels seq 0 at ${PARENT} returned null`);
  });

  it("count testnet's own genesis once however often it was read", () => {
    for (const at of ORDERS) expect(check((runs) => add(runs, at, [genesis(G1)]))).toEqual(alone);
    expect(accepted(() => check((runs) => { runs.get("anchor")!.calls.push(genesis(G1)); }))).toEqual(alone);
  });

  it("refuse one run that names two chains, and a recording that names no testnet", () => {
    for (const first of [true, false]) {
      expect(() => check((runs) => add(runs, "z-run", first ? [genesis(G2), genesis(G1)] : [genesis(G1), genesis(G2)]))).toThrow("ambiguous recorded answer for chain_getBlockHash");
    }
    expect(() => check((runs) => { runs.get("anchor")!.calls[0] = genesis(G2); })).toThrow(/not for the chain of genesis|no reviewed runtime/);
  });
});

describe("a run whose genesis answer is no hash", () => {
  const NO_HASH: [string, unknown][] = [
    ["null", null], ["upper case", "0x" + G1.slice(2).toUpperCase()], ["upper case prefix", "0X" + G1.slice(2)], ["no prefix", G1.slice(2)],
    ["one byte short", G1.slice(0, -2)], ["one byte long", G1 + "00"], ["a space behind", G1 + " "], ["a line end behind", G1 + "\n"], ["empty", ""],
    ["another chain in upper case", "0x" + G2.slice(2).toUpperCase()], ["another chain without a prefix", G2.slice(2)],
    ["zero", 0], ["false", false], ["a list", [G1]], ["a list of another chain", [G2]], ["an object", { hash: G2 }],
  ];
  const REFUSED = "ambiguous recorded answer for chain_getBlockHash";
  const reads: [string, SavedCall[]][] = [
    ["no other read", []], ["equal records", [parentRead, afterRead]],
    ["the later record changed", [another(afterRead)]], ["the later record null", [absent(afterRead)]],
  ];

  it("is never left out: the recording is refused, whatever else that run read, in either order", () => {
    expect([alone.buyer, alone.miner, alone.escrowRaw].every((v) => typeof v === "string")).toBe(true);
    const refused = (answer: unknown, calls: SavedCall[], what: string): void => {
      for (const at of ORDERS) expect(() => check((runs) => add(runs, at, [genesis(answer), ...calls])), `${what}, ${at}`).toThrow(REFUSED);
    };
    for (const [form, answer] of NO_HASH) for (const read of [another(parentRead), absent(parentRead)]) refused(answer, [read], form);
    for (const [name, calls] of reads) refused(null, calls, name);
  });

  it("is refused the same way when the run also names another chain, or testnet", () => {
    for (const other of [G1, G2]) {
      for (const [form, answer] of NO_HASH) {
        for (const pair of [[genesis(other), genesis(answer)], [genesis(answer), genesis(other)]]) {
          expect(() => check((runs) => add(runs, "z-run", [...pair, absent(parentRead)])), form).toThrow(REFUSED);
        }
      }
    }
  });

  it("makes the command refuse with exit 2 and no report, where a run of another chain changes nothing", async () => {
    const plain = await command(bundle());
    expect([plain.exits, plain.err, plain.out.length > 0]).toEqual([[], "", true]);
    expect(await command(bundle((runs) => add(runs, "a-run", [genesis(G2), absent(parentRead)])))).toEqual(plain);
    for (const answer of [null, G1.slice(0, -2), "0x" + G1.slice(2).toUpperCase(), G1.slice(2)]) {
      const refused = await command(bundle((runs) => add(runs, "a-run", [genesis(answer), absent(parentRead)])));
      expect(refused, String(answer)).toEqual({ out: "", err: `flop-observatory: ${REFUSED}\n`, exits: [2] });
    }
  });

  it("does not bring back a run of another chain beside it", () => {
    const foreign = (runs: Runs) => add(runs, "a-run", [genesis(G2), another(parentRead)]);
    expect(check(foreign)).toEqual(alone);
    expect(() => check((runs) => { foreign(runs); add(runs, "z-run", [genesis(null)]); })).toThrow(REFUSED);
  });

  it("gives no report either when it is the only genesis answer", () => {
    for (const [form, answer] of NO_HASH) {
      expect(() => check((runs) => { runs.get("anchor")!.calls[0] = genesis(answer); }), form).toThrow(/^missing genesis$|the chain's genesis hash is not 0x and 64 lower case hex$/);
    }
  });
});

describe("answers of separate runs to one request", () => {
  it("count once when they are equal, also for a whole second recording", () => {
    const twice = check((runs) => { for (const [name, run] of [...runs]) runs.set(`z-${name}`, structuredClone(run)); });
    expect(twice).toEqual(alone);
    for (const at of ORDERS) {
      const again = check((runs) => add(runs, at, [parentRead, afterRead]));
      expect([again.buyer, again.miner, again.escrowRaw, again.channelAfter, again.transcriptCommitment])
        .toEqual([alone.buyer, alone.miner, alone.escrowRaw, alone.channelAfter, alone.transcriptCommitment]);
    }
  });

  it("leave the parent's record unknown when they differ, in either order", () => {
    const why = `ComputeChannel.Channels at ${PARENT}: conflicting evidence`;
    for (const at of ORDERS) {
      for (const read of [another(parentRead), absent(parentRead)]) {
        const result = check((runs) => add(runs, at, [read]));
        expectNoParentFacts(result, why);
        expectSameEvents(result);
        expect(result.channelAfter).toEqual(alone.channelAfter);
      }
    }
    const three = check((runs) => { add(runs, "a-run", [parentRead]); add(runs, "z-run", [another(parentRead)]); });
    expectNoParentFacts(three, why);
  });

  it("leave the record after the block unknown when they differ, in either order", () => {
    const evidence = `ComputeChannel.Channels at ${BLOCK}: conflicting evidence`;
    for (const at of ORDERS) {
      for (const reads of [[another(afterRead)], [absent(afterRead)], [another(afterRead), another(afterRead)], [parentRead, absent(afterRead)]]) {
        const result = check((runs) => add(runs, at, reads));
        expect(result.channelAfter).toMatchObject({ recordPresent: null, state: null, openingDepositRaw: null, stillReserved: null, summary: "UNKNOWN", evidence });
        expect(result.transcriptCommitment).toMatchObject({ present: null, commitment: null, evidence });
        expect([result.buyer, result.miner, result.escrowRaw]).toEqual([alone.buyer, alone.miner, alone.escrowRaw]);
        expectSameEvents(result);
        expect(renderPayment(result)).toContain(`Channel after block: UNKNOWN (${evidence})`);
      }
    }
    // Neither of two different answers is the parent run's: still a conflict, not a read of another run.
    const elsewhere = check((runs) => { runs.get("channel")!.calls = [parentRead]; add(runs, "a-run", [afterRead]); add(runs, "z-run", [another(afterRead)]); });
    expect(elsewhere.channelAfter!.evidence).toBe(evidence);
    const one = check((runs) => { runs.get("channel")!.calls = [parentRead]; add(runs, "z-run", [afterRead]); });
    expect(one.channelAfter!.evidence).toBe(`ComputeChannel.Channels read at ${BLOCK} is not in the parent channel run channel.`);
  });

  it("keep the refusal and the ambiguity of one run that holds a read twice", () => {
    for (const second of [parentRead, another(parentRead)]) {
      expect(() => check((runs) => { runs.get("channel")!.calls.push(second); })).toThrow("ambiguous recorded answer for state_getStorage");
      expect(() => check((runs) => { runs.get("channel")!.calls.push(second); add(runs, "z-run", [parentRead]); })).toThrow("ambiguous recorded answer for state_getStorage");
    }
    for (const second of [afterRead, another(afterRead)]) {
      const result = check((runs) => { runs.get("channel")!.calls.push(second); add(runs, "z-run", [absent(afterRead)]); });
      expect(result.channelAfter).toMatchObject({ recordPresent: null, evidence: `Ambiguous recorded answer for ComputeChannel.Channels at ${BLOCK}.` });
    }
  });

  it("still refuse when they differ on a read the whole check rests on", () => {
    const header = saved.get("block")!.calls[0]!;
    expect(() => check((runs) => add(runs, "z-run", [{ ...header, result: { ...(header.result as object), number: "0x1" } }]))).toThrow("ambiguous recorded answer for chain_getHeader");
    const metadata = saved.get("parent-metadata")!.calls[0]!;
    expect(() => check((runs) => add(runs, "z-run", [{ ...metadata, result: "0x00" }]))).toThrow("ambiguous recorded answer for state_getMetadata");
  });
});

describe("the runtime a parent's channel record is read under", () => {
  const marker = (result: unknown): SavedCall => ({ method: "state_getStorage", params: [LRU, PARENT], why: "The parent's marker.", result });
  const atParent = (...calls: SavedCall[]) => (runs: Runs) => { runs.get("parent-metadata")!.calls.push(...calls); };
  const withheld = (why: string) => `ComputeChannel.Channels seq 0 at ${PARENT} withheld: ${why}`;

  it("is the payment block's when the parent ran it, or when an older recording does not say", () => {
    expect(alone.buyer).not.toBeNull();
    expect(check(atParent(marker(markerOf(1014049))))).toEqual(alone);
  });

  it("gives no parent record without a reviewed runtime, and leaves the block's events alone", () => {
    const cases: [unknown, string][] = [
      [markerOf(1014050), "runtime not reviewed"], [markerOf(1014059), "runtime not reviewed"], [markerOf(1014049, "Flop-testnet"), "runtime not reviewed"],
      [null, "storage returned no value"], ["0x", "invalid recorded data"], ["0xZZ", "invalid recorded data"], [7, "invalid recorded data"],
      [markerOf(1014049) + "00", "invalid recorded data"], [markerOf(1014049).toUpperCase(), "invalid recorded data"], [markerOf(1014057), "read not recorded"],
    ];
    for (const [result, why] of cases) {
      const read = check(atParent(marker(result)));
      expectNoParentFacts(read, withheld(why));
      expectSameEvents(read);
      expect(read.channelAfter).toEqual(alone.channelAfter);
      expect(renderPayment(read)).toContain(`Buyer UNKNOWN (${withheld(why)}; `);
    }
  });

  it("withholds a parent record of 1014058, whose runtime is reviewed and whose channel decoder is not", () => {
    const read = check(atParent(marker(markerOf(1014058))));
    expect([read.buyer, read.miner, read.escrowRaw]).toEqual([null, null, null]);
    expectSameEvents(read);
    expect(read.channelAfter).toEqual(alone.channelAfter);
    expect(renderPayment(read)).toContain(`Buyer UNKNOWN (${withheld("unsupported record shape")}; `);
  });

  it("is unknown when two runs name two runtimes, and refused when one run does", () => {
    const other = marker(markerOf(1014057));
    for (const at of ORDERS) {
      expectNoParentFacts(check((runs) => { atParent(marker(markerOf(1014049)))(runs); add(runs, at, [other]); }), withheld("conflicting evidence"));
      expect(check((runs) => { atParent(marker(markerOf(1014049)))(runs); add(runs, at, [marker(markerOf(1014049))]); })).toEqual(alone);
    }
    expect(() => check(atParent(marker(markerOf(1014049)), other))).toThrow("ambiguous recorded answer for state_getStorage");
  });

  it("is another reviewed runtime where the recording holds that runtime's metadata", () => {
    const bytes = readFileSync(join(FIXTURES, "testnet-1014057-candidate/metadata.scale"));
    const metadata: SavedCall = { method: "state_getMetadata", params: ["0x" + "77".repeat(32)], why: "Another block's metadata.", result: "0x" + bytes.toString("hex") };
    const spy = vi.spyOn(block, "decodeStorageValue");
    const read = check(atParent(marker(markerOf(1014057)), metadata));
    expect([read.buyer, read.miner, read.escrowRaw, read.channelAfter]).toEqual([alone.buyer, alone.miner, alone.escrowRaw, alone.channelAfter]);
    const answered = (version: number) => spy.mock.calls.filter(([i]) => i.pallet === "ComputeChannel" && i.specVersion === version && i.answer !== null).length;
    expect(answered(1014057)).toBe(1);
    const damaged = { ...metadata, result: (metadata.result as string).slice(0, -2) };
    expectNoParentFacts(check(atParent(marker(markerOf(1014057)), damaged)), withheld("read not recorded"));
  });

  describe("when it is another one, whose metadata was asked for at another block", () => {
    const REFUSED = "ambiguous recorded answer for state_getMetadata";
    const own: SavedCall = { method: "state_getMetadata", params: ["0x" + "77".repeat(32)], why: "Another block's metadata.",
      result: "0x" + readFileSync(join(FIXTURES, "testnet-1014057-candidate/metadata.scale")).toString("hex") };
    const cut: SavedCall = { ...own, result: (own.result as string).slice(0, -2) };
    const parties = (r: typeof alone) => [r.buyer, r.miner, r.escrowRaw];
    const older = (...calls: SavedCall[]) => atParent(marker(markerOf(1014057)), ...calls);

    it("is refused when two runs answer that request differently, in either order", () => {
      const others: [string, unknown][] = [["cut short", cut.result], ["the payment block's", saved.get("parent-metadata")!.calls[0]!.result], ["one byte", "0x00"], ["null", null]];
      for (const at of ORDERS) {
        for (const [name, result] of others) expect(() => check((runs) => { older(own)(runs); add(runs, at, [{ ...own, result }]); }), `${name}, ${at}`).toThrow(REFUSED);
        expect(() => check((runs) => { older(cut)(runs); add(runs, at, [{ ...own, result: "0x00" }]); }), `neither fits, ${at}`).toThrow(REFUSED);
      }
      expect(() => check(older(own, own))).toThrow(REFUSED);
    });

    const bad = (result: unknown): SavedCall => ({ ...own, params: ["0x" + "78".repeat(32)], result });
    const NO_BYTES = "invalid recorded bytes";
    const invalid = ["0xZZ", "0x", "", "0x0", "00", "0X00", "0xAB", "0x00 ", null, 0, 7, false, true, [], ["0x00"], {}, { bytes: "0x00" }];

    it.each([
      ["refuses all 17 invalid byte answers in a-run before the parent run", ORDERS[0]!],
      ["refuses all 17 invalid byte answers in z-run after the parent run", ORDERS[1]!],
    ] as const)("%s", (_name, at) => {
      for (const result of invalid) {
        expect(() => check((runs) => { older(own)(runs); add(runs, at, [bad(result)]); }), `${JSON.stringify(result)}, ${at}`).toThrow(NO_BYTES);
      }
    });

    it.each([
      ["refuses all 17 invalid byte answers after the expected call in the parent run", 1],
      ["refuses all 17 invalid byte answers before the expected call in the parent run", 2],
      ["refuses all 17 invalid byte answers alone in the parent run", 3],
    ] as const)("%s", (_name, placement) => {
      for (const result of invalid) {
        const calls = placement === 1 ? [own, bad(result)] : placement === 2 ? [bad(result), own] : [bad(result)];
        expect(() => check(older(...calls)), JSON.stringify(result)).toThrow(NO_BYTES);
      }
    });

    it("reports invalid recorded bytes for null in both CLI run orders", async () => {
      for (const at of ORDERS) {
        const refused = await command(bundle((runs) => { older(own)(runs); add(runs, at, [bad(null)]); }));
        expect(refused, at).toEqual({ out: "", err: `flop-observatory: ${NO_BYTES}\n`, exits: [2] });
      }
    });

    it.each([
      ["ignores null, 7, empty text and invalid hex in all three placements with no parent marker", null, 0],
      ["ignores paired metadata calls in all three placements with no parent marker", null, 4],
      ["ignores null, 7, empty text and invalid hex in all three placements with parent runtime 1014049", 1014049, 0],
      ["ignores paired metadata calls in all three placements with parent runtime 1014049", 1014049, 4],
      ["ignores null, 7, empty text and invalid hex in all three placements with parent runtime 1014050", 1014050, 0],
      ["ignores paired metadata calls in all three placements with parent runtime 1014050", 1014050, 4],
      ["ignores null, 7, empty text and invalid hex in all three placements with parent runtime 1014058", 1014058, 0],
      ["ignores paired metadata calls in all three placements with parent runtime 1014058", 1014058, 4],
      ["ignores null, 7, empty text and invalid hex in all three placements with parent runtime 1014059", 1014059, 0],
      ["ignores paired metadata calls in all three placements with parent runtime 1014059", 1014059, 4],
    ] as const)("%s", (_name, version, start) => {
      const other = (result: unknown, n = "78"): SavedCall => ({ ...own, params: ["0x" + n.repeat(32)], result });
      const answers: SavedCall[][] = [[other(null)], [other(7)], [other("")], [other("0xZZ")], [own, other(null)], [own, own], [own, cut], [other("0x00"), other("0x01")]];
      const parentMarker = version === null ? [] : [marker(markerOf(version))];
      const without = check(atParent(...parentMarker));
      for (const calls of answers.slice(start, start + 4)) {
        expect(accepted(() => check(atParent(...parentMarker, ...calls)))).toEqual(without);
        for (const at of ORDERS) expect(accepted(() => check((runs) => { atParent(...parentMarker)(runs); add(runs, at, calls); }))).toEqual(without);
      }
    });

    it("is read when the runs answer it equally, or another request differently", () => {
      for (const at of ORDERS) {
        for (const read of [own, { ...cut, params: ["0x" + "78".repeat(32)] }]) {
          expect(parties(check((runs) => { older(own)(runs); add(runs, at, [read]); }))).toEqual(parties(alone));
        }
      }
    });
  });

  it("keeps an observed null apart from a withheld record", () => {
    const gone = check((runs) => { runs.get("channel")!.calls = [absent(parentRead), afterRead]; atParent(marker(markerOf(1014050)))(runs); });
    expectNoParentFacts(gone, `ComputeChannel.Channels seq 0 at ${PARENT} returned null`);
  });

  describe("at 1014058, once its runtime line is reviewed", () => {
    const staged = (runs: Runs) => { runs.get("block")!.calls.find((c) => c.params[0] === LRU)!.result = markerOf(STAGED); };
    /** The recorded channel records that went to the decoder under 1014049, as their bytes. */
    const readUnder1014049 = () => vi.mocked(block.decodeStorageValue).mock.calls
      .filter(([i]) => i.pallet === "ComputeChannel" && i.specVersion === 1014049).map(([i]) => i.answer && "0x" + Buffer.from(i.answer).toString("hex"));
    /** Where the facts on the parent's record come from: the read and the field's name, never its value. */
    const parentEvidence = (r: typeof alone) => [r.fieldEvidence.buyer, r.fieldEvidence.miner, r.fieldEvidence.escrowRaw];
    const afterWithheld = {
      recordPresent: null, state: null, openingDepositRaw: null, stillReserved: null, summary: "UNKNOWN",
      evidence: `ComputeChannel.Channels seq 1 at ${BLOCK} withheld: unsupported record shape`,
    };

    it("withholds both records while the decoder is not approved, with and without the parent's marker", () => {
      stage1014058();
      for (const more of [[], [marker(markerOf(STAGED))]]) {
        const read = accepted(() => check((runs) => { staged(runs); atParent(...more)(runs); }));
        expect(readUnder1014049()).toEqual([]);
        expectNoParentFacts(read, withheld("unsupported record shape"));
        expect(read.channelAfter).toMatchObject(afterWithheld);
        expect(read.transcriptCommitment).toMatchObject({ present: null, commitment: null });
        expect(renderPayment(read)).toContain(`Channel after block: UNKNOWN (${afterWithheld.evidence})`);
      }
      const nulls = check((runs) => { staged(runs); runs.get("channel")!.calls = [absent(parentRead), absent(afterRead)]; });
      expect(nulls.channelAfter).toMatchObject({ recordPresent: false, evidence: `ComputeChannel.Channels seq 1 at ${BLOCK} returned null` });
    });

    it("sends the record of a parent that ran an earlier runtime to that decoder, and withholds the block's own", () => {
      stage1014058();
      const read = check((runs) => { staged(runs); atParent(marker(markerOf(1014049)))(runs); });
      expect(readUnder1014049()).toEqual([parentRead.result]);
      expect(parentEvidence(read)).toEqual(parentEvidence(alone));
      expect(read.channelAfter).toMatchObject(afterWithheld);
    });

    it("withholds only the parent's record when only the parent ran it", () => {
      stage1014058();
      const read = check(atParent(marker(markerOf(STAGED))));
      expectNoParentFacts(read, withheld("unsupported record shape"));
      expect(read.channelAfter!.evidence).toBe(alone.channelAfter!.evidence);
    });

    it("hands each record to the decoder once that is approved, and the parent's only with its marker", () => {
      stage1014058([stagedApproval]);
      const refused = `ComputeChannel.Channels at ${BLOCK} refused: ${NO_VALUE}`;
      expect(() => check((runs) => { staged(runs); atParent(marker(markerOf(STAGED)))(runs); })).toThrow(NO_VALUE);
      expect(check((runs) => { staged(runs); atParent(marker(markerOf(1014049)))(runs); }).channelAfter).toMatchObject({ recordPresent: null, state: null, evidence: refused });
      const silent = check(staged);
      expectNoParentFacts(silent, withheld("unsupported record shape"));
      expect(silent.channelAfter!.evidence).toBe(refused);
    });
  });
});

describe("the payment recorder and the parent's runtime", () => {
  const answers = new Map([...saved.values()].flatMap((run) => run.calls).map((c) => [JSON.stringify([c.method, c.params]), c.result]));
  const setMarkers = (parent: unknown, own: string) => {
    answers.set(JSON.stringify(["state_getStorage", [LRU, PARENT]]), parent);
    answers.set(JSON.stringify(["state_getStorage", [LRU, BLOCK]]), own);
  };
  async function record(voucher: boolean, planner = defaultPlanner) {
    const out = join(mkdtempSync(join(tmpdir(), "record-parent-")), "bundle");
    roots.push(join(out, ".."));
    const transport = (rpcUrl: string) => network((method, params) => {
      const key = JSON.stringify([method, params]);
      return answers.has(key) ? { result: answers.get(key) } : method === "state_getStorage" ? { result: null } : { error: { code: -32000, message: `unexpected ${method}` } };
    }, { rpcUrl }).t;
    const result = await runRecordPayment(transport, {
      height: alone.height, out, channel: CHANNEL, rpc: TESTNET_RPC_URL, sourceSha: null, voucher, planner, clock: () => "2026-12-09T00:00:00.000Z",
    });
    expect(result.code, result.reason ?? "").toBe(EXIT.ok);
    return out;
  }
  /** Whether a decoded parent record named accounts: only then are more than the events' accounts asked about. */
  const parentDecodes = (spy: { mock: { calls: Parameters<typeof block.decodeStorageValue>[] } }) =>
    spy.mock.calls.filter(([i]) => i.pallet === "ComputeChannel" && i.entry === "Channels").length;

  it("asks for the parent's marker, which the payment check and the fee target then read", async () => {
    setMarkers(markerOf(1014049), markerOf(1014049));
    const dir = await record(false);
    const asked = readRuns(dir).get("parent-metadata")!.calls.map((c) => [c.method, ...c.params]);
    expect(asked).toContainEqual(["state_getStorage", LRU, PARENT]);
    expect(checkPayment(dir, CHANNEL)).toMatchObject({ buyer: alone.buyer, miner: alone.miner });
    expect(accepted(() => readFeeTarget(dir))).toMatchObject({ height: alone.height, specVersion: 1014049 });
  });

  it("reads accounts from the parent's record only under a runtime and decoder that are reviewed", async () => {
    answers.set(JSON.stringify(["chain_getBlockHash", [alone.height - 2]]), "0x" + "6a".repeat(32));
    answers.set(JSON.stringify(["state_getRuntimeVersion", ["0x" + "6a".repeat(32)]]), { specName: "flop-testnet", specVersion: 1014057 });
    answers.set(JSON.stringify(["state_getMetadata", ["0x" + "6a".repeat(32)]]), "0x00");
    const run = async (parent: unknown, own: string, planner?: typeof defaultPlanner) => {
      setMarkers(parent, own);
      const spy = vi.spyOn(block, "decodeStorageValue");
      const before = parentDecodes(spy);
      await record(true, planner);
      return parentDecodes(spy) - before;
    };
    const silent: typeof defaultPlanner = { ...defaultPlanner, parentMetadata: (at) => defaultPlanner.parentMetadata(at).filter((c) => c.params[0] !== LRU) };
    expect(await run(markerOf(1014049), markerOf(1014049))).toBe(1);
    expect(await run(markerOf(1014049), markerOf(1014049), silent)).toBe(1);
    for (const parent of [markerOf(1014057), markerOf(1014050), markerOf(1014058), null]) expect(await run(parent, markerOf(1014049))).toBe(0);
    vi.restoreAllMocks();
    for (const [approvals, planner, reads] of [[[], defaultPlanner, 0], [[stagedApproval], defaultPlanner, 1], [[stagedApproval], silent, 0]] as const) {
      stage1014058(approvals);
      expect(await run(markerOf(STAGED), markerOf(STAGED), planner)).toBe(reads);
      vi.restoreAllMocks();
    }
  });
});

describe("the metadata a block is decoded with", () => {
  /** The parent's metadata and version as they are, or moved to another block, with the version a runtime reports. */
  const recording = (version: number, moved: boolean) => bundle((runs) => {
    runs.get("block")!.calls.find((c) => c.params[0] === LRU)!.result = markerOf(version);
    for (const c of runs.get("parent-metadata")!.calls) {
      if (c.method === "state_getRuntimeVersion") c.result = { ...(c.result as object), specVersion: version };
      if (moved) c.params = c.params.map((p) => (p === PARENT ? "0x" + "77".repeat(32) : p));
    }
  });

  it("may be another block's of the same runtime before 1014058, and only the exact parent's from there on", () => {
    stage1014058();
    for (const read of [readBlocks, readFinalityWindow, readChannelOutcome, readStrictOutcome]) {
      for (const [version, moved] of [[1014049, false], [1014049, true], [STAGED, false]] as const) expect(() => read(recording(version, moved)), `${version} ${moved}`).not.toThrow();
      expect(() => read(recording(STAGED, true))).toThrow("missing recorded runtime metadata");
    }
  });
});
