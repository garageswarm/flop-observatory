// A saved payment recording as its runs in memory, and the way back to a folder with every checksum made again.
import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { feedText } from "../../src/feed.js";

export interface SavedCall { method: string; params: unknown[]; why: string; result: unknown }
export interface SavedRun { calls: SavedCall[]; meta: Record<string, unknown> }

const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex");

export function readRuns(dir: string): Map<string, SavedRun> {
  return new Map(readdirSync(join(dir, "runs")).sort().map((name) => {
    const list = JSON.parse(readFileSync(join(dir, "lists", `${name}.json`), "utf8")) as { calls: { why: string }[] };
    const rows = readFileSync(join(dir, "runs", name, "tape.jsonl"), "utf8").trimEnd().split("\n").slice(1)
      .map((l) => JSON.parse(l) as { request: { method: string; params: unknown[] }; answer: { result: unknown } });
    return [name, {
      calls: rows.map((r, i) => ({ method: r.request.method, params: r.request.params, why: list.calls[i]!.why, result: r.answer.result })),
      meta: JSON.parse(readFileSync(join(dir, "runs", name, "run.json"), "utf8")) as Record<string, unknown>,
    }];
  }));
}

export function writeRuns(dir: string, runs: ReadonlyMap<string, SavedRun>): string {
  mkdirSync(join(dir, "lists"), { recursive: true });
  for (const [name, { calls, meta }] of runs) {
    const list = feedText({ schema: "flop-observatory/requests@0", calls: calls.map(({ method, params, why }) => ({ method, params, why })) });
    const tape = [{ schema: "flop-observatory/tape@0" }, ...calls.map(({ method, params, result }, seq) => ({ answer: { result }, request: { kind: "rpc", method, params }, seq }))]
      .map((row) => JSON.stringify(row) + "\n").join("");
    const run = feedText({
      ...meta,
      calls: { asked: calls.length, answered: calls.length, failed: 0 },
      request_list_sha256: sha256(list),
      exit_reason: `every call was made and recorded: ${calls.length} answered, 0 failed on the way`,
    });
    const at = join(dir, "runs", name);
    mkdirSync(at, { recursive: true });
    writeFileSync(join(dir, "lists", `${name}.json`), list);
    writeFileSync(join(at, "tape.jsonl"), tape);
    writeFileSync(join(at, "run.json"), run);
    writeFileSync(join(at, "SHA256SUMS"), `${sha256(run)}  run.json\n${sha256(tape)}  tape.jsonl\n`);
  }
  return dir;
}
