// The facts of what a recording answered: they are given the recording's files, and this module reads
// no file of its own. It loads test/helpers/recorded.ts, for the LastRuntimeUpgrade key and hexBytes,
// and recorded.ts reads fixtures/recording-20261111160917-3c228907aa129a01/requests.json at load
// (RSPLIT-2); nothing this module loads reads anything in the research folder. Split out of the one
// reader of what a recording answered, which keeps the readers of the recordings committed
// as research evidence and asks this module for the facts. A test that reads only fixtures gets the
// facts from here without loading those readers.
//
// factsOf gives a recording's four facts from its answered calls, each found by what was asked and
// never by its seq: the metadata, found by its sha256; the genesis, the answer to
// chain_getBlockHash [0]; a LastRuntimeUpgrade read at a block hash, found by its bytes; and the
// runtime version at a block hash. A failed call is unknown: answeredOf leaves it out, and no fact
// comes from it. A call answered twice with different results gives no fact by any door: the answer
// to it, a metadata found by its sha256 or its place, and a LastRuntimeUpgrade found by its bytes all
// refuse, naming the two answers.
//
// judgeTries reads tries of the recorder from their own files alone, and gives the facts of every
// named try's answered calls together: one try may answer the genesis and another the
// metadata.
//
// One node's answers: evidence for building the decoder, never proof of chain state (RULES.md
// section 8).
import { createHash } from "node:crypto";
import { RECORDING_FILES, type RecordedCall, judgeRecording } from "../../src/recording.js";
import { canonicalJson } from "../../src/store.js";
import { LAST_RUNTIME_UPGRADE_KEY, hexBytes } from "./recorded.js";

/** One call that was answered: the tape it is on, by its path in the recording, its seq there, what was asked and the answer's result. */
export interface AnsweredCall {
  tape: string;
  seq: number;
  method: string;
  params: readonly unknown[];
  result: unknown;
}

/** The facts of one recording, each by what was asked. */
export interface RecordedFacts {
  /** The recording, by its folder's name. */
  recording: string;
  /** Every answered call, in the recording's order. */
  answered: readonly AnsweredCall[];
  /** The answer to chain_getBlockHash [0]: the genesis of the chain the node answered for. */
  genesis: string;
  /** The one answer to a call, by its method and params; undefined when no answered call asked it. Throws when two answers to it differ. */
  answerTo: (method: string, params: readonly unknown[]) => unknown;
  /** A metadata the recording holds, found by the sha256 of its bytes; never by the block it was read at. Throws when a call that answered it answered twice, differently. */
  metadataBySha: (sha: string) => Uint8Array | undefined;
  /** Where the recording holds a metadata of that sha256: its tape, its seq there and the block hash asked. Throws when a call that answered it answered twice, differently. */
  metadataPlace: (sha: string) => { tape: string; seq: number; at: unknown } | undefined;
  /** The runtime version answered at a block hash. */
  versionAt: (hash: string) => unknown;
  /** System.LastRuntimeUpgrade answered at a block hash, as bytes. */
  upgradeAt: (hash: string) => Uint8Array | undefined;
  /** A LastRuntimeUpgrade record of these bytes, when the recording read one at a block hash; never by the block it was read at. Throws when a call that read it answered twice, differently. */
  upgradeRecord: (hex: string) => Uint8Array | undefined;
}

const sha256 = (b: Uint8Array | string) => createHash("sha256").update(b).digest("hex");
const where = (c: AnsweredCall) => `${c.tape} seq ${c.seq}`;

/** The calls of a judged tape that were answered, each with that tape and its seq: a failed call is left out. */
export const answeredOf = (tape: string, calls: readonly RecordedCall[]): AnsweredCall[] =>
  calls.flatMap((c, seq) => ("result" in c.answer ? [{ tape, seq, method: c.method, params: c.params, result: c.answer.result }] : []));

/** The facts of a recording from its answered calls. Throws when it answered no genesis, or a metadata that is not bytes. */
export function factsOf(recording: string, answered: readonly AnsweredCall[]): RecordedFacts {
  const asked = (method: string, params: readonly unknown[]) => `${method} ${canonicalJson(params)}`;
  const byCall = new Map<string, AnsweredCall[]>();
  for (const c of answered) {
    const key = asked(c.method, c.params);
    byCall.set(key, [...(byCall.get(key) ?? []), c]);
  }
  /** Every answer to one call, by what was asked. Throws when two of them differ: a call so answered gives no fact, by any door (R1). */
  const answersTo = (key: string): AnsweredCall[] => {
    const found = byCall.get(key) ?? [];
    const first = found[0];
    const other = found.find((c) => canonicalJson(c.result) !== canonicalJson(first?.result));
    if (first !== undefined && other !== undefined) throw new Error(`${recording} answered ${key} twice, differently (${where(first)} and ${where(other)})`);
    return found;
  };
  const answerTo = (method: string, params: readonly unknown[]): unknown => answersTo(asked(method, params))[0]?.result;
  const genesis = answerTo("chain_getBlockHash", [0]);
  if (genesis === undefined) throw new Error(`${recording} answered no chain_getBlockHash [0]: it names no chain`);
  if (typeof genesis !== "string") throw new Error(`${recording} answered chain_getBlockHash [0] with no text: it names no chain`);
  const metadata = new Map<string, { tape: string; seq: number; at: unknown; bytes: Uint8Array; key: string }[]>();
  for (const c of answered) {
    if (c.method !== "state_getMetadata") continue;
    if (typeof c.result !== "string") throw new Error(`${recording} answers metadata that is not bytes at ${where(c)}`);
    const bytes = hexBytes(c.result);
    const sha = sha256(bytes);
    metadata.set(sha, [...(metadata.get(sha) ?? []), { tape: c.tape, seq: c.seq, at: c.params.at(0), bytes, key: asked(c.method, c.params) }]);
  }
  /** The last answer that holds a metadata of that sha256. Throws when a call that answered it answered twice, differently. */
  const metadataOf = (sha: string) => {
    const found = metadata.get(sha) ?? [];
    for (const m of found) answersTo(m.key);
    return found.at(-1);
  };
  const bytesOf = (v: unknown, what: string): Uint8Array | undefined => {
    if (v === undefined) return undefined;
    if (typeof v !== "string") throw new Error(`${recording} answers ${what} that is not bytes`);
    return hexBytes(v);
  };
  return {
    recording,
    answered,
    genesis,
    answerTo,
    metadataBySha: (sha) => metadataOf(sha)?.bytes,
    metadataPlace: (sha) => {
      const m = metadataOf(sha);
      return m === undefined ? undefined : { tape: m.tape, seq: m.seq, at: m.at };
    },
    versionAt: (hash) => answerTo("state_getRuntimeVersion", [hash]),
    upgradeAt: (hash) => bytesOf(answerTo("state_getStorage", [LAST_RUNTIME_UPGRADE_KEY, hash]), `a LastRuntimeUpgrade at ${hash}`),
    upgradeRecord: (hex) => {
      const reads = answered.filter((c) => c.method === "state_getStorage" && c.params.length === 2 && c.params[0] === LAST_RUNTIME_UPGRADE_KEY && c.result === hex);
      for (const r of reads) answersTo(asked(r.method, r.params));
      const read = reads[0];
      return read === undefined ? undefined : bytesOf(read.result, `a LastRuntimeUpgrade at ${where(read)}`);
    },
  };
}

/** The one file of a folder of tries beside its tries. */
const TRIES_README = "README.md";

/**
 * Tries of the recorder, judged from their own files: the folder's files by their paths in it, and the
 * tries named, each by its folder. Throws, naming it, when a file is not the README or one of the
 * three files the recorder wrote in a named try (RECORDING_FILES and SHA256SUMS), and when a named try
 * is not usable by judgeRecording on its own files (its sums, its run and its tape), and when the named
 * tries' run.json do not all name one endpoint: facts merged from two endpoints would read
 * two chains' answers as one chain's. With no request lists, as for the recording of 2026-11-19, each
 * try is judged on its own files alone. With requests, the text of each try's own request list by the
 * try's folder, each try is judged with its list too (step 5 of judgeRecording): the list must be the
 * one its run.json names by sha256 and the tape must hold exactly its calls, in order, so a tape
 * paired with another try's list is refused though its own sums hold (the testnet boundary of
 * 1014039 and its stable witness).
 * The facts are those of every named try's answered calls, together, through factsOf: one try may
 * answer the genesis and another the metadata.
 */
export function judgeTries(recording: string, files: Readonly<Record<string, string>>, tries: readonly string[], requests?: (at: string) => string) {
  const written = [...RECORDING_FILES, "SHA256SUMS"] as readonly string[];
  for (const name of Object.keys(files)) {
    if (name === TRIES_README) continue;
    const at = tries.find((t) => name.startsWith(`${t}/`));
    if (at === undefined || !written.includes(name.slice(at.length + 1))) throw new Error(`${name} is not the README or a file the recorder wrote in a try of ${recording}`);
  }
  const judged = tries.map((at) => {
    const own = Object.fromEntries(Object.entries(files).filter(([name]) => name.startsWith(`${at}/`)).map(([name, text]) => [name.slice(at.length + 1), text]));
    const j = judgeRecording(own, requests?.(at));
    if (j.usable) return { at, run: j.run, calls: j.calls };
    throw new Error(`${at} is not usable: ${j.refused.join("; ")}`);
  });
  if (new Set(judged.map((j) => j.run.endpoint)).size > 1) {
    throw new Error(`the tries of ${recording} were not all asked of one endpoint: ${judged.map((j) => `${j.at} of ${JSON.stringify(j.run.endpoint)}`).join(", ")}`);
  }
  return { tries: judged, facts: factsOf(recording, judged.flatMap((j) => answeredOf(`${j.at}/tape.jsonl`, j.calls))) };
}
