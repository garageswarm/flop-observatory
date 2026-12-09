// check-payment takes a network name and a channel id, as the payment checker's shape asks; the expected amount is
// optional. Without it the receipt is read the same, and only the comparison with a caller amount says UNKNOWN, with
// the reason. The channel and amount are read from payment-check.test.ts, never typed here.
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, expect, it, vi } from "vitest";
import { checkPayment, renderPayment } from "../src/payment-check.js";
import { sample } from "./helpers/payment-sample.js";
const source = readFileSync(new URL("./payment-check.test.ts", import.meta.url), "utf8");
const channel = /^const id = "(0x[0-9a-f]{64})";$/m.exec(source)![1]!;
const amount = /checkPayment\(dir, id, "([0-9.]+)"\)/.exec(source)![1]!;
const dir = sample();
const extraDirs: string[] = [];
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
  for (const d of extraDirs) rmSync(d, { recursive: true, force: true });
});
const noAmount = "No --amount given, so nothing is compared.";

it("without an amount, every read value is the same and nothing is compared", () => {
  const given = checkPayment(dir, channel, amount), none = checkPayment(dir, channel);
  const { expectedMinerRaw, matchesExpected, fieldEvidence, ...read } = none;
  const { expectedMinerRaw: givenExpected, matchesExpected: _m, fieldEvidence: givenEvidence, ...givenRead } = given;
  expect(read).toEqual(givenRead);
  expect(givenExpected).toMatch(/^\d+$/);
  expect([expectedMinerRaw, matchesExpected]).toEqual([null, null]);
  expect(fieldEvidence).toEqual({ ...givenEvidence, expectedMinerRaw: noAmount });
  expect(Object.hasOwn(givenEvidence, "expectedMinerRaw")).toBe(false);
});

it("the receipt prints the expected payout and the match as UNKNOWN with the reason, and every other line as before", () => {
  const given = renderPayment(checkPayment(dir, channel, amount)).split("\n");
  const none = renderPayment(checkPayment(dir, channel)).split("\n");
  const at = (t: string[], start: string) => t.findIndex((l) => l.startsWith(start));
  const e = "Expected miner payout (raw) ", m = "Verified miner transfer matches caller amount ";
  expect(none[at(none, e)]).toBe(e + "UNKNOWN (no --amount given)");
  expect(none[at(none, m)]).toBe(m + "UNKNOWN (no --amount given)");
  expect(given[at(given, e)]).toMatch(/^Expected miner payout \(raw\) \d+ \(caller input\)$/);
  const rest = (t: string[]) => t.filter((_, i) => i !== at(t, e) && i !== at(t, m));
  expect(rest(none)).toEqual(rest(given));
});

it("an amount that is given is still held to its form", () => {
  for (const bad of ["", "-1", "1e2", "0.0000000000000000001"]) expect(() => checkPayment(dir, channel, bad)).toThrow(/amount/);
});

// The command line, in this process: src/cli.ts reads process.argv and runs as it loads, so it is loaded fresh with
// the arguments set, and process.exit, stdout and stderr are recorded, not acted on. No child process.
async function cli(...args: string[]) {
  const saved = process.argv, out: string[] = [], err: string[] = [], exits: number[] = [];
  process.argv = [saved[0]!, "cli.js", ...args];
  const exit = vi.spyOn(process, "exit").mockImplementation(((c?: number) => { exits.push(c ?? 0); }) as never);
  const so = vi.spyOn(process.stdout, "write").mockImplementation(((t: unknown) => { out.push(String(t)); return true; }) as never);
  const se = vi.spyOn(process.stderr, "write").mockImplementation(((t: unknown) => { err.push(String(t)); return true; }) as never);
  try { vi.resetModules(); await import("../src/cli.js"); await new Promise((r) => setImmediate(r)); }
  finally { process.argv = saved; exit.mockRestore(); so.mockRestore(); se.mockRestore(); }
  return { out: out.join(""), err: err.join(""), exits };
}

it("the command takes --network testnet and a channel id with no --amount", async () => {
  const run = await cli("check-payment", "--recording", dir, "--channel", channel, "--network", "testnet", "--format", "text");
  expect(run.exits).toEqual([]);
  expect(run.out).toBe(renderPayment(checkPayment(dir, channel)) + "\n");
  const json = await cli("check-payment", "--recording", dir, "--channel", channel);
  expect([json.exits, JSON.parse(json.out).expectedMinerRaw]).toEqual([[], null]);
});

it("check-payment refuses a non-testnet --network with exit 2", async () => {
  const r = await cli("check-payment", "--recording", dir, "--channel", channel, "--network", "devnet");
  expect(r.exits[0]).toBe(2);
  expect(r.err.split("\n")[0]).toMatch(/check-payment requires a testnet recording/);
});

it("check-payment with --receipt and no --amount keeps every receipt claim unchanged", async () => {
  const bundle = new URL("../fixtures/payment-456258-with-channel", import.meta.url).pathname;
  const finalitySrc = readFileSync(new URL("./payment-finality.test.ts", import.meta.url), "utf8");
  const ch456 = /^const CH456258 = "(0x[0-9a-f]{64})";$/m.exec(finalitySrc)![1]!;
  const anchorDir = readdirSync(join(bundle, "runs")).find((n) => n.startsWith("anchor"))!;
  const tapeLine = readFileSync(join(bundle, "runs", anchorDir, "tape.jsonl"), "utf8").split("\n")[1]!;
  const genesis = (JSON.parse(tapeLine) as { answer: { result: string } }).answer.result;
  const given = checkPayment(bundle, ch456, amount);
  const rDir = mkdtempSync(join(tmpdir(), "obs-noamt-rcpt-"));
  extraDirs.push(rDir);
  const receiptFile = join(rDir, "receipt.json");
  writeFileSync(
    receiptFile,
    JSON.stringify({
      v: "justweight-receipt/1",
      id: "no-amount-check",
      ts: "2026-12-02T00:00:00Z",
      mode: "live",
      status: "completed",
      flopSettlement: {
        genesis,
        channelId: ch456,
        settledBlock: null,
        settledBlockHash: null,
        eventIndex: null,
        agent: given.buyer,
        miner: given.miner,
        modelHash: null,
        aggregateGn: given.measuredCompute,
        minerPaid: given.reportedMinerRaw,
        burned: "0",
        escrow: given.escrowRaw,
        settleTx: null,
        cooperative: true,
        complete: false,
        completeWith: "step",
      },
      prev: null,
      hash: null,
    }),
  );
  const withAmt = checkPayment(bundle, ch456, amount, receiptFile);
  const noAmt = checkPayment(bundle, ch456, undefined, receiptFile);
  expect(noAmt.receipt).toEqual(withAmt.receipt);
  expect([noAmt.expectedMinerRaw, noAmt.matchesExpected]).toEqual([null, null]);
  const run = await cli("check-payment", "--recording", bundle, "--channel", ch456, "--receipt", receiptFile);
  expect(run.exits).toEqual([]);
  const parsed = JSON.parse(run.out) as { expectedMinerRaw: unknown; receipt: unknown };
  expect(parsed.expectedMinerRaw).toBeNull();
  expect(parsed.receipt).toEqual(withAmt.receipt);
});

const joinedDir = new URL("../fixtures/payment-456258-with-channel", import.meta.url).pathname;
const joinedId = "0xb9cf90c5cbe33c93aa50e8d97bb270efb78a38e130cfa8ff4095f572aea7f6ba";
const oldDir = new URL("../fixtures/payment-318078", import.meta.url).pathname;
const oldId = "0xf7baf1ba6dbcedc32cf3a67e370c2260d295bc2a59539487811065c52f638179";

it("human receipts annotate native amounts and the opening deposit without changing evidence or other units", async () => {
  const p = checkPayment(joinedDir, joinedId, "2.975");
  const run = await cli("check-payment", "--recording", joinedDir, "--channel", joinedId, "--amount", "2.975", "--format", "human");
  expect([run.exits, run.err]).toEqual([[], ""]);
  const raw = renderPayment(p) + "\n";
  expect(run.out.replace(/ \(\d+(?:\.\d+)? FLOP\)/g, "")).toBe(raw);
  const annotated = run.out.split("\n").filter(line => line.includes(" FLOP)"));
  expect(annotated.map(line => line.split(" FLOP)")[0])).toEqual([
    "Reported miner amount 2975000000000000000 (2.975",
    "Escrow (raw) 3500000000000000000 (3.5",
    "Miner payout (raw) 2975000000000000000 (2.975",
    "Gross settlement (raw) 3500000000000000000 (3.5",
    "validator fee (raw) 490000000000000000 (0.49",
    "audit earmark fee (raw) 35000000000000000 (0.035",
    "transaction fee (raw) 22330119995775788 (0.022330119995775788",
    "Channel after block: record present; state Closed; opening deposit 3500000000000000000 raw (3.5",
    "Expected miner payout (raw) 2975000000000000000 (2.975",
  ]);
});

it("human receipts keep an unverified transfer and an omitted caller amount UNKNOWN", () => {
  for (const [fixture, id] of [[joinedDir, joinedId], [oldDir, oldId]] as const) {
    const p = checkPayment(fixture, id);
    const readable = renderPayment(p, "human");
    expect(readable).toContain("Expected miner payout (raw) UNKNOWN (no --amount given)");
    expect(readable.replace(/ \(\d+(?:\.\d+)? FLOP\)/g, "")).toBe(renderPayment(p));
    if (fixture === oldDir) {
      expect(readable).toContain("Reported miner amount 85000000000000000 (0.085 FLOP)");
      expect(readable).toContain("Miner payout (raw) UNKNOWN (Missing ComputeChannel.ChannelOpened.miner");
    }
  }
});

it("human receipts retain the exact raw refund from zero through the largest u128", () => {
  const base = checkPayment(joinedDir, joinedId);
  for (const [raw, decimal] of [
    ["0", "0"], ["1", "0.000000000000000001"],
    ["340282366920938463463374607431768211455", "340282366920938463463.374607431768211455"],
  ] as const) {
    const receipt = renderPayment({ ...base, reportedRefundRaw: raw, refundRaw: raw }, "human");
    for (const label of ["Reported refund amount", "Refund (raw)"]) {
      expect(receipt).toContain(label + " " + raw + " (" + decimal + " FLOP) (");
    }
    const [whole, fraction = ""] = decimal.split(".");
    expect(BigInt(whole + fraction.padEnd(18, "0")).toString()).toBe(raw);
  }
});
