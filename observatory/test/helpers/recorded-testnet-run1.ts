// The stable witness of flop-testnet 1014039: fixtures/testnet-1014039-run1, five recordings made of
// testnet's node with the observatory's recorder, each its request list lists/<name>.json and its
// run runs/<name>/ of the three files the recorder wrote, copied byte for byte from their evidence
// folder. Each run is judged by src/recording.ts judgeRecording with its
// own list (judgeTries with a list for each run), and then the runs are joined, each join named:
//
//   anchor 0 and 1       chain_getBlockHash [0] gives the genesis, chain_getFinalizedHead [] gives H;
//   anchor 2 and 3       system_chain and system_properties, for provenance only;
//   runtime 0            chain_getHeader [H]: the header, held to H by its own hash (header), its number
//                        and its parent hash P;
//   boundary 0           chain_getBlockHash [the header's number] must answer H (canonical);
//   runtime 1, boundary 1  state_getRuntimeVersion at H and at P, each its own spec name, spec version
//                        and transaction version; equal here (versions);
//   runtime 2            System.LastRuntimeUpgrade at H, the record of the runtime that executed H;
//   metadata 0, parent-metadata 0  state_getMetadata at H and at P (parent): the bytes are equal
//                        (stability), and the bytes that pin H are P's (executing).
//
// A run is read by its name and the seq of its call, the request held to the list's call at that seq
// by the judge, never found by its answer. Since the review of 1014039 (R39-1) each read is held
// too to the method its join names, and anchor 1 to its empty params, since a list and its tape
// changed together pass the judge. A join that fails throws, its name first. One node's
// answers: evidence for building the decoder, never proof of chain state (RULES.md section 8).
import { readFileSync, readdirSync } from "node:fs";
import type { RecordedCall } from "../../src/recording.js";
import { judgeTries } from "./answered-facts.js";
import { headerHash, headerNumber } from "./header-hash.js";
import { LAST_RUNTIME_UPGRADE_KEY, hexBytes } from "./recorded.js";

/** The stable witness fixture, by its folder's name under fixtures/. */
export const RUN1_RECORDING = "testnet-1014039-run1";
/** Its five runs, by name, in the order they ran. */
export const RUN1_RUNS: readonly string[] = Object.freeze(["anchor", "runtime", "metadata", "boundary", "parent-metadata"]);
const FOLDER = new URL(`../../fixtures/${RUN1_RECORDING}/`, import.meta.url);
const RUN_FILES = ["SHA256SUMS", "run.json", "tape.jsonl"];

/** Every file of the stable witness fixture, by its path in the folder, as text. Throws on a file that is not a run's list or one of its three files. */
export function run1Files(): Record<string, string> {
  const files: Record<string, string> = {};
  const top = readdirSync(FOLDER).sort();
  if (top.join(" ") !== "lists runs") throw new Error(`${RUN1_RECORDING} holds ${top.join(", ")}, not lists and runs`);
  const lists = readdirSync(new URL("lists/", FOLDER)).sort();
  const runs = readdirSync(new URL("runs/", FOLDER)).sort();
  const names = [...RUN1_RUNS].sort();
  if (lists.join(" ") !== names.map((n) => `${n}.json`).join(" ")) throw new Error(`${RUN1_RECORDING}/lists holds ${lists.join(", ")}`);
  if (runs.join(" ") !== names.join(" ")) throw new Error(`${RUN1_RECORDING}/runs holds ${runs.join(", ")}`);
  for (const n of RUN1_RUNS) {
    files[`lists/${n}.json`] = readFileSync(new URL(`lists/${n}.json`, FOLDER), "utf8");
    const own = readdirSync(new URL(`runs/${n}/`, FOLDER)).sort();
    if (own.join(" ") !== RUN_FILES.join(" ")) throw new Error(`${RUN1_RECORDING}/runs/${n} holds ${own.join(", ")}`);
    for (const f of own) files[`runs/${n}/${f}`] = readFileSync(new URL(`runs/${n}/${f}`, FOLDER), "utf8");
  }
  return files;
}

/** The five runs judged from files given, each with its own list. Throws judgeTries' refusal, and when a run has no list. */
export function judgeRun1(files: Readonly<Record<string, string>>) {
  const runs = Object.fromEntries(Object.entries(files).filter(([name]) => name.startsWith("runs/")));
  return judgeTries(RUN1_RECORDING, runs, RUN1_RUNS.map((n) => `runs/${n}`), (at) => {
    const list = files[`lists/${at.slice("runs/".length)}.json`];
    if (list === undefined) throw new Error(`${RUN1_RECORDING}/${at} has no request list`);
    return list;
  });
}

/** One runtime version as the stable witness reads it: the three fields the joins use. */
export interface WitnessVersion {
  specName: unknown;
  specVersion: unknown;
  transactionVersion: unknown;
}

/** What the stable witness gives once every join holds. */
export interface StableWitness {
  judged: ReturnType<typeof judgeRun1>;
  /** anchor 0: the genesis. */
  genesis: string;
  /** anchor 1: the finalized head, H. */
  head: string;
  /** anchor 2 and 3, for provenance. */
  chain: unknown;
  properties: unknown;
  /** runtime 0: the header at H, its number and its parent hash P. */
  header: unknown;
  height: number;
  parent: string;
  /** runtime 1 and boundary 1: the version answered at H and at P. */
  childVersion: WitnessVersion;
  parentVersion: WitnessVersion;
  /** runtime 2: System.LastRuntimeUpgrade at H, the record of the runtime that executed H. */
  lastRuntimeUpgrade: Uint8Array;
  /** metadata 0: the metadata answered at H. */
  childMetadata: { at: string; bytes: Uint8Array };
  /** The metadata that pins H: the one answered at its parent. */
  executing: { at: string; bytes: Uint8Array };
}

const sameBytes = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((x, i) => x === b[i]);
const versionOf = (v: unknown): WitnessVersion => {
  const r = (v ?? {}) as Record<string, unknown>;
  return { specName: r.specName, specVersion: r.specVersion, transactionVersion: r.transactionVersion };
};

/** The stable witness from files given: judged, then joined. Throws the judge's refusal, or the first join that does not hold, by its name. */
export function stableWitness(files: Readonly<Record<string, string>>): StableWitness {
  const judged = judgeRun1(files);
  const call = (run: string, seq: number): RecordedCall & { answer: { result: unknown } } => {
    const c = judged.tries.find((t) => t.at === `runs/${run}`)?.calls.at(seq);
    if (c === undefined || !("result" in c.answer)) throw new Error(`answered: ${run} ${seq} holds no answered call`);
    return c as RecordedCall & { answer: { result: unknown } };
  };
  const fail = (join: string, why: string): never => {
    throw new Error(`${join}: ${why}`);
  };
  // Each read a join takes a value from is held to the method that join names (R39-1, review of
  // 1014039): the judge holds a tape to its list, but a list and tape changed together pass it.
  const METHODS: Readonly<Record<string, readonly [join: string, method: string]>> = {
    "anchor 0": ["genesis", "chain_getBlockHash"],
    "anchor 1": ["head", "chain_getFinalizedHead"],
    "anchor 2": ["provenance", "system_chain"],
    "anchor 3": ["provenance", "system_properties"],
    "runtime 0": ["header", "chain_getHeader"],
    "boundary 0": ["canonical", "chain_getBlockHash"],
    "runtime 1": ["child", "state_getRuntimeVersion"],
    "runtime 2": ["child", "state_getStorage"],
    "metadata 0": ["child", "state_getMetadata"],
    "boundary 1": ["parent", "state_getRuntimeVersion"],
    "parent-metadata 0": ["parent", "state_getMetadata"],
  };
  for (const [at, [join, method]] of Object.entries(METHODS)) {
    const [run, seq] = [at.slice(0, at.lastIndexOf(" ")), Number(at.slice(at.lastIndexOf(" ") + 1))];
    const asked = call(run, seq);
    if (asked.method !== method) fail(join, `${at} is asked as ${asked.method}, not ${method}`);
  }
  const result = (run: string, seq: number) => call(run, seq).answer.result;
  const text = (run: string, seq: number): string => {
    const r = result(run, seq);
    if (typeof r !== "string") throw new Error(`answered: ${run} ${seq} answers no text`);
    return r;
  };
  // Anchor 0's params are held by the judge: judgeTries needs an answer to chain_getBlockHash [0].
  if (call("anchor", 1).params.length !== 0) fail("head", `anchor 1 asks with ${JSON.stringify(call("anchor", 1).params)}, not with []`);
  const genesis = text("anchor", 0);
  const head = text("anchor", 1);
  // The header at H, held to H by its own hash.
  if (call("runtime", 0).params.at(0) !== head) fail("header", `runtime 0 asks the header at ${String(call("runtime", 0).params.at(0))}, not at H ${head}`);
  const header = result("runtime", 0);
  const hashed = headerHash(header);
  if (hashed !== head) fail("header", `the header asked at H hashes to ${hashed}, not ${head}`);
  const height = headerNumber(header);
  const parent = (header as { parentHash: string }).parentHash;
  // H is the canonical block at its height.
  if (call("boundary", 0).params.at(0) !== height) fail("canonical", `boundary 0 asks the hash at ${String(call("boundary", 0).params.at(0))}, not at the header's number ${height}`);
  if (text("boundary", 0) !== head) fail("canonical", `the hash at ${height} is ${text("boundary", 0)}, not H ${head}`);
  // Every read of the child is at H, and every read of the parent at P.
  for (const [run, seq] of [["runtime", 1], ["metadata", 0]] as const) {
    if (call(run, seq).params.at(0) !== head) fail("child", `${run} ${seq} is asked at ${String(call(run, seq).params.at(0))}, not at H ${head}`);
  }
  if (call("runtime", 2).params.at(0) !== LAST_RUNTIME_UPGRADE_KEY || call("runtime", 2).params.at(1) !== head) fail("child", "runtime 2 is not System.LastRuntimeUpgrade at H");
  for (const [run, seq] of [["boundary", 1], ["parent-metadata", 0]] as const) {
    if (call(run, seq).params.at(0) !== parent) fail("parent", `${run} ${seq} is asked at ${String(call(run, seq).params.at(0))}, not at H's parent ${parent}`);
  }
  const childVersion = versionOf(result("runtime", 1));
  const parentVersion = versionOf(result("boundary", 1));
  if (JSON.stringify(childVersion) !== JSON.stringify(parentVersion)) fail("versions", `the version at H is ${JSON.stringify(childVersion)}, at its parent ${JSON.stringify(parentVersion)}`);
  const childMetadata = { at: head, bytes: hexBytes(text("metadata", 0)) };
  const parentMetadata = { at: parent, bytes: hexBytes(text("parent-metadata", 0)) };
  if (!sameBytes(childMetadata.bytes, parentMetadata.bytes)) fail("stability", `the metadata at H is ${childMetadata.bytes.length} bytes and at its parent ${parentMetadata.bytes.length} bytes, not the same bytes`);
  const executing = parentMetadata;
  return {
    judged,
    genesis,
    head,
    chain: result("anchor", 2),
    properties: result("anchor", 3),
    header,
    height,
    parent,
    childVersion,
    parentVersion,
    lastRuntimeUpgrade: hexBytes(text("runtime", 2)),
    childMetadata,
    executing,
  };
}

/** The stable witness from its committed files. Throws when it does not hold. */
export const recordedRun1 = () => stableWitness(run1Files());
