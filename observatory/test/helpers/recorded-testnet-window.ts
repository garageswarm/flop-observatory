// The recorded window of flop-testnet 1014040: fixtures/testnet-1014040-window, 51 recordings made
// of testnet's node with the observatory's recorder, each its request list lists/<name>.json and its
// run runs/<name>/ of the three files the recorder wrote, beside two notes, window.json (the chain,
// the endpoint and the window's size) and held.json (the finalized head the window ends at). Copied
// byte for byte from their evidence folder; the folder's coverage.json is not copied and is never an input. Each run is judged
// by src/recording.ts judgeRecording with its own list (judgeTries with a list for each run), and then
// the runs are joined, each join named:
//
//   notes      window.json and held.json are read, each field of its form, and the endpoint
//              window.json names is the one every judged run was asked of;
//   genesis    anchor 0, chain_getBlockHash [0], is the genesis both notes name;
//   head       anchor 1, chain_getFinalizedHead [], is F, the hash held.json names;
//   header     head 0, chain_getHeader [F], hashes to F and its number is held.json's height;
//   canonical  the hashes-<n> runs ask chain_getBlockHash at every height from the block before the
//              window up to F's, once each and in order, the first of each run at its name's height,
//              and the hash at F's height is F;
//   scan       the scan-<n> runs read each block of the window, from F's height less the size plus
//              one up to F's, once each and in order, in four calls a block: its header at its
//              canonical hash, System.Events and System.LastRuntimeUpgrade at that hash, and the
//              runtime version at its parent's canonical hash; the first of each run at its name's
//              height;
//   link       each header read hashes to its block's canonical hash, has its height and names the
//              canonical hash of the height before as its parent, so the window links from P, the
//              block before it, to F;
//   executing  the one meta-<n> run, n the window's first height, asks state_getMetadata at P, the
//              parent of the first block: the metadata that executed it, never the post-state at the
//              block itself.
//
// A read the node failed is unknown: it is kept as unknown here (undefined), and decodeRecordedBlock
// lists its block as pending, never as a block of no events. A run's call is found by its name and
// its seq, held to the list's call at that seq by the judge, and held again to the method and params
// its join names, since a list and its tape changed together pass the judge. One node's answers:
// evidence for building the decoder, never proof of chain state (RULES.md section 8).
//
// The files are read by windowFiles alone; every other function here is pure over the files given.
import { readFileSync, readdirSync } from "node:fs";
import type { RecordedCall } from "../../src/recording.js";
import type { BlockEvents, BlockRuntime } from "../../src/scale/block.js";
import type { PinInput } from "../../src/scale/shape.js";
import { type RecordedFacts, judgeTries } from "./answered-facts.js";
import { headerHash, headerNumber } from "./header-hash.js";
import { EVENTS_KEY, LAST_RUNTIME_UPGRADE_KEY, hexBytes } from "./recorded.js";

/** The window fixture, by its folder's name under fixtures/. */
export const WINDOW_RECORDING = "testnet-1014040-window";
/** The two notes beside the lists and the runs. */
export const WINDOW_NOTES: readonly string[] = Object.freeze(["held.json", "window.json"]);
const FOLDER = new URL(`../../fixtures/${WINDOW_RECORDING}/`, import.meta.url);
const RUN_FILES = ["SHA256SUMS", "run.json", "tape.jsonl"];
/** The kinds of run, in the order they are judged, and the name each kind's runs take. */
const KINDS: readonly (readonly [kind: string, name: RegExp])[] = Object.freeze([
  ["anchor", /^anchor$/],
  ["head", /^head$/],
  ["hashes", /^hashes-([1-9][0-9]*)$/],
  ["scan", /^scan-([1-9][0-9]*)$/],
  ["meta", /^meta-([1-9][0-9]*)$/],
] as const);

/** A run's kind and the height its name gives (0 for anchor and head), or a refusal naming it. */
function kindOf(name: string): { kind: string; rank: number; height: number } {
  for (const [rank, [kind, form]] of KINDS.entries()) {
    const m = form.exec(name);
    if (m !== null) return { kind, rank, height: m[1] === undefined ? 0 : Number(m[1]) };
  }
  throw new Error(`${WINDOW_RECORDING}: ${name} is not a run of the window (anchor, head, hashes-<n>, scan-<n> or meta-<n>)`);
}

/** The runs named by the lists given, in the order they are judged: anchor, head, then the hashes, scan and meta runs, each kind by its height. */
export function windowRuns(files: Readonly<Record<string, string>>): string[] {
  const names = Object.keys(files).filter((f) => f.startsWith("lists/")).map((f) => f.slice("lists/".length, -".json".length));
  return names.map((n) => ({ n, ...kindOf(n) })).sort((a, b) => a.rank - b.rank || a.height - b.height).map((r) => r.n);
}

/**
 * Every file of the window fixture, by its path in the folder, as text. Throws, naming it, on a file
 * that is not one of the two notes, a run's list or one of a run's three files, and on a list with no
 * run or a run with no list.
 */
export function windowFiles(): Record<string, string> {
  const files: Record<string, string> = {};
  const top = readdirSync(FOLDER).sort();
  if (top.join(" ") !== ["held.json", "lists", "runs", "window.json"].join(" ")) throw new Error(`${WINDOW_RECORDING} holds ${top.join(", ")}, not the two notes, lists and runs`);
  for (const n of WINDOW_NOTES) files[n] = readFileSync(new URL(n, FOLDER), "utf8");
  const lists = readdirSync(new URL("lists/", FOLDER)).sort();
  const runs = readdirSync(new URL("runs/", FOLDER)).sort();
  for (const l of lists) if (!l.endsWith(".json")) throw new Error(`${WINDOW_RECORDING}/lists/${l} is not a request list`);
  if (lists.map((l) => l.slice(0, -".json".length)).join(" ") !== runs.join(" ")) throw new Error(`${WINDOW_RECORDING}: the lists ${lists.join(", ")} are not one for each run ${runs.join(", ")}`);
  for (const n of runs) {
    kindOf(n);
    files[`lists/${n}.json`] = readFileSync(new URL(`lists/${n}.json`, FOLDER), "utf8");
    const own = readdirSync(new URL(`runs/${n}/`, FOLDER)).sort();
    if (own.join(" ") !== RUN_FILES.join(" ")) throw new Error(`${WINDOW_RECORDING}/runs/${n} holds ${own.join(", ")}`);
    for (const f of own) files[`runs/${n}/${f}`] = readFileSync(new URL(`runs/${n}/${f}`, FOLDER), "utf8");
  }
  return files;
}

/** The runs judged from files given, each with its own list. Throws judgeTries' refusal, and when a run has no list. */
export function judgeWindow(files: Readonly<Record<string, string>>) {
  const runs = Object.fromEntries(Object.entries(files).filter(([name]) => name.startsWith("runs/")));
  return judgeTries(WINDOW_RECORDING, runs, windowRuns(files).map((n) => `runs/${n}`), (at) => {
    const list = files[`lists/${at.slice("runs/".length)}.json`];
    if (list === undefined) throw new Error(`${WINDOW_RECORDING}/${at} has no request list`);
    return list;
  });
}

/** One runtime version as the window reads it: the three fields a join or a reader uses. */
export interface WindowVersion {
  specName: unknown;
  specVersion: unknown;
  transactionVersion: unknown;
}

/** One block of the window as the scan read it. Undefined is a read the node failed: unknown. */
export interface WindowBlock {
  n: number;
  /** Its canonical hash, from the hashes runs. */
  hash: string;
  /** The canonical hash of the height before. */
  parent: string;
  /** The scan run and the seq of the block's header call. */
  run: string;
  seq: number;
  /** The header answered at the hash; undefined when that read failed, and then its link is unknown. */
  header: unknown;
  /** System.Events at the block: its bytes, null when the node answered no value, undefined when the read failed. */
  events: Uint8Array | null | undefined;
  /** System.LastRuntimeUpgrade at the block, in the same three forms. */
  lastRuntimeUpgrade: Uint8Array | null | undefined;
  /** The runtime version answered at the parent: the one for this block. Undefined when that read failed. */
  parentVersion: WindowVersion | undefined;
}

/** What the window gives once every join holds. */
export interface WindowWitness {
  judged: ReturnType<typeof judgeWindow>;
  /** The facts of every run's answered calls, through the one reader. */
  facts: RecordedFacts;
  /** The endpoint window.json names. */
  endpoint: string;
  genesis: string;
  /** F, the finalized head, and its height. */
  head: string;
  height: number;
  /** The window's size, from window.json, and its first height. */
  size: number;
  first: number;
  /** The canonical hash at each height from first less one up to F's. */
  canonical: ReadonlyMap<number, string>;
  /** Each block of the window, in height order. */
  blocks: readonly WindowBlock[];
  /** The metadata that executed the first block: the one answered at its parent P. */
  executing: { at: string; bytes: Uint8Array };
}

const versionOf = (v: unknown): WindowVersion => {
  const r = (v ?? {}) as Record<string, unknown>;
  return { specName: r.specName, specVersion: r.specVersion, transactionVersion: r.transactionVersion };
};

/** The window from files given: judged, then joined. Throws the judge's refusal, or the first join that does not hold, by its name. */
export function windowWitness(files: Readonly<Record<string, string>>): WindowWitness {
  const judged = judgeWindow(files);
  const fail = (join: string, why: string): never => {
    throw new Error(`${join}: ${why}`);
  };
  const callsOf = (run: string): readonly RecordedCall[] => judged.tries.find((t) => t.at === `runs/${run}`)?.calls ?? [];
  /** A call of a run held to the method and params its join names. */
  const asked = (join: string, run: string, seq: number, method: string, params: readonly unknown[]): RecordedCall => {
    const c = callsOf(run).at(seq);
    if (c === undefined) return fail(join, `${run} holds no call ${seq}`);
    if (c.method !== method) fail(join, `${run} ${seq} is asked as ${c.method}, not ${method}`);
    if (JSON.stringify(c.params) !== JSON.stringify(params)) fail(join, `${run} ${seq} asks ${method} with ${JSON.stringify(c.params)}, not ${JSON.stringify(params)}`);
    return c;
  };
  /** The answer's result, or undefined when the node failed the call. */
  const resultOf = (c: RecordedCall): unknown => ("result" in c.answer ? c.answer.result : undefined);
  const text = (join: string, run: string, seq: number, c: RecordedCall): string => {
    const r = resultOf(c);
    if (typeof r !== "string") return fail(join, `${run} ${seq} answers no text`);
    return r;
  };
  /** Bytes answered, null when the node answered no value, undefined when it failed the call. */
  const bytesOf = (join: string, run: string, seq: number, c: RecordedCall): Uint8Array | null | undefined => {
    if (!("result" in c.answer)) return undefined;
    const r = c.answer.result;
    if (r === null) return null;
    if (typeof r !== "string") return fail(join, `${run} ${seq} answers neither bytes nor null`);
    return hexBytes(r);
  };

  // notes
  const note = (name: string): Record<string, unknown> => {
    const t = files[name];
    if (t === undefined) return fail("notes", `the window holds no ${name}`);
    const v = JSON.parse(t) as unknown;
    if (v === null || typeof v !== "object" || Array.isArray(v)) return fail("notes", `${name} is not an object`);
    return v as Record<string, unknown>;
  };
  const window = note("window.json");
  const held = note("held.json");
  const size = window.size;
  if (typeof size !== "number" || !Number.isSafeInteger(size) || size < 1) fail("notes", `window.json's size ${JSON.stringify(size)} is not a whole number of blocks`);
  if (typeof window.endpoint !== "string") fail("notes", "window.json names no endpoint");
  for (const t of judged.tries) {
    if (t.run.endpoint !== window.endpoint) fail("notes", `window.json names the endpoint ${JSON.stringify(window.endpoint)}, not ${JSON.stringify(t.run.endpoint)}, the one ${t.at} was asked of`);
  }
  const height = held.height;
  if (typeof height !== "number" || !Number.isSafeInteger(height) || height < (size as number)) fail("notes", `held.json's height ${JSON.stringify(height)} is not a height the window fits under`);
  const first = (height as number) - (size as number) + 1;

  // genesis
  const genesis = text("genesis", "anchor", 0, asked("genesis", "anchor", 0, "chain_getBlockHash", [0]));
  for (const [name, v] of [["window.json", window.genesis], ["held.json", held.genesis]] as const) {
    if (v !== genesis) fail("genesis", `${name} names the genesis ${JSON.stringify(v)}, not ${genesis}, anchor 0's answer`);
  }

  // head
  const head = text("head", "anchor", 1, asked("head", "anchor", 1, "chain_getFinalizedHead", []));
  if (held.hash !== head) fail("head", `held.json names the head ${JSON.stringify(held.hash)}, not ${head}, anchor 1's answer`);

  // header
  const headHeader = resultOf(asked("header", "head", 0, "chain_getHeader", [head]));
  if (headHeader === undefined) fail("header", "head 0 failed: F's header is unknown");
  if (headerHash(headHeader) !== head) fail("header", `the header asked at F hashes to ${headerHash(headHeader)}, not ${head}`);
  if (headerNumber(headHeader) !== height) fail("header", `F's header has the number ${headerNumber(headHeader)}, not held.json's height ${height}`);

  // canonical
  const runs = windowRuns(files);
  const ofKind = (kind: string) => runs.filter((r) => kindOf(r).kind === kind);
  const canonical = new Map<number, string>();
  let next = first - 1;
  for (const run of ofKind("hashes")) {
    if (kindOf(run).height !== next) fail("canonical", `${run} starts at ${kindOf(run).height}, not at ${next}, the height after the run before`);
    for (const [seq] of callsOf(run).entries()) {
      const c = asked("canonical", run, seq, "chain_getBlockHash", [next]);
      canonical.set(next, text("canonical", run, seq, c));
      next += 1;
    }
  }
  if (next !== (height as number) + 1) fail("canonical", `the hashes runs end at ${next - 1}, not at F's height ${height}`);
  if (canonical.get(height as number) !== head) fail("canonical", `the hash at ${height} is ${canonical.get(height as number)}, not F ${head}`);
  const hashAt = (n: number): string => canonical.get(n) as string;

  // scan and link
  const blocks: WindowBlock[] = [];
  let n = first;
  for (const run of ofKind("scan")) {
    if (kindOf(run).height !== n) fail("scan", `${run} starts at ${kindOf(run).height}, not at ${n}, the height after the run before`);
    const calls = callsOf(run);
    if (calls.length % 4 !== 0) fail("scan", `${run} holds ${calls.length} calls, not four a block`);
    for (let seq = 0; seq < calls.length; seq += 4) {
      if (n > (height as number)) fail("scan", `${run} ${seq} reads ${n}, past F's height ${height}`);
      const hash = hashAt(n);
      const parent = hashAt(n - 1);
      const header = resultOf(asked("scan", run, seq, "chain_getHeader", [hash]));
      const events = bytesOf("scan", run, seq + 1, asked("scan", run, seq + 1, "state_getStorage", [EVENTS_KEY, hash]));
      const lastRuntimeUpgrade = bytesOf("scan", run, seq + 2, asked("scan", run, seq + 2, "state_getStorage", [LAST_RUNTIME_UPGRADE_KEY, hash]));
      const version = resultOf(asked("scan", run, seq + 3, "state_getRuntimeVersion", [parent]));
      if (header !== undefined) {
        if (headerHash(header) !== hash) fail("link", `the header asked at ${n} hashes to ${headerHash(header)}, not ${hash}`);
        if (headerNumber(header) !== n) fail("link", `the header asked at ${n} has the number ${headerNumber(header)}`);
        const named = (header as { parentHash?: unknown }).parentHash;
        if (named !== parent) fail("link", `the header at ${n} names the parent ${JSON.stringify(named)}, not ${parent}, the hash at ${n - 1}`);
      }
      blocks.push({ n, hash, parent, run, seq, header, events, lastRuntimeUpgrade, parentVersion: version === undefined ? undefined : versionOf(version) });
      n += 1;
    }
  }
  if (n !== (height as number) + 1) fail("scan", `the scan runs end at ${n - 1}, not at F's height ${height}`);

  // executing
  const metas = ofKind("meta");
  if (metas.length !== 1 || kindOf(metas[0] as string).height !== first) fail("executing", `the window holds the metadata runs ${metas.join(", ")}, not the one meta-${first}`);
  const P = hashAt(first - 1);
  const meta = metas[0] as string;
  const executing = { at: P, bytes: hexBytes(text("executing", meta, 0, asked("executing", meta, 0, "state_getMetadata", [P]))) };
  return { judged, facts: judged.facts, endpoint: window.endpoint as string, genesis, head, height: height as number, size: size as number, first, canonical, blocks, executing };
}

let held: WindowWitness | undefined;
/** The window from its committed files, joined once for each test process. Throws when it does not hold. */
export const recordedWindow = (): WindowWitness => {
  held ??= windowWitness(windowFiles());
  return held;
};

/** The door a window is decoded through: src/scale/block.ts, or the same module as built. */
export interface BlockDoor {
  runtimeOfBlock: (lastRuntimeUpgrade: Uint8Array, genesisHash: string) => BlockRuntime;
  decodeBlockEvents: (input: PinInput & { events: Uint8Array }) => BlockEvents;
}

/** What a recording gives a block's decode: the chain's genesis, a metadata by its sha256, and a shape file's text by its path. */
export interface BlockSources {
  genesis: string;
  metadataBySha: (sha: string) => Uint8Array | undefined;
  shapeText: (file: string) => string;
}

/** One recorded block as a decode takes it: what was read at it, and whether its header linked. */
export interface RecordedBlock {
  n: number;
  hash: string;
  /** False when the header was not read, so the block's place in the chain is unknown. */
  linked: boolean;
  events: Uint8Array | null | undefined;
  lastRuntimeUpgrade: Uint8Array | null | undefined;
}

/** One block decoded, refused, or pending: a read missing, so nothing about its events is known. */
export type BlockOutcome =
  | { n: number; hash: string; outcome: "decoded"; spec: string; events: string[] }
  | { n: number; hash: string; outcome: "refused"; refused: string }
  | { n: number; hash: string; outcome: "pending"; why: string };

/**
 * One recorded block through the door: the runtime its own LastRuntimeUpgrade names (runtimeOfBlock,
 * on the recording's genesis), that line's metadata found by the sha256 the line names, never by the
 * block it was read at, and that line's own shape file. A read the node failed, or answered with no
 * value, leaves the block pending: never a block of no events. A metadata the recording does not hold
 * leaves it pending too.
 */
export function decodeRecordedBlock(door: BlockDoor, from: BlockSources, b: RecordedBlock): BlockOutcome {
  const at = { n: b.n, hash: b.hash };
  if (!b.linked) return { ...at, outcome: "pending", why: `the header at ${b.n} was not read: its place in the chain is unknown` };
  if (b.events === undefined) return { ...at, outcome: "pending", why: `System.Events at ${b.n} was not read` };
  if (b.events === null) return { ...at, outcome: "pending", why: `the node answered no value for System.Events at ${b.n}: not read as no events` };
  if (b.lastRuntimeUpgrade === undefined) return { ...at, outcome: "pending", why: `System.LastRuntimeUpgrade at ${b.n} was not read: the runtime that executed it is unknown` };
  if (b.lastRuntimeUpgrade === null) return { ...at, outcome: "pending", why: `the node answered no value for System.LastRuntimeUpgrade at ${b.n}: the runtime that executed it is unknown` };
  const rt = door.runtimeOfBlock(b.lastRuntimeUpgrade, from.genesis);
  if (!rt.found) return { ...at, outcome: "refused", refused: rt.refused };
  const line = rt.reviewed;
  const metadata = from.metadataBySha(line.metadataSha256);
  if (metadata === undefined) return { ...at, outcome: "pending", why: `the recording holds no metadata of ${JSON.stringify(line.specName)} ${line.specVersion}, sha256 ${line.metadataSha256}` };
  const got = door.decodeBlockEvents({ specName: line.specName, specVersion: line.specVersion, genesisHash: from.genesis, metadata, lastRuntimeUpgrade: b.lastRuntimeUpgrade, shapeText: from.shapeText(line.shapeFile), events: b.events });
  if (!got.decoded) return { ...at, outcome: "refused", refused: got.refused };
  return { ...at, outcome: "decoded", spec: `${got.reviewed.specName} ${got.reviewed.specVersion}`, events: got.events.map((e) => `${e.pallet}.${e.event}`) };
}

/** The window's decode: each block's outcome, and whether every block of the window was decoded. */
export interface WindowDecode {
  size: number;
  decoded: Extract<BlockOutcome, { outcome: "decoded" }>[];
  refused: Extract<BlockOutcome, { outcome: "refused" }>[];
  pending: Extract<BlockOutcome, { outcome: "pending" }>[];
  /** True only when every block of the window's size was decoded: none refused and none pending. */
  complete: boolean;
}

/** Every block of the window through the door, on the window's genesis and with its own metadata. */
export function decodeWindow(w: WindowWitness, door: BlockDoor, shapeText: (file: string) => string): WindowDecode {
  const from: BlockSources = { genesis: w.genesis, metadataBySha: (sha) => w.facts.metadataBySha(sha), shapeText };
  const out: WindowDecode = { size: w.size, decoded: [], refused: [], pending: [], complete: false };
  for (const b of w.blocks) {
    const o = decodeRecordedBlock(door, from, { n: b.n, hash: b.hash, linked: b.header !== undefined, events: b.events, lastRuntimeUpgrade: b.lastRuntimeUpgrade });
    if (o.outcome === "decoded") out.decoded.push(o);
    else if (o.outcome === "refused") out.refused.push(o);
    else out.pending.push(o);
  }
  out.complete = out.pending.length === 0 && out.refused.length === 0 && out.decoded.length === w.size;
  return out;
}
