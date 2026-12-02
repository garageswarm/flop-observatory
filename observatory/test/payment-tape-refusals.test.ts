// The refusal page against the tape reader's own sentences. Each sentence is read from src/tape.ts, never typed; the
// bundle is a copy of a committed fixture with one tape entry changed and its run's sums written again.
import { createHash } from "node:crypto";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { checkPayment } from "../src/payment-check.js";

const OBS = new URL("..", import.meta.url).pathname;
const page = readFileSync(join(OBS, "PAYMENT-REFUSALS.md"), "utf8");
const readme = readFileSync(join(OBS, "README.md"), "utf8");
const ch318 = /check-payment --recording fixtures\/payment-318078 --channel (0x[0-9a-f]{64}) --amount/.exec(readme)![1]!;
const tapeSrc = readFileSync(join(OBS, "src/tape.ts"), "utf8");
const temps: string[] = [];
afterAll(() => { for (const t of temps) rmSync(t, { recursive: true, force: true }); });

// One section's table, as row templates.
const templates = (heading: string) => page.split("\n## ").find((s) => s.startsWith(heading))!
  .split("\n").filter((l) => l.startsWith("| `")).map((l) => l.split("|")[1]!.trim().replace(/^`|`$/g, ""));
const SLOT = /<[^<>]+>/g;
const asRegex = (tpl: string) =>
  new RegExp("^" + tpl.split(SLOT).map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("[\\s\\S]+") + "$");

// Every reason the tape's entry reader returns, as its longest fixed part.
const entryStart = tapeSrc.indexOf("function entryOf(");
const entryBody = tapeSrc.slice(entryStart, tapeSrc.indexOf("\n}\n", entryStart));
const reasons = [...entryBody.matchAll(/(?:return|:)\s*(?:"([^"]+)"|`([^`]+)`)\s*;/g)].map((m) => m[1] ?? m[2]!)
  .map((s) => s.split(/\$\{[^}]*\}/).map((p) => p.trim().replace(/[,.]$/, "")).reduce((a, b) => (b.length > a.length ? b : a)));

// The anchor run's first entry, its answer made a refusal that is not text.
const refusalSentence = /typeof a\.refused === "string" \? .*? \} \} : "([^"]+)"/.exec(tapeSrc)![1]!;
function badRefusalCopy(): string {
  const t = mkdtempSync(join(tmpdir(), "refusal-"));
  temps.push(t);
  const dir = join(t, "rec");
  cpSync(join(OBS, "fixtures/payment-318078"), dir, { recursive: true });
  const run = join(dir, "runs", "anchor");
  const lines = readFileSync(join(run, "tape.jsonl"), "utf8").split("\n");
  const entry = JSON.parse(lines[1]!);
  entry.answer = { refused: entry.seq };
  lines[1] = JSON.stringify(entry);
  const tape = lines.join("\n");
  writeFileSync(join(run, "tape.jsonl"), tape);
  const sha = (t: string) => createHash("sha256").update(t).digest("hex");
  writeFileSync(join(run, "SHA256SUMS"), `${sha(readFileSync(join(run, "run.json"), "utf8"))}  run.json\n${sha(tape)}  tape.jsonl\n`);
  return dir;
}

describe("the tape reader's sentences on the refusal page", () => {
  it("a tape entry whose refusal is not text is refused with a sentence a page row holds as written", () => {
    let message = "";
    try { checkPayment(badRefusalCopy(), ch318); } catch (e) { message = (e as Error).message; }
    expect(message.endsWith(refusalSentence), message).toBe(true);
    const matching = templates("check-payment refusals").filter((t) => asRegex(t).test(message));
    expect(matching.length, message).toBeGreaterThan(0);
    expect(matching.filter((t) => t.includes(refusalSentence)), message).not.toEqual([]);
  });

  it("every sentence the tape's entry reader returns stands as a row for both commands", () => {
    expect(reasons).toContain(refusalSentence);
    for (const heading of ["check-payment refusals", "record-payment refusals"]) {
      const rows = templates(heading);
      expect(reasons.filter((r) => !rows.some((t) => t.includes(r))), heading).toEqual([]);
    }
  });
});
