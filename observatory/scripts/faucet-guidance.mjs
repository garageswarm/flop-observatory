// Render only saved faucet reward guidance; there is no network or wallet operation here.
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { hasAbsoluteLocalPath } from "../src/compare-provenance.ts";
import {
  assertBoundedJsonText,
  BOUNDED_JSON_REFUSAL,
  BoundedJsonRefusal,
  MAX_JSON_DEPTH,
  MAX_SAVED_JSON_BYTES,
  readBoundedText,
} from "./bounded-json.mjs";

const anchors = [
  ["Spend", "inference from an independent miner"],
  ["Settled payment", "vouchers when the payment settles"],
  ["Holding", "holding"],
  ["What a voucher records", "record testnet activity"],
  ["Later rewards", "separate terms"],
  ["First eligible block", "first eligible block"],
  ["Earlier payments", "earlier payments"],
];

function sentences(text) {
  // A decimal point inside a token is not a sentence boundary.
  if (typeof text !== "string") return [];
  return [...text.matchAll(/[\s\S]*?\.(?=\s|$)/g)].map(match => match[0].trim());
}

class GuidancePathRefusal extends Error {}

function shown(matches) {
  if (matches.length !== 1) return "UNKNOWN";
  const [sentence] = matches;
  if (hasAbsoluteLocalPath(sentence)) {
    throw new GuidancePathRefusal("Refused: saved guidance quotation contains a local path.");
  }
  return "“" + sentence + "”";
}

function refillRule(text) {
  if (typeof text !== "string") return "UNKNOWN";
  assertBoundedJsonText(text, { maxBytes: MAX_SAVED_JSON_BYTES, maxDepth: MAX_JSON_DEPTH });
  let rule;
  try {
    // Protect bare JSON number tokens before JSON.parse sees them. Strings are
    // copied unchanged, and an unquoted object key is still rejected.
    const tokens = /"(?:[^"\\]|\\[\s\S])*"|-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?/g;
    const exactText = text.replace(tokens, (token, offset) =>
      token.startsWith('"') || /^\s*:/.test(text.slice(offset + token.length))
        ? token
        : JSON.stringify(token));
    rule = JSON.parse(exactText)?.faucet?.agent?.refillRule;
  } catch {
    return "UNKNOWN";
  }

  // The response must name finalized spend and the refill minimum explicitly.
  // Preserve decimal strings instead of converting them to floating-point numbers.
  const factor = rule?.finalizedSpendMultiplier;
  const minimum = rule?.minimumRefillFlop;
  const decimal = /^(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?![\s\S])/;
  if (typeof factor !== "string" || !decimal.test(factor) ||
      typeof minimum !== "string" || !decimal.test(minimum)) return "UNKNOWN";
  return `${factor}x finalized spend, minimum ${minimum} FLOP.`;
}

export function renderFaucetGuidance(text, limitsText) {
  const parts = sentences(text);
  const rows = anchors.map(([label, anchor]) => {
    const matches = parts.filter(sentence => sentence.toLowerCase().includes(anchor));
    return "**" + label + ":** " + shown(matches);
  });
  const counts = parts.filter(sentence => /^Voucher count: [0-9]+\.$/.test(sentence));
  rows.push("**Voucher count:** " + shown(counts));
  rows.push("**Voucher value:** UNKNOWN");
  rows.push("**Refill:** " + refillRule(limitsText));
  return [
    "# What the saved faucet reward guidance says",
    "This is a reading of the reward guidance returned with a Testnet faucet request. The quotations below are the saved guidance, not a current eligibility check or an instruction to make a payment.",
    ...rows,
    (counts.length === 1 ? "The saved text gives the quoted voucher count, but not a voucher value." : "The saved text does not give a voucher count or value.") +
      " It does not establish that the faucet grant earned a voucher, that the campaign is open now, an amount of any future Mainnet reward, or a price. A missing fact stays UNKNOWN.",
  ].join("\n\n") + "\n";
}

export function readGuidance(path) {
  try {
    return readBoundedText(path, { maxBytes: MAX_SAVED_JSON_BYTES, allowMissing: true });
  } catch (error) {
    if (error instanceof BoundedJsonRefusal) throw error;
    return undefined;
  }
}

export function runFaucetGuidanceCli(args, stdout, stderr) {
  const [path, limitsPath, ...extra] = args;
  if (!path || extra.length) {
    stderr.write("Usage: node scripts/faucet-guidance.mjs <saved guidance file> [saved limits JSON]\n");
    return 2;
  }
  try {
    stdout.write(renderFaucetGuidance(readGuidance(path), limitsPath === undefined ? undefined : readGuidance(limitsPath)));
    return 0;
  } catch (error) {
    if (error instanceof BoundedJsonRefusal) {
      stderr.write(`${BOUNDED_JSON_REFUSAL}\n`);
      return 2;
    }
    if (error instanceof GuidancePathRefusal) {
      stderr.write(error.message + "\n");
      return 2;
    }
    throw error;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  process.exitCode = runFaucetGuidanceCli(process.argv.slice(2), process.stdout, process.stderr);
}
