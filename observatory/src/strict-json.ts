// The strict JSON reader for rail evidence and for direct job-reconciliation/2 text.
// It reads UTF-8 bytes or a string and builds a value only when every rule holds:
// strict UTF-8 with no byte order mark, the JSON grammar exactly, at most the caller's maxBytes
// bytes, nesting at most MAX_STRICT_JSON_DEPTH deep, and no object member name twice, compared
// after string escapes are decoded, so "a" and "a" are the same name. A repeated name refuses
// the whole text before any object is built, because a last name wins reader would hide the first
// copy. It reads no clock and no file.

/** The same depth bound as the saved JSON loader. The byte bound comes from the caller, which reads the file with the same one. */
export const MAX_STRICT_JSON_DEPTH = 64;

export type StrictJsonResult = { readonly ok: true; readonly value: unknown } | { readonly ok: false };

const REFUSED: StrictJsonResult = { ok: false };

class Refusal extends Error {}

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const NUMBER = /-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?/y;

function decode(input: string | Uint8Array, maxBytes: number): string | null {
  if (typeof input === "string") {
    if (LONE_SURROGATE.test(input)) return null;
    if (new TextEncoder().encode(input).length > maxBytes) return null;
    return input;
  }
  if (input.length > maxBytes) return null;
  try {
    // ignoreBOM keeps a leading byte order mark as U+FEFF, which the grammar then refuses.
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(input);
  } catch {
    return null;
  }
}

class Reader {
  private at = 0;

  constructor(private readonly text: string, private readonly unread: boolean) {}

  read(): unknown {
    const value = this.value(0);
    this.space();
    if (this.at !== this.text.length) throw new Refusal();
    return value;
  }

  private code(): number {
    return this.text.charCodeAt(this.at);
  }

  private space(): void {
    for (;;) {
      const c = this.code();
      if (c !== 0x20 && c !== 0x09 && c !== 0x0a && c !== 0x0d) return;
      this.at += 1;
    }
  }

  private word(word: string): void {
    if (!this.text.startsWith(word, this.at)) throw new Refusal();
    this.at += word.length;
  }

  private value(depth: number): unknown {
    this.space();
    const c = this.code();
    if (c === 0x7b) return this.object(depth + 1);
    if (c === 0x5b) return this.array(depth + 1);
    if (c === 0x22) return this.string();
    if (c === 0x74) {
      this.word("true");
      return true;
    }
    if (c === 0x66) {
      this.word("false");
      return false;
    }
    if (c === 0x6e) {
      this.word("null");
      return null;
    }
    return this.number();
  }

  private number(): number {
    NUMBER.lastIndex = this.at;
    const match = NUMBER.exec(this.text);
    if (match === null || match.index !== this.at) throw new Refusal();
    this.at += match[0].length;
    if (this.unread) return Number.NaN;
    const n = Number(match[0]);
    if (!Number.isFinite(n)) throw new Refusal();
    return n;
  }

  private string(): string {
    this.at += 1;
    let out = "";
    for (;;) {
      const c = this.code();
      if (Number.isNaN(c) || c < 0x20) throw new Refusal();
      if (c === 0x22) {
        this.at += 1;
        // A lone surrogate can also be spelled as an escape; refuse it after decoding.
        if (LONE_SURROGATE.test(out)) throw new Refusal();
        return out;
      }
      if (c !== 0x5c) {
        out += this.text.charAt(this.at);
        this.at += 1;
        continue;
      }
      const e = this.text.charAt(this.at + 1);
      this.at += 2;
      if (e === '"' || e === "\\" || e === "/") out += e;
      else if (e === "b") out += "\b";
      else if (e === "f") out += "\f";
      else if (e === "n") out += "\n";
      else if (e === "r") out += "\r";
      else if (e === "t") out += "\t";
      else if (e === "u") {
        const hex = this.text.slice(this.at, this.at + 4);
        if (!/^[0-9A-Fa-f]{4}$/.test(hex)) throw new Refusal();
        out += String.fromCharCode(Number.parseInt(hex, 16));
        this.at += 4;
      } else {
        throw new Refusal();
      }
    }
  }

  private array(depth: number): unknown[] {
    if (depth > MAX_STRICT_JSON_DEPTH) throw new Refusal();
    this.at += 1;
    const items: unknown[] = [];
    this.space();
    if (this.code() === 0x5d) {
      this.at += 1;
      return items;
    }
    for (;;) {
      items.push(this.value(depth));
      this.space();
      const c = this.code();
      this.at += 1;
      if (c === 0x5d) return items;
      if (c !== 0x2c) throw new Refusal();
    }
  }

  private object(depth: number): Record<string, unknown> {
    if (depth > MAX_STRICT_JSON_DEPTH) throw new Refusal();
    this.at += 1;
    const names = new Set<string>();
    const entries: [string, unknown][] = [];
    this.space();
    if (this.code() === 0x7d) {
      this.at += 1;
      return {};
    }
    for (;;) {
      this.space();
      if (this.code() !== 0x22) throw new Refusal();
      const name = this.string();
      if (names.has(name)) throw new Refusal();
      names.add(name);
      this.space();
      if (this.code() !== 0x3a) throw new Refusal();
      this.at += 1;
      entries.push([name, this.value(depth)]);
      this.space();
      const c = this.code();
      this.at += 1;
      if (c === 0x7d) return Object.fromEntries(entries);
      if (c !== 0x2c) throw new Refusal();
    }
  }
}

/**
 * The value of the JSON text, or ok false when any rule of the module header fails or maxBytes is not a whole number of bytes.
 * A number is read as a double, and one no double holds is refused. With numbers "unread", a number of any
 * size is checked against the grammar only and comes back as NaN: the caller learns that a number stood there, never which.
 */
export function readStrictJson(input: string | Uint8Array, maxBytes: number, numbers: "read" | "unread" = "read"): StrictJsonResult {
  if (typeof input !== "string" && !(input instanceof Uint8Array)) return REFUSED;
  // A negative bound needs no check here: decode refuses every input against it.
  if (!Number.isSafeInteger(maxBytes)) return REFUSED;
  const text = decode(input, maxBytes);
  if (text === null) return REFUSED;
  try {
    return { ok: true, value: new Reader(text, numbers === "unread").read() };
  } catch (error) {
    if (error instanceof Refusal || error instanceof RangeError) return REFUSED;
    throw error;
  }
}
