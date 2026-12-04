// Offline tests for network profiles and runLive --network devnet|testnet (zero sockets opened).
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parseLiveArgs, runLive } from "../src/live-run.js";
import { DEVNET_PROFILE, NETWORK_PROFILES, TESTNET_GENESIS, TESTNET_PROFILE, TESTNET_RPC_URL, networkNameForGenesis, networkProfile, parseNetworkName } from "../src/network-profile.js";
import { judgeLatest } from "../src/published.js";
import { DEVNET_RPC_URL } from "../src/rpc-address.js";
import { EXIT } from "../src/run-command.js";
import { REVIEWED } from "../src/scale/shape.js";
import { DEVNET_GENESIS } from "../src/status.js";
import { type TapeEntry, TapeTransport } from "../src/tape.js";
import type { Transport } from "../src/transport.js";

const FIXTURES = new URL("../fixtures/", import.meta.url);
const RUN_CLOCK = () => "2026-11-11T06:10:00.000Z";
const SHA = "0123456789abcdef0123456789abcdef01234567";

let box: string;
beforeEach(() => {
  box = mkdtempSync(join(tmpdir(), "obs-net-profile-"));
});
afterEach(() => {
  rmSync(box, { recursive: true, force: true });
});

describe("network profiles", () => {
  it("defines frozen devnet and testnet profiles", () => {
    expect(DEVNET_PROFILE).toEqual({
      name: "devnet",
      label: "FLOP devnet",
      genesis: DEVNET_GENESIS,
      rpcUrl: DEVNET_RPC_URL,
      httpUrls: {
        faucetHealth: "https://faucet.flop.network/health",
        faucetChain: "https://faucet.flop.network/chain",
        gatewayModels: "https://api.flop.network/v1/models",
      },
    });
    expect(TESTNET_PROFILE).toEqual({
      name: "testnet",
      label: "FLOP testnet",
      genesis: TESTNET_GENESIS,
      rpcUrl: TESTNET_RPC_URL,
      httpUrls: null,
    });
    expect(networkProfile("devnet")).toBe(DEVNET_PROFILE);
    expect(networkProfile("testnet")).toBe(TESTNET_PROFILE);
    expect(NETWORK_PROFILES.get("testnet")).toBe(TESTNET_PROFILE);
    expect(parseNetworkName("testnet")).toBe("testnet");
    expect(parseNetworkName("devnet")).toBe("devnet");
    expect(parseNetworkName("mainnet")).toBeNull();
    expect(networkNameForGenesis(TESTNET_GENESIS)).toBe("testnet");
    expect(networkNameForGenesis(DEVNET_GENESIS)).toBe("devnet");
    expect(networkNameForGenesis(null)).toBeNull();
  });

  it("derives TESTNET_GENESIS from the reviewed flop-testnet rows in src/scale/shape.ts without typing a literal", () => {
    const testnetRows = REVIEWED.filter((r) => r.specName === "flop-testnet");
    expect(testnetRows.length).toBeGreaterThan(0);
    for (const row of testnetRows) {
      expect(row.genesisHash).toBe(TESTNET_GENESIS);
    }
    expect(TESTNET_PROFILE.genesis).toBe(TESTNET_GENESIS);
    const src = readFileSync(new URL("../src/network-profile.ts", import.meta.url), "utf8");
    expect(src).not.toContain(TESTNET_GENESIS);
  });

  it("parses --network on parseLiveArgs while preserving backward compatibility when omitted", () => {
    expect(parseLiveArgs(["--out", "o", "--log", "l"])).toEqual({ out: "o", log: "l", sourceSha: null });
    expect(parseLiveArgs(["--out", "o", "--log", "l", "--network", "testnet"])).toEqual({ out: "o", log: "l", sourceSha: null, network: "testnet" });
    expect(parseLiveArgs(["--out", "o", "--log", "l", "--network", "devnet"])).toEqual({ out: "o", log: "l", sourceSha: null, network: "devnet" });
    expect(parseLiveArgs(["--out", "o", "--log", "l", "--network", "mainnet"])).toBe("--network must be devnet or testnet");
  });
});

describe("runLive --network testnet", () => {
  it("makes 0 HTTP calls, reads RPC calls + anchor, leaves faucet/gateway unknown, and passes judgeLatest", async () => {
    const devnetText = readFileSync(new URL("live-healthy/tape.jsonl", FIXTURES), "utf8");
    const devnetEntries = (TapeTransport.parse(devnetText) as unknown as { entries: TapeEntry[] }).entries;
    const rpcAnswers = new Map<string, unknown>();
    let observedAt = "2026-11-11T06:00:01.000Z";
    for (const e of devnetEntries) {
      if (e.request.kind === "rpc" && "result" in e.answer) {
        const result = e.request.method === "chain_getBlockHash" && JSON.stringify(e.request.params) === "[0]" ? TESTNET_GENESIS : e.answer.result;
        rpcAnswers.set(`${e.request.method} ${JSON.stringify(e.request.params)}`, result);
      }
      if (e.request.kind === "now" && "result" in e.answer) observedAt = e.answer.result as string;
    }

    const asked: { method: string; params: readonly unknown[] }[] = [];
    let httpCalls = 0;
    const makeTransport = (): Transport => ({
      trust: "trusted RPC",
      label: `rpc ${TESTNET_RPC_URL}`,
      async rpc(method, params) {
        asked.push({ method, params });
        const key = `${method} ${JSON.stringify(params)}`;
        if (!rpcAnswers.has(key)) throw new Error(`unexpected RPC ${key}`);
        return rpcAnswers.get(key);
      },
      async httpGet() {
        httpCalls++;
        throw new Error("httpGet must not be called on testnet");
      },
      now: () => observedAt,
      close: () => undefined,
    });

    const out1 = join(box, "run1");
    const logDir = join(box, "log");
    const r1 = await runLive(makeTransport(), { out: out1, log: logDir, sourceSha: SHA, network: "testnet", clock: RUN_CLOCK });
    expect(r1.code).toBe(EXIT.ok);
    expect(httpCalls).toBe(0);
    expect(asked.map((c) => c.method)).toEqual([
      "system_chain",
      "chain_getBlockHash",
      "chain_getFinalizedHead",
      "chain_getHeader",
      "chain_getHeader",
      "state_getRuntimeVersion",
      "state_getStorage",
      "state_getStorage",
    ]);
    const s1 = r1.snapshot!;
    expect(s1.status.genesis.pinned).toBe(TESTNET_GENESIS);
    expect(s1.status.genesis.rpc).toBe(TESTNET_GENESIS);
    expect(s1.status.genesis.faucet).toBeNull();
    expect(s1.status.faucet.health).toBe("unknown");
    expect(s1.status.faucet.detail).toContain("not configured for testnet");
    expect(s1.status.gateway.health).toBe("unknown");
    expect(s1.status.gateway.detail).toBe("not configured for testnet");
    // On testnet, rpc matches pinned genesis and finalized height is set, reset_detected is null (no faucet/anchor yet)
    expect(s1.status.conflicts).toEqual([]);

    const out1Files = Object.fromEntries(
      ["SHA256SUMS", "census.json", "drift.json", "escrows.json", "run.json", "snapshot.json", "snapshots.jsonl", "status.json", "tape.jsonl", "upgrade.json"].map((n) => [
        n,
        readFileSync(join(out1, n), "utf8"),
      ]),
    );
    const j = judgeLatest(out1Files, { now: "2026-11-11T06:10:00.000Z", maxAgeSeconds: 3600 });
    expect(j.usable).toBe(true);

    // Second run with log carrying run1's snapshot verifies anchor readback
    const { mkdirSync, writeFileSync } = await import("node:fs");
    mkdirSync(logDir, { recursive: true });
    writeFileSync(join(logDir, "2026-11-11.jsonl"), readFileSync(join(out1, "snapshots.jsonl"), "utf8"));
    const finNum = s1.status.finalized_height!;
    rpcAnswers.set(`chain_getBlockHash [${finNum}]`, s1.status.finalized_hash);
    asked.length = 0;
    const out2 = join(box, "run2");
    const r2 = await runLive(makeTransport(), { out: out2, log: logDir, sourceSha: SHA, network: "testnet", clock: RUN_CLOCK });
    expect(r2.code).toBe(EXIT.ok);
    expect(httpCalls).toBe(0);
    expect(asked.at(-1)).toEqual({ method: "chain_getBlockHash", params: [finNum] });
  });
});
