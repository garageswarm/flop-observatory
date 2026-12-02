// The recorded testnet upgrade boundary of flop-testnet 1014039: fixtures/testnet-1014039-boundary-try-1, 64 one call recordings of testnet's node, each
// its numbered request list NN.json beside its numbered folder NN/ of the three files the recorder
// wrote (run.json, tape.jsonl, SHA256SUMS), and boundary.json, an index that says where the witnesses
// are. Copied byte for byte as the recordings were delivered: a recording is evidence, never code. Each run is
// judged by src/recording.ts judgeRecording with its own request list (judgeTries with a list for each
// try), so a tape paired with another call's list is refused though its own sums hold. The index is
// never a source: the tests hold each of its claims to the numbered answers. Those tests
// (test/runtime-testnet-1014039.test.ts) are not in this repository, and no test here imports this helper,
// so in this tree nothing holds those claims (MISSING.md at the top of the tree). One node's answers:
// evidence for building the decoder, never proof of chain state (RULES.md section 8).
import { readFileSync, readdirSync } from "node:fs";
import { type AnsweredCall, type RecordedFacts, judgeTries } from "./answered-facts.js";
import { headerHash } from "./header-hash.js";
import { hexBytes } from "./recorded.js";

/** The boundary fixture, by its folder's name under fixtures/. */
export const BOUNDARY_RECORDING = "testnet-1014039-boundary-try-1";
/** The index beside the numbered calls. */
export const BOUNDARY_INDEX = "boundary.json";
const FOLDER = new URL(`../../fixtures/${BOUNDARY_RECORDING}/`, import.meta.url);

/** A file of the boundary fixture, by its path in the folder, as text. */
export const boundaryText = (name: string): string => readFileSync(new URL(name, FOLDER), "utf8");

/** The boundary fixture's files: each numbered try's own files by path, each try's request list by the try, and the index. */
export interface BoundaryFiles {
  /** The numbered tries, by their folders, in order. */
  tries: string[];
  /** The files the recorder wrote, by their paths in the folder (NN/run.json and so on). */
  files: Record<string, string>;
  /** Each try's request list text, NN.json, by the try. */
  lists: Record<string, string>;
  /** The text of boundary.json. */
  index: string;
}

/**
 * The committed files of the boundary fixture. Throws, naming it, when the folder holds a folder that
 * is not two digits, or a file that is neither the index nor the request list of one of its tries.
 * Every file of a try's folder is read, so judgeTries refuses a file the recorder did not write.
 */
export function boundaryFiles(): BoundaryFiles {
  const entries = readdirSync(FOLDER, { withFileTypes: true });
  const tries = entries.filter((d) => d.isDirectory()).map((d) => d.name).sort();
  for (const t of tries) if (!/^[0-9]{2}$/.test(t)) throw new Error(`${BOUNDARY_RECORDING}/${t} is not a numbered try`);
  for (const d of entries.filter((x) => !x.isDirectory())) {
    if (d.name !== BOUNDARY_INDEX && !tries.some((t) => d.name === `${t}.json`)) throw new Error(`${BOUNDARY_RECORDING}/${d.name} is neither the index nor the request list of a try`);
  }
  const files: Record<string, string> = {};
  for (const t of tries) for (const f of readdirSync(new URL(`${t}/`, FOLDER))) files[`${t}/${f}`] = boundaryText(`${t}/${f}`);
  const lists = Object.fromEntries(tries.map((t) => [t, boundaryText(`${t}.json`)]));
  return { tries, files, lists, index: boundaryText(BOUNDARY_INDEX) };
}

/**
 * The boundary judged from files given: each try by judgeRecording on its own three files and with
 * its own request list. Throws judgeTries' refusal, and when a try has no list.
 */
export function judgeBoundary(b: Pick<BoundaryFiles, "tries" | "files" | "lists">) {
  return judgeTries(BOUNDARY_RECORDING, b.files, b.tries, (at) => {
    const list = b.lists[at];
    if (list === undefined) throw new Error(`${BOUNDARY_RECORDING}/${at} has no request list`);
    return list;
  });
}

/** The boundary fixture judged from its committed files. Throws when it does not hold. */
export const recordedBoundary = () => judgeBoundary(boundaryFiles());

/**
 * The metadata a block was executed with, and the hash it was asked at: the answer to
 * state_getMetadata at the block's parent, the parent hash the block's own header answers. Never the
 * metadata answered at the block itself, which is the state after it and so for the next block: at
 * the carrier of an upgrade that is the new runtime's, while the carrier executed the old one.
 * Undefined when the recording holds no header of the block or no metadata at its parent: unknown.
 */
export function executingMetadata(facts: RecordedFacts, hash: string): { at: string; bytes: Uint8Array } | undefined {
  const parent = (facts.answerTo("chain_getHeader", [hash]) as { parentHash?: unknown } | undefined)?.parentHash;
  if (typeof parent !== "string") return undefined;
  const at = parent;
  const answer = facts.answerTo("state_getMetadata", [at]);
  return typeof answer === "string" ? { at, bytes: hexBytes(answer) } : undefined;
}

/**
 * The body of a block a recording holds: the answer to chain_getBlock [hash], taken only when its
 * header hashes to that hash (headerHash). Undefined when no answered call asked it: the body is
 * unknown, never empty. Throws, naming the hash, when an answer claims to be that block's body and
 * its header is another block's, so an invented body is never read as the block's. Its extrinsics
 * are not held to the header's extrinsics root here.
 */
export function bodyAt(answered: readonly AnsweredCall[], hash: string): unknown {
  const found = answered.filter((c) => c.method === "chain_getBlock" && c.params.length === 1 && c.params[0] === hash);
  if (found.length === 0) return undefined;
  for (const c of found) {
    const header = (c.result as { block?: { header?: unknown } } | null)?.block?.header;
    let hashed: string;
    try {
      hashed = headerHash(header);
    } catch (e) {
      throw new Error(`the body answered for ${hash} at ${c.tape} seq ${c.seq} has no header: ${e instanceof Error ? e.message : String(e)}`);
    }
    if (hashed !== hash) throw new Error(`the body answered for ${hash} at ${c.tape} seq ${c.seq} has the header of ${hashed}`);
  }
  return found[0]?.result;
}
