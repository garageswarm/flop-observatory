// LiveSource: the Source the status reads, over a Transport (src/transport.ts). Its trust is the
// transport's: "trusted RPC" over the network, "fixture" over a tape.
//
// It reads once, in a fixed order, one request at a time, so a tape of the reading has one order
// and replays exactly: when HTTP endpoints are configured (devnet), the faucet's /health and /chain
// and the gateway's model list; then the clock (the head's observed_at), then the head (src/rpc-head.ts
// says which calls) with the two reads of the upgrade watch right after state_getRuntimeVersion(F)
// (src/upgrade-watch.ts), then, when the run builds on a log that holds one, the anchor: the block
// hash at the latest finalized height logged on the pinned genesis (RULES.md 1.1). Its height comes
// from the log (src/history.ts); the source only reads it, and src/status.ts judges it. Every Source
// method answers from that one reading.
//
// This step reads network status only. It reads no event pages and no runtime constants: event
// pages are none and their errors none, as for a scenario with no event-pages folder, so a census
// over them is partial over its whole range and every escrow unverified, never "no events"
// (RULES.md sections 2 and 3). Runtime constants are null, as for a scenario without them.
import type { NetworkHttpUrls } from "./network-profile.js";
import { type Answer, anchorFrom, finalizedHashOf, headFrom } from "./rpc-head.js";
import type { Source } from "./source.js";
import { type Transport, TransportError } from "./transport.js";
import type { AnchorReading, EventPage, FaucetChainBody, FaucetHealthBody, HttpResult, RpcHead, RuntimeConstants, Trust } from "./types.js";
import { UPGRADE_KEYS, type UpgradeReading } from "./upgrade-watch.js";

/** What a devnet live reading GETs. Each host is on the allow list in src/rpc-address.ts. */
export const LIVE_URLS: NetworkHttpUrls = {
  faucetHealth: "https://faucet.flop.network/health",
  faucetChain: "https://faucet.flop.network/chain",
  gatewayModels: "https://api.flop.network/v1/models",
} as const;

const UNCONFIGURED_TESTNET_HTTP: HttpResult<null> = Object.freeze({
  http: null,
  body: null,
  error: "not configured for testnet",
  fetched_at: null,
});

export interface LiveReading {
  faucetHealth: HttpResult<unknown>;
  faucetChain: HttpResult<unknown>;
  gatewayModels: HttpResult<unknown>;
  rpcHead: RpcHead;
  /** The anchor read back, or null when the run was given none to read. */
  anchor: AnchorReading | null;
  /** The two reads of the upgrade watch at F, or null when F was no hash to read at. */
  upgrade: UpgradeReading | null;
}

export class LiveSource implements Source {
  readonly kind = "rpc" as const;
  readonly trust: Trust;
  readonly label: string;
  private readonly transport: Transport;
  private readonly anchorHeight: number | null;
  private readonly httpUrls: NetworkHttpUrls | null;
  private reading: Promise<LiveReading> | null = null;

  /** anchorHeight: the height of the anchor to read back, from the log; null for none. */
  constructor(transport: Transport, anchorHeight: number | null = null, httpUrls: NetworkHttpUrls | null = LIVE_URLS) {
    this.transport = transport;
    this.anchorHeight = anchorHeight;
    this.httpUrls = httpUrls;
    this.trust = transport.trust;
    this.label = `live:${transport.label}`;
  }

  /** The one reading, made on the first call and shared by every later one. */
  read(): Promise<LiveReading> {
    this.reading ??= this.readAll();
    return this.reading;
  }

  private async readAll(): Promise<LiveReading> {
    const urls = this.httpUrls;
    const faucetHealth = urls === null ? UNCONFIGURED_TESTNET_HTTP : await this.transport.httpGet(urls.faucetHealth);
    const faucetChain = urls === null ? UNCONFIGURED_TESTNET_HTTP : await this.transport.httpGet(urls.faucetChain);
    const gatewayModels = urls === null ? UNCONFIGURED_TESTNET_HTTP : await this.transport.httpGet(urls.gatewayModels);
    const { rpcHead, upgrade } = await this.readHead();
    // After the head calls, and only when the log gave one: a first run reads no anchor.
    const h = this.anchorHeight;
    const anchor = h === null ? null : anchorFrom(h, await this.call("chain_getBlockHash", [h]));
    return { faucetHealth, faucetChain, gatewayModels, rpcHead, anchor, upgrade };
  }

  /** One call. A failure on the way is an answer; anything else (a refusal, a bad tape) stops the run. */
  private async call(method: string, params: readonly unknown[]): Promise<Answer> {
    try {
      return { result: await this.transport.rpc(method, params) };
    } catch (e) {
      if (e instanceof TransportError) return { error: e.message };
      throw e;
    }
  }

  private async readHead(): Promise<{ rpcHead: RpcHead; upgrade: UpgradeReading | null }> {
    // Taken before the first call, so the head is never shown as fresher than it is.
    const observedAt = this.transport.now();
    // Read for the record only: RpcHead has no field for the chain's name, and no rule reads it.
    // The tape keeps the answer.
    await this.call("system_chain", []);
    const genesis = await this.call("chain_getBlockHash", [0]);
    const finalizedHead = await this.call("chain_getFinalizedHead", []);
    const at = finalizedHashOf(finalizedHead);
    const finalizedHeader = at === null ? null : await this.call("chain_getHeader", [at]);
    const bestHeader = await this.call("chain_getHeader", []);
    const runtimeVersion = at === null ? null : await this.call("state_getRuntimeVersion", [at]);
    // The upgrade watch, at the same block and under the same condition (RULES.md 7.2).
    const lastRuntimeUpgrade = at === null ? null : await this.call("state_getStorage", [UPGRADE_KEYS.lastRuntimeUpgrade, at]);
    const authorizedUpgrade = at === null ? null : await this.call("state_getStorage", [UPGRADE_KEYS.authorizedUpgrade, at]);
    const rpcHead = headFrom({ observedAt, genesis, finalizedHead, finalizedHeader, bestHeader, runtimeVersion });
    const upgrade =
      at === null || lastRuntimeUpgrade === null || authorizedUpgrade === null
        ? null
        : { hash: at, number: rpcHead.finalized?.number ?? null, observedAt, trust: this.trust, lastRuntimeUpgrade, authorizedUpgrade };
    return { rpcHead, upgrade };
  }

  async faucetHealth(): Promise<HttpResult<FaucetHealthBody>> {
    return (await this.read()).faucetHealth as HttpResult<FaucetHealthBody>;
  }

  async faucetChain(): Promise<HttpResult<FaucetChainBody>> {
    return (await this.read()).faucetChain as HttpResult<FaucetChainBody>;
  }

  async gatewayModels(): Promise<HttpResult<unknown>> {
    return (await this.read()).gatewayModels;
  }

  async rpcHead(): Promise<RpcHead> {
    return (await this.read()).rpcHead;
  }

  async anchorBlock(): Promise<AnchorReading | null> {
    return (await this.read()).anchor;
  }

  /** The two reads of the upgrade watch, or null when none were made. */
  async upgradeReading(): Promise<UpgradeReading | null> {
    return (await this.read()).upgrade;
  }

  async runtimeConstants(): Promise<RuntimeConstants | null> {
    return null;
  }

  async eventPages(): Promise<EventPage[]> {
    return [];
  }

  async eventPageErrors(): Promise<string[]> {
    return [];
  }
}
