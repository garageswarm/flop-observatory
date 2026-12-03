// The public key of an account, however the account is written: SS58 under any network prefix, or 64 hex digits in
// any case, with or without 0x or 0X, trimmed. Two texts are one account when their keys are equal: a list of
// accounts is compared by key, never as strings. The checksum is the SS58 one, blake2b 512 of "SS58PRE" and the payload.
import { blake2b } from "./hash/blake2b.js";
import { own } from "./own.js";

const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
/** A text with the shape of an SS58 account: 46 to 49 base58 characters (47 or 48 under a one byte network
 * prefix, 49 under a two byte one). */
export const SS58_SHAPE = /^[1-9A-HJ-NP-Za-km-z]{46,49}$/;

/** The 32 byte key in lower hex, or null when the trimmed text is neither form; an SS58 text whose checksum fails is null. */
export function accountKey(rawText: string): string | null {
  const text = rawText.trim();
  if (/^(0[xX])?[0-9a-fA-F]{64}$/.test(text)) return text.slice(-64).toLowerCase();
  if (!SS58_SHAPE.test(text)) return null;
  let n = 0n;
  for (const c of text) n = n * 58n + BigInt(B58.indexOf(c));
  const hex = n === 0n ? "" : n.toString(16).padStart(Math.ceil(n.toString(16).length / 2) * 2, "0");
  const raw = Buffer.concat([Buffer.alloc(text.length - text.replace(/^1+/, "").length), Buffer.from(hex, "hex")]);
  if (raw.length < 35 || raw.length > 37) return null;
  const pre = raw[0]! < 64 ? 1 : 2, body = raw.subarray(0, raw.length - 2);
  if (body.length - pre !== 32) return null;
  const check = blake2b(Buffer.concat([Buffer.from("SS58PRE"), body]), 64);
  if (check[0] !== own(raw, String(raw.length - 2)) || check[1] !== own(raw, String(raw.length - 1))) return null;
  return body.subarray(pre).toString("hex");
}

/** What two texts are compared by: the account's key when the text is an account, else the trimmed text. */
export const identity = (text: string): string => accountKey(text) ?? text.trim();
