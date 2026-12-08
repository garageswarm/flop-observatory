import { createHash } from "node:crypto";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { checkPayment, classifyParty, pairIssuances, renderPayment } from "../src/payment-check.js";
import * as block from "../src/scale/block.js";
import type { BlockEvent } from "../src/scale/events.js";
import { feedText } from "../src/feed.js";
import { UPGRADE_KEYS } from "../src/upgrade-watch.js";

const FIXTURES_DIR = new URL("../fixtures/", import.meta.url).pathname;
const CH396572 = "0x8ac17ccf172a18e70cf47e93b5885acfb48f21233b9fbbcef8f39b623ea414d9";
const CH456258 = "0xb9cf90c5cbe33c93aa50e8d97bb270efb78a38e130cfa8ff4095f572aea7f6ba";
const CH461430 = "0x39a494d0f666f033ab8f2a067b9e9791f930406d6db4d37e053a341c23416456";

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.restoreAllMocks();
});

afterAll(() => {
  for (const d of tempDirs) rmSync(d, { recursive: true, force: true });
});

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function rewriteRun(runDir: string, listPath: string, transformCalls: (rows: Record<string, unknown>[]) => void): void {
  const listText = readFileSync(listPath, "utf8");
  const list = JSON.parse(listText) as { schema: string; calls: { method: string; params: unknown[]; why: string }[] };
  const rows = readFileSync(join(runDir, "tape.jsonl"), "utf8")
    .trimEnd()
    .split("\n")
    .map((line) => JSON.parse(line) as Record<string, unknown>);
  const run = JSON.parse(readFileSync(join(runDir, "run.json"), "utf8")) as Record<string, unknown>;
  transformCalls(rows);
  list.calls = rows.slice(1).map((r, i) => {
    const req = r.request as { method: string; params: unknown[] };
    const oldWhy = list.calls[i]?.why ?? "synthetic test call";
    return { method: req.method, params: req.params, why: oldWhy };
  });
  const newListText = feedText(list);
  const newTapeText = rows.map((r) => JSON.stringify(r)).join("\n") + "\n";
  run.calls = { asked: list.calls.length, answered: list.calls.length, failed: 0 };
  run.request_list_sha256 = sha256(newListText);
  const newRunText = feedText(run);
  const newSums = `${sha256(newRunText)}  run.json\n${sha256(newTapeText)}  tape.jsonl\n`;
  writeFileSync(listPath, newListText);
  writeFileSync(join(runDir, "run.json"), newRunText);
  writeFileSync(join(runDir, "tape.jsonl"), newTapeText);
  writeFileSync(join(runDir, "SHA256SUMS"), newSums);
}

function copyBundle(name: string): string {
  const dir = makeTempDir("obs-party-");
  cpSync(join(FIXTURES_DIR, name), dir, { recursive: true });
  return dir;
}

function encodeU128LE(value: bigint): string {
  const out = Buffer.alloc(16);
  let v = value;
  for (let i = 0; i < 16; i++) {
    out[i] = Number(v & 0xffn);
    v >>= 8n;
  }
  return out.toString("hex");
}

function mutateChannelBytes(
  originalHex: string,
  opts: { agent?: string; miner?: string; modelHash?: string; escrow?: bigint; precisionByte?: string; appendHex?: string },
): string {
  const raw = originalHex.slice(2);
  const agent = (opts.agent ? opts.agent.slice(2) : raw.slice(0, 64));
  const miner = (opts.miner ? opts.miner.slice(2) : raw.slice(64, 128));
  const modelHash = (opts.modelHash ? opts.modelHash.slice(2) : raw.slice(128, 192));
  const measuredRoot = raw.slice(192, 256);
  const precision = opts.precisionByte ?? raw.slice(256, 258);
  const mid = raw.slice(258, 386);
  const escrow = opts.escrow !== undefined ? encodeU128LE(opts.escrow) : raw.slice(386, 418);
  const tail = raw.slice(418) + (opts.appendHex ?? "");
  return "0x" + agent + miner + modelHash + measuredRoot + precision + mid + escrow + tail;
}

function makeSyntheticBundle(opts: {
  baseFixture?: string;
  channelAnswerHex?: string | null;
  channelKeyOverride?: string;
  channelHashOverride?: string;
  duplicateChannelRead?: boolean;
  mutateEvents?: (events: BlockEvent[]) => BlockEvent[];
  overrideGenesis?: boolean;
  overrideParentMetadataToDevnet?: boolean;
} = {}): { dir: string; channel: string; parentHash: string; blockHash: string } {
  const baseName = opts.baseFixture ?? "payment-396572-with-channel";
  const suffix = baseName.replace("payment-", "").replace("-with-channel", "");
  const channel = suffix === "396572" ? CH396572 : suffix === "456258" ? CH456258 : CH461430;
  const dir = copyBundle(baseName);
  const blockTape = readFileSync(join(dir, `runs/block-${suffix}/tape.jsonl`), "utf8")
    .trimEnd()
    .split("\n")
    .slice(1)
    .map((l) => JSON.parse(l) as { request: { method: string; params: unknown[] }; answer: { result: unknown } });
  const headerCall = blockTape.find((r) => r.request.method === "chain_getHeader")!;
  const blockHash = headerCall.request.params[0] as string;
  const parentHash = (headerCall.answer.result as { parentHash: string }).parentHash;

  if (opts.channelAnswerHex !== undefined || opts.channelKeyOverride || opts.channelHashOverride || opts.duplicateChannelRead) {
    rewriteRun(join(dir, `runs/channel-${suffix}`), join(dir, `lists/channel-${suffix}.json`), (rows) => {
      const parentRow = rows[1]!;
      const req = parentRow.request as { method: string; params: unknown[] };
      if (opts.channelKeyOverride) req.params[0] = opts.channelKeyOverride;
      if (opts.channelHashOverride) req.params[1] = opts.channelHashOverride;
      if (opts.channelAnswerHex !== undefined) {
        parentRow.answer = { result: opts.channelAnswerHex };
      }
      if (opts.duplicateChannelRead) {
        rows.push({
          answer: parentRow.answer,
          request: { kind: "rpc", method: "state_getStorage", params: [...req.params] },
          seq: rows.length - 1,
        });
      }
    });
  }

  if (opts.overrideGenesis) {
    const devTape = readFileSync(join(FIXTURES_DIR, "recording-20261111160917-3c228907aa129a01/tape.jsonl"), "utf8")
      .trimEnd()
      .split("\n")
      .slice(1)
      .map((l) => JSON.parse(l) as { request: { method: string; params: unknown[] }; answer: { result: unknown } });
    const devGenesis = devTape.find((r) => r.request.method === "chain_getBlockHash" && r.request.params[0] === 0)!.answer.result;
    const devLru = devTape.find((r) => r.request.method === "state_getStorage" && r.request.params[0] === UPGRADE_KEYS.lastRuntimeUpgrade)!.answer.result;
    rewriteRun(join(dir, `runs/anchor-${suffix}`), join(dir, `lists/anchor-${suffix}.json`), (rows) => {
      const genRow = rows.slice(1).find((r) => (r.request as { method: string; params: unknown[] }).method === "chain_getBlockHash" && (r.request as { params: unknown[] }).params[0] === 0)!;
      genRow.answer = { result: devGenesis };
    });
    rewriteRun(join(dir, `runs/block-${suffix}`), join(dir, `lists/block-${suffix}.json`), (rows) => {
      const lruRow = rows.slice(1).find((r) => {
        const req = r.request as { method: string; params: unknown[] };
        return req.method === "state_getStorage" && req.params[0] === UPGRADE_KEYS.lastRuntimeUpgrade;
      })!;
      lruRow.answer = { result: devLru };
    });
  }

  if (opts.overrideParentMetadataToDevnet) {
    const devTape = readFileSync(join(FIXTURES_DIR, "recording-20261111160917-3c228907aa129a01/tape.jsonl"), "utf8")
      .trimEnd()
      .split("\n")
      .slice(1)
      .map((l) => JSON.parse(l) as { request: { method: string; params: unknown[] }; answer: { result: unknown } });
    const devMeta = devTape.find((r) => r.request.method === "state_getMetadata")!.answer.result;
    rewriteRun(join(dir, `runs/parent-metadata-${suffix}`), join(dir, `lists/parent-metadata-${suffix}.json`), (rows) => {
      rows[1]!.answer = { result: devMeta };
    });
  }

  if (opts.mutateEvents) {
    const origDecode = block.decodeBlockEvents;
    vi.spyOn(block, "decodeBlockEvents").mockImplementation((input) => {
      const res = origDecode(input);
      if (!res.decoded) return res;
      return { ...res, events: opts.mutateEvents!(res.events) };
    });
  }

  return { dir, channel, parentHash, blockHash };
}

function unjoinedCopy(name: string, suffix: string): string {
  const dir = copyBundle(name);
  rmSync(join(dir, "lists", `channel-${suffix}.json`), { force: true });
  rmSync(join(dir, "runs", `channel-${suffix}`), { recursive: true, force: true });
  return dir;
}

function cliFixtureCompare(dir: string, channel: string, amount: string) {
  return {
    json: checkPayment(dir, channel, amount),
    text: renderPayment(checkPayment(dir, channel, amount)),
  };
}

describe("payment-check parties of a real job", () => {
  describe("A1. parent channel storage read sets buyer, miner and escrow", () => {
    it("A1: decodes parent channel storage on all three joined real fixtures and cites parent read seq", () => {
      const cases = [
        {
          fixture: "payment-396572-with-channel",
          channel: CH396572,
          parentHash: "0xf5cfea5d6bc184172d482bb41b628c02285690d417660cc072909d7c1330bfc8",
          buyer: "0xe42f8438437204b77a4c426bbe5a2f4d04cfb3fcfae532bcfe2f9888f09ace6b",
          miner: "0xa0c6f0fda293fcd7fa6367ac5637a25a48bf1f268fda811faec5f2a7582a514f",
          specVersion: 1014040,
          expectedIssuances: 0,
        },
        {
          fixture: "payment-456258-with-channel",
          channel: CH456258,
          parentHash: "0xe4d8ecaf9b66593a944026a5de53ce25ac824d049ff2c41c50524741c88f7e86",
          buyer: "0x45b8d58ee084cf65748ad49dae7972e5e26bbbee2253cd9faf22445f8afb8cd2",
          miner: "0xa0c6f0fda293fcd7fa6367ac5637a25a48bf1f268fda811faec5f2a7582a514f",
          specVersion: 1014042,
          expectedIssuances: 2,
        },
        {
          fixture: "payment-461430-with-channel",
          channel: CH461430,
          parentHash: "0x9f9872ed5b4987c155d2a56b3cf362ed17ce868797b20bd5a343c04391e86bae",
          buyer: "0xe427c24e0165e7e9410884d0f6b51dccee58938064b856dcfbb3bcfd6d1e874d",
          miner: "0x9a6aec94a234fc1919cfa4bcfea30352e66917482104611f824c5bd76f91a031",
          specVersion: 1014042,
          expectedIssuances: 2,
        },
      ] as const;

      for (const c of cases) {
        const res = checkPayment(join(FIXTURES_DIR, c.fixture), c.channel, "2.975");
        expect(res.runtime).toEqual({ specName: "flop-testnet", specVersion: c.specVersion });
        expect(res.buyer).toBe(c.buyer);
        expect(res.miner).toBe(c.miner);
        expect(res.escrowRaw).toBe("3500000000000000000");
        expect(res.minerPaidRaw).toBe("2975000000000000000");
        expect(res.matchesExpected).toBe(true);
        expect(res.grossSettlementRaw).toBe("3500000000000000000");
        expect(res.issuances).toHaveLength(c.expectedIssuances);
        expect(res.fieldEvidence.buyer).toContain(`ComputeChannel.Channels seq 0 at ${c.parentHash}`);
        expect(res.fieldEvidence.miner).toContain(`ComputeChannel.Channels seq 0 at ${c.parentHash}`);
        expect(res.fieldEvidence.escrowRaw).toContain(`ComputeChannel.Channels seq 0 at ${c.parentHash}`);
        expect(res.fieldEvidence.buyer).not.toContain("System.Events seq 2");

        const mismatch = checkPayment(join(FIXTURES_DIR, c.fixture), c.channel, "2.975000000000000001");
        expect(mismatch.matchesExpected).toBe(false);

        const text = renderPayment(res);
        expect(text).toContain(`Buyer ${c.buyer} (ComputeChannel.Channels seq 0 at ${c.parentHash}`);
        expect(text).toContain(`Miner ${c.miner} (ComputeChannel.Channels seq 0 at ${c.parentHash}`);
        expect(text).toContain(`Escrow (raw) 3500000000000000000 (ComputeChannel.Channels seq 0 at ${c.parentHash}`);
      }
    });

    it("A1: ignores the block-hash channel read and follows only mutations to the parent-hash answer", () => {
      const dirBlockChanged = copyBundle("payment-396572-with-channel");
      const chanRows = readFileSync(join(dirBlockChanged, "runs/channel-396572/tape.jsonl"), "utf8")
        .trimEnd()
        .split("\n")
        .slice(1)
        .map((l) => JSON.parse(l) as { answer: { result: string } });
      const mutatedBlockHex = mutateChannelBytes(chanRows[1]!.answer.result, {
        agent: "0x" + "77".repeat(32),
        miner: "0x" + "88".repeat(32),
        escrow: 999n,
      });
      rewriteRun(join(dirBlockChanged, "runs/channel-396572"), join(dirBlockChanged, "lists/channel-396572.json"), (rows) => {
        rows[2]!.answer = { result: mutatedBlockHex };
      });
      const baseRes = checkPayment(join(FIXTURES_DIR, "payment-396572-with-channel"), CH396572, "2.975");
      const afterBlockChange = checkPayment(dirBlockChanged, CH396572, "2.975");
      expect(afterBlockChange.buyer).toBe(baseRes.buyer);
      expect(afterBlockChange.miner).toBe(baseRes.miner);
      expect(afterBlockChange.escrowRaw).toBe(baseRes.escrowRaw);

      const dirParentChanged = copyBundle("payment-396572-with-channel");
      const newAgent = "0x" + "11".repeat(32);
      const newMiner = "0x" + "22".repeat(32);
      const newEscrow = 4123000000000000000n;
      const mutatedParentHex = mutateChannelBytes(chanRows[0]!.answer.result, {
        agent: newAgent,
        miner: newMiner,
        escrow: newEscrow,
      });
      rewriteRun(join(dirParentChanged, "runs/channel-396572"), join(dirParentChanged, "lists/channel-396572.json"), (rows) => {
        rows[1]!.answer = { result: mutatedParentHex };
      });
      const afterParentChange = checkPayment(dirParentChanged, CH396572, "2.975");
      expect(afterParentChange.buyer).toBe(newAgent);
      expect(afterParentChange.miner).toBe(newMiner);
      expect(afterParentChange.escrowRaw).toBe(String(newEscrow));
      expect(afterParentChange.minerPaidRaw).toBeNull();
    });
  });

  describe("A2. ChannelOpened and parent channel record agreement and refusal", () => {
    it("A2: refuses when ChannelOpened agent, miner or escrow differs from parent record without naming either party", () => {
      const recAgent = "0xe42f8438437204b77a4c426bbe5a2f4d04cfb3fcfae532bcfe2f9888f09ace6b";
      const recMiner = "0xa0c6f0fda293fcd7fa6367ac5637a25a48bf1f268fda811faec5f2a7582a514f";
      const recEscrow = "3500000000000000000";
      const mismatches = [
        { label: "agent", agent: "0x" + "11".repeat(32), miner: recMiner, escrow: recEscrow },
        { label: "miner", agent: recAgent, miner: "0x" + "22".repeat(32), escrow: recEscrow },
        { label: "escrow", agent: recAgent, miner: recMiner, escrow: "999999" },
      ];
      for (const m of mismatches) {
        const dir = join(FIXTURES_DIR, "payment-396572-with-channel");
        const origDecode = block.decodeBlockEvents;
        vi.spyOn(block, "decodeBlockEvents").mockImplementationOnce((input) => {
          const res = origDecode(input);
          if (!res.decoded) return res;
          const settled = res.events.find((e) => e.event === "Settled")!;
          return {
            ...res,
            events: [
              ...res.events,
              {
                ...settled,
                index: 99,
                event: "ChannelOpened",
                fields: { channel_id: CH396572, agent: m.agent, miner: m.miner, escrow: m.escrow },
              },
            ],
          };
        });
        let thrown = "";
        try {
          checkPayment(dir, CH396572, "2.975");
        } catch (err) {
          thrown = (err as Error).message;
        }
        expect(thrown, `expected throw for ${m.label} mismatch`).not.toBe("");
        expect(thrown).not.toContain(recAgent);
        expect(thrown).not.toContain(recMiner);
        expect(thrown).not.toContain(m.agent);
        expect(thrown).not.toContain(m.miner);
        expect(thrown).not.toContain(m.escrow);
        expect(thrown).not.toContain(recEscrow);
        vi.restoreAllMocks();
      }
    });

    it("A2: succeeds when ChannelOpened matches parent record on agent, miner and escrow", () => {
      const origDecode = block.decodeBlockEvents;
      vi.spyOn(block, "decodeBlockEvents").mockImplementationOnce((input) => {
        const res = origDecode(input);
        if (!res.decoded) return res;
        const settled = res.events.find((e) => e.event === "Settled")!;
        return {
          ...res,
          events: [
            ...res.events,
            {
              ...settled,
              index: 99,
              event: "ChannelOpened",
              fields: {
                channel_id: CH396572,
                agent: "0xe42f8438437204b77a4c426bbe5a2f4d04cfb3fcfae532bcfe2f9888f09ace6b",
                miner: "0xa0c6f0fda293fcd7fa6367ac5637a25a48bf1f268fda811faec5f2a7582a514f",
                escrow: "3500000000000000000",
              },
            },
          ],
        };
      });
      const res = checkPayment(join(FIXTURES_DIR, "payment-396572-with-channel"), CH396572, "2.975");
      expect(res.buyer).toBe("0xe42f8438437204b77a4c426bbe5a2f4d04cfb3fcfae532bcfe2f9888f09ace6b");
      expect(res.escrowRaw).toBe("3500000000000000000");
    });

    it("A2: keeps ChannelOpened and EscrowToppedUp behavior when no storage read is present", () => {
      const dir = unjoinedCopy("payment-396572-with-channel", "396572");
      const origDecode = block.decodeBlockEvents;
      vi.spyOn(block, "decodeBlockEvents").mockImplementationOnce((input) => {
        const res = origDecode(input);
        if (!res.decoded) return res;
        const settled = res.events.find((e) => e.event === "Settled")!;
        return {
          ...res,
          events: [
            ...res.events,
            {
              ...settled,
              index: 98,
              event: "ChannelOpened",
              fields: { channel_id: CH396572, agent: "0x" + "11".repeat(32), miner: "0x" + "22".repeat(32), escrow: "100" },
            } as BlockEvent,
            {
              ...settled,
              index: 99,
              event: "EscrowToppedUp",
              fields: { channel_id: CH396572, total: "150", added: "50" },
            } as BlockEvent,
          ],
        };
      });
      const res = checkPayment(dir, CH396572, "2.975");
      expect(res.buyer).toBe("0x" + "11".repeat(32));
      expect(res.miner).toBe("0x" + "22".repeat(32));
      expect(res.escrowRaw).toBe("150");
      expect(Object.hasOwn(res, "grossSettlementRaw")).toBe(false);
    });
  });

  describe("A3. reviewed decoder only, never hand offsets", () => {
    it("A3: calls decodeStorageValue and decodes escrow field rather than model_hash or fixed offset", () => {
      const spy = vi.spyOn(block, "decodeStorageValue");
      const chanRows = readFileSync(join(FIXTURES_DIR, "payment-396572-with-channel/runs/channel-396572/tape.jsonl"), "utf8")
        .trimEnd()
        .split("\n")
        .slice(1)
        .map((l) => JSON.parse(l) as { answer: { result: string } });
      const distinctModelHashHex = mutateChannelBytes(chanRows[0]!.answer.result, {
        modelHash: "0x" + encodeU128LE(11111n) + "00".repeat(16),
        escrow: 22222n,
      });
      const { dir } = makeSyntheticBundle({ channelAnswerHex: distinctModelHashHex });
      const res = checkPayment(dir, CH396572, "2.975");
      expect(spy).toHaveBeenCalledWith(expect.objectContaining({ pallet: "ComputeChannel", entry: "Channels" }));
      expect(res.escrowRaw).toBe("22222");

      const badPrecisionHex = mutateChannelBytes(chanRows[0]!.answer.result, { precisionByte: "ff" });
      const badBundle = makeSyntheticBundle({ channelAnswerHex: badPrecisionHex });
      expect(() => checkPayment(badBundle.dir, CH396572, "2.975")).toThrow();

      const trailingByteHex = mutateChannelBytes(chanRows[0]!.answer.result, { appendHex: "00" });
      const trailingBundle = makeSyntheticBundle({ channelAnswerHex: trailingByteHex });
      expect(() => checkPayment(trailingBundle.dir, CH396572, "2.975")).toThrow();
    });
  });

  describe("A4. wrong channel key ignored and duplicate matching key refused", () => {
    it("A4: ignores a storage read for another channel key and refuses duplicate matching reads at parent hash", () => {
      const wrongKey = "0x130ba67ef498736437f36679a246a7547759ccc18de172078306ca5973251a7be0296774f9cbb324d4096572426a2757" + "ff".repeat(32);
      const wrongBundle = makeSyntheticBundle({ channelKeyOverride: wrongKey });
      const wrongRes = checkPayment(wrongBundle.dir, CH396572, "2.975");
      expect(wrongRes.buyer).toBeNull();
      expect(wrongRes.miner).toBeNull();
      expect(wrongRes.escrowRaw).toBeNull();
      expect(Object.hasOwn(wrongRes, "grossSettlementRaw")).toBe(false);

      const dupBundle = makeSyntheticBundle({ duplicateChannelRead: true });
      expect(() => checkPayment(dupBundle.dir, CH396572, "2.975")).toThrow(/ambiguous/);
    });
  });

  describe("A5. issuance pairing rules", () => {
    it("A5: pairs adjacent Assets.Issued and Ledger.Issued in one extrinsic, separates non-adjacent or cross-extrinsic, ignores Balances.Issued", () => {
      const assetA = "0x" + "aa".repeat(32);
      const assetB = "0x" + "bb".repeat(32);
      const acctA = "0x" + "11".repeat(32);
      const acctB = "0x" + "22".repeat(32);
      const parentRecord = { agent: acctA, miner: acctB };

      const paired = pairIssuances(
        [
          { index: 10, phase: { variant: "ApplyExtrinsic", fields: 5 }, pallet: "Assets", event: "Issued", fields: { asset_id: assetA, owner: acctA, amount: "100" } },
          { index: 11, phase: { variant: "ApplyExtrinsic", fields: 5 }, pallet: "Ledger", event: "Issued", fields: { instrument: assetA, beneficiary: acctA, units: "100" } },
        ],
        2,
        parentRecord,
      );
      expect(paired).toHaveLength(1);
      expect(paired[0]).toMatchObject({
        asset: assetA,
        beneficiary: acctA,
        beneficiaryRole: "buyer",
        unitsRaw: "100",
        paired: true,
        pallets: ["Assets", "Ledger"],
        events: [10, 11],
      });

      const separated = pairIssuances(
        [
          { index: 10, phase: { variant: "ApplyExtrinsic", fields: 5 }, pallet: "Assets", event: "Issued", fields: { asset_id: assetA, owner: acctA, amount: "100" } },
          { index: 11, phase: { variant: "ApplyExtrinsic", fields: 5 }, pallet: "System", event: "Remarked", fields: {} },
          { index: 12, phase: { variant: "ApplyExtrinsic", fields: 5 }, pallet: "Ledger", event: "Issued", fields: { instrument: assetA, beneficiary: acctA, units: "100" } },
        ],
        2,
        parentRecord,
      );
      expect(separated).toHaveLength(2);
      expect(separated.map((r) => [r.paired, r.events])).toEqual([[false, [10]], [false, [12]]]);

      const gapIndex = pairIssuances(
        [
          { index: 10, phase: { variant: "ApplyExtrinsic", fields: 5 }, pallet: "Assets", event: "Issued", fields: { asset_id: assetA, owner: acctA, amount: "100" } },
          { index: 12, phase: { variant: "ApplyExtrinsic", fields: 5 }, pallet: "Ledger", event: "Issued", fields: { instrument: assetA, beneficiary: acctA, units: "100" } },
        ],
        2,
        parentRecord,
      );
      expect(gapIndex).toHaveLength(2);
      expect(gapIndex.map((r) => [r.paired, r.events])).toEqual([[false, [10]], [false, [12]]]);

      const crossExt = pairIssuances(
        [
          { index: 10, phase: { variant: "ApplyExtrinsic", fields: 5 }, pallet: "Assets", event: "Issued", fields: { asset_id: assetA, owner: acctA, amount: "100" } },
          { index: 11, phase: { variant: "ApplyExtrinsic", fields: 6 }, pallet: "Ledger", event: "Issued", fields: { instrument: assetA, beneficiary: acctA, units: "100" } },
        ],
        2,
        parentRecord,
      );
      expect(crossExt).toHaveLength(2);
      expect(crossExt.every((r) => !r.paired)).toBe(true);

      const thirdAfterPair = pairIssuances(
        [
          { index: 10, phase: { variant: "ApplyExtrinsic", fields: 5 }, pallet: "Assets", event: "Issued", fields: { asset_id: assetA, owner: acctA, amount: "100" } },
          { index: 11, phase: { variant: "ApplyExtrinsic", fields: 5 }, pallet: "Ledger", event: "Issued", fields: { instrument: assetA, beneficiary: acctA, units: "100" } },
          { index: 12, phase: { variant: "ApplyExtrinsic", fields: 5 }, pallet: "Assets", event: "Issued", fields: { asset_id: assetB, owner: acctB, amount: "200" } },
        ],
        2,
        parentRecord,
      );
      expect(thirdAfterPair).toHaveLength(2);
      expect(thirdAfterPair[0]!.paired).toBe(true);
      expect(thirdAfterPair[1]!.paired).toBe(false);
      expect(thirdAfterPair[1]!.events).toEqual([12]);

      const withBalances = pairIssuances(
        [
          { index: 9, phase: { variant: "ApplyExtrinsic", fields: 5 }, pallet: "Balances", event: "Issued", fields: { amount: "50" } },
          { index: 10, phase: { variant: "ApplyExtrinsic", fields: 5 }, pallet: "Assets", event: "Issued", fields: { asset_id: assetA, owner: acctA, amount: "50" } },
        ],
        2,
        parentRecord,
      );
      expect(withBalances).toHaveLength(1);
      expect(withBalances[0]!.pallets).toEqual(["Assets"]);
    });

    it("A5: verifies real 1014042 issuances on 456258 and 461430 and empty list on 1014040 block 396572", () => {
      const r396 = checkPayment(join(FIXTURES_DIR, "payment-396572-with-channel"), CH396572, "2.975");
      expect(r396.issuances).toEqual([]);
      expect(renderPayment(r396)).toContain("Issuances none");

      const r456 = checkPayment(join(FIXTURES_DIR, "payment-456258-with-channel"), CH456258, "2.975");
      expect(r456.issuances).toMatchObject([
        { paired: true, events: [91, 92], beneficiaryRole: "buyer", unitsRaw: "3500000000000000000" },
        { paired: true, events: [93, 94], beneficiaryRole: "miner", unitsRaw: "2975000000000000000" },
      ]);

      const r461 = checkPayment(join(FIXTURES_DIR, "payment-461430-with-channel"), CH461430, "2.975");
      expect(r461.issuances).toMatchObject([
        { paired: true, events: [15, 16], beneficiaryRole: "buyer", unitsRaw: "3500000000000000000" },
        { paired: true, events: [17, 18], beneficiaryRole: "miner", unitsRaw: "2975000000000000000" },
      ]);

      // In checkPayment, an Assets.Issued in the settling extrinsic does not pair with Ledger.Issued in another extrinsic
      const asset = "0x" + "aa".repeat(32);
      const acctBuyer = "0xe42f8438437204b77a4c426bbe5a2f4d04cfb3fcfae532bcfe2f9888f09ace6b";
      const splitExtBundle = makeSyntheticBundle({
        mutateEvents: (es) => {
          const settled = es.find((e) => e.event === "Settled")!;
          return [
            ...es,
            { ...settled, index: 901, pallet: "Assets", event: "Issued", fields: { asset_id: asset, owner: acctBuyer, amount: "100" } } as BlockEvent,
            { ...settled, index: 902, phase: { variant: "ApplyExtrinsic", fields: 99 }, pallet: "Ledger", event: "Issued", fields: { instrument: asset, beneficiary: acctBuyer, units: "100" } } as BlockEvent,
          ];
        },
      });
      const splitRes = checkPayment(splitExtBundle.dir, CH396572, "2.975");
      expect(splitRes.issuances).toMatchObject([
        { paired: false, pallets: ["Assets"], events: [901], beneficiaryRole: "buyer" },
      ]);
      expect(renderPayment(splitRes)).toContain("[unpaired]");
      vi.restoreAllMocks();
    });
  });

  describe("A6. transaction fee payer role from parent record only", () => {
    it("A6: labels fee payer as buyer, miner or another account from parent record only, and UNKNOWN without word buyer when record or who is missing", () => {
      const chanRows = readFileSync(join(FIXTURES_DIR, "payment-396572-with-channel/runs/channel-396572/tape.jsonl"), "utf8")
        .trimEnd()
        .split("\n")
        .slice(1)
        .map((l) => JSON.parse(l) as { answer: { result: string } });
      const buyerAddr = "0xe42f8438437204b77a4c426bbe5a2f4d04cfb3fcfae532bcfe2f9888f09ace6b";
      const minerAddr = "0xa0c6f0fda293fcd7fa6367ac5637a25a48bf1f268fda811faec5f2a7582a514f";
      const otherAddr = "0x" + "55".repeat(32);

      // 1. who === miner on real bundle
      const real396 = checkPayment(join(FIXTURES_DIR, "payment-396572-with-channel"), CH396572, "2.975");
      const realTx = real396.fees.find((f) => f.kind === "transaction")!;
      expect(realTx.payer).toBe(minerAddr);
      expect(realTx.payerRole).toBe("miner");
      expect(renderPayment(real396)).toContain("Transaction fee payer role miner");

      // 2. who === agent
      const agentFeeBundle = makeSyntheticBundle({
        mutateEvents: (es) =>
          es.map((e) => (e.event === "TransactionFeePaid" ? { ...e, fields: { ...(e.fields as object), who: buyerAddr } } : e)),
      });
      const agentFeeRes = checkPayment(agentFeeBundle.dir, CH396572, "2.975");
      expect(agentFeeRes.fees.find((f) => f.kind === "transaction")!.payerRole).toBe("buyer");
      expect(renderPayment(agentFeeRes)).toContain("Transaction fee payer role buyer");
      vi.restoreAllMocks();

      // 3. who === neither agent nor miner
      const otherRecordHex = mutateChannelBytes(chanRows[0]!.answer.result, { agent: "0x" + "11".repeat(32), miner: "0x" + "22".repeat(32) });
      const otherFeeBundle = makeSyntheticBundle({ channelAnswerHex: otherRecordHex });
      const otherFeeRes = checkPayment(otherFeeBundle.dir, CH396572, "2.975");
      expect(otherFeeRes.fees.find((f) => f.kind === "transaction")!.payerRole).toBe("another account");
      expect(renderPayment(otherFeeRes)).toContain("Transaction fee payer role another account");

      // 4. absent parent record (null storage answer), even when ChannelOpened exists -> UNKNOWN, no "buyer"
      const nullRecordBundle = makeSyntheticBundle({
        channelAnswerHex: null,
        mutateEvents: (es) => [
          ...es,
          {
            ...es.find((e) => e.event === "Settled")!,
            index: 99,
            event: "ChannelOpened",
            fields: { channel_id: CH396572, agent: minerAddr, miner: otherAddr, escrow: "3500000000000000000" },
          },
        ],
      });
      const nullFeeRes = checkPayment(nullRecordBundle.dir, CH396572, "2.975");
      const nullTxFee = nullFeeRes.fees.find((f) => f.kind === "transaction")!;
      expect(nullTxFee.payer).toBe(minerAddr);
      expect(nullTxFee.payerRole).toBeNull();
      const nullFeeLines = renderPayment(nullFeeRes)
        .split("\n")
        .filter((l) => l.startsWith("Transaction fee payer"));
      expect(nullFeeLines).toHaveLength(2);
      expect(nullFeeLines[1]).toContain("Transaction fee payer role UNKNOWN");
      expect(nullFeeLines.join("\n")).not.toContain("buyer");
      vi.restoreAllMocks();

      // 5. missing TransactionFeePaid.who -> UNKNOWN, no "buyer"
      const missingWhoBundle = makeSyntheticBundle({
        mutateEvents: (es) =>
          es.map((e) => (e.event === "TransactionFeePaid" ? { ...e, fields: { actual_fee: "123", tip: "0" } } : e)),
      });
      const missingWhoRes = checkPayment(missingWhoBundle.dir, CH396572, "2.975");
      expect(missingWhoRes.fees.find((f) => f.kind === "transaction")!.payerRole).toBeNull();
      const missingWhoLines = renderPayment(missingWhoRes)
        .split("\n")
        .filter((l) => l.startsWith("Transaction fee payer"));
      expect(missingWhoLines.join("\n")).toContain("UNKNOWN");
      expect(missingWhoLines.join("\n")).not.toContain("buyer");
      vi.restoreAllMocks();

      // 6. old bundle with no storage read -> no payerRole field and no role line
      const oldDir = unjoinedCopy("payment-396572-with-channel", "396572");
      const oldRes = checkPayment(oldDir, CH396572, "2.975");
      const oldTx = oldRes.fees.find((f) => f.kind === "transaction")!;
      expect(Object.hasOwn(oldTx, "payerRole")).toBe(false);
      expect(renderPayment(oldRes)).not.toContain("Transaction fee payer role");
    });
  });

  describe("A7. missing evidence stays UNKNOWN, never 0, and top-ups do not alter parent escrow", () => {
    it("A7: null storage read, missing validator fee, missing audit earmark, missing burn leave fields UNKNOWN and gross null", () => {
      const nullStorage = makeSyntheticBundle({ channelAnswerHex: null });
      const nullRes = checkPayment(nullStorage.dir, CH396572, "2.975");
      expect([nullRes.buyer, nullRes.miner, nullRes.escrowRaw, nullRes.minerPaidRaw, nullRes.matchesExpected]).toEqual([
        null,
        null,
        null,
        null,
        null,
      ]);
      const nullText = renderPayment(nullRes);
      expect(nullText).toContain("Buyer UNKNOWN");
      expect(nullText).toContain("Miner UNKNOWN");
      expect(nullText).toContain("Escrow (raw) UNKNOWN");

      const noValidator = makeSyntheticBundle({
        mutateEvents: (es) => es.filter((e) => e.event !== "ValidatorFeeAccrued"),
      });
      const noValRes = checkPayment(noValidator.dir, CH396572, "2.975");
      expect(noValRes.grossSettlementRaw).toBeNull();
      expect(renderPayment(noValRes)).toContain("Gross settlement (raw) UNKNOWN");
      vi.restoreAllMocks();

      const noAudit = makeSyntheticBundle({
        mutateEvents: (es) => es.filter((e) => e.event !== "AuditFeeEarmarked"),
      });
      const noAuditRes = checkPayment(noAudit.dir, CH396572, "2.975");
      expect(noAuditRes.grossSettlementRaw).toBeNull();
      expect(renderPayment(noAuditRes)).toContain("Gross settlement (raw) UNKNOWN");
      vi.restoreAllMocks();

      const noBurned = makeSyntheticBundle({
        mutateEvents: (es) =>
          es.map((e) => {
            if (e.event !== "Settled") return e;
            const f = e.fields as Record<string, unknown>;
            return {
              ...e,
              fields: {
                channel_id: f.channel_id as string,
                miner_paid: f.miner_paid as string,
                aggregate_gn: f.aggregate_gn as string,
                cooperative: f.cooperative as boolean,
              },
            } as BlockEvent;
          }),
      });
      const noBurnRes = checkPayment(noBurned.dir, CH396572, "2.975");
      expect(noBurnRes.grossSettlementRaw).toBeNull();
      expect(renderPayment(noBurnRes)).toContain("Gross settlement (raw) UNKNOWN");
      vi.restoreAllMocks();
    });

    it("A7: keeps parent record escrow unchanged when an EscrowToppedUp event appears in the same block", () => {
      const toppedUp = makeSyntheticBundle({
        mutateEvents: (es) => [
          ...es,
          {
            ...es.find((e) => e.event === "Settled")!,
            index: 99,
            event: "EscrowToppedUp",
            fields: { channel_id: CH396572, total: "9999999999999999999", added: "100" },
          },
        ],
      });
      const res = checkPayment(toppedUp.dir, CH396572, "2.975");
      expect(res.escrowRaw).toBe("3500000000000000000");
    });
  });

  describe("A8. devnet and testnet are never mixed", () => {
    it("A8: refuses foreign genesis or parent metadata even with a parent channel read, and ignores non-parent hash read", () => {
      const foreignGen = makeSyntheticBundle({ overrideGenesis: true });
      expect(() => checkPayment(foreignGen.dir, CH396572, "2.975")).toThrow(/testnet recording/);

      const devParentMeta = makeSyntheticBundle({ overrideParentMetadataToDevnet: true });
      expect(() => checkPayment(devParentMeta.dir, CH396572, "2.975")).toThrow();

      const wrongParentHash = makeSyntheticBundle({ channelHashOverride: "0x" + "99".repeat(32) });
      const wrongHashRes = checkPayment(wrongParentHash.dir, CH396572, "2.975");
      expect(wrongHashRes.buyer).toBeNull();
      expect(wrongHashRes.miner).toBeNull();
      expect(Object.hasOwn(wrongHashRes, "grossSettlementRaw")).toBe(false);
    });
  });

  describe("A9. old bundles match base output", () => {
    it("A9: keeps payment-318078 and unjoined copies of the three field bundles identical to base output", () => {
      const p318 = cliFixtureCompare(join(FIXTURES_DIR, "payment-318078"), "0xf7baf1ba6dbcedc32cf3a67e370c2260d295bc2a59539487811065c52f638179", "0.085");
      expect(p318.json.buyer).toBeNull();
      expect(p318.json.miner).toBeNull();
      expect(Object.hasOwn(p318.json, "grossSettlementRaw")).toBe(false);
      expect(Object.hasOwn(p318.json, "issuances")).toBe(false);
      expect(Object.hasOwn(p318.json.fees.find((f) => f.kind === "transaction")!, "payerRole")).toBe(false);
      expect(p318.text.split("\n")).toHaveLength(25);

      for (const [fixture, suffix, channel] of [
        ["payment-396572-with-channel", "396572", CH396572],
        ["payment-456258-with-channel", "456258", CH456258],
        ["payment-461430-with-channel", "461430", CH461430],
      ] as const) {
        const unjoined = unjoinedCopy(fixture, suffix);
        const r = checkPayment(unjoined, channel, "2.975");
        expect(r.buyer).toBeNull();
        expect(r.miner).toBeNull();
        expect(Object.hasOwn(r, "grossSettlementRaw")).toBe(false);
        expect(Object.hasOwn(r, "issuances")).toBe(false);
        expect(renderPayment(r).split("\n")).toHaveLength(25);

        const joined = checkPayment(join(FIXTURES_DIR, fixture), channel, "2.975");
        expect(joined.status).toBe("settled");
        expect(joined.buyer).not.toBeNull();
      }
    });
  });

  describe("A10. issuance party and gross evidence consistency in text and JSON", () => {
    it("A10: classifies issuance beneficiary from parent record only, holds UNKNOWN when absent, and cites all four gross parts", () => {
      const acctBuyer = "0xe42f8438437204b77a4c426bbe5a2f4d04cfb3fcfae532bcfe2f9888f09ace6b";
      const acctMiner = "0xa0c6f0fda293fcd7fa6367ac5637a25a48bf1f268fda811faec5f2a7582a514f";
      const acctOther = "0x" + "77".repeat(32);
      const asset = "0x" + "cc".repeat(32);

      // Miner issuance + miner fee payer -> both labeled miner
      const minerIssuanceBundle = makeSyntheticBundle({
        mutateEvents: (es) => {
          const settledIdx = es.findIndex((e) => e.event === "Settled");
          const settled = es[settledIdx]!;
          return [
            ...es.slice(0, settledIdx),
            { ...settled, index: 901, pallet: "Assets", event: "Issued", fields: { asset_id: asset, owner: acctMiner, amount: "100" } } as BlockEvent,
            { ...settled, index: 902, pallet: "Ledger", event: "Issued", fields: { instrument: asset, beneficiary: acctMiner, units: "100" } } as BlockEvent,
            ...es.slice(settledIdx),
          ];
        },
      });
      const minerRes = checkPayment(minerIssuanceBundle.dir, CH396572, "2.975");
      expect(minerRes.issuances).toMatchObject([{ beneficiary: acctMiner, beneficiaryRole: "miner", paired: true }]);
      expect(minerRes.fees.find((f) => f.kind === "transaction")!.payerRole).toBe("miner");
      expect(renderPayment(minerRes)).toContain(`beneficiary ${acctMiner} (miner (${minerRes.issuances![0]!.beneficiaryRoleEvidence}))`);
      vi.restoreAllMocks();

      // Another account issuance
      const otherIssuanceBundle = makeSyntheticBundle({
        mutateEvents: (es) => {
          const settledIdx = es.findIndex((e) => e.event === "Settled");
          const settled = es[settledIdx]!;
          return [
            ...es.slice(0, settledIdx),
            { ...settled, index: 901, pallet: "Assets", event: "Issued", fields: { asset_id: asset, owner: acctOther, amount: "100" } } as BlockEvent,
            { ...settled, index: 902, pallet: "Ledger", event: "Issued", fields: { instrument: asset, beneficiary: acctOther, units: "100" } } as BlockEvent,
            ...es.slice(settledIdx),
          ];
        },
      });
      const otherRes = checkPayment(otherIssuanceBundle.dir, CH396572, "2.975");
      expect(otherRes.issuances).toMatchObject([{ beneficiary: acctOther, beneficiaryRole: "another account", paired: true }]);
      expect(renderPayment(otherRes)).toContain(`beneficiary ${acctOther} (another account (${otherRes.issuances![0]!.beneficiaryRoleEvidence}))`);
      vi.restoreAllMocks();

      // Null parent record -> issuance beneficiaryRole UNKNOWN even when matching fee payer
      const nullParentIssuance = makeSyntheticBundle({
        channelAnswerHex: null,
        mutateEvents: (es) => {
          const settledIdx = es.findIndex((e) => e.event === "Settled");
          const settled = es[settledIdx]!;
          return [
            ...es.slice(0, settledIdx),
            { ...settled, index: 901, pallet: "Assets", event: "Issued", fields: { asset_id: asset, owner: acctMiner, amount: "100" } } as BlockEvent,
            { ...settled, index: 902, pallet: "Ledger", event: "Issued", fields: { instrument: asset, beneficiary: acctMiner, units: "100" } } as BlockEvent,
            ...es.slice(settledIdx),
          ];
        },
      });
      const nullParentRes = checkPayment(nullParentIssuance.dir, CH396572, "2.975");
      expect(nullParentRes.issuances).toMatchObject([{ beneficiary: acctMiner, beneficiaryRole: null, paired: true }]);
      expect(renderPayment(nullParentRes)).toContain("UNKNOWN");
      expect(renderPayment(nullParentRes)).toContain(`beneficiary ${acctMiner} (UNKNOWN (${nullParentRes.issuances![0]!.beneficiaryRoleEvidence}))`);
      expect(renderPayment(nullParentRes)).not.toContain("(buyer)");
      vi.restoreAllMocks();

      // Mixed settling extrinsic -> issuances null / UNKNOWN
      const mixedBundle = makeSyntheticBundle({
        mutateEvents: (es) => [
          ...es,
          { ...es.find((e) => e.event === "Settled")!, index: 999, fields: { channel_id: "0x" + "1".repeat(64) } },
        ],
      });
      const mixedRes = checkPayment(mixedBundle.dir, CH396572, "2.975");
      expect(mixedRes.issuances).toBeNull();
      expect(renderPayment(mixedRes)).toContain("Issuances UNKNOWN");
      vi.restoreAllMocks();

      // Gross evidence carries all four parts on 456258
      const r456 = checkPayment(join(FIXTURES_DIR, "payment-456258-with-channel"), CH456258, "2.975");
      expect(r456.grossSettlementRaw).toBe("3500000000000000000");
      expect(r456.fieldEvidence.grossSettlementRaw).toContain("event 95");
      expect(r456.fieldEvidence.grossSettlementRaw).toContain("event 88");
      expect(r456.fieldEvidence.grossSettlementRaw).toContain("event 90");
      expect(r456.fieldEvidence.grossSettlementRaw).toContain("burned");
      expect(renderPayment(r456)).toContain("Gross settlement (raw) 3500000000000000000");

      // Edge check on classifyParty helper
      expect(classifyParty(acctBuyer, { agent: acctBuyer, miner: acctBuyer })).toBeNull();
    });
  });

  describe("payment party evidence and settlement edge cases", () => {
    const madeHex = (label: string) => "0x" + createHash("sha256").update(label).digest("hex");

    it("R1: issuance when agent equals miner never prints 'no parent channel record' and gives ambiguous reason", () => {
      const chanTape = readFileSync(join(FIXTURES_DIR, "payment-456258-with-channel/runs/channel-456258/tape.jsonl"), "utf8")
        .trimEnd()
        .split("\n")
        .slice(1)
        .map((line) => JSON.parse(line) as { answer: { result: string } });
      const origHex = chanTape[0]!.answer.result;
      const sameAccount = "0x" + origHex.slice(2, 66);
      const { dir, channel } = makeSyntheticBundle({
        baseFixture: "payment-456258-with-channel",
        channelAnswerHex: mutateChannelBytes(origHex, { miner: sameAccount }),
      });

      const res = checkPayment(dir, channel, "2.975");
      expect(res.buyer).toBe(sameAccount);
      expect(res.miner).toBe(sameAccount);
      const row = (res.issuances ?? []).find((item) => item.beneficiary === sameAccount);
      expect(row).toBeDefined();
      expect(row!.beneficiaryRole).toBeNull();

      const text = renderPayment(res);
      expect(text).not.toContain("no parent channel record");
      expect(text).toContain("ambiguous");
    });

    it("R2: issuance row carries beneficiaryRoleEvidence in JSON for ambiguous, null-read, and known roles", () => {
      const chanTape = readFileSync(join(FIXTURES_DIR, "payment-456258-with-channel/runs/channel-456258/tape.jsonl"), "utf8")
        .trimEnd()
        .split("\n")
        .slice(1)
        .map((line) => JSON.parse(line) as { answer: { result: string } });
      const origHex = chanTape[0]!.answer.result;
      const sameAccount = "0x" + origHex.slice(2, 66);

      const ambigBundle = makeSyntheticBundle({
        baseFixture: "payment-456258-with-channel",
        channelAnswerHex: mutateChannelBytes(origHex, { miner: sameAccount }),
      });
      const ambigRes = checkPayment(ambigBundle.dir, ambigBundle.channel, "2.975");
      const ambigRow = (ambigRes.issuances ?? []).find((item) => item.beneficiary === sameAccount) as
        | (Record<string, unknown> & { beneficiaryRole: unknown; beneficiaryRoleEvidence?: string })
        | undefined;
      expect(ambigRow).toBeDefined();
      expect(ambigRow!.beneficiaryRole).toBeNull();
      expect(typeof ambigRow!.beneficiaryRoleEvidence).toBe("string");
      expect(ambigRow!.beneficiaryRoleEvidence).toContain("ambiguous");

      const nullBundle = makeSyntheticBundle({
        baseFixture: "payment-456258-with-channel",
        channelAnswerHex: null,
      });
      const nullRes = checkPayment(nullBundle.dir, nullBundle.channel, "2.975");
      const nullRow = (nullRes.issuances ?? [])[0] as
        | (Record<string, unknown> & { beneficiaryRole: unknown; beneficiaryRoleEvidence?: string })
        | undefined;
      expect(nullRow).toBeDefined();
      expect(nullRow!.beneficiaryRole).toBeNull();
      expect(nullRow!.beneficiaryRoleEvidence).toContain("returned null");

      const okRes = checkPayment(join(FIXTURES_DIR, "payment-456258-with-channel"), CH456258, "2.975");
      const okRow = (okRes.issuances ?? [])[0]!;
      expect(okRow.beneficiaryRole).toBe("buyer");
      expect((okRow as unknown as { beneficiaryRoleEvidence: string }).beneficiaryRoleEvidence).toContain("ComputeChannel.Channels seq");
    });

    it("R3: pairIssuances pairs Ledger.Issued before Assets.Issued in one extrinsic", () => {
      const asset = madeHex("r3-asset");
      const beneficiary = madeHex("r3-beneficiary");
      const rows = pairIssuances(
        [
          {
            index: 10,
            phase: { variant: "ApplyExtrinsic", fields: 4 },
            pallet: "Ledger",
            event: "Issued",
            fields: { instrument: asset, beneficiary, units: "42" },
          },
          {
            index: 11,
            phase: { variant: "ApplyExtrinsic", fields: 4 },
            pallet: "Assets",
            event: "Issued",
            fields: { asset_id: asset, owner: beneficiary, amount: "42" },
          },
        ],
        8,
        null,
      );
      expect(rows).toMatchObject([
        {
          paired: true,
          pallets: ["Ledger", "Assets"],
          events: [10, 11],
          asset,
          beneficiary,
          unitsRaw: "42",
          beneficiaryRole: null,
        },
      ]);
    });

    it("R4: pairIssuances never pairs two identical Issued events from the same pallet", () => {
      const asset = madeHex("r4-asset");
      const beneficiary = madeHex("r4-beneficiary");
      const twoAssets = pairIssuances(
        [
          {
            index: 20,
            phase: { variant: "ApplyExtrinsic", fields: 1 },
            pallet: "Assets",
            event: "Issued",
            fields: { asset_id: asset, owner: beneficiary, amount: "99" },
          },
          {
            index: 21,
            phase: { variant: "ApplyExtrinsic", fields: 1 },
            pallet: "Assets",
            event: "Issued",
            fields: { asset_id: asset, owner: beneficiary, amount: "99" },
          },
        ],
        5,
        null,
      );
      expect(twoAssets.map((r) => r.paired)).toEqual([false, false]);

      const twoLedgers = pairIssuances(
        [
          {
            index: 22,
            phase: { variant: "ApplyExtrinsic", fields: 1 },
            pallet: "Ledger",
            event: "Issued",
            fields: { instrument: asset, beneficiary, units: "99" },
          },
          {
            index: 23,
            phase: { variant: "ApplyExtrinsic", fields: 1 },
            pallet: "Ledger",
            event: "Issued",
            fields: { instrument: asset, beneficiary, units: "99" },
          },
        ],
        5,
        null,
      );
      expect(twoLedgers.map((r) => r.paired)).toEqual([false, false]);
    });

    it("R5: pairIssuances leaves adjacent Assets.Issued and Ledger.Issued unpaired if units, asset, or beneficiary differ", () => {
      const assetA = madeHex("r5-asset-a");
      const assetB = madeHex("r5-asset-b");
      const whoA = madeHex("r5-who-a");
      const whoB = madeHex("r5-who-b");
      const mkPair = (a1: string, w1: string, u1: string, a2: string, w2: string, u2: string) =>
        pairIssuances(
          [
            {
              index: 1,
              phase: { variant: "ApplyExtrinsic", fields: 2 },
              pallet: "Assets",
              event: "Issued",
              fields: { asset_id: a1, owner: w1, amount: u1 },
            },
            {
              index: 2,
              phase: { variant: "ApplyExtrinsic", fields: 2 },
              pallet: "Ledger",
              event: "Issued",
              fields: { instrument: a2, beneficiary: w2, units: u2 },
            },
          ],
          1,
          null,
        );

      expect(mkPair(assetA, whoA, "10", assetA, whoA, "11").map((r) => r.paired)).toEqual([false, false]);
      expect(mkPair(assetA, whoA, "10", assetB, whoA, "10").map((r) => r.paired)).toEqual([false, false]);
      expect(mkPair(assetA, whoA, "10", assetA, whoB, "10").map((r) => r.paired)).toEqual([false, false]);
    });

    it("R6: refuses parent channel storage answer that is non-hex", () => {
      const { dir, channel } = makeSyntheticBundle({
        baseFixture: "payment-456258-with-channel",
        channelAnswerHex: "0xnothex",
      });
      expect(() => checkPayment(dir, channel, "2.975")).toThrow(/invalid recorded bytes/);
    });

    it("R7: refuses two ChannelOpened events matching the channel even when both match the parent record", () => {
      const baseRes = checkPayment(join(FIXTURES_DIR, "payment-396572-with-channel"), CH396572, "2.975");
      const origDecode = block.decodeBlockEvents;
      vi.spyOn(block, "decodeBlockEvents").mockImplementation((input) => {
        const out = origDecode(input);
        if (!out.decoded) return out;
        const settled = out.events.find((e) => e.event === "Settled")!;
        const syntheticOpen = (idx: number): BlockEvent => ({
          ...settled,
          index: idx,
          event: "ChannelOpened",
          fields: {
            channel_id: CH396572,
            agent: baseRes.buyer,
            miner: baseRes.miner,
            escrow: baseRes.escrowRaw,
          },
        });
        return { ...out, events: [...out.events, syntheticOpen(500), syntheticOpen(501)] };
      });
      expect(() => checkPayment(join(FIXTURES_DIR, "payment-396572-with-channel"), CH396572, "2.975")).toThrow(
        /ambiguous ChannelOpened/,
      );
    });

    it("R8: two validator fee events for the channel in the settlement extrinsic make gross UNKNOWN with ambiguous reason", () => {
      const { dir } = makeSyntheticBundle({
        mutateEvents: (es) => {
          const valFee = es.find((e) => e.event === "ValidatorFeeAccrued")!;
          return [...es, { ...valFee, index: 888 } as BlockEvent];
        },
      });
      const res = checkPayment(dir, CH396572, "2.975");
      expect(res.grossSettlementRaw).toBeNull();
      expect(res.fieldEvidence.grossSettlementRaw).toContain("Ambiguous ComputeChannel.ValidatorFeeAccrued");
    });

    it("R9: null parent channel storage answer cites 'returned null' in buyer, miner, and escrowRaw evidence", () => {
      const { dir } = makeSyntheticBundle({ channelAnswerHex: null });
      const res = checkPayment(dir, CH396572, "2.975");
      expect(res.buyer).toBeNull();
      expect(res.miner).toBeNull();
      expect(res.escrowRaw).toBeNull();
      expect(res.fieldEvidence.buyer).toContain("returned null");
      expect(res.fieldEvidence.miner).toContain("returned null");
      expect(res.fieldEvidence.escrowRaw).toContain("returned null");
    });

    it("R10: non-decimal Settled.burned leaves gross UNKNOWN instead of summing", () => {
      const { dir } = makeSyntheticBundle({
        mutateEvents: (es) =>
          es.map((e) =>
            e.event === "Settled"
              ? ({ ...e, fields: { ...(e.fields as Record<string, unknown>), burned: "1e5" } } as BlockEvent)
              : e,
          ),
      });
      const res = checkPayment(dir, CH396572, "2.975");
      expect(res.grossSettlementRaw).toBeNull();
      expect(res.fieldEvidence.grossSettlementRaw).toContain("Missing or invalid ComputeChannel.Settled.burned");
    });

    it("R11: refuses decoded parent channel record whose escrow is not a non-negative decimal integer", () => {
      const origDecodeStorage = block.decodeStorageValue;
      vi.spyOn(block, "decodeStorageValue").mockImplementation((...args: Parameters<typeof origDecodeStorage>) => {
        const decoded = origDecodeStorage(...args);
        if (!decoded.decoded || !decoded.stored) return decoded;
        return {
          ...decoded,
          value: { ...(decoded.value as Record<string, unknown>), escrow: "1e9" },
        } as typeof decoded;
      });
      expect(() => checkPayment(join(FIXTURES_DIR, "payment-396572-with-channel"), CH396572, "2.975")).toThrow(
        /invalid ComputeChannel.Channels record/,
      );
    });

  });

  describe("issuance role evidence in the text for every role", () => {
    for (const [height, channel] of [["456258", CH456258], ["461430", CH461430]] as const) {
      it(`T1 ${height}: each issuance line of the text holds its row's beneficiaryRoleEvidence, a known role included`, () => {
        const res = checkPayment(`${FIXTURES_DIR}payment-${height}-with-channel`, channel, "2.975");
        const rows = res.issuances ?? [];
        expect(rows.length).toBe(2);
        expect(rows.every((row) => row.beneficiaryRole !== null)).toBe(true);
        const lines = renderPayment(res).split("\n").filter((l) => l.startsWith("Issuance asset "));
        expect(lines.length).toBe(rows.length);
        rows.forEach((row, i) => {
          expect(row.beneficiaryRoleEvidence.length).toBeGreaterThan(0);
          expect(lines[i]).toContain(`(${row.beneficiaryRole} (${row.beneficiaryRoleEvidence}))`);
        });
      });
    }
  });
});

it("the direct issuance reader validates trailing events and pairs only matching non-null indices", () => {
  const asset = { index: 3, pallet: "Assets", event: "Issued", fields: { asset_id: CH456258, owner: CH396572, amount: "2" } };
  const ledger = { index: 4, pallet: "Ledger", event: "Issued", fields: { instrument: CH456258, beneficiary: CH396572, units: "2" } };
  const issued = (phase: unknown) => [{ ...asset, phase }, { ...ledger, phase }];
  expect(pairIssuances(issued({ variant: "ApplyExtrinsic", fields: 0 }), 2, null).map(r => r.paired)).toEqual([true]);
  for (const phase of ["Finalization", null, []])
    expect(pairIssuances(issued(phase), 2, null).map(r => r.paired)).toEqual([false, false]);
  expect(() => pairIssuances([...issued({ variant: "ApplyExtrinsic", fields: 0 }),
    { ...ledger, event: "Other", phase: { variant: "ApplyExtrinsic", fields: -1 } }], 2, null))
    .toThrowError(new Error("block unknown: invalid ApplyExtrinsic index -1"));
});
