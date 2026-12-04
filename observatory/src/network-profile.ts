// Network profiles for live runs and the public static page builder.
// Holds immutable endpoint and pinned-genesis facts for FLOP devnet and testnet.
import { DEVNET_RPC_URL } from "./rpc-address.js";
import { reviewedGenesisOf } from "./scale/block.js";
import { DEVNET_GENESIS } from "./status.js";

export type NetworkName = "devnet" | "testnet";

const TESTNET_REVIEWED_GENESIS = reviewedGenesisOf("flop-testnet");
if (TESTNET_REVIEWED_GENESIS === null) throw new Error("missing or inconsistent flop-testnet genesis in src/scale/shape.ts");
/** FLOP testnet genesis hash taken from the reviewed flop-testnet rows in src/scale/shape.ts via scale/block.ts. */
export const TESTNET_GENESIS: string = TESTNET_REVIEWED_GENESIS;
export const TESTNET_RPC_URL = "wss://testnet.flop.network";
export const DEFAULT_LIVE_PAGE_NETWORK: NetworkName = "testnet";

export interface NetworkHttpUrls {
  readonly faucetHealth: string;
  readonly faucetChain: string;
  readonly gatewayModels: string;
}

export interface NetworkProfile {
  readonly name: NetworkName;
  readonly label: string;
  readonly genesis: string;
  readonly rpcUrl: string;
  /** Devnet public HTTP endpoints; null on testnet (no HTTP reads). */
  readonly httpUrls: NetworkHttpUrls | null;
}

const DEVNET_HTTP: NetworkHttpUrls = Object.freeze({
  faucetHealth: "https://faucet.flop.network/health",
  faucetChain: "https://faucet.flop.network/chain",
  gatewayModels: "https://api.flop.network/v1/models",
});

export const DEVNET_PROFILE: NetworkProfile = Object.freeze({
  name: "devnet",
  label: "FLOP devnet",
  genesis: DEVNET_GENESIS,
  rpcUrl: DEVNET_RPC_URL,
  httpUrls: DEVNET_HTTP,
});

export const TESTNET_PROFILE: NetworkProfile = Object.freeze({
  name: "testnet",
  label: "FLOP testnet",
  genesis: TESTNET_GENESIS,
  rpcUrl: TESTNET_RPC_URL,
  httpUrls: null,
});

export const NETWORK_PROFILES: ReadonlyMap<NetworkName, NetworkProfile> = new Map<NetworkName, NetworkProfile>([
  ["devnet", DEVNET_PROFILE],
  ["testnet", TESTNET_PROFILE],
]);

/** Parses a CLI --network value, or null when unsupported. */
export function parseNetworkName(value: string): NetworkName | null {
  if (value === "devnet" || value === "testnet") return value;
  return null;
}

/** Returns the frozen profile for a named network. */
export function networkProfile(name: NetworkName): NetworkProfile {
  return name === "devnet" ? DEVNET_PROFILE : TESTNET_PROFILE;
}

/** Matches a pinned genesis hash back to its profile name, or null when unrecognized. */
export function networkNameForGenesis(genesis: string | null): NetworkName | null {
  if (genesis === DEVNET_PROFILE.genesis) return "devnet";
  if (genesis === TESTNET_PROFILE.genesis) return "testnet";
  return null;
}
