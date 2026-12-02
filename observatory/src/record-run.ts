// One record run: read a reviewed request list (src/requests.ts), make each call once, in order,
// through a transport, and write exactly what was asked and answered into a fresh output folder
// (RULES.md section 8). src/record-bin.ts hands it the network; a test hands it a fake or a tape.
//
// Before anything is sent, the list must be in its written form and every method in it must pass
// the read only guard (src/guard.ts). A list that fails either is refused whole: nothing is read
// from the network. The calls are then made one at a time, on the transport's one socket, through
// the tape code's Recorder (src/tape.ts). A call that failed on the way (a TransportError: an RPC
// error, a time limit, an answer over its limit, a socket that failed) is recorded as its error and
// the run goes on. Anything else (a refusal, a tape that does not match) stops the run.
//
// The output folder holds, and nothing else:
//   tape.jsonl   every request and its answer, in order, in the tape's form; it holds no clock
//                read: the times are run.json's
//   run.json     schema, started and ended, the source revision if given, the endpoint (the
//                transport's: "rpc " and the address it called), the sha256
//                of the request list as it was read, how many calls were asked, answered and
//                failed, and how the run ended
//   SHA256SUMS   the sha256 of the two other files, as sha256sum writes it (src/sums.ts)
//
// How a run ends, in the live run's codes (EXIT in src/run-command.ts):
//   0  every call in the list was made and recorded, answered or failed on the way
//   4  the read only guard or the transport refused a request
//   1  the request list could not be read or was refused, or the run broke
//   2  the command was given wrong flags, or an output path that is not a new or empty folder (a
//      file, a symlink, a path under a file, a folder it cannot make, a folder above it that does
//      not exist), or whose last parent is a symlink; the transport is closed and nothing is sent
import { createHash } from "node:crypto";
import { type Stats, lstatSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { feedText } from "./feed.js";
import { readRegularFile } from "./files.js";
import { ReadOnlyViolation, attemptLog, guardRpc } from "./guard.js";
import { DEVNET_RPC_URL, MAX_STATED_ANSWER_BYTES, offRpcList } from "./net.js";
import { type RequestList, readRequests } from "./requests.js";
import { EXIT, commandText, readFlags, sumsText } from "./run-command.js";
import { Recorder, type TapeAnswer } from "./tape.js";
import { type Transport, TransportError } from "./transport.js";

import { RECORD_SCHEMA } from "./record-format.js";
export { RECORD_SCHEMA } from "./record-format.js";

/**
 * The answer limits a recording states (src/net.ts): state_getMetadata's answer is about 964 KB
 * as hex today, just under the 1 MiB every other call keeps, and a runtime upgrade could pass it.
 */
export const RECORD_ANSWER_LIMITS: ReadonlyMap<string, number> = new Map([["state_getMetadata", MAX_STATED_ANSWER_BYTES]]);

/**
 * The time limits a recording states (src/net.ts): 60 s for state_getMetadata. At the
 * 15 s every other call keeps,
 * REQUEST_TIMEOUT_MS, a metadata call timed out in committed recordings of devnet:
 * research/2026-11-22-direct-expire-timeout-recording/p2-4066929, seq 3 of try-1 and of try-2, and
 * research/2026-11-19-runtime-1014029-recording, seq 18. The live run states none.
 */
export const RECORD_TIME_LIMITS: ReadonlyMap<string, number> = new Map([["state_getMetadata", 60_000]]);

export interface RecordArgs {
  requests: string;
  out: string;
  sourceSha: string | null;
  /** The RPC address the run's transport calls (src/record-bin.ts hands it to src/net-root.ts). */
  rpc: string;
}

/**
 * The flags: --requests <file>, --out <folder>, --source-sha <revision> when known, and --rpc
 * <address> (readFlags). Without --rpc the run calls DEVNET_RPC_URL, as it did before the flag. An
 * address that is not wss or not on the transport's allow list (offRpcList in src/rpc-address.ts, the one
 * list, in source) is refused here, as wrong flags are: the command exits 2 before its transport is
 * made, so no socket is.
 */
export function parseRecordArgs(argv: readonly string[]): RecordArgs | string {
  const got = readFlags(argv, ["--requests", "--out", "--source-sha", "--rpc"], "record");
  if (typeof got === "string") return got;
  const requests = got.get("--requests");
  if (requests === undefined) return "missing --requests";
  const out = got.get("--out");
  if (out === undefined) return "missing --out";
  const rpc = got.get("--rpc") ?? DEVNET_RPC_URL;
  const off = offRpcList(rpc);
  if (off !== null) return `--rpc ${JSON.stringify(rpc)} is not an rpc address the record command may call: ${off}`;
  return { requests, out, sourceSha: got.get("--source-sha") ?? null, rpc };
}

/** What a run takes: the flags but the address, which is its transport's, and a clock. */
export interface RecordOptions extends Omit<RecordArgs, "rpc"> {
  /** The clock for run.json's start and end. */
  clock: () => string;
}

export interface CallCounts {
  asked: number;
  answered: number;
  failed: number;
}

/** What the notice says of one state_getMetadata answer: its decoded bytes' length and sha256. */
export interface MetadataSeen {
  seq: number;
  bytes: number | null;
  sha256: string | null;
}

export interface RecordResult {
  code: number;
  reason: string;
  /** The one line for the run log, in the GitHub Actions notice format, when the folder was written. */
  notice: string | null;
}

/** 0x and lower case hex of whole bytes, the one form the decoder's reader takes (src/scale/reader.ts). */
const HEX_BYTES = /^0x(?:[0-9a-f]{2})*$/;

/** The decoded bytes of a metadata answer, by length and sha256; null for an answer that is not 0x and whole lower case hex bytes. */
export function metadataOf(seq: number, answer: TapeAnswer): MetadataSeen {
  if (!("result" in answer) || typeof answer.result !== "string" || !HEX_BYTES.test(answer.result)) return { seq, bytes: null, sha256: null };
  const bytes = Buffer.from(answer.result.slice(2), "hex");
  return { seq, bytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") };
}

/** The notice line: the counts, the list's hash, and what each metadata answer holds. */
export function recordNotice(calls: CallCounts, listSha: string | null, metadata: readonly MetadataSeen[]): string {
  const line = JSON.stringify({ asked: calls.asked, answered: calls.answered, failed: calls.failed, request_list_sha256: listSha, metadata });
  return `::notice title=recording::${commandText(line)}`;
}

/** The reason an error gives. */
const messageOf = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** The system's code of a failed file call, for a refusal's words. */
const codeOf = (e: unknown): string => (e instanceof Error && "code" in e && typeof e.code === "string" ? e.code : "unknown error");

/** The entry at a path, a link at its end never followed: null when there is none, else why it cannot be used. */
function entryAt(path: string): Stats | null | string {
  try {
    return lstatSync(path);
  } catch (e) {
    return codeOf(e) === "ENOENT" ? null : `cannot be used (${codeOf(e)})`;
  }
}

/**
 * Makes the output folder ready, new or empty, or says why it cannot be used. A symlink at the path
 * itself or at its last parent is never followed: each is read by lstat, after resolve has dropped a
 * slash at the end, which would follow it. It makes at most one folder, the output folder itself, by
 * one mkdir that is not recursive: a folder above it that does not exist is refused by the system
 * (ENOENT) and never made, so a link further up cannot carry a chain of new folders outside it
 * (G11_1). A link further up the path, to folders that exist, is the operator's own. What is there
 * could still change between this and the writes: the check narrows that, and cannot close it
 * without folder handles, which Node does not offer.
 */
export function readyOutFolder(out: string): string | null {
  const at = resolve(out);
  const here = entryAt(at);
  if (typeof here === "string") return `the output folder ${out} ${here}`;
  if (here !== null) {
    if (here.isSymbolicLink()) return `the output folder ${out} is a symlink; a record run never writes through one`;
    if (!here.isDirectory()) return `the output folder ${out} is not a folder; a record run writes only into a new or empty one`;
  }
  const parent = dirname(at);
  const up = entryAt(parent);
  if (typeof up === "string") return `the folder ${parent} that would hold the output folder ${out} ${up}`;
  if (up !== null && up.isSymbolicLink()) return `the folder ${parent} that would hold the output folder ${out} is a symlink; a record run never writes through one`;
  try {
    if (here !== null && readdirSync(at).length > 0) return `the output folder ${out} is not empty; a record run writes only into a new one`;
    if (here === null) mkdirSync(at);
  } catch (e) {
    return `the output folder ${out} cannot be used (${codeOf(e)})`;
  }
  return null;
}

export async function runRecord(transport: Transport, o: RecordOptions): Promise<RecordResult> {
  const unusable = readyOutFolder(o.out);
  if (unusable !== null) {
    transport.close();
    return { code: EXIT.usage, reason: unusable, notice: null };
  }
  const startedAt = o.clock();
  const before = attemptLog().length;
  const recorder = new Recorder(transport);
  const calls: CallCounts = { asked: 0, answered: 0, failed: 0 };
  const metadata: MetadataSeen[] = [];
  let listSha: string | null = null;
  let unread: string | null = null;
  let refusedList: string | null = null;
  let guarded = false;
  let broke: string | null = null;
  try {
    let list: RequestList | string;
    try {
      const bytes = readRegularFile(o.requests);
      listSha = createHash("sha256").update(bytes).digest("hex");
      list = readRequests(bytes);
    } catch (e) {
      unread = messageOf(e);
      list = "";
    }
    if (typeof list === "string") {
      if (unread === null) refusedList = list;
    } else {
      calls.asked = list.calls.length;
      // Every method through the guard before anything is sent. Each refusal is recorded.
      for (const c of list.calls) {
        try {
          guardRpc(c.method);
        } catch (e) {
          if (!(e instanceof ReadOnlyViolation)) throw e;
        }
      }
      guarded = attemptLog().length === before;
      if (guarded) {
        for (const [seq, c] of list.calls.entries()) {
          try {
            const result = await recorder.rpc(c.method, c.params);
            calls.answered++;
            if (c.method === "state_getMetadata") metadata.push(metadataOf(seq, { result }));
          } catch (e) {
            if (!(e instanceof TransportError)) throw e;
            calls.failed++;
            if (c.method === "state_getMetadata") metadata.push(metadataOf(seq, { error: e.message }));
          }
        }
      }
    }
  } catch (e) {
    broke = messageOf(e);
  } finally {
    recorder.close();
  }
  const refused = attemptLog().slice(before);
  const said = refused.map((a) => `${a.kind} ${a.what}`).join("; ");
  let code: number;
  let reason: string;
  if (unread !== null) {
    code = EXIT.crashed;
    reason = `the request list could not be read: ${unread}`;
  } else if (refusedList !== null) {
    code = EXIT.crashed;
    reason = `the request list was refused, so nothing was read: ${refusedList}`;
  } else if (refused.length > 0) {
    code = EXIT.refused;
    reason = `${guarded ? "refused" : "refused before anything was sent"}: ${said}`;
  } else if (broke !== null) {
    code = EXIT.crashed;
    reason = `the run broke: ${broke}`;
  } else {
    code = EXIT.ok;
    reason = `every call was made and recorded: ${calls.answered} answered, ${calls.failed} failed on the way`;
  }
  writeFileSync(join(o.out, "tape.jsonl"), recorder.text());
  writeFileSync(
    join(o.out, "run.json"),
    feedText({
      schema: RECORD_SCHEMA,
      started_at: startedAt,
      ended_at: o.clock(),
      source_sha: o.sourceSha,
      endpoint: transport.label,
      request_list_sha256: listSha,
      calls,
      exit_code: code,
      exit_reason: reason,
    }),
  );
  writeFileSync(join(o.out, "SHA256SUMS"), sumsText(o.out));
  return { code, reason, notice: recordNotice(calls, listSha, metadata) };
}
