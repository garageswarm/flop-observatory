import { describe, expect, it } from "vitest";
import { feedText } from "../src/feed.js";
import { readRequests, REQUESTS_SCHEMA } from "../src/requests.js";
import { calls, endpoint, line, list, sealed, tape } from "./recording-reader-fixture.js";
import { readAnsweredRecording as readStrict } from "../src/recording.js";

describe("strict recording rules", () => {
  const attempt = "attempt-1";

  it("requires the digest of the original list", () => {
    const files = sealed(tape, { request_list_sha256: "0".repeat(64) });
    expect(readStrict(files, list, endpoint, attempt)).toEqual({
      usable: false, refused: ["run.json names another request list"],
    });
  });

  it("requires the digest of the presented tape", () => {
    const files = { ...sealed(), "tape.jsonl": tape.replace("null", "true") };
    expect(readStrict(files, list, endpoint, attempt)).toEqual({
      usable: false, refused: ["tape.jsonl differs from SHA256SUMS"],
    });
  });

  it("recounts answered calls", () => {
    const files = sealed(tape, { calls: { asked: 2, answered: 1, failed: 1 } });
    expect(readStrict(files, list, endpoint, attempt)).toEqual({
      usable: false, refused: ["run.json says 1 answered and 1 failed of 2, the tape holds 2 and 0 of 2"],
    });
  });

  it("compares the caller's expected endpoint", () => {
    expect(readStrict(sealed(), list, "rpc wss://testnet.flop.network", attempt)).toEqual({
      usable: false, refused: ["run.json endpoint differs from expected endpoint"],
    });
  });

  it("refuses a sealed swap of two distinct calls", () => {
    const distinct = [calls[0]!, {method:"chain_getBlock", params:[], why:"block"}];
    const text = feedText({schema:REQUESTS_SCHEMA, calls:distinct});
    const requests = readRequests(new TextEncoder().encode(text));
    if (typeof requests === "string") throw Error(requests);
    const run = { request_list_sha256: requests.sha256 };
    const swapped = tape.replace(line, line.replace("chain_getHeader", "chain_getBlock"));
    const correct = tape.replace('"method":"chain_getHeader","params":[]},"seq":1',
                                 '"method":"chain_getBlock","params":[]},"seq":1');
    expect(readStrict(sealed(correct, run), text, endpoint, attempt).usable).toBe(true);
    expect(readStrict(sealed(swapped, run), text, endpoint, attempt)).toEqual({
      usable: false, refused: ["tape.jsonl call 0 is not call 0 of the request list",
                               "tape.jsonl call 1 is not call 1 of the request list"],
    });
  });

  it.each([0, 1])("refuses an RPC error at position %i", (seq) => {
    const lines = tape.split("\n");
    lines[seq + 1] = lines[seq + 1]!.replace('"result":null', '"error":"unavailable"');
    const files = sealed(lines.join("\n"), { calls: { asked: 2, answered: 1, failed: 1 } });
    expect(readStrict(files, list, endpoint, attempt)).toEqual({
      usable: false, refused: [`tape.jsonl call ${seq} failed`],
    });
  });

  it("returns witnesses from the very snapshot it judged", () => {
    let reads = 0;
    const files = { ...sealed(), get "tape.jsonl"() { return ++reads === 1 ? tape : ""; } };
    expect(readStrict(files, list, endpoint, attempt)).toMatchObject({
      usable: true, calls: [{lineText:line}, {lineText:line.replace('"seq":0','"seq":1')}],
    });
    expect(reads).toBe(1);
  });

  it("requires a text attempt label at the JavaScript boundary", () => {
    // @ts-expect-error Exercise a JavaScript caller.
    expect(readStrict(sealed(), list, endpoint, 7)).toEqual({
      usable: false, refused: ["the attempt name must be text"],
    });
  });
});
