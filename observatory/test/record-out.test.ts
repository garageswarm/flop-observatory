// The recorder's output path. Two points of an outside review, reproduced here with folders of our
// own:
// - DEFECT 5 (low): an --out that is not a folder made runRecord throw ENOTDIR from readdirSync,
//   with the transport left open. Rule: it closes the transport and exits 2.
// - DEFECT 4, ruled not a defect as claimed (--out is the operator's own argument, and the publish
//   workflow confines what is committed), one part kept: the recorder does not follow a symlink at
//   the output path or at its last parent. No root argument is required, and a link further up the
//   path is the operator's own.
// And a source only note of the same review: metadataOf took upper case hex, which the decoder's
// reader does not; both take lower case hex only.
// G11_1 (medium) of an outside check of this branch, reproduced here with folders of our own: with
// two missing folders under a link (link/new/run1), the lstat of the path and of its last parent
// each found nothing, and the recursive mkdir followed the link and made both folders where it
// points. Rule: the recorder makes at most one missing folder, the last one, never a chain; a
// folder above it that does not exist is refused, exit 2. Offline: a fake socket, folders under the
// test's temp folder.
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { feedText } from "../src/feed.js";
import { metadataOf, runRecord } from "../src/record-run.js";
import { REQUESTS_SCHEMA } from "../src/requests.js";
import { EXIT } from "../src/run-command.js";
import type { Transport } from "../src/transport.js";
import { network } from "./helpers/answering.js";

const CLOCK = () => "2026-11-19T12:00:00.000Z";
const H = `0x${"ab".repeat(32)}`;
const LIST = feedText({ schema: REQUESTS_SCHEMA, calls: [{ method: "chain_getBlockHash", params: [7], why: "block 7" }] });

let box: string;
beforeEach(() => {
  box = mkdtempSync(join(tmpdir(), "obs-record-out-"));
});
afterEach(() => {
  rmSync(box, { recursive: true, force: true });
});

/** The live transport over a fake socket, with its closes and its sockets counted. */
function counted(): { t: Transport; closed: () => number; sockets: () => number } {
  const { t: inner, made } = network(() => ({ result: H }));
  let closes = 0;
  const t: Transport = {
    trust: inner.trust,
    label: inner.label,
    rpc: (m, p) => inner.rpc(m, p),
    httpGet: (u) => inner.httpGet(u),
    now: () => inner.now(),
    close: () => {
      closes++;
      inner.close();
    },
  };
  return { t, closed: () => closes, sockets: () => made.length };
}

/** One record run into out, the request list written beside it. */
async function recordInto(out: string, t: Transport) {
  const requests = join(box, "requests.json");
  writeFileSync(requests, LIST);
  return runRecord(t, { requests, out, sourceSha: null, clock: CLOCK });
}

describe("an output path that is not a folder closes the transport and exits 2", () => {
  it("a regular file at --out: refused, closed, nothing sent, the file unchanged", async () => {
    const out = join(box, "out");
    writeFileSync(out, "the operator's file");
    const c = counted();
    const r = await recordInto(out, c.t);
    expect([r.code, r.reason, r.notice]).toEqual([EXIT.usage, `the output folder ${out} is not a folder; a record run writes only into a new or empty one`, null]);
    expect(c.closed()).toBe(1);
    expect(c.sockets()).toBe(0);
    expect(readFileSync(out, "utf8")).toBe("the operator's file");
  });

  it("a path under a regular file: refused, closed, nothing made", async () => {
    writeFileSync(join(box, "file"), "x");
    const out = join(box, "file", "out");
    const c = counted();
    const r = await recordInto(out, c.t);
    expect([r.code, r.reason]).toEqual([EXIT.usage, `the output folder ${out} cannot be used (ENOTDIR)`]);
    expect(c.closed()).toBe(1);
    expect(readFileSync(join(box, "file"), "utf8")).toBe("x");
  });

  it("a new folder that cannot be made, under a link further up that names nothing: refused, closed, nothing made", async () => {
    symlinkSync(join(box, "nowhere"), join(box, "dangling"));
    const out = join(box, "dangling", "a", "b");
    const c = counted();
    const r = await recordInto(out, c.t);
    // The system's code differs by platform (ENOENT on macOS); it is a code, never a throw.
    expect(r.code).toBe(EXIT.usage);
    const head = `the output folder ${out} cannot be used (`;
    expect(r.reason.startsWith(head), r.reason).toBe(true);
    expect(r.reason.slice(head.length)).toMatch(/^E[A-Z]+\)$/);
    expect(c.closed()).toBe(1);
    expect(readdirSync(box).sort()).toEqual(["dangling", "requests.json"]);
  });

  it("HOLDS: a folder that is not empty still exits 2 and closes the transport", async () => {
    const out = join(box, "out");
    mkdirSync(out);
    writeFileSync(join(out, "keep"), "x");
    const c = counted();
    const r = await recordInto(out, c.t);
    expect([r.code, r.reason]).toEqual([EXIT.usage, `the output folder ${out} is not empty; a record run writes only into a new one`]);
    expect(c.closed()).toBe(1);
    expect(readdirSync(out)).toEqual(["keep"]);
  });
});

describe("the recorder does not follow a symlink at the output path or at its last parent", () => {
  it("--out a link to an empty folder: refused with exit 2, nothing written through it", async () => {
    const target = join(box, "elsewhere");
    mkdirSync(target);
    const out = join(box, "out");
    symlinkSync(target, out);
    const c = counted();
    const r = await recordInto(out, c.t);
    expect([r.code, r.reason]).toEqual([EXIT.usage, `the output folder ${out} is a symlink; a record run never writes through one`]);
    expect(c.closed()).toBe(1);
    expect(c.sockets()).toBe(0);
    expect(readdirSync(target)).toEqual([]);
  });

  it("--out a link given with a slash at its end: refused the same, never read as the folder it names", async () => {
    const target = join(box, "elsewhere");
    mkdirSync(target);
    symlinkSync(target, join(box, "out"));
    const out = `${join(box, "out")}/`;
    const r = await recordInto(out, counted().t);
    expect([r.code, r.reason]).toEqual([EXIT.usage, `the output folder ${out} is a symlink; a record run never writes through one`]);
    expect(readdirSync(target)).toEqual([]);
  });

  it("--out a link that names nothing: refused the same, nothing made where it points", async () => {
    const out = join(box, "out");
    symlinkSync(join(box, "nowhere"), out);
    const r = await recordInto(out, counted().t);
    expect([r.code, r.reason]).toEqual([EXIT.usage, `the output folder ${out} is a symlink; a record run never writes through one`]);
    expect(readdirSync(box).sort()).toEqual(["out", "requests.json"]);
  });

  it("--out a new folder whose last parent is a link: refused with exit 2, nothing made through it", async () => {
    const target = join(box, "elsewhere");
    mkdirSync(target);
    symlinkSync(target, join(box, "parent"));
    const out = join(box, "parent", "out");
    const c = counted();
    const r = await recordInto(out, c.t);
    expect([r.code, r.reason]).toEqual([EXIT.usage, `the folder ${join(box, "parent")} that would hold the output folder ${out} is a symlink; a record run never writes through one`]);
    expect(c.closed()).toBe(1);
    expect(readdirSync(target)).toEqual([]);
  });

  it("HOLDS, as ruled: a link further up the path is the operator's own and is followed; the run writes its three files", async () => {
    const target = join(box, "elsewhere");
    mkdirSync(join(target, "parent"), { recursive: true });
    symlinkSync(target, join(box, "up"));
    const out = join(box, "up", "parent", "out");
    const r = await recordInto(out, counted().t);
    expect(r.code).toBe(EXIT.ok);
    expect(readdirSync(join(target, "parent", "out")).sort()).toEqual(["SHA256SUMS", "run.json", "tape.jsonl"]);
  });

  it("HOLDS: a new folder under a real one is written", async () => {
    const out = join(box, "a");
    const r = await recordInto(out, counted().t);
    expect(r.code).toBe(EXIT.ok);
    expect(readdirSync(out).sort()).toEqual(["SHA256SUMS", "run.json", "tape.jsonl"]);
  });
});

describe("the recorder makes at most one missing folder, the last one, never a chain (G11_1)", () => {
  it("G11_1: --out two missing folders under a link (link/new/run1): refused with exit 2, closed, nothing sent, nothing made where the link points", async () => {
    const target = join(box, "elsewhere");
    mkdirSync(target);
    symlinkSync(target, join(box, "link"));
    const out = join(box, "link", "new", "run1");
    const c = counted();
    const r = await recordInto(out, c.t);
    expect([r.code, r.reason, r.notice]).toEqual([EXIT.usage, `the output folder ${out} cannot be used (ENOENT)`, null]);
    expect(c.closed()).toBe(1);
    expect(c.sockets()).toBe(0);
    expect(readdirSync(target)).toEqual([]);
  });

  it("--out missing folders above it under a real folder (b/c/d): refused with exit 2, closed, nothing sent, no folder made", async () => {
    const out = join(box, "b", "c", "d");
    const c = counted();
    const r = await recordInto(out, c.t);
    expect([r.code, r.reason, r.notice]).toEqual([EXIT.usage, `the output folder ${out} cannot be used (ENOENT)`, null]);
    expect(c.closed()).toBe(1);
    expect(c.sockets()).toBe(0);
    expect(readdirSync(box).sort()).toEqual(["requests.json"]);
  });

  it("HOLDS: an empty folder that exists is written into, and no folder is made", async () => {
    const out = join(box, "out");
    mkdirSync(out);
    const r = await recordInto(out, counted().t);
    expect(r.code).toBe(EXIT.ok);
    expect(readdirSync(out).sort()).toEqual(["SHA256SUMS", "run.json", "tape.jsonl"]);
    expect(readdirSync(box).sort()).toEqual(["out", "requests.json"]);
  });
});

describe("metadataOf takes lower case hex only, as the decoder's reader does", () => {
  it("an answer in upper case hex is not read: its bytes and sha256 are null", () => {
    expect(metadataOf(7, { result: "0x6D657461" })).toEqual({ seq: 7, bytes: null, sha256: null });
    expect(metadataOf(7, { result: "0x6d65746A" })).toEqual({ seq: 7, bytes: null, sha256: null });
    expect(metadataOf(7, { result: "0X6d657461" })).toEqual({ seq: 7, bytes: null, sha256: null });
    expect(metadataOf(7, { result: "0x6d657461" })).toMatchObject({ seq: 7, bytes: 4 });
  });
});
