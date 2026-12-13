import {
  closeSync, constants, existsSync, fstatSync, lstatSync, openSync, readSync, realpathSync, writeSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { exactInteger, parseExactJSON } from "./exact-integer-json.mjs";
import { renderFaucetLimits } from "./faucet-limits.mjs";

const unknown = "UNKNOWN";
const channelId = /^0x[0-9a-f]{64}(?![\s\S])/;
const knownFlags = new Set(["--data-dir", "--settlement-block", "--channel", "--spend", "--export-root"]);
const limitsCapBytes = 65_536;
const readerRoot = realpathSync(fileURLToPath(new URL("../", import.meta.url)));
const number = "[+-]?[0-9]+(?:\\.[0-9]+)?(?:[eE][+-]?[0-9]+)?";
const numericValue = new RegExp(`^(?:${number})(?![\\s\\S])`);
const outputNumbers = new RegExp(`(?<![\\w.])${number}(?![\\w.])`, "g");

class Refusal extends Error {}
function refuse(reason) {
  throw new Refusal(reason);
}

function options(args) {
  if (args.length % 2) refuse("arguments");
  const result = new Map();
  for (let i = 0; i < args.length; i += 2) {
    const [flag, value] = [args[i], args[i + 1]];
    if (!knownFlags.has(flag) || result.has(flag)) refuse("arguments");
    result.set(flag, value);
  }
  if (!result.get("--data-dir")) refuse("arguments");
  return result;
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
  return first?.dev === second.dev && first.ino === second.ino;
}

const readOnly = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
const appendOnly = constants.O_WRONLY | constants.O_APPEND | constants.O_NOFOLLOW | constants.O_NONBLOCK;

function openChecked(path, flags, expected) {
  if (realpathSync(dirname(path)) !== dirname(path)) refuse("file identity");
  const file = flags & constants.O_CREAT ? openSync(path, flags, 0o600) : openSync(path, flags);
  try {
    const info = fstatSync(file, { bigint: true });
    const entry = fileInfo(path);
    if (!singleLinkFile(info) || !singleLinkFile(entry) || !sameFile(entry, info) ||
        (expected && !sameFile(expected, info)) || realpathSync(dirname(path)) !== dirname(path)) {
      refuse("file identity");
    }
    return { file, info };
  } catch (error) {
    closeSync(file);
    throw error;
  }
}

function savedLimits(directory) {
  const path = join(directory, "limits.json");
  const cap = BigInt(limitsCapBytes);
  try {
    const entry = fileInfo(path);
    if (!entry) return {};
    if (!singleLinkFile(entry) || entry.size > cap) refuse("limits");

    const { file, info } = openChecked(path, readOnly, entry);
    let text;
    try {
      if (info.size > cap) refuse("limits");
      const bytes = Buffer.alloc(limitsCapBytes);
      let used = 0;
      while (used < bytes.length) {
        const read = readSync(file, bytes, used, bytes.length - used, used);
        if (read === 0) break;
        used += read;
      }
      // Recheck the size without reading beyond the cap. A changed or incomplete
      // snapshot must never reach the parser.
      if (fstatSync(file, { bigint: true }).size !== BigInt(used)) refuse("limits");
      text = bytes.toString("utf8", 0, used);
    } finally {
      closeSync(file);
    }
    return { text, body: parseExactJSON(text, { preserveNumberText: true }) };
  } catch {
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
  const tokens = new Set(line.match(outputNumbers));
  for (const value of privateValues(saved.body)) {
    if (numericValue.test(value) ? tokens.has(value) : line.includes(value)) refuse("private value");
  }
  return line;
}

function contains(root, path) {
  const suffix = relative(root, path);
  return !isAbsolute(suffix) && suffix !== ".." && !suffix.startsWith(".." + sep);
}

function dataDirectory(path, exportRoot) {
  const requested = resolve(path);
  const entry = fileInfo(requested);
  if (!entry?.isDirectory()) refuse("data directory");
  const directory = realpathSync(requested);
  if (directory !== requested || contains(readerRoot, directory) ||
      (exportRoot !== undefined && contains(realpathSync(exportRoot), directory))) refuse("data directory");

  for (let dir = directory; ; dir = dirname(dir)) {
    // Project markers are checked as filesystem metadata, without opening them.
    if ([".git", "package.json", join("observatory", "package.json")].some(name => existsSync(join(dir, name)))) {
      refuse("data directory");
    }
    if (dir === dirname(dir)) break;
  }
  return { directory, entry };
}

function checkDirectory(directory, expected) {
  let actual;
  try {
    actual = fileInfo(directory);
  } catch {
    refuse("data directory");
  }
  if (!actual?.isDirectory() || !sameFile(expected, actual)) refuse("data directory");
}

function checkTail(path, expected) {
  if (!singleLinkFile(expected) || (expected.mode & 0o077n) !== 0n) refuse("ledger file");
  const { file, info } = openChecked(path, readOnly, expected);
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

function appendLine(path, line) {
  const previous = fileInfo(path);
  if (previous) checkTail(path, previous);
  const flags = previous ? appendOnly : appendOnly | constants.O_CREAT | constants.O_EXCL;
  const { file, info } = openChecked(path, flags, previous);
  try {
    if ((info.mode & 0o077n) !== 0n) refuse("ledger file");
    const bytes = Buffer.from(line, "utf8");
    if (writeSync(file, bytes) !== bytes.length) refuse("ledger write");
  } finally {
    closeSync(file);
  }
}

/** @param {(() => void) | undefined} [between] */
export function runPurchaseLedger(args, _stdout, stderr, between = undefined) {
  try {
    const fields = options(args);
    const terms = purchaseTerms(fields);
    const { directory, entry } = dataDirectory(fields.get("--data-dir"), fields.get("--export-root"));
    if (typeof between === "function") between();
    checkDirectory(directory, entry);
    const saved = savedLimits(directory);
    const line = buildLine(terms, saved);
    checkDirectory(directory, entry);
    appendLine(join(directory, "purchase-ledger.txt"), line);
    return 0;
  } catch (error) {
    const reason = error instanceof Refusal ? error.message : "ledger file";
    stderr.write("Refused: " + reason + ".\n");
    return 2;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  process.exitCode = runPurchaseLedger(process.argv.slice(2), process.stdout, process.stderr);
}
