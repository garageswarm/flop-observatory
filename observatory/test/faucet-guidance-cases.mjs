// All rendered test inputs are listed here so the separate privacy check can cover them too.
export const syntheticGuidance = "Spend Testnet FLOP on inference from an independent miner. Holding tokens earns no vouchers.";
export const syntheticScreen = [
  "status 597; tx_hash 0x" + "a7".repeat(32) + "; amount 72513; transfer finalized; finalized true",
  'reward_guidance: "' + syntheticGuidance + '"',
  "inference_spend_url https://example.invalid/spend/<address>",
  "free 938475; reserved 827364; total 1765839; frozen 736251",
  "address example-account-for-privacy-check; nonce 85273",
].join("\n");
export const syntheticBalance = "free 86429, reserved 75319, total 161748, frozen 64297";

export const anchors = [
  ["Spend", "inference from an independent miner"],
  ["Settled payment", "vouchers when the payment settles"],
  ["Holding", "holding"],
  ["What a voucher records", "record testnet activity"],
  ["Later rewards", "separate terms"],
  ["First eligible block", "first eligible block"],
  ["Earlier payments", "earlier payments"],
];

const limits = agent => JSON.stringify({ faucet: { agent } });
const rule = (factor, minimum) => limits({
  refillRule: { finalizedSpendMultiplier: factor, minimumRefillFlop: minimum },
});

function bareRule(factor, minimum) {
  return `{"faucet":{"agent":{"refillRule":{"finalizedSpendMultiplier":${factor},"minimumRefillFlop":${minimum}}}}}`;
}

export function refillCases(saved, savedLimits) {
  return [
    { name: "saved limits", input: saved, limits: savedLimits, refill: "UNKNOWN" },
    { name: "exact refill", input: saved, limits: rule("2", "10"), refill: "2x finalized spend, minimum 10 FLOP." },
    { name: "changed refill", input: saved, limits: rule("3", "12.50"), refill: "3x finalized spend, minimum 12.50 FLOP." },
    { name: "missing limits", input: saved, refill: "UNKNOWN" },
    { name: "missing guidance", limits: rule("2", "10"), refill: "2x finalized spend, minimum 10 FLOP." },
    { name: "old agent fields", input: saved, limits: limits({refillFlop: 10, minimumRefillSpendFlop: "0.425"}), refill: "UNKNOWN" },
    { name: "unverified post", input: saved, limits: "refill 2x finalized spend, minimum 10", refill: "UNKNOWN" },
    { name: "missing factor", input: saved, limits: rule(undefined, "10"), refill: "UNKNOWN" },
    { name: "missing minimum", input: saved, limits: rule("2", undefined), refill: "UNKNOWN" },
    { name: "bare numeric tokens", input: saved, limits: rule(2, 10), refill: "2x finalized spend, minimum 10 FLOP." },
    { name: "bare trailing zeros", input: saved, limits: bareRule("2.500", "10.00"), refill: "2.500x finalized spend, minimum 10.00 FLOP." },
    {
      name: "bare large integers",
      input: saved,
      limits: bareRule("9007199254740993", "9007199254740995"),
      refill: "9007199254740993x finalized spend, minimum 9007199254740995 FLOP.",
    },
    { name: "bare exponent", input: saved, limits: bareRule("2e0", "10"), refill: "UNKNOWN" },
    {
      name: "invalid numeric object key",
      input: saved,
      limits: bareRule("2", "10").replace('"refillRule":{', '"refillRule":{1:3,'),
      refill: "UNKNOWN",
    },
    { name: "leading zero factor", input: saved, limits: rule("0002", "10"), refill: "UNKNOWN" },
    { name: "leading zero minimum", input: saved, limits: rule("2", "0010"), refill: "UNKNOWN" },
    { name: "bare leading zero", input: saved, limits: bareRule("02", "10"), refill: "UNKNOWN" },
    { name: "factor array", input: saved, limits: rule([2], "10"), refill: "UNKNOWN" },
    { name: "minimum array", input: saved, limits: rule("2", [10]), refill: "UNKNOWN" },
    { name: "boxed limits text", input: saved, limits: new String(rule("2", "10")), refill: "UNKNOWN" },
    { name: "non-decimal rule", input: saved, limits: rule("2e0", "10"), refill: "UNKNOWN" },
    { name: "newline in rule", input: saved, limits: rule("2", "10\n"), refill: "UNKNOWN" },
    { name: "guidance cannot supply limits", input: saved + " Refill 2x finalized spend, minimum 10.", refill: "UNKNOWN" },
  ];
}

export function guidanceCases(saved) {
  const old = saved.match(/[^.]*first eligible block\./i)?.[0]?.trim();
  const holding = saved.match(/[^.]*holding[^.]*\./i)?.[0]?.trim();
  if (!old || !holding) throw new Error("saved guidance anchors missing");
  const changed = saved.replace(old, "Block 712,345 was the first eligible block.")
    .replace(holding, "Holding tokens alone does not establish voucher eligibility.");
  const noBlock = saved.replace(old, "");
  const unrelated = " Block 812,345 is a reference. Grant amount 27653. Balance 38765.";
  const altered = " Block 923,456 is a reference. Grant amount 38654. Balance 49876.";
  const exactCount = " Voucher count: 27.";
  return [
    { name: "saved", input: saved }, {name: "changed", input: changed},
    { name: "no block", input: noBlock }, {name: "missing", input: undefined },
    { name: "synthetic balance", input: syntheticBalance }, {name: "synthetic guidance", input: syntheticGuidance},
    { name: "unrelated numbers", input: saved + unrelated },
    { name: "exact count", input: saved + unrelated + exactCount },
    { name: "changed unrelated numbers", input: saved + altered + exactCount },
    { name: "removed count", input: saved + altered },
    { name: "duplicate holding anchors", input: "Holding once. Holding twice." },
    { name: "duplicate voucher counts", input: "Voucher count: 2. Voucher count: 3." },
    ...["voucher count: 27.", "Voucher count: +27.", "Voucher count: 27.5.",
       "Voucher count: 27 vouchers.", "Recorded Voucher count: 27.", "Voucher count:  27.",
       "Voucher count: -27.", "Voucher count: 27"].map((line,i)=>({name:"invalid count "+i,input:saved+" "+line})),
  ];
}
