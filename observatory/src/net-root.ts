// The composition root of every network read: the one module in src that names the global socket
// class and the global HTTP call, each once, as the options of the one NetTransport it makes
// (RULES.md section 4 and scripts/source-scan.mjs hold it to that form). The live command
// (src/live-bin.ts) and the recorder (src/record-bin.ts) each take their one transport from here,
// so both reach the network by the same code: the guard, the allow list, the limits, one socket.
import { NetTransport } from "./net.js";

/**
 * The real transport. answerLimits states a larger answer limit and timeLimits a longer time limit
 * for named RPC methods (src/net.ts caps each, at MAX_STATED_ANSWER_BYTES and MAX_STATED_TIMEOUT_MS);
 * rpcUrl is the RPC address, DEVNET_RPC_URL when none is given, and the transport's allow list
 * stands before every send. The recorder passes all three, the address its --rpc gives or devnet's;
 * the live command passes none.
 */
export function realTransport(answerLimits?: ReadonlyMap<string, number>, timeLimits?: ReadonlyMap<string, number>, rpcUrl?: string): NetTransport {
  return new NetTransport({ socketClass: WebSocket, httpCall: fetch, answerLimits, timeLimits, rpcUrl });
}
