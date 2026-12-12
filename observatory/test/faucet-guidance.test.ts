import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { renderFaucetGuidance, runFaucetGuidanceCli } from "../scripts/faucet-guidance.mjs";
import { anchors, guidanceCases, refillCases, syntheticGuidance, syntheticScreen } from "./faucet-guidance-cases.mjs";
import { assertFixture, assertRenderedPrivacy, screenFacts } from "./faucet-guidance-privacy.mjs";

const dir = new URL("./fixtures/faucet-guidance/", import.meta.url);
const fixtures = readdirSync(dir).sort().map(name => ({ name, text: readFileSync(new URL(name, dir), "utf8") }));
const saved = fixtures.find(f => f.name === "reward-guidance.txt")!.text;
const savedLimits = fixtures.find(f => f.name === "faucet-limits.json")!.text;
const refillChecks = refillCases(saved, savedLimits);
const cases = [...guidanceCases(saved), ...refillChecks];
const input = (name: string) => cases.find(c => c.name === name)!.input;
const facts = screenFacts(syntheticScreen);
const cell = (text: string, label: string) => {
  const prefix = `**${label}:** `;
  const lines = text.split("\n").filter(line => line.startsWith(prefix));
  expect(lines).toHaveLength(1);
  return lines[0]!.slice(prefix.length);
};
const wholeSentences = (text: string) =>
  [...text.matchAll(/[\s\S]*?\.(?=\s|$)/g)].map(match => match[0].trim());
const expectedSentence = (text: string, anchor: string) =>
  wholeSentences(text).find(s => s.toLowerCase().includes(anchor.toLowerCase()));

function output(name: string) {
  const current = cases.find(c => c.name === name)!;
  const rendered = renderFaucetGuidance(current.input, "limits" in current ? current.limits : undefined);
  assertRenderedPrivacy(rendered, facts);
  return rendered;
}
function quote(sentence: string) { return "“" + sentence + "”"; }
function unknowns(text: string) {
  for (const [label] of anchors) expect(cell(text, label!)).toBe("UNKNOWN");
  expect(cell(text, "Voucher count")).toBe("UNKNOWN");
  expect(cell(text, "Voucher value")).toBe("UNKNOWN");
}

const noReference = { slice: "", fields: [], values: [] };
const requiredFragments = [
  "status 597",
  "tx_hash 0x" + "a7".repeat(32),
  "amount 72513",
  "transfer finalized",
  "finalized true",
  "inference_spend_url https://example.invalid/spend/<address>",
  "free 938475",
  "reserved 827364",
  "total 1765839",
  "frozen 736251",
];

function checkPrivacyContracts() {
  // Each generic shape has to refuse without help from the captured reference fields or values.
  for (const text of [
    "tx_hash", "inference_spend_url", "transfer finalized", "finalized false", "address: dummy",
    "status 321", "amount 321", "free 321", "reserved 321", "total 321", "frozen 321", "nonce 321",
  ]) {
    expect(() => assertRenderedPrivacy(text, noReference), text).toThrow("private field shape");
  }
  for (const text of ["0x" + "f".repeat(40), "0x" + "f".repeat(64), "a".repeat(47), "a".repeat(50)]) {
    expect(() => assertRenderedPrivacy(text, noReference), text).toThrow("account or transaction-shaped value");
  }
  expect(() => assertRenderedPrivacy("your account", noReference)).not.toThrow();

  const guidanceLine = 'reward_guidance: "' + syntheticGuidance + '"';
  expect(() => screenFacts(syntheticScreen + "\n" + guidanceLine)).toThrow("one guidance line required");
  expect(() => screenFacts(syntheticScreen.replace(guidanceLine, "prefix " + guidanceLine))).toThrow("one guidance line required");
  expect(() => screenFacts(syntheticScreen.replace(guidanceLine, 'reward_guidance: "alone'))).toThrow("guidance quote missing");
  expect(() => screenFacts(syntheticScreen.replace(guidanceLine, "reward_guidance: no quote"))).toThrow("guidance quote missing");
  const labelInsideQuote = "A sentence; status 314; still quoted.";
  const withQuotedLabel = syntheticScreen.replace(syntheticGuidance, labelInsideQuote);
  expect(screenFacts(withQuotedLabel)).toEqual({ ...facts, slice: labelInsideQuote });

  for (const fragment of requiredFragments) {
    expect(syntheticScreen, fragment).toContain(fragment);
    expect(() => screenFacts(syntheticScreen.replace(fragment, "")), fragment).toThrow("missing labelled screen field");
  }
  for (const fragment of [...requiredFragments, "address example-account-for-privacy-check", "nonce 85273"]) {
    expect(() => screenFacts(syntheticScreen + "\n" + fragment), fragment).toThrow("ambiguous labelled screen field");
  }

  // The oracle is independent of screenFacts and of the generic hash/address matchers.
  const values = [
    "0x" + "a7".repeat(32), "72513", "938475", "827364",
    "1765839", "736251", "example-account-for-privacy-check", "85273",
  ];
  expect(facts.values).toEqual(values);
  expect(screenFacts(syntheticScreen.replace("total 1765839", "total 938475")).values)
    .toEqual(values.filter(value => value !== "1765839"));

  expect(() => assertFixture("A different clean sentence.", facts)).toThrow("differs from guidance quote interior");
  const contaminatedQuote = "free 321";
  expect(() => assertFixture(contaminatedQuote, { ...noReference, slice: contaminatedQuote }))
    .toThrow("private field shape");

  const literal = { ...noReference, fields: [{ label: "example", fragment: "memo a.b" }] };
  expect(() => assertRenderedPrivacy("memo a.b.", literal)).toThrow("private field in output");
  expect(() => assertRenderedPrivacy("memo axb.", literal)).not.toThrow();
  const bare = { ...noReference, values: ["938475", "a.b"] };
  for (const text of ["(938475)", "a.b"]) expect(() => assertRenderedPrivacy(text, bare)).toThrow("private value in output");
  for (const text of ["x938475", "938475x", "axb"]) expect(() => assertRenderedPrivacy(text, bare)).not.toThrow();
}

function checkCli() {
  const guidance = fileURLToPath(new URL("reward-guidance.txt", dir));
  const exact = refillChecks.find(c => c.name === "bare trailing zeros")!;
  const scratch = mkdtempSync(join(tmpdir(), "faucet-guidance-cli-"));
  try {
    const limits = join(scratch, "limits.json");
    writeFileSync(limits, String(exact.limits));
    const run = (args: string[]) => {
      let stdout = "", stderr = "";
      const status = runFaucetGuidanceCli(
        args,
        { write: (text: string) => { stdout += text; } },
        { write: (text: string) => { stderr += text; } },
      );
      assertRenderedPrivacy(stdout, facts);
      assertRenderedPrivacy(stderr, facts);
      return { status, stdout, stderr };
    };
    const success = run([guidance, limits]);
    expect(success.status).toBe(0);
    expect(success.stderr).toBe("");
    expect(cell(success.stdout, "Refill")).toBe(exact.refill);
    expect(success.stdout).toBe(output(exact.name));

    const missing = run([join(scratch, "missing-guidance.txt"), limits]);
    expect(missing.status).toBe(0);
    expect(missing.stderr).toBe("");
    unknowns(missing.stdout);
    expect(cell(missing.stdout, "Refill")).toBe(exact.refill);

    for (const args of [[], [guidance, limits, limits]]) {
      const refused = run(args);
      expect(refused.status).toBe(2);
      expect(refused.stdout).toBe("");
      expect(refused.stderr).toBe("Usage: node scripts/faucet-guidance.mjs <saved guidance file> [saved limits JSON]\n");
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

describe("saved faucet reward guidance", () => {
  it("renders the exact whole anchor sentences from the saved fixture", () => {
    const text = output("saved");
    for (const [label, anchor] of anchors) {
      const expected = expectedSentence(saved, anchor!);
      expect(cell(text, label!)).toBe(expected ? quote(expected) : "UNKNOWN");
    }
    expect(cell(text, "Voucher count")).toBe("UNKNOWN");
    expect(cell(text, "Voucher value")).toBe("UNKNOWN");
    const duplicate = output("duplicate holding anchors");
    expect(cell(duplicate, "Holding")).toBe("UNKNOWN");
    expect(duplicate).not.toContain("Holding once.");
    expect(duplicate).not.toContain("Holding twice.");
    const synthetic = output("synthetic guidance");
    for (const [label, anchor] of anchors) {
      const expected = expectedSentence(syntheticGuidance, anchor!);
      expect(cell(synthetic, label!)).toBe(expected ? quote(expected) : "UNKNOWN");
    }
  });
  it("renders changed first eligible and holding sentences from the new input", () => {
    const text = output("changed"), before = output("saved");
    const changed = input("changed")!;
    for (const [label, anchor] of anchors.filter(([l])=> l==="First eligible block" || l==="Holding")) {
      const sentence = expectedSentence(changed, anchor!)!;
      expect(sentence).not.toBe(expectedSentence(saved, anchor!));
      expect(cell(text,label!)).toBe(quote(sentence));
      expect(cell(text,label!)).not.toBe(cell(before,label!));
    }
  });
  it("leaves a removed first eligible block sentence unknown", () => {
    const text=output("no block");
    expect(cell(text,"First eligible block")).toBe("UNKNOWN");
    expect(cell(text,"First eligible block")).not.toContain(expectedSentence(saved,"first eligible block"));
  });
  it("checks every shipped fixture and every rendered output against each appended private field independently", () => {
    checkPrivacyContracts();
    expect(fixtures.map(f=>f.name)).toEqual(["faucet-limits.json","reward-guidance.txt"]);
    expect(facts.slice).toBe(syntheticGuidance);
    expect(()=>assertFixture(syntheticGuidance,facts)).not.toThrow();
    const labels=facts.fields.map(field=>field.label);
    expect(labels).toEqual(expect.arrayContaining(["status","tx_hash","amount","transfer finalized","finalized","inference_spend_url","free","reserved","total","frozen","address","nonce"]));
    // Each fixture and each rendered case is checked independently. No clean rendering can excuse a contaminated fixture.
    for (const fixture of fixtures) {
      assertRenderedPrivacy(fixture.text,facts);
      for (const field of facts.fields) {
        expect(()=>assertRenderedPrivacy(fixture.text+"\n"+field.fragment,facts)).toThrow();
      }
      for (const value of facts.values) {
        expect(()=>assertRenderedPrivacy(fixture.text+"\n"+value,facts)).toThrow();
      }
    }
    for (const field of facts.fields) {
      expect(()=>assertFixture(syntheticGuidance+"\n"+field.fragment,facts)).toThrow();
    }
    for (const c of cases) {
      const rendered=output(c.name);
      expect(rendered).toContain("**Voucher value:**");
      for (const field of facts.fields) {
        expect(()=>assertRenderedPrivacy(rendered+"\n"+field.fragment,facts)).toThrow();
      }
      for (const value of facts.values) {
        expect(()=>assertRenderedPrivacy(rendered+"\n"+value,facts)).toThrow();
      }
    }
  });
  it("uses only the exact count sentence, never unrelated numbers or malformed sentences", () => {
    for (const name of ["unrelated numbers","removed count",...cases.filter(c=>c.name.startsWith("invalid count")).map(c=>c.name)]) {
      const text=output(name);
      expect(cell(text,"Voucher count")).toBe("UNKNOWN");
    }
    for (const name of ["exact count","changed unrelated numbers"]) {
      const exact=wholeSentences(input(name)!).find(s=>/^Voucher count: [0-9]+\.$/.test(s))!;
      expect(cell(output(name),"Voucher count")).toBe(quote(exact));
    }
    expect(cell(output("removed count"),"Voucher count")).toBe("UNKNOWN");
    const duplicate = output("duplicate voucher counts");
    expect(cell(duplicate, "Voucher count")).toBe("UNKNOWN");
    expect(duplicate).toContain("The saved text does not give a voucher count or value.");
    expect(duplicate).not.toContain("The saved text gives the quoted voucher count");
    expect(duplicate).not.toContain("Voucher count: 2.");
    expect(duplicate).not.toContain("Voucher count: 3.");
  });
  it("keeps a synthetic balance-only fixture and a missing fixture wholly unknown", () => {
    unknowns(output("synthetic balance"));
    unknowns(output("missing"));
    for (const n of input("synthetic balance")!.match(/\d+/g)!) expect(output("synthetic balance")).not.toContain(n);
  });
  it("reads an explicit finalized-spend rule from limits only and preserves its decimal text", () => {
    const numeric = refillChecks.find(c => c.name === "bare numeric tokens")!;
    const { finalizedSpendMultiplier, minimumRefillFlop } = JSON.parse(String(numeric.limits)).faucet.agent.refillRule;
    expect([typeof finalizedSpendMultiplier, typeof minimumRefillFlop]).toEqual(["number", "number"]);
    for (const check of refillChecks) {
      const text = output(check.name);
      expect(cell(text, "Refill")).toBe(check.refill);
      expect(cell(text, "Voucher count")).toBe("UNKNOWN");
      expect(cell(text, "Voucher value")).toBe("UNKNOWN");
    }
  });
  it("retains all guidance anchors with limits missing", () => {
    const missing = output("missing limits");
    for (const [label, anchor] of anchors) {
      expect(cell(missing, label!)).toBe(quote(expectedSentence(saved, anchor!)!));
    }
    expect(cell(missing, "Refill")).toBe("UNKNOWN");
  });
  it("retains the explicit refill rule with guidance missing", () => {
    checkCli();
    unknowns(output("missing guidance"));
    expect(cell(output("missing guidance"), "Refill")).toBe(refillChecks.find(c => c.name === "missing guidance")!.refill);
    expect(cell(output("missing"), "Refill")).toBe("UNKNOWN");
  });
  it("does not report a paid command, funding instruction or external announcement", () => {
    for (const c of cases) {
      const text=output(c.name);
      expect(text).toContain("# What the saved faucet reward guidance says");
      expect(text).toContain("The quotations below are the saved guidance, not a current eligibility check or an instruction to make a payment.");
      expect(text).toContain("It does not establish that the faucet grant earned a voucher, that the campaign is open now, an amount of any future Mainnet reward, or a price. A missing fact stays UNKNOWN.");
      expect(text).not.toMatch(/\bflop\s+(?:session\s+run|chat|proxy)|--max-flop|\b(?:fund|funding)\b|llms\.txt|docs.*announc/i);
      expect(text).not.toMatch(/\b(?:earned a voucher|campaign is open now|reward amount)\s*[:=]/i);
    }
  });
});
