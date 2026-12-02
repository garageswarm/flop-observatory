/**
 * The devnet RPC, the one socket the run opens: the live run's always, and the recorder's unless its
 * --rpc names another address the allow list takes (offRpcList).
 */
export const DEVNET_RPC_URL = "wss://rpc.devnet.flop.network";

/**
 * Hosts by scheme. Nothing else is ever reached. testnet.flop.network is testnet's node:
 * docs.flop.network/networks/testnet and flop.finance/testnet/ both give
 * `wss://testnet.flop.network/`, read at about 15:06 UTC on 2026-11-24.
 * Only the record command's --rpc reaches it; the live run calls DEVNET_RPC_URL alone.
 */
export const ALLOWED_HOSTS: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ["wss:", new Set(["rpc.devnet.flop.network", "testnet.flop.network"])],
  ["https:", new Set(["faucet.flop.network", "api.flop.network"])],
]);

/** Why a URL is off the allow list, or null when it is on it. */
export function offList(url: string): string | null {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return "it is not a URL";
  }
  const hosts = ALLOWED_HOSTS.get(u.protocol);
  if (hosts === undefined) return `the scheme ${u.protocol} is not allowed`;
  if (!hosts.has(u.hostname)) return `the host ${u.hostname} is not allowed for ${u.protocol}`;
  if (u.port !== "" || u.username !== "" || u.password !== "") return "a port, user or password is not allowed";
  return null;
}

/**
 * Why a URL is no RPC address the transport may open its socket to, or null when it is one: it must
 * be on the allow list (offList), wss, at the path / alone, with no query and no fragment, not even
 * an empty one, and then be exactly one of RPC_URLS, by string equality. The transport
 * holds its address to it when it is built, and the record command's --rpc and a recording's
 * endpoint are held to it. It reads the one list, ALLOWED_HOSTS, in source, and adds none: an
 * address is taken only when its host is already there, never from a file, an argument or the
 * environment alone.
 */
export function offRpcList(url: string): string | null {
  const why = offList(url);
  if (why !== null) return why;
  const u = new URL(url);
  if (u.protocol !== "wss:") return `an rpc address is wss:, not ${u.protocol}`;
  if (u.pathname !== "/") return `an rpc address has the path /, not ${u.pathname}`;
  if (u.search !== "" || url.includes("?")) return "an rpc address has no query";
  if (u.hash !== "" || url.includes("#")) return "an rpc address has no fragment";
  if (!RPC_URLS.includes(url)) return `it is not written exactly as the allow list holds it, ${RPC_URLS.map((x) => JSON.stringify(x)).join(" or ")}: an rpc address has no other spelling`;
  return null;
}

/**
 * The rpc addresses, each an exact string: wss:// and a wss host of ALLOWED_HOSTS, nothing before it
 * and nothing after it. offRpcList takes an address only when it is one of them, by string equality,
 * so no other spelling of a listed host (its case, a space, a tab, a percent escape, :443, an empty
 * user, backslashes, dot segments, its last slash) is ever taken for it. The reasons above it stay,
 * so an address off the list is refused in the words it was before.
 */
export const RPC_URLS: readonly string[] = Object.freeze([...(ALLOWED_HOSTS.get("wss:") ?? [])].map((h) => `wss://${h}`));
