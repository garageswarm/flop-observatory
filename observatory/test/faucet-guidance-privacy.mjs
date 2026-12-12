// Test-only helpers: accept a synthetic screen in shipped tests, and a private screen in a local check.
// Refusals never echo the protected value.
const required = ["status", "tx_hash", "amount", "transfer finalized", "finalized", "inference_spend_url",
  "free", "reserved", "total", "frozen"];
const sensitive = new Set(["tx_hash", "amount", "free", "reserved", "total", "frozen", "address", "nonce"]);

const escape = text => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const token = (text, value) => new RegExp("(?<![0-9A-Za-z])" + escape(value) + "(?![0-9A-Za-z])").test(text);

export function screenFacts(screen) {
  const lines = screen.split(/\r?\n/);
  const guidance = lines.filter(line => line.startsWith("reward_guidance:"));
  if (guidance.length !== 1) throw new Error("one guidance line required");
  const line = guidance[0], first = line.indexOf('"'), last = line.lastIndexOf('"');
  if (first < 0 || last <= first) throw new Error("guidance quote missing");
  const slice = line.slice(first + 1, last);
  // A field is a labelled fragment in the surrounding recorded result, not a word inside the quote.
  const outside = lines.filter(l => l !== line);
  const fields = [], values = [];
  for (const label of [...required, "address", "nonce"]) {
    const fragment = label === "transfer finalized"
      ? /(?:^|;)\s*(transfer finalized)(?=\s*(?:;|$))/
      : new RegExp("(?:^|[;,])\\s*(" + escape(label) + "\\s+([^\\s;,]+))(?=\\s*(?:[;,]|$))");
    const matches = outside.map(l => l.match(fragment)).filter(Boolean);
    if (matches.length === 0) {
      if (required.includes(label)) throw new Error("missing labelled screen field: " + label);
      continue;
    }
    if (matches.length !== 1) throw new Error("ambiguous labelled screen field: " + label);
    fields.push({ label, fragment: matches[0][1] });
    if (sensitive.has(label)) values.push(matches[0][2]);
  }
  return { slice, fields, values: [...new Set(values)] };
}

export function assertFixture(text, facts) {
  if (text !== facts.slice) throw new Error("fixture differs from guidance quote interior");
  assertRenderedPrivacy(text, facts);
}

export function assertRenderedPrivacy(text, facts) {
  for (const field of facts.fields) {
    if (token(text, field.fragment)) throw new Error("private field in output: " + field.label);
  }
  for (const value of facts.values) {
    if (token(text, value)) throw new Error("private value in output");
  }
  // Also refuse labelled value fields and apparent address/hash values, even if the screen
  // has no concrete address or nonce. The words "your account" are not a value.
  if (/\b(?:tx_hash|inference_spend_url)\b|\btransfer finalized\b|\bfinalized\s+(?:true|false)\b|\b(?:status|amount|free|reserved|total|frozen|nonce)\s*[:=]?\s+[0-9]+\b|\baddress\s*(?:[:=]\s*|\s+)\S+/i.test(text)) {
    throw new Error("private field shape in output");
  }
  if (/\b0x(?:[0-9a-f]{40}|[0-9a-f]{64})\b|\b[1-9A-HJ-NP-Za-km-z]{47,50}\b/i.test(text)) {
    throw new Error("account or transaction-shaped value in output");
  }
}
