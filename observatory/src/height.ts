// Heights and counts are the deliberate bounded-number exception; amounts and nonces are not.
const HEADER_U32 = /^0x[0-9a-f]{1,8}(?![\s\S])/i;
const HEADER_SAFE = /^0x[0-9a-fA-F]{1,14}(?![\s\S])/;
const DECIMAL = /^(?:0|-?[1-9][0-9]*)(?![\s\S])/;
const DECIMAL_PADDED = /^[0-9]+(?![\s\S])/;

export function isBoundedInteger(value: unknown, min = 0, max = Number.MAX_SAFE_INTEGER): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max;
}

/** Validate the original text before the one permitted conversion to a bounded JS number. */
export function heightFromText(text: unknown, encoding: "header" | "safe-header" | "decimal" | "padded-decimal" = "header",
    min = 0, max = Number.MAX_SAFE_INTEGER): number | null {
  const pattern = encoding === "header" ? HEADER_U32 : encoding === "safe-header" ? HEADER_SAFE
    : encoding === "decimal" ? DECIMAL : DECIMAL_PADDED;
  if (typeof text !== "string" || !pattern.test(text)) return null;
  const value = Number(text);
  return isBoundedInteger(value, min, max) ? value : null;
}

/** These operands have already passed the same bounded-number rule. */
export function compareHeights(left: number, right: number): number {
  if (!isBoundedInteger(left) || !isBoundedInteger(right)) throw Error("invalid height comparison");
  return left < right ? -1 : left > right ? 1 : 0;
}

export function consecutiveHeights(left: number, right: number): boolean {
  return compareHeights(left, right) < 0 && right - left === 1;
}
