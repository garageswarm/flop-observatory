// The hash of a block header as a node answers chain_getHeader, written again here: the header's SCALE
// bytes (the parent hash, the number as a Compact<u32>, the state root, the extrinsics root, the count
// of digest logs as a compact, then each log's bytes in the node's order) and their blake2b 256, with
// the observatory's own blake2b (src/hash/blake2b.ts). imd-flop's heldHeader (imd-flop/src/chain-read/
// header.ts) writes the same bytes on its own; the observatory imports nothing of imd-flop, so this is
// the observatory's writer, and a test holds it to recorded hashes. Throws, naming the field, on a
// header that is not of that form.
import { blake2b } from "../../src/hash/blake2b.js";
import { toHex } from "../../src/scale/reader.js";
import { hexBytes } from "./recorded.js";
import { cat, compact } from "./scale-write.js";

const HASH = /^0x[0-9a-f]{64}$/;

/** The number a header answers, 0x and lower case hex with no leading zero, as a safe whole number. Throws on any other form. */
export function headerNumber(header: unknown): number {
  const n = (header as { number?: unknown } | null)?.number;
  if (typeof n !== "string" || !/^0x(?:0|[1-9a-f][0-9a-f]{0,7})$/.test(n)) throw new Error(`the header's number is not 0x and lower case hex of a u32: ${JSON.stringify(n)}`);
  return Number.parseInt(n.slice(2), 16);
}

/** The blake2b 256 of the header's SCALE bytes, 0x and 64 lower case hex. */
export function headerHash(header: unknown): string {
  const h = header as { parentHash?: unknown; stateRoot?: unknown; extrinsicsRoot?: unknown; digest?: { logs?: unknown } } | null;
  const hash = (v: unknown, what: string): Uint8Array => {
    if (typeof v !== "string" || !HASH.test(v)) throw new Error(`the header's ${what} is not 0x and 64 lower case hex`);
    return hexBytes(v);
  };
  const logs = h?.digest?.logs;
  if (!Array.isArray(logs)) throw new Error("the header's digest logs are not a list");
  const logBytes = logs.map((l, i) => {
    if (typeof l !== "string") throw new Error(`the header's digest log ${i} is not hex`);
    return hexBytes(l);
  });
  const bytes = cat(hash(h?.parentHash, "parent hash"), compact(headerNumber(header)), hash(h?.stateRoot, "state root"), hash(h?.extrinsicsRoot, "extrinsics root"), compact(logBytes.length), ...logBytes);
  return toHex(blake2b(bytes, 32));
}
