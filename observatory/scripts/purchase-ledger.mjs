import {
  closeSync, constants, existsSync, fstatSync, lstatSync, openSync, readSync, realpathSync, writeSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  assertBoundedJsonText,
  BOUNDED_JSON_REFUSAL,
  BoundedJsonRefusal,
  MAX_SAVED_JSON_BYTES,
  readBoundedText,
} from "./bounded-json.mjs";
import { exactInteger, parseExactJSON } from "./exact-integer-json.mjs";
import { renderFaucetLimits } from "./faucet-limits.mjs";

const unknown = "UNKNOWN";
const channelId = /^0x[0-9a-f]{64}(?![\s\S])/;
const hexValue = /^0[xX][0-9a-fA-F]+(?![\s\S])/;
const knownFlags = new Set(["--data-dir", "--settlement-block", "--channel", "--spend", "--export-root"]);
const readerRoot = realpathSync(fileURLToPath(new URL("../", import.meta.url)));
const number = "[+-]?[0-9]+(?:\\.[0-9]+)?(?:[eE][+-]?[0-9]+)?";
const numericParts = /^([+-]?)([0-9]+)(?:\.([0-9]+))?(?:[eE]([+-]?[0-9]+))?(?![\s\S])/;
const outputNumbers = new RegExp(`(?<![\\w.])${number}(?![\\w.])`, "g");
const projectMarkers = [".git", "package.json", join("observatory", "package.json")];

class Refusal extends Error {}
function refuse(reason) {
  throw new Refusal(reason);
}

function options(args) {
  if (!Array.isArray(args) || args.length % 2) refuse("arguments");
  const result = new Map();
  for (let i = 0; i < args.length; i += 2) {
    const [flag, value] = [args[i], args[i + 1]];
    if (!knownFlags.has(flag) || typeof value !== "string" || result.has(flag)) {
      refuse("arguments");
    }
    result.set(flag, value);
  }
  if (!result.get("--data-dir") || result.get("--export-root") === "") refuse("arguments");
  return result;
}

function canonicalNumber(token) {
  const match = numericParts.exec(token);
  if (!match) return undefined;
  const [, rawSign, whole, fraction = "", rawExp] = match;
  const combined = (whole + fraction).replace(/^0+/, "");
  if (!combined) return "0";
  const trimmed = combined.replace(/0+$/, "");
  const exponent = (rawExp ? BigInt(rawExp) : 0n) - BigInt(fraction.length) + BigInt(combined.length - trimmed.length);
  return `${rawSign === "-" ? "-" : "+"}${trimmed}e${exponent}`;
}

function privateValues(body) {
  const claim = body?.claimService;
  const faucet = body?.faucet;
  const agent = faucet?.agent;
  const sponsor = body?.sponsor;
  const pending = [
    claim?.genesisHash, claim?.rpc, faucet?.signer, faucet?.balanceFlop, faucet?.minBalanceFlop, faucet?.dailyCap,
    agent?.pools, agent?.chatStarter?.sitekey, agent?.rewardGuidance,
  ];
  for (const row of [sponsor?.miner, sponsor?.validator]) {
    pending.push(row?.signer, row?.spendableFlop, row?.dailyStakeBudget, row?.automatic?.stakeAtRisk);
  }
  const values = new Set();
  while (pending.length) {
    const value = pending.pop();
    if (typeof value === "string" && value.length) values.add(value);
    else if (value !== null && typeof value === "object") {
      for (const field of Object.values(value)) pending.push(field);
    }
  }
  return values;
}

function fileInfo(path) {
  return lstatSync(path, { bigint: true, throwIfNoEntry: false });
}

function singleLinkFile(info) {
  return info?.isFile() && info.nlink === 1n;
}

function sameFile(first, second) {
  return first?.dev !== undefined && first.dev === second?.dev && first.ino === second.ino;
}

const readOnly = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
const appendOnly = constants.O_WRONLY | constants.O_APPEND | constants.O_NOFOLLOW | constants.O_NONBLOCK;

function contains(root, path) {
  const suffix = relative(root, path);
  return !isAbsolute(suffix) && suffix !== ".." && !suffix.startsWith(".." + sep);
}

function resolveExportRoot(exportRoot) {
  if (exportRoot === undefined) return undefined;
  try {
    const root = realpathSync(exportRoot);
    if (fileInfo(root)?.isDirectory()) return root;
  } catch {}
  refuse("data directory");
}

function verifyDirectory(requested, exportRoot, expected) {
  const resolvedExport = resolveExportRoot(exportRoot);
  let entry, directory;
  try {
    entry = fileInfo(requested);
    if (!entry?.isDirectory() || (expected && !sameFile(expected, entry))) refuse("data directory");
    directory = realpathSync(requested);
  } catch {
    refuse("data directory");
  }
  if (directory !== requested || contains(readerRoot, directory) ||
      (resolvedExport !== undefined && contains(resolvedExport, directory))) {
    refuse("data directory");
  }
  for (let dir = directory; ; dir = dirname(dir)) {
    // Project markers are checked as filesystem metadata, without opening them.
    if (projectMarkers.some(name => existsSync(join(dir, name)))) {
      refuse("data directory");
    }
    if (dir === dirname(dir)) break;
  }
  return { directory, entry: expected ?? entry, exportRoot };
}

function checkDirectory(state) {
  verifyDirectory(state.directory, state.exportRoot, state.entry);
}

function openChecked(path, flags, expected, state) {
  checkDirectory(state);
  const file = flags & constants.O_CREAT ? openSync(path, flags, 0o600) : openSync(path, flags);
  try {
    const info = fstatSync(file, { bigint: true });
    checkDirectory(state);
    const entry = fileInfo(path);
    if (!singleLinkFile(info) || !singleLinkFile(entry) || !sameFile(entry, info) ||
        (expected && !sameFile(expected, info))) {
      refuse("file identity");
    }
    return { file, info };
  } catch (error) {
    closeSync(file);
    throw error;
  }
}

function savedLimits(state) {
  const path = join(state.directory, "limits.json");
  try {
    const text = readBoundedText(path, {
      maxBytes: MAX_SAVED_JSON_BYTES,
      requireSingleLink: true,
      requireRealDir: true,
      allowMissing: true,
    });
    if (text === undefined) return {};
    checkDirectory(state);
    assertBoundedJsonText(text, { maxBytes: MAX_SAVED_JSON_BYTES });
    const body = parseExactJSON(text, { preserveNumberText: true });
    if (body === null || typeof body !== "object" || Array.isArray(body)) refuse("limits");
    return { text, body };
  } catch (error) {
    checkDirectory(state);
    if (error instanceof BoundedJsonRefusal) throw error;
    if (error instanceof Refusal && error.message === "data directory") throw error;
    refuse("limits");
  }
}

function purchaseTerms(args) {
  const block = args.get("--settlement-block");
  if (block !== undefined) {
    const integer = exactInteger(block);
    if (typeof integer !== "bigint" || integer < 0n) refuse("settlement block");
  }
  const channel = args.get("--channel");
  if (channel !== undefined && !channelId.test(channel)) refuse("channel");

  const spend = args.get("--spend");
  if (spend === undefined || spend === "" || spend === unknown) return { block, channel, spend: unknown };
  try {
    // Use the same spend parser even when there is no saved limits body.
    renderFaucetLimits("{}", spend);
  } catch {
    refuse("spend");
  }
  return { block, channel, spend };
}

function buildLine({ block, channel, spend }, saved) {
  const refillDue = spend === unknown || saved.text === undefined
    ? unknown : renderFaucetLimits(saved.text, spend).trimEnd().replaceAll("\n", " ");
  const line = [block ?? unknown, channel ?? unknown, spend, refillDue].join("\t") + "\n";
  const lowerLine = line.toLowerCase();
  const numberTokens = new Set((line.match(outputNumbers) ?? []).map(canonicalNumber));
  for (const value of privateValues(saved.body)) {
    const canonical = canonicalNumber(value);
    if (canonical !== undefined) {
      if (canonical !== "0" && numberTokens.has(canonical)) refuse("private value");
    } else if (hexValue.test(value) ? lowerLine.includes(value.toLowerCase()) : line.includes(value)) {
      refuse("private value");
    }
  }
  return line;
}

function checkTail(path, expected, state) {
  if (!singleLinkFile(expected) || (expected.mode & 0o077n) !== 0n) refuse("ledger file");
  const { file, info } = openChecked(path, readOnly, expected, state);
  try {
    if (info.size > 0n) {
      const position = Number(info.size - 1n);
      const tail = Buffer.alloc(1);
      if (!Number.isSafeInteger(position) || readSync(file, tail, 0, 1, position) !== 1 || tail[0] !== 10) {
        refuse("ledger tail");
      }
    }
  } finally {
    closeSync(file);
  }
}

function appendLine(path, line, state) {
  try {
    const previous = fileInfo(path);
    if (previous) checkTail(path, previous, state);
    const flags = previous ? appendOnly : appendOnly | constants.O_CREAT | constants.O_EXCL;
    const { file, info } = openChecked(path, flags, previous, state);
    try {
      if ((info.mode & 0o077n) !== 0n) refuse("ledger file");
      const bytes = Buffer.from(line, "utf8");
      if (writeSync(file, bytes) !== bytes.length) refuse("ledger write");
    } finally {
      closeSync(file);
    }
  } catch (error) {
    if (error instanceof Refusal) throw error;
    checkDirectory(state);
    refuse("ledger file");
  }
}

/** @param {(() => void) | undefined} [between] */
export function runPurchaseLedger(args, _stdout, stderr, between = undefined) {
  try {
    const fields = options(args);
    const terms = purchaseTerms(fields);
    const state = verifyDirectory(resolve(fields.get("--data-dir")), fields.get("--export-root"));
    if (between !== undefined) {
      if (typeof between !== "function") refuse("arguments");
      try {
        between();
      } catch {
        refuse("callback");
      }
    }
    checkDirectory(state);
    const saved = savedLimits(state);
    const line = buildLine(terms, saved);
    checkDirectory(state);
    appendLine(join(state.directory, "purchase-ledger.txt"), line, state);
    return 0;
  } catch (error) {
    if (error instanceof BoundedJsonRefusal) {
      stderr.write(`${BOUNDED_JSON_REFUSAL}\n`);
      return 2;
    }
    const reason = error instanceof Refusal ? error.message : "arguments";
    stderr.write("Refused: " + reason + ".\n");
    return 2;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  process.exitCode = runPurchaseLedger(process.argv.slice(2), process.stdout, process.stderr);
}
