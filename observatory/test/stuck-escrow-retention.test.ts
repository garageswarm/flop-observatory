// A listing shows the channels in state at one block. What it holds is reported by itself, the totals stay
// UNKNOWN without a reviewed population, and a listing that does not hold together is refused.
import { createHash } from "node:crypto";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { resetAttempts } from "../src/guard.js";
import { TESTNET_RPC_URL, runRecordStuckEscrow } from "../src/record-stuck-escrow.js";
import { EXIT } from "../src/run-command.js";
import { escrowAccountOf, storageKeyOf } from "../src/scale/block.js";
import { REVIEWED_POPULATIONS, type ReviewedPopulation, checkStuckEscrow, renderStuckEscrow } from "../src/stuck-escrow.js";
import { network } from "./helpers/answering.js";
import {
  FINALIZED_HASH,
  FINALIZED_HEIGHT,
  GENESIS,
  MAX_UNCONSENTED,
  PARENT_HASH,
  base1014049Pin,
  encodeAccountInfo,
  encodeSyntheticChannel,
  hexBytes,
  id32,
  mutateSingleCallStage,
  resealBundleTop,
  resealStage,
  runCliInProcess,
  setupMockResponder,
  stateBytes,
  toHex,
} from "./helpers/escrow-bundle.js";

const roots: string[] = [];
const temp = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "retention-"));
  roots.push(dir);
  return dir;
};
afterEach(() => resetAttempts());
afterAll(() => {
  for (const dir of roots) rmSync(dir, { recursive: true, force: true });
});

const pin = base1014049Pin();
const derived = (r: ReturnType<typeof storageKeyOf>): string => {
  if (!r.derived) throw new Error(r.refused);
  return toHex(r.key);
};
const keyOf = (id: Uint8Array): string => derived(storageKeyOf({ ...pin, pallet: "ComputeChannel", entry: "Channels", keys: [id] }));
const escrowAccount = escrowAccountOf(pin)!;
const accountKey = derived(storageKeyOf({ ...pin, pallet: "System", entry: "Account", keys: [hexBytes(escrowAccount)] }));
const sha256 = (bytes: Uint8Array | string): string => createHash("sha256").update(bytes).digest("hex");
const idOf = (key: string): string => "0x" + key.slice(-64);

/** Channel keys in the order of their bytes, the first below 80 hex after the shared prefix and the last above. */
const keys = Array.from({ length: 12 }, (_, i) => keyOf(id32(i + 1))).sort();

const H = FINALIZED_HEIGHT;
type Row = { escrow: bigint; state: Uint8Array; opened?: number; attested?: number; duration?: number; reattest?: number };
const channel = (r: Row): string => encodeSyntheticChannel({
  agentByte: 0x31, minerByte: 0x41, escrow: r.escrow, stateBytes: r.state, maxDuration: r.duration ?? 0, reattestEvery: r.reattest ?? 0,
  openedAt: r.opened ?? H, lastAttestedAt: r.attested ?? H,
});
const closed = (escrow: bigint): string => channel({ escrow, state: stateBytes.closed() });

async function record(values: readonly (string | null)[], opts: { rawKeys?: string[]; account?: string | null; count?: number } = {}) {
  const channels = new Map(values.map((v, i) => [keys[i]!, v]));
  const { reply } = setupMockResponder(channels, accountKey, opts.account === undefined ? encodeAccountInfo(7n, 11n, 13n) : opts.account,
    opts.rawKeys ? { extraRawKeys: opts.rawKeys } : undefined);
  const out = join(temp(), "bundle");
  const result = await runRecordStuckEscrow((rpcUrl) => network(reply, { rpcUrl }).t, {
    out, rpc: TESTNET_RPC_URL, count: opts.count ?? 20, chunkSize: 4, events: false, sourceSha: null, clock: () => "2026-12-09T00:00:00.000Z",
  });
  return { out, result };
}
async function recorded(values: readonly (string | null)[], opts: Parameters<typeof record>[1] = {}): Promise<string> {
  const { out, result } = await record(values, opts);
  expect(result.code, result.reason ?? "").toBe(EXIT.ok);
  return out;
}
const live = (dir: string) => checkStuckEscrow(dir, REVIEWED_POPULATIONS, { listExpiredIds: true });
const pair = (keys_listed: number | null, sum: string | null) => ({ keys_listed, opening_deposits_sum_raw: sum });
const NULL_PAIR = pair(null, null);
const BUCKETS = ["pending_ack_past_deadline", "settling_past_challenge_end", "open_past_sla_max_duration", "open_past_reattest_every", "open_past_max_unconsented"] as const;
const NOTE = "Channels removed from state are not counted.";
const everyPair = (p: unknown) => ({
  pending_ack: p, open: p, settling: p, closed: p, expiry_buckets: Object.fromEntries(BUCKETS.map((b) => [b, p])),
});

function expectNoTotals(report: ReturnType<typeof live>): void {
  expect(report.totals).toBeNull();
  for (const total of [...Object.values(report.by_state), ...Object.values(report.expiry_buckets)]) {
    expect([total.count, total.opening_deposit_raw]).toEqual([null, null]);
  }
  expect(report.by_state.closed.excluded_from_held).toBe(true);
}

function copyOf(dir: string): string {
  const out = join(temp(), "bundle");
  cpSync(dir, out, { recursive: true });
  return out;
}

/** Adds one answered call at the end of a stage, or before its first call, and seals the bundle again. */
function addCall(dir: string, stage: string, call: { method: string; params: unknown[]; result: unknown }, first = false): string {
  const listPath = join(dir, "lists", `${stage}.json`);
  const list = JSON.parse(readFileSync(listPath, "utf8")) as { calls: unknown[] };
  const tapePath = join(dir, "runs", stage, "tape.jsonl");
  const [head, ...rows] = readFileSync(tapePath, "utf8").trimEnd().split("\n");
  const row = { answer: { result: call.result }, request: { kind: "rpc", method: call.method, params: call.params }, seq: 0 };
  const answers = rows.map((r) => JSON.parse(r) as typeof row);
  const asked = { method: call.method, params: call.params, why: "A second read." };
  if (first) { answers.unshift(row); list.calls.unshift(asked); } else { answers.push(row); list.calls.push(asked); }
  writeFileSync(listPath, JSON.stringify(list, null, 2) + "\n");
  writeFileSync(tapePath, [head, ...answers.map((r, seq) => JSON.stringify({ ...r, seq }))].join("\n") + "\n");
  const runPath = join(dir, "runs", stage, "run.json");
  const run = JSON.parse(readFileSync(runPath, "utf8")) as Record<string, unknown>;
  const n = answers.length;
  writeFileSync(runPath, JSON.stringify({ ...run, calls: { answered: n, asked: n, failed: 0 },
    exit_reason: `every call was made and recorded: ${n} answered, 0 failed on the way` }, null, 2) + "\n");
  resealStage(dir, stage);
  resealBundleTop(dir);
  return dir;
}

describe("what one listing holds", () => {
  const OPEN_ALL = channel({ escrow: 5n, state: stateBytes.open(), opened: H - MAX_UNCONSENTED - 1, attested: H - 51, duration: 100, reattest: 50 });
  const OPEN_ONE = channel({ escrow: 7n, state: stateBytes.open(), opened: H - 101, attested: H - 50, duration: 100, reattest: 50 });
  const PAGE = [channel({ escrow: 3n, state: stateBytes.pendingAck(H) }), OPEN_ALL, OPEN_ONE, channel({ escrow: 0n, state: stateBytes.settling(H) }), closed(11n)];

  it("counts each state and bucket of the page, lists each Open ID once, and gives no total", async () => {
    const report = live(await recorded(PAGE));
    expect(report.schema).toBe("flop-observatory/stuck-escrow@1");
    expect(report.retention).toBe("unresolved");
    expect(report.scan).toMatchObject({ complete: true, truncation_reason: null, keys_listed: 5, keys_decoded: 5 });
    expect(report.listing_observations).toEqual({
      pending_ack: pair(1, "3"), open: pair(2, "12"), settling: pair(1, "0"), closed: pair(1, "11"),
      expiry_buckets: {
        pending_ack_past_deadline: pair(0, "0"), settling_past_challenge_end: pair(0, "0"),
        open_past_sla_max_duration: pair(2, "12"), open_past_reattest_every: pair(1, "5"), open_past_max_unconsented: pair(1, "5"),
      },
      expired_open_ids: [idOf(keys[1]!), idOf(keys[2]!)].sort(),
      note: NOTE,
    });
    expectNoTotals(report);
    const fields = Object.keys(report);
    expect(fields[fields.indexOf("scan") + 1]).toBe("retention");
    expect(fields[fields.indexOf("expiry_buckets") + 1]).toBe("listing_observations");
  });

  it("prints the observations under the listing's hash, apart from the totals", async () => {
    const text = renderStuckEscrow(live(await recorded(PAGE))).split("\n");
    const at = text.indexOf(`Observations of this listing at ${FINALIZED_HASH}`);
    expect(text[at - 1]).toMatch(/^Scan/);
    expect(text.slice(at + 1, at + 12)).toEqual([
      "PendingAck: listed keys 1, sum of opening deposits 3 raw",
      "Open: listed keys 2, sum of opening deposits 12 raw",
      "Settling: listed keys 1, sum of opening deposits 0 raw",
      "Closed: listed keys 1, sum of opening deposits 11 raw",
      "Bucket pending_ack_past_deadline [deadline_field_in_state]: listed keys 0, sum of opening deposits 0 raw",
      "Bucket settling_past_challenge_end [deadline_field_in_state]: listed keys 0, sum of opening deposits 0 raw",
      "Bucket open_past_sla_max_duration [runtime_rule_unknown]: listed keys 2, sum of opening deposits 12 raw",
      "Bucket open_past_reattest_every [runtime_rule_unknown]: listed keys 1, sum of opening deposits 5 raw",
      "Bucket open_past_max_unconsented [runtime_rule_unknown]: listed keys 1, sum of opening deposits 5 raw",
      `Open IDs (runtime_rule_unknown): ${JSON.stringify([idOf(keys[1]!), idOf(keys[2]!)].sort())}`,
      NOTE,
    ]);
    expect(text.filter((l) => l === NOTE)).toHaveLength(1);
    expect(text).toContain("Closed (excluded from held sums): UNKNOWN (retention unresolved)");
    expect(text.filter((l) => l.endsWith(": UNKNOWN (retention unresolved)"))).toHaveLength(10);
  });

  it("sums deposits past 64 bits exactly and drops a Closed channel that is no longer listed", async () => {
    const big = channel({ escrow: 2n ** 127n, state: stateBytes.open() });
    const seen = live(await recorded([big, big])).listing_observations;
    expect(seen.open).toEqual(pair(2, "340282366920938463463374607431768211456"));
    expect(seen.closed).toEqual(pair(0, "0"));
  });

  it("puts a channel in a bucket one block past its boundary and not at it", async () => {
    const at = (past: number) => [
      channel({ escrow: 1n, state: stateBytes.pendingAck(H - past) }), channel({ escrow: 2n, state: stateBytes.settling(H - past) }),
      channel({ escrow: 4n, state: stateBytes.open(), opened: H - 60 - past, duration: 60 }),
      channel({ escrow: 8n, state: stateBytes.open(), attested: H - 60 - past, reattest: 60 }),
      channel({ escrow: 16n, state: stateBytes.open(), opened: H - MAX_UNCONSENTED - past }),
      channel({ escrow: 32n, state: stateBytes.open(), opened: H - 60, attested: H - 60 }),
    ];
    const on = live(await recorded(at(0))).listing_observations;
    expect(Object.values(on.expiry_buckets)).toEqual(BUCKETS.map(() => pair(0, "0")));
    expect(on.expired_open_ids).toEqual([]);
    const past = live(await recorded(at(1))).listing_observations;
    expect(BUCKETS.map((b) => past.expiry_buckets[b])).toEqual(["1", "2", "4", "8", "16"].map((sum) => pair(1, sum)));
    expect(past.expired_open_ids).toEqual([2, 3, 4].map((i) => idOf(keys[i]!)).sort());
  });

  it("reads an empty page as nine zero observations and no total", async () => {
    const report = live(await recorded([]));
    expect(report.scan).toMatchObject({ complete: true, truncation_reason: null, keys_listed: 0, keys_decoded: 0, keys_absent: 0, keys_undecodable: 0 });
    expect(report.listing_observations).toEqual({ ...everyPair(pair(0, "0")), expired_open_ids: [], note: NOTE });
    expect(report.expired_channels).toEqual([]);
    expect(report.retention).toBe("unresolved");
    expectNoTotals(report);
  });

  it("describes a cut page whose values were all recorded, and still calls the scan incomplete", async () => {
    const dir = await recorded(PAGE);
    mutateSingleCallStage(dir, "keys", (tape, list) => { tape.request.params[1] = 5; list.params[1] = 5; });
    const bundle = JSON.parse(readFileSync(join(dir, "bundle.json"), "utf8")) as Record<string, unknown>;
    writeFileSync(join(dir, "bundle.json"), JSON.stringify({ ...bundle, count_limit: 5, complete: false }, null, 2) + "\n");
    resealBundleTop(dir);
    const report = live(dir);
    const reason = "key listing returned full count (5); map may be cut";
    expect(report.scan).toMatchObject({ complete: false, truncation_reason: reason, keys_decoded: 5 });
    expect(report.listing_observations.open).toEqual(pair(2, "12"));
    expect(report.listing_observations.expired_open_ids).toHaveLength(2);
    expect(report.expired_channels).toBeUndefined();
    expectNoTotals(report);
    expect(renderStuckEscrow(report)).toContain(`Closed (excluded from held sums): UNKNOWN (${reason})`);
  });

  it("leaves every observation unknown when one listed row is absent, does not decode, or was never read", async () => {
    const cut = await recorded(PAGE, { count: 5 });
    const rows: [string, string, number][] = [
      [await recorded([...PAGE, null]), "1 listed channel key(s) returned absent at the same finalized block", 5],
      [await recorded([...PAGE, closed(1n).slice(0, -2)]), "1 channel record(s) failed decode", 5],
      [await recorded([...PAGE, null, closed(1n) + "00"]), "1 channel record(s) failed decode", 5],
      [cut, "key listing returned full count (5); map may be cut", 0],
    ];
    for (const [dir, reason, decoded] of rows) {
      const report = live(dir);
      expect(report.scan).toMatchObject({ complete: false, truncation_reason: reason, keys_decoded: decoded });
      expect(report.listing_observations).toEqual({ ...everyPair(NULL_PAIR), expired_open_ids: null, note: NOTE });
      expect(report.expired_channels).toBeUndefined();
      expectNoTotals(report);
      const text = renderStuckEscrow(report);
      expect(text).toContain("Open: listed keys UNKNOWN, sum of opening deposits UNKNOWN\n");
      expect(text).toContain("Open IDs (runtime_rule_unknown): UNKNOWN\n");
      expect(text).toContain(`Closed (excluded from held sums): UNKNOWN (${reason})`);
    }
  });

  it("marks an escrow account that is not stored and keeps its amounts", async () => {
    const zero = encodeAccountInfo(0n, 0n, 0n);
    const stored = live(await recorded([], { account: zero })), absent = live(await recorded([], { account: null }));
    const line = (r: typeof stored) => renderStuckEscrow(r).split("\n").find((l) => l.startsWith("Escrow account ("));
    expect(line(stored)).toBe(`Escrow account (${escrowAccount}): free=0 raw, reserved=0 raw, frozen=0 raw`);
    expect(line(absent)).toBe(`Escrow account (${escrowAccount}): free=0 raw (account not stored), reserved=0 raw, frozen=0 raw`);
    const amounts = { free_raw: "7", reserved_raw: "11", frozen_raw: "13" };
    expect(line({ ...absent, escrow_account_balance: { ...absent.escrow_account_balance, ...amounts } }))
      .toBe(`Escrow account (${escrowAccount}): free=7 raw (account not stored), reserved=11 raw, frozen=13 raw`);
    expect(line({ ...stored, escrow_account_balance: { ...stored.escrow_account_balance, ...amounts, free_raw: null } }))
      .toBe(`Escrow account (${escrowAccount}): free=UNKNOWN raw, reserved=11 raw, frozen=13 raw`);
  });
});

describe("a listing that does not hold together", () => {
  let page = "";
  beforeAll(async () => { page = await recorded([closed(1n), closed(2n)]); });
  const refused = (change: (dir: string) => void, message: string | RegExp) => {
    const dir = copyOf(page);
    change(dir);
    expect(() => live(dir)).toThrow(message);
  };

  it("takes keys only in strictly increasing byte order, before sealing and on every read", async () => {
    const low = keys.find((k) => k.slice(66, 68) < "80")!, high = keys.find((k) => k.slice(66, 68) >= "80")!;
    expect((await record([], { rawKeys: [low, high] })).result.reason ?? "").not.toContain("order");
    for (const [rawKeys, reason] of [
      [[high, low], `keys stage keys are not in strictly increasing order: ${low}`],
      [[low, low], `keys stage returned duplicate key: ${low}`],
      [[low, high, low], `keys stage returned duplicate key: ${low}`],
    ] as const) {
      const { out, result } = await record([], { rawKeys: [...rawKeys] });
      expect(result).toMatchObject({ code: EXIT.crashed, reason });
      expect(() => readFileSync(join(out, "SHA256SUMS"))).toThrow();
    }
    const [a, b] = keys as [string, string];
    refused((dir) => mutateSingleCallStage(dir, "keys", (tape) => { tape.answer.result = [b, a]; }), `keys stage keys are not in strictly increasing order: ${a}`);
    refused((dir) => mutateSingleCallStage(dir, "keys", (tape) => { tape.answer.result = [a, a]; }), `duplicate key in listing: ${a}`);
  });

  it("binds the key listing and every value request to the finalized head", () => {
    refused((dir) => mutateSingleCallStage(dir, "keys", (tape, list) => { tape.request.params[3] = PARENT_HASH; list.params[3] = PARENT_HASH; }), "keys stage block hash disagrees");
    refused((dir) => mutateSingleCallStage(dir, "channels", (tape, list) => { tape.request.params[1] = PARENT_HASH; list.params[1] = PARENT_HASH; }),
      `channels: asked block hash disagrees with finalized head ${FINALIZED_HASH}`);
    refused((dir) => mutateSingleCallStage(dir, "channels", (tape) => { (tape.answer.result as { block: string }[])[0]!.block = PARENT_HASH; }), "not the block asked");
  });

  it("takes one genesis and one finalized head in the anchor stage, and refuses a second even when it is equal", () => {
    const other = GENESIS.slice(0, -2) + "01";
    for (const first of [true, false]) {
      for (const result of [GENESIS, other]) {
        refused((dir) => addCall(dir, "anchor", { method: "chain_getBlockHash", params: [0], result }, first), "anchor stage holds more than one genesis answer");
      }
      for (const result of [FINALIZED_HASH, PARENT_HASH]) {
        refused((dir) => addCall(dir, "anchor", { method: "chain_getFinalizedHead", params: [], result }, first), "anchor stage holds more than one finalized head");
      }
    }
  });

  it("refuses two different answers to one request, whatever stage holds them, and takes equal ones", () => {
    const other = GENESIS.slice(0, -2) + "01";
    const genesis = (result: string) => ({ method: "chain_getBlockHash", params: [0], result });
    for (const stage of ["head-header", "head", "parent-metadata", "escrow-account"]) {
      refused((dir) => addCall(dir, stage, genesis(other)), "conflicting recorded answer for chain_getBlockHash");
      const equal = copyOf(page);
      addCall(equal, stage, genesis(GENESIS));
      expect(live(equal).scan.complete).toBe(true);
    }
    for (const first of [true, false]) {
      refused((dir) => addCall(dir, "escrow-account", { method: "state_getStorage", params: [accountKey, FINALIZED_HASH], result: encodeAccountInfo(8n, 0n, 0n) }, first),
        "conflicting recorded answer for state_getStorage");
    }
    refused((dir) => addCall(dir, "keys", genesis(other)), "keys stage must hold exactly 1 call");
    refused((dir) => addCall(dir, "channels", genesis(other)), "channels: expected state_queryStorageAt");
  });

  it("refuses a second page of keys and a contradiction in a stage the report does not use", () => {
    const withStage = (name: string, result: string) => (dir: string) => {
      const at = join(dir, "bundle.json");
      const bundle = JSON.parse(readFileSync(at, "utf8")) as { runs: string[] };
      cpSync(join(dir, "lists/head.json"), join(dir, "lists", `${name}.json`));
      cpSync(join(dir, "runs/head"), join(dir, "runs", name), { recursive: true });
      writeFileSync(at, JSON.stringify({ ...bundle, runs: [...bundle.runs, name] }, null, 2) + "\n");
      addCall(dir, name, { method: "chain_getBlockHash", params: [0], result });
    };
    refused(withStage("keys-001", GENESIS), "bundle.json lists more than one keys stage");
    refused(withStage("later", GENESIS.slice(0, -2) + "01"), "later: conflicting recorded answer for chain_getBlockHash");
  });
});

describe("a reviewed population", () => {
  const values = [closed(11n), channel({ escrow: 5n, state: stateBytes.pendingAck(H - 1) })];
  let dir = "";
  let entry: ReviewedPopulation;
  beforeAll(async () => {
    dir = await recorded(values);
    entry = {
      genesisHash: GENESIS, specName: "flop-testnet", specVersion: 1014049, finalizedHash: FINALIZED_HASH,
      recordingSha256: sha256(readFileSync(join(dir, "SHA256SUMS"))),
      preLoss: values.map((v, i) => [sha256(hexBytes(keys[i]!)), sha256(hexBytes(v))] as const),
    };
  });
  const retentionOf = (list: unknown, at = dir): string => checkStuckEscrow(at, list as readonly ReviewedPopulation[]).retention;

  it("gives totals for exactly the reviewed recording", () => {
    const report = checkStuckEscrow(dir, [entry], { listExpiredIds: true });
    expect(report.retention).toBe("reviewed");
    expect(report.totals).toBeNull();
    expect(report.by_state).toEqual({
      pending_ack: { count: 1, opening_deposit_raw: "5" }, open: { count: 0, opening_deposit_raw: "0" }, settling: { count: 0, opening_deposit_raw: "0" },
      closed: { count: 1, opening_deposit_raw: "11", excluded_from_held: true }, non_closed: { count: 1, opening_deposit_raw: "5" },
    });
    expect(report.expiry_buckets.pending_ack_past_deadline).toMatchObject({ count: 1, opening_deposit_raw: "5" });
    expect(report.listing_observations).toEqual(live(dir).listing_observations);
    const text = renderStuckEscrow(report);
    expect(text).toContain("\nClosed (listed keys, excluded from held sums): 1 channels, 11 raw\n");
    expect(text).not.toContain("retention unresolved");
  });

  it("matches a reviewed empty listing only with an empty list of pairs", async () => {
    const empty = await recorded([]);
    const reviewed = { ...entry, recordingSha256: sha256(readFileSync(join(empty, "SHA256SUMS"))), preLoss: [] };
    expect(retentionOf([reviewed], empty)).toBe("reviewed");
    expect(retentionOf([{ ...reviewed, preLoss: entry.preLoss }], empty)).toBe("unresolved");
  });

  it("stays unresolved for any other value of any field, and for a value of another type", () => {
    const [[key, value], second] = entry.preLoss as [readonly [string, string], readonly [string, string]];
    const flip = (hex: string) => hex.slice(0, -1) + (hex.endsWith("0") ? "1" : "0");
    const changed: Record<string, unknown[]> = {
      genesisHash: [flip(GENESIS), GENESIS.toUpperCase(), GENESIS.slice(2), ` ${GENESIS}`, new String(GENESIS), null, [GENESIS]],
      specName: ["FLOP-TESTNET", "Flop-testnet", "fl0p-testnet", "flop-testnet ", "", new String("flop-testnet"), null],
      specVersion: [1014057, 1014049.5, -1, 2 ** 32, NaN, "1014049", 1014049n, new Number(1014049), true, null],
      finalizedHash: [PARENT_HASH, FINALIZED_HASH.slice(2), "0X" + FINALIZED_HASH.slice(2), null],
      recordingSha256: [flip(entry.recordingSha256), entry.recordingSha256.toUpperCase(), `0x${entry.recordingSha256}`, null],
      preLoss: [
        [], [entry.preLoss[0]], [...entry.preLoss, entry.preLoss[0]], [second, [key, value]], [[value, key], second], [[flip(key), value], second], [[key, flip(value)], second],
        [[key.toUpperCase(), value], second], [[key, `0x${value}`], second], [[key], second], [[key, value, value], second], [{ 0: key, 1: value, length: 2 }, second],
        new Array(2), "", null, { length: 2, 0: [key, value], 1: second },
      ],
    };
    for (const [field, others] of Object.entries(changed)) {
      for (const other of others) expect(retentionOf([{ ...entry, [field]: other }]), `${field} ${String(other)}`).toBe("unresolved");
    }
    expect(retentionOf([entry])).toBe("reviewed");
  });

  it("needs one entry with exactly its six fields, and one malformed entry spoils the whole list", () => {
    // Well formed, this entry would be passed over, so only its form can spoil the list.
    const other = { ...entry, finalizedHash: PARENT_HASH };
    const { preLoss: _, ...short } = other;
    const [key, value] = entry.preLoss[0]!;
    const malformed = [short, { ...other, note: "x" }, Object.assign([], other), Object.create(other), Object.assign(Object.create({ note: "" }), other), new Map(Object.entries(other)), [other], null, "x",
      ...[PARENT_HASH.slice(2), "0X" + PARENT_HASH.slice(2), PARENT_HASH + "00", new String(PARENT_HASH), null].map((finalizedHash) => ({ ...other, finalizedHash })),
      ...[entry.recordingSha256.toUpperCase(), `0x${entry.recordingSha256}`, entry.recordingSha256.slice(1), null].map((recordingSha256) => ({ ...other, recordingSha256 })),
      ...[null, "", [key, value], [[key]], [[key, value, value]], [[key.toUpperCase(), value]], [[`0x${key}`, value]], [[key, `0x${value}`]], [[key, null]]].map((preLoss) => ({ ...other, preLoss }))];
    for (const bad of malformed) {
      expect(retentionOf([bad])).toBe("unresolved");
      expect(retentionOf([entry, bad])).toBe("unresolved");
      expect(retentionOf([bad, entry])).toBe("unresolved");
    }
    expect(retentionOf([entry, entry])).toBe("unresolved");
    expect(retentionOf([entry, { ...entry, recordingSha256: "0".repeat(64) }])).toBe("unresolved");
    for (const elsewhere of [{ ...entry, specName: "FLOP-TESTNET" }, { ...entry, specVersion: 1014057 }, { ...entry, finalizedHash: PARENT_HASH }, { ...entry, genesisHash: PARENT_HASH }]) {
      expect(retentionOf([elsewhere, entry])).toBe("reviewed");
      expect(retentionOf([entry, elsewhere])).toBe("reviewed");
    }
    for (const list of [undefined, null, entry, { 0: entry, length: 1 }, "x"]) expect(retentionOf(list)).toBe("unresolved");
  });

  it("does not follow the review to another recording of the same block, or to an incomplete one", async () => {
    const resealed = copyOf(dir);
    const run = join(resealed, "runs/anchor/run.json");
    writeFileSync(run, readFileSync(run, "utf8").replace("2026-12-09T00:00:00.000Z", "2026-12-09T00:00:01.000Z"));
    resealStage(resealed, "anchor");
    resealBundleTop(resealed);
    expect(live(resealed).scan.complete).toBe(true);
    expect(retentionOf([entry], resealed)).toBe("unresolved");
    const absent = await recorded([values[0]!, null]);
    const claimed = { ...entry, recordingSha256: sha256(readFileSync(join(absent, "SHA256SUMS"))), preLoss: [entry.preLoss[0]!, [entry.preLoss[1]![0], sha256("")] as const] };
    expect(retentionOf([claimed], absent)).toBe("unresolved");
  });

  it("has no reviewed entry in the source, and the command reads that list and no other", async () => {
    expect(REVIEWED_POPULATIONS).toEqual([]);
    expect(Object.isFrozen(REVIEWED_POPULATIONS)).toBe(true);
    const cli = readFileSync(new URL("../src/cli.ts", import.meta.url), "utf8");
    expect(cli.match(/checkStuckEscrow\([^;]*;/g)).toEqual(['checkStuckEscrow(need(a, "--recording"), REVIEWED_POPULATIONS);']);
    const shown = await runCliInProcess("check-stuck-escrow", "--recording", dir);
    expect(JSON.parse(shown.out)).toMatchObject({ retention: "unresolved", by_state: { closed: { count: null } } });
    const forged = await runCliInProcess("check-stuck-escrow", "--recording", dir, "--population", "x.json");
    expect(forged.exits[0]).toBe(2);
    expect(forged.err).toContain("--population");
  });
});
