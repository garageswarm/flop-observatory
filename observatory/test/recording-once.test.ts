// judgeRecording copies each file's text once and hashes and parses that same copy (DEFECT 6 of an
// outside review, ruled low: it needs a hostile getter inside our own process; reproduced here with
// a getter of our own). It read
// each file through own() for every sum it checked, then once more to parse it, so a text that
// changed between reads could pass SHA256SUMS as one text and be parsed as another. Offline.
import { describe, expect, it } from "vitest";
import { feedText } from "../src/feed.js";
import { DEVNET_RPC_URL } from "../src/net.js";
import { RECORD_SCHEMA } from "../src/record-run.js";
import { RECORDING_FILES, judgeRecording } from "../src/recording.js";
import { canonicalJson } from "../src/store.js";
import { sumsOf } from "../src/sums.js";
import { TAPE_SCHEMA } from "../src/tape.js";

const H = `0x${"cd".repeat(32)}`;
/** A tape of one chain_getHeader call answered with this result. */
const tapeOf = (result: unknown): string =>
  [canonicalJson({ schema: TAPE_SCHEMA }), canonicalJson({ answer: { result }, request: { kind: "rpc", method: "chain_getHeader", params: [H] }, seq: 0 })].map((l) => `${l}\n`).join("");

const HONEST = tapeOf("the header the node answered");
const TAMPERED = tapeOf("another header");
const RUN = feedText({
  schema: RECORD_SCHEMA,
  started_at: "2026-11-19T12:00:00.000Z",
  ended_at: "2026-11-19T12:00:01.000Z",
  source_sha: null,
  endpoint: `rpc ${DEVNET_RPC_URL}`,
  request_list_sha256: "ab".repeat(32),
  calls: { asked: 1, answered: 1, failed: 0 },
  exit_code: 0,
  exit_reason: "every call was made and recorded: 1 answered, 0 failed on the way",
});
const SUMS = sumsOf(RECORDING_FILES.map((n) => [n, n === "run.json" ? RUN : HONEST] as const));
const PLAIN: Record<string, string> = { "run.json": RUN, "tape.jsonl": HONEST, SHA256SUMS: SUMS };

/** The files with each read of every file counted, the tape's text honest for its first `honest` reads and tampered after. */
function counted(honest: number): { files: Record<string, string>; reads: Map<string, number> } {
  const reads = new Map<string, number>();
  const files = {} as Record<string, string>;
  for (const [name, text] of Object.entries(PLAIN)) {
    Object.defineProperty(files, name, {
      enumerable: true,
      get() {
        const n = (reads.get(name) ?? 0) + 1;
        reads.set(name, n);
        return name === "tape.jsonl" && n > honest ? TAMPERED : text;
      },
    });
  }
  return { files, reads };
}

describe("judgeRecording reads each file's text once, and judges that one copy", () => {
  it("the honest recording is usable, and the tampered text does not match its sums", () => {
    expect(judgeRecording(PLAIN)).toMatchObject({ usable: true, calls: [{ answer: { result: "the header the node answered" } }] });
    expect(judgeRecording({ ...PLAIN, "tape.jsonl": TAMPERED })).toEqual({ usable: false, refused: ["tape.jsonl differs from SHA256SUMS"] });
  });

  it("each file is read exactly once", () => {
    const { files, reads } = counted(Number.POSITIVE_INFINITY);
    expect(judgeRecording(files)).toEqual(judgeRecording(PLAIN));
    expect(Object.fromEntries(reads)).toEqual({ "run.json": 1, "tape.jsonl": 1, SHA256SUMS: 1 });
  });

  it("a text that changes after the sums were checked is never the one parsed: the judgement is of the text that was summed", () => {
    // On 3bd0bc1 the tape was read 8 times to check the sums and a ninth time to parse it.
    for (const honest of [1, 2, 8]) {
      const { files } = counted(honest);
      expect(judgeRecording(files), `${honest}`).toEqual(judgeRecording(PLAIN));
    }
  });
});
