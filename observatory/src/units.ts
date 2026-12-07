// fixtures/testnet-1014039-run1/runs/anchor/tape.jsonl:5 records the testnet node advertising FLOP with tokenDecimals 18.
export const NATIVE_TOKEN_DECIMALS = 18;

/** Exact decimal FLOP for a non-negative amount in native base units. */
export function units(value: bigint) {
  const digits = value.toString().padStart(NATIVE_TOKEN_DECIMALS + 1, "0");
  const fraction = digits.slice(-NATIVE_TOKEN_DECIMALS).replace(/0+$/, "");
  return digits.slice(0, -NATIVE_TOKEN_DECIMALS) + (fraction ? "." + fraction : "");
}
