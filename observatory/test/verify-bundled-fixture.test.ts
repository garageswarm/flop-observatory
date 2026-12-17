import { createHash } from "node:crypto";
import { cpSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it } from "vitest";
import { verifyFixture } from "../scripts/verify-bundled-fixture.mjs";

const pkg = fileURLToPath(new URL("../", import.meta.url));
const scriptRel = "scripts/verify-bundled-fixture.mjs";
const fixtureRel = "fixtures/payment-456258-with-channel";
const match =
  "fixture fixtures/payment-456258-with-channel\nlists 4\nruns 4\nfiles 16\nresult FIXTURE MATCH\n";

const temps: string[] = [];

afterEach(() => {
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function stage(): string {
  const dir = mkdtempSync(join(tmpdir(), "bundled-fixture-"));
  temps.push(dir);
  cpSync(join(pkg, fixtureRel), join(dir, fixtureRel), { recursive: true });
  return dir;
}

function rewriteSums(runDir: string): void {
  const names = ["run.json", "tape.jsonl"];
  const lines = names.map((name) => {
    const dig = createHash("sha256").update(readFileSync(join(runDir, name))).digest("hex");
    return `${dig}  ${name}`;
  });
  writeFileSync(join(runDir, "SHA256SUMS"), `${lines.join("\n")}\n`);
}

function refused(text: string): void {
  expect(text.startsWith("result MISMATCH\n")).toBe(true);
  expect(text.includes("FIXTURE MATCH")).toBe(false);
}

it("matches the shipped fixture and pins every fixture file digest in the script", () => {
  const out = verifyFixture(pkg);
  expect(out).toEqual({ ok: true, text: match });
  const src = readFileSync(join(pkg, scriptRel), "utf8");
  for (const banned of ["node:net", "node:http", "node:dns", "node:child_process", "fetch(", "WebSocket"]) {
    expect(src.includes(banned), banned).toBe(false);
  }
  const digests = new Set<string>();
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir)) {
      const abs = join(dir, name);
      if (statSync(abs).isDirectory()) walk(abs);
      else digests.add(createHash("sha256").update(readFileSync(abs)).digest("hex"));
    }
  };
  walk(join(pkg, fixtureRel));
  expect(digests.size).toBe(16);
  for (const dig of digests) expect(src.includes(dig), dig).toBe(true);
});

it("refuses one changed byte of a tape", () => {
  const dir = stage();
  const tape = join(dir, fixtureRel, "runs", "block-456258", "tape.jsonl");
  const body = readFileSync(tape);
  const first = body[0] ?? 0;
  body[0] = first === 0x7b ? 0x5b : 0x7b;
  writeFileSync(tape, body);
  const out = verifyFixture(dir);
  expect(out.ok).toBe(false);
  refused(out.text);
  expect(out.text.includes("runs/block-456258/tape.jsonl")).toBe(true);
});

it("refuses a changed tape when that run checksum list is rewritten to match", () => {
  const dir = stage();
  const runDir = join(dir, fixtureRel, "runs", "block-456258");
  const tape = join(runDir, "tape.jsonl");
  writeFileSync(tape, Buffer.concat([readFileSync(tape), Buffer.from("x")]));
  rewriteSums(runDir);
  const out = verifyFixture(dir);
  expect(out.ok).toBe(false);
  refused(out.text);
});

it("refuses a request list whose calls are replaced by one made up call", () => {
  const dir = stage();
  const listPath = join(dir, fixtureRel, "lists", "block-456258.json");
  const doc = JSON.parse(readFileSync(listPath, "utf8")) as { calls: unknown[] };
  doc.calls = [{ made: "up" }];
  writeFileSync(listPath, JSON.stringify(doc));
  const out = verifyFixture(dir);
  expect(out.ok).toBe(false);
  refused(out.text);
  expect(out.text.includes("lists/block-456258.json")).toBe(true);
});

it("the readme top has one offline command and six claim rows", () => {
  const readme = readFileSync(join(pkg, "README.md"), "utf8");
  expect(readme.includes("one guarded helper")).toBe(false);
  expect(
    readme.includes(
      "Current capabilities are exact integer payment receipts, missing block channel close lookup, and fail closed UNKNOWN verdicts offline.",
    ),
  ).toBe(true);
  const top = readme.split("\n## Check your own job\n")[0] ?? "";
  const section = top.split("## Verify the bundled fixture offline\n")[1] ?? "";
  expect(section.length > 0).toBe(true);
  expect(section.includes("digest pinned in the script")).toBe(true);
  expect(section.includes("calls pinned in the script")).toBe(true);
  expect(section.includes("checksum lists")).toBe(false);
  const fences = [...section.matchAll(/```sh\n([^`]+)\n```/g)];
  expect(fences).toHaveLength(1);
  expect(fences[0]?.[1]).toBe("node scripts/verify-bundled-fixture.mjs");
  for (const row of [
    "Keyless",
    "Read only",
    "Exact 18 decimal integers",
    "Pinned runtime",
    "UNKNOWN fail closed",
    "Zero telemetry",
  ]) {
    expect(section.includes("| " + row + " |"), row).toBe(true);
  }
  for (const file of [
    "src/payment-check.ts",
    "test/first-five-minutes.test.ts",
    "test/record-payment.test.ts",
    "src/units.ts",
    "test/fee-level.test.ts",
    "test/payment-check.test.ts",
    "test/runtime-testnet-1014042-reader.test.ts",
    "test/payment-unknown-reasons.test.ts",
    "test/payment-delivery-link.test.ts",
    "scripts/verify-bundled-fixture.mjs",
  ]) {
    expect(section.includes(file), file).toBe(true);
  }
  expect(section.includes("FlopRadar")).toBe(false);
  expect(section.includes("AgentAtlas")).toBe(false);
  const verifyAt = readme.indexOf("## Verify the bundled fixture offline\n");
  const contentsAt = readme.indexOf("## Contents\n");
  const safetyAt = readme.indexOf("## Safety and Claim Boundaries\n");
  const jobAt = readme.indexOf("## Check your own job\n");
  expect(verifyAt >= 0 && verifyAt < contentsAt && contentsAt < safetyAt && safetyAt < jobAt).toBe(true);
});
