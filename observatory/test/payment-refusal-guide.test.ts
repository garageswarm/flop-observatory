import { cpSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { resetAttempts } from "../src/guard.js";
import { checkPayment, compareFinalizedHeight, renderPayment } from "../src/payment-check.js";
import { parseRecordPaymentArgs, runRecordPayment, TESTNET_RPC_URL } from "../src/record-payment.js";
import { readyOutFolder } from "../src/record-run.js";
import { runtimeOfBlock } from "../src/scale/block.js";
import { REVIEWED } from "../src/scale/shape.js";
import { network } from "./helpers/answering.js";
import { markerBytes } from "./helpers/scale-write.js";
import { blockWithout1014058 } from "./helpers/without-1014058-line.js";

const OBS_ROOT = new URL("../", import.meta.url).pathname;
const PAGE_PATH = join(OBS_ROOT, "PAYMENT-REFUSALS.md");
const FIXTURE_318078 = join(OBS_ROOT, "fixtures", "payment-318078");
const CH318078 = "0xf7baf1ba6dbcedc32cf3a67e370c2260d295bc2a59539487811065c52f638179";

// The one runtime with a refusal of its own while its metadata review is open. Any other unreviewed line gets the second.
const PENDING_1014058 = "no reviewed runtime: flop-testnet 1014058 metadata audit pending";
const UNREVIEWED_LINE = "no reviewed runtime: the block's LastRuntimeUpgrade names spec <specName> <specVersion>, which no reviewed line names";

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterAll(() => {
  for (const d of tempDirs) rmSync(d, { recursive: true, force: true });
});

interface RefusalRow {
  command: "check-payment" | "record-payment";
  template: string;
  stream: string;
  exit: number;
  category: string;
  meaning: string;
  nextStep: string;
}

interface UnknownRow {
  template: string;
  stream: string;
  exit: number;
  meaning: string;
  nextStep: string;
}

interface SourceRefusal {
  command: "check-payment" | "record-payment";
  exit: number;
  template: string;
  sourceFile: string;
}

function readPage(): string {
  return readFileSync(PAGE_PATH, "utf8");
}

function sectionOf(pageText: string, heading: string): string {
  const marker = `\n## ${heading}\n`;
  const idx = pageText.indexOf(marker);
  if (idx === -1) throw new Error(`missing heading: ## ${heading}`);
  const rest = pageText.slice(idx + marker.length);
  const next = rest.indexOf("\n## ");
  return next === -1 ? rest : rest.slice(0, next);
}

function parseMarkdownTable(sectionText: string): string[][] {
  const lines = sectionText
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.startsWith("|") && l.endsWith("|"));
  if (lines.length < 3) throw new Error("expected markdown table with header, separator, and rows");
  return lines.slice(2).map((line) =>
    line
      .slice(1, -1)
      .split(/(?<!\\)\|/)
      .map((cell) => cell.trim().replaceAll("\\|", "|")),
  );
}

function stripBackticks(s: string): string {
  return s.replace(/^`([\s\S]+)`$/, "$1");
}

function parseRefusalPage(pageText: string): {
  checkRefusals: RefusalRow[];
  recordRefusals: RefusalRow[];
  unknowns: UnknownRow[];
} {
  const parseRefusalTable = (heading: string, command: "check-payment" | "record-payment"): RefusalRow[] =>
    parseMarkdownTable(sectionOf(pageText, heading)).map((cols) => {
      if (cols.length !== 6) throw new Error(`expected 6 columns in ## ${heading}, got ${cols.length}`);
      return {
        command,
        template: stripBackticks(cols[0]!),
        stream: stripBackticks(cols[1]!),
        exit: Number(stripBackticks(cols[2]!)),
        category: stripBackticks(cols[3]!),
        meaning: cols[4]!,
        nextStep: cols[5]!,
      };
    });

  const unknowns: UnknownRow[] = parseMarkdownTable(sectionOf(pageText, "check-payment UNKNOWN reasons")).map((cols) => {
    if (cols.length !== 5) throw new Error(`expected 5 columns in ## check-payment UNKNOWN reasons, got ${cols.length}`);
    return {
      template: stripBackticks(cols[0]!),
      stream: stripBackticks(cols[1]!),
      exit: Number(stripBackticks(cols[2]!)),
      meaning: cols[3]!,
      nextStep: cols[4]!,
    };
  });

  return {
    checkRefusals: parseRefusalTable("check-payment refusals", "check-payment"),
    recordRefusals: parseRefusalTable("record-payment refusals", "record-payment"),
    unknowns,
  };
}

function normalizeSlots(template: string): string {
  return template.replace(/<[a-zA-Z0-9_-]+>/g, "<slot>").replace(/(<slot>)+/g, "<slot>");
}

function templateToRegex(template: string): RegExp {
  const parts = template.split(/<[a-zA-Z0-9_-]+>/g);
  const escaped = parts.map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  return new RegExp("^" + escaped.join("(.+)") + "$");
}

const SLOT = "\u0000SLOT\u0000";
function collapseSlot(s: string): string {
  return s.replaceAll(SLOT, "<slot>").replace(/(<slot>)+/g, "<slot>");
}

function stripCommentsOutsideStrings(src: string): string {
  let out = "";
  let i = 0;
  const skipTemplate = () => {
    out += src[i++]!; // opening `
    while (i < src.length) {
      const ch = src[i]!;
      if (ch === "\\") {
        out += ch + (src[i + 1] ?? "");
        i += 2;
      } else if (ch === "$" && src[i + 1] === "{") {
        out += "${";
        i += 2;
        let depth = 1;
        while (i < src.length && depth > 0) {
          const c = src[i]!;
          if (c === '"' || c === "'") skipQuote(c);
          else if (c === "`") skipTemplate();
          else if (c === "{") {
            depth++;
            out += c;
            i++;
          } else if (c === "}") {
            depth--;
            out += c;
            i++;
          } else {
            out += c;
            i++;
          }
        }
      } else if (ch === "`") {
        out += ch;
        i++;
        return;
      } else {
        out += ch;
        i++;
      }
    }
  };
  const skipQuote = (quote: string) => {
    out += src[i++]!;
    while (i < src.length) {
      const ch = src[i]!;
      if (ch === "\\") {
        out += ch + (src[i + 1] ?? "");
        i += 2;
      } else if (ch === quote) {
        out += ch;
        i++;
        return;
      } else {
        out += ch;
        i++;
      }
    }
  };
  while (i < src.length) {
    const ch = src[i]!;
    if (ch === '"' || ch === "'") {
      skipQuote(ch);
    } else if (ch === "`") {
      skipTemplate();
    } else if (ch === "/" && src[i + 1] === "/") {
      while (i < src.length && src[i] !== "\n") i++;
    } else if (ch === "/" && src[i + 1] === "*") {
      i += 2;
      while (i < src.length && !(src[i] === "*" && src[i + 1] === "/")) i++;
      i += 2;
    } else {
      out += ch;
      i++;
    }
  }
  return out;
}

function balancedSlice(src: string, openIdx: number, openCh: string, closeCh: string): [string, number] {
  let i = openIdx + 1;
  let depth = 1;
  const skipQuote = (q: string) => {
    i++;
    while (i < src.length) {
      if (src[i] === "\\") i += 2;
      else if (src[i] === q) {
        i++;
        return;
      } else i++;
    }
  };
  const skipTpl = () => {
    i++;
    while (i < src.length) {
      if (src[i] === "\\") i += 2;
      else if (src[i] === "$" && src[i + 1] === "{") {
        i += 2;
        let td = 1;
        while (i < src.length && td > 0) {
          if (src[i] === '"' || src[i] === "'") skipQuote(src[i]!);
          else if (src[i] === "`") skipTpl();
          else if (src[i] === "{") {
            td++;
            i++;
          } else if (src[i] === "}") {
            td--;
            i++;
          } else i++;
        }
      } else if (src[i] === "`") {
        i++;
        return;
      } else i++;
    }
  };
  while (i < src.length && depth > 0) {
    const c = src[i]!;
    if (c === '"' || c === "'") skipQuote(c);
    else if (c === "`") skipTpl();
    else if (c === openCh) {
      depth++;
      i++;
    } else if (c === closeCh) {
      depth--;
      if (depth === 0) return [src.slice(openIdx + 1, i), i + 1];
      i++;
    } else i++;
  }
  throw new Error(`unclosed ${openCh}`);
}

function extractBody(cleanSrc: string, headerRe: RegExp): string {
  const m = headerRe.exec(cleanSrc);
  if (!m) throw new Error(`missing block matching ${headerRe}`);
  const braceIdx = cleanSrc.indexOf("{", m.index + m[0].length - 1);
  return balancedSlice(cleanSrc, braceIdx, "{", "}")[0];
}

function splitTopLevel(expr: string, sep: string): string[] {
  const parts: string[] = [];
  let start = 0;
  let depth = 0;
  let i = 0;
  const skipQuote = (q: string) => {
    i++;
    while (i < expr.length) {
      if (expr[i] === "\\") i += 2;
      else if (expr[i] === q) {
        i++;
        return;
      } else i++;
    }
  };
  const skipTpl = () => {
    i++;
    while (i < expr.length) {
      if (expr[i] === "\\") i += 2;
      else if (expr[i] === "$" && expr[i + 1] === "{") {
        i += 2;
        let td = 1;
        while (i < expr.length && td > 0) {
          if (expr[i] === '"' || expr[i] === "'") skipQuote(expr[i]!);
          else if (expr[i] === "`") skipTpl();
          else if (expr[i] === "{") {
            td++;
            i++;
          } else if (expr[i] === "}") {
            td--;
            i++;
          } else i++;
        }
      } else if (expr[i] === "`") {
        i++;
        return;
      } else i++;
    }
  };
  while (i < expr.length) {
    const c = expr[i]!;
    if (c === '"' || c === "'") skipQuote(c);
    else if (c === "`") skipTpl();
    else if (c === "(" || c === "[" || c === "{") {
      depth++;
      i++;
    } else if (c === ")" || c === "]" || c === "}") {
      depth--;
      i++;
    } else if (depth === 0 && c === sep) {
      parts.push(expr.slice(start, i));
      start = i + 1;
      i++;
    } else i++;
  }
  parts.push(expr.slice(start));
  return parts;
}

function unescapeStringLiteral(lit: string): string {
  const quote = lit[0]!;
  let inner = lit.slice(1, -1);
  if (quote !== "`") {
    inner = inner.replace(/\\(.)/g, (_, c: string) => (c === "n" ? "\n" : c === "t" ? "\t" : c));
  }
  return inner;
}

function evalExpr(rawExpr: string, consts: ReadonlyMap<string, string>): string {
  const expr = rawExpr.trim();
  const plusParts = splitTopLevel(expr, "+");
  if (plusParts.length > 1) {
    const hasString = plusParts.some((p) => {
      const t = p.trim();
      return (t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'")) || (t.startsWith("`") && t.endsWith("`"));
    });
    if (!hasString) return SLOT;
    return plusParts.map((p) => evalExpr(p, consts)).join("");
  }
  if (expr.startsWith("(") && expr.endsWith(")")) {
    const [inner, endIdx] = balancedSlice(expr, 0, "(", ")");
    if (endIdx === expr.length) return evalExpr(inner, consts);
  }
  if ((expr.startsWith('"') && expr.endsWith('"')) || (expr.startsWith("'") && expr.endsWith("'"))) {
    return unescapeStringLiteral(expr);
  }
  if (expr.startsWith("`") && expr.endsWith("`")) {
    let out = "";
    let i = 1;
    while (i < expr.length - 1) {
      if (expr[i] === "\\") {
        out += expr[i + 1] ?? "";
        i += 2;
      } else if (expr[i] === "$" && expr[i + 1] === "{") {
        const [inner, after] = balancedSlice(expr, i + 1, "{", "}");
        out += evalExpr(inner, consts);
        i = after;
      } else {
        out += expr[i]!;
        i++;
      }
    }
    return out;
  }
  if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(expr) && consts.has(expr)) {
    return consts.get(expr)!;
  }
  if (/^\d+(?:\s*\*\s*\d+)+$/.test(expr)) {
    return String(expr.split("*").reduce((acc, part) => acc * Number(part.trim()), 1));
  }
  if (/^\d+$/.test(expr)) {
    return expr;
  }
  return SLOT;
}

function collectConsts(cleanSrc: string, names: readonly string[], seed?: ReadonlyMap<string, string>): Map<string, string> {
  const map = new Map<string, string>(seed);
  for (const name of names) {
    const m = new RegExp(`(?:export\\s+)?const\\s+${name}\\s*=\\s*([^;]+);`).exec(cleanSrc);
    if (m) map.set(name, evalExpr(m[1]!, map));
  }
  return map;
}

function collectCallArgs(code: string, pattern: RegExp): string[] {
  const args: string[] = [];
  for (const m of code.matchAll(pattern)) {
    const parenIdx = code.indexOf("(", m.index! + m[0].length - 1);
    const [argList] = balancedSlice(code, parenIdx, "(", ")");
    const firstArg = splitTopLevel(argList, ",")[0];
    if (firstArg !== undefined && firstArg.trim().length > 0) args.push(firstArg.trim());
  }
  return args;
}

function collectReturnExprs(fnBody: string): string[] {
  const out: string[] = [];
  for (const m of fnBody.matchAll(/\breturn\s+/g)) {
    let i = m.index! + m[0].length;
    const start = i;
    let depth = 0;
    const skipQuote = (q: string) => {
      i++;
      while (i < fnBody.length) {
        if (fnBody[i] === "\\") i += 2;
        else if (fnBody[i] === q) {
          i++;
          return;
        } else i++;
      }
    };
    const skipTpl = () => {
      i++;
      while (i < fnBody.length) {
        if (fnBody[i] === "\\") i += 2;
        else if (fnBody[i] === "$" && fnBody[i + 1] === "{") {
          i += 2;
          let td = 1;
          while (i < fnBody.length && td > 0) {
            if (fnBody[i] === '"' || fnBody[i] === "'") skipQuote(fnBody[i]!);
            else if (fnBody[i] === "`") skipTpl();
            else if (fnBody[i] === "{") {
              td++;
              i++;
            } else if (fnBody[i] === "}") {
              td--;
              i++;
            } else i++;
          }
        } else if (fnBody[i] === "`") {
          i++;
          return;
        } else i++;
      }
    };
    while (i < fnBody.length) {
      const c = fnBody[i]!;
      if (c === '"' || c === "'") skipQuote(c);
      else if (c === "`") skipTpl();
      else if (c === "(" || c === "[" || c === "{") {
        depth++;
        i++;
      } else if (c === ")" || c === "]" || c === "}") {
        depth--;
        i++;
      } else if (depth === 0 && c === ";") {
        out.push(fnBody.slice(start, i).trim());
        break;
      } else i++;
    }
  }
  return out;
}

function readCleanTs(relPath: string): string {
  return stripCommentsOutsideStrings(readFileSync(join(OBS_ROOT, relPath), "utf8"));
}

function expandOptionalTemplate(expr: string, consts: ReadonlyMap<string, string>): string[] {
  const trimmed = expr.trim();
  if (trimmed.startsWith("`") && trimmed.endsWith("`")) {
    const optMatch = /\$\{([^{}]+)\s*\?\s*(`[^`]+`)\s*:\s*""\}/.exec(trimmed);
    if (optMatch) {
      const before = trimmed.slice(0, optMatch.index) + trimmed.slice(optMatch.index + optMatch[0].length);
      const withSuffix = trimmed.slice(0, optMatch.index) + optMatch[2]!.slice(1, -1) + trimmed.slice(optMatch.index + optMatch[0].length);
      return [collapseSlot(evalExpr(before, consts)), collapseSlot(evalExpr(withSuffix, consts))];
    }
  }
  return [collapseSlot(evalExpr(trimmed, consts))];
}

function extractSourceCatalog(): {
  checkRefusals: SourceRefusal[];
  recordRefusals: SourceRefusal[];
  unknownLines: string[];
} {
  const cliSrc = readCleanTs("src/cli.ts");
  const runCmdSrc = readCleanTs("src/run-command.ts");
  const recordRunSrc = readCleanTs("src/record-run.ts");
  const recordPaySrc = readCleanTs("src/record-payment.ts");
  const payCheckSrc = readCleanTs("src/payment-check.ts");
  const payReceiptSrc = readCleanTs("src/payment-receipt.ts");
  const sumsSrc = readCleanTs("src/sums.ts");
  const feedSrc = readCleanTs("src/feed.ts");
  const recordingSrc = readCleanTs("src/recording.ts");
  const tapeSrc = readCleanTs("src/tape.ts");
  const requestsSrc = readCleanTs("src/requests.ts");
  const filesSrc = readCleanTs("src/files.ts");
  const strictSrc = readCleanTs("src/strict.ts");
  const recFmtSrc = readCleanTs("src/record-format.ts");
  const readerSrc = readCleanTs("src/scale/reader.ts");
  const shapeSrc = readCleanTs("src/scale/shape.ts");
  const blockSrc = readCleanTs("src/scale/block.ts");

  const sharedConsts = collectConsts(strictSrc + "\n" + recFmtSrc + "\n" + readerSrc + "\n" + shapeSrc, [
    "MAX_NESTING",
    "RECORD_SCHEMA",
    "MAX_INPUT_BYTES",
    "MAX_NAME_INPUT",
  ]);
  const baseConstNames = ["NO_AMOUNT", "RECEIPT_SCHEMA", "TESTNET_RPC_URL", "activation", "missingSettled", "openingDepositReason"];

  // Helper files reachable from judgeSnapshot / readAnsweredRecording
  const sumsBody = extractBody(sumsSrc, /\bexport function sumsRefusals\([^)]*\)[^{]*\{/);
  const recordingHelperTemplates: { template: string; sourceFile: string }[] = [];
  for (const mapExpr of collectCallArgs(sumsBody, /\.map\s*\(/g)) {
    const arrowIdx = mapExpr.indexOf("=>");
    if (arrowIdx === -1) continue;
    const body = mapExpr.slice(arrowIdx + 2).trim();
    if (body.includes("missing ") || body.includes("unexpected ") || body.includes("differs from SHA256SUMS")) {
      recordingHelperTemplates.push({ template: collapseSlot(evalExpr(body, sharedConsts)), sourceFile: "src/sums.ts" });
    }
  }
  const shaFormMatch = /return\s*\[\s*("(?:SHA256SUMS[^"]+)")\s*\]\s*;/.exec(sumsBody);
  if (shaFormMatch) {
    recordingHelperTemplates.push({ template: collapseSlot(evalExpr(shaFormMatch[1]!, sharedConsts)), sourceFile: "src/sums.ts" });
  }

  const feedConsts = collectConsts(feedSrc, [], new Map([...sharedConsts, ["name", "run.json"]]));
  const writtenBody = extractBody(feedSrc, /\bexport function writtenValue\([^)]*\): \{ value: unknown \} \| string\s*\{/);
  for (const expr of collectReturnExprs(writtenBody)) {
    if (expr.includes("{ value }")) {
      const colonIdx = expr.lastIndexOf(":");
      if (colonIdx !== -1) {
        recordingHelperTemplates.push({
          template: collapseSlot(evalExpr(expr.slice(colonIdx + 1), feedConsts)),
          sourceFile: "src/feed.ts",
        });
      }
      continue;
    }
    recordingHelperTemplates.push({ template: collapseSlot(evalExpr(expr, feedConsts)), sourceFile: "src/feed.ts" });
  }

  const tapeConsts = collectConsts(tapeSrc, ["TAPE_SCHEMA"], sharedConsts);
  const parseTapeBody = extractBody(tapeSrc, /\bexport function parseTape\([^)]*\)[^{]*\{/);
  // The throw that names a bad entry carries the reason entryOf returns, so each reason is its own template: a
  // returned text, or the text side of a returned choice. A returned entry is not a reason.
  const entryVar = /\bconst\s+([A-Za-z_]\w*)\s*=\s*entryOf\(/.exec(parseTapeBody)?.[1];
  if (entryVar === undefined) throw new Error("expected parseTape to read each entry with entryOf in src/tape.ts");
  const entryOfBody = extractBody(tapeSrc, /\bfunction entryOf\([^)]*\)[^{]*\{/);
  const entryReasons: string[] = [];
  for (const expr of collectReturnExprs(entryOfBody)) {
    const asked = splitTopLevel(expr, "?");
    const sides = asked.length > 1 ? splitTopLevel(asked.slice(1).join("?"), ":") : [expr];
    for (const side of sides.map((x) => x.trim())) if (/^["'`]/.test(side)) entryReasons.push(evalExpr(side, tapeConsts));
  }
  if (entryReasons.length === 0) throw new Error("expected entryOf in src/tape.ts to return its reasons as text");
  const tapeTemplates: string[] = [];
  const entrySlot = "${" + entryVar + "}";
  for (const expr of collectCallArgs(parseTapeBody, /\bthrow\s+new\s+TapeError\s*\(/g)) {
    const at = expr.indexOf(entrySlot);
    if (at < 0) {
      tapeTemplates.push(`tape.jsonl: ${collapseSlot(evalExpr(expr, tapeConsts))}`);
      continue;
    }
    const head = evalExpr(expr.slice(0, at) + "`", tapeConsts), tail = evalExpr("`" + expr.slice(at + entrySlot.length), tapeConsts);
    for (const reason of entryReasons) tapeTemplates.push(`tape.jsonl: ${collapseSlot(head + reason + tail)}`);
  }
  for (const t of tapeTemplates) recordingHelperTemplates.push({ template: t, sourceFile: "src/tape.ts" });

  const reqConsts = collectConsts(requestsSrc, ["REQUESTS_SCHEMA", "MAX_CALLS"], sharedConsts);
  const readReqBody = extractBody(requestsSrc, /\bexport function readRequests\([^)]*\)[^{]*\{/);
  const reqTemplates: string[] = [];
  for (const expr of collectReturnExprs(readReqBody)) {
    if (expr.startsWith("{")) continue;
    const tpl = collapseSlot(evalExpr(expr, reqConsts)).replace(/^the request list /, "the request list given ");
    reqTemplates.push(tpl);
  }
  for (const t of reqTemplates) recordingHelperTemplates.push({ template: t, sourceFile: "src/requests.ts" });

  const recordingConsts = collectConsts(recordingSrc, [], sharedConsts);
  const judgeBody = extractBody(recordingSrc, /\bfunction judgeSnapshot\([^)]*\)[^{]*\{/);
  if (!judgeBody.includes("sumsRefusals(") || !judgeBody.includes("writtenValue(") || !judgeBody.includes("`tape.jsonl: ${e.message}`")) {
    throw new Error("expected judgeSnapshot to delegate to sumsRefusals, writtenValue, and TapeError");
  }
  if (!judgeBody.includes('list.replace(/^the request list /, "the request list given ")')) {
    throw new Error("expected judgeSnapshot to normalize readRequests messages");
  }
  for (const expr of collectCallArgs(judgeBody, /\brefuse\s*\(/g)) {
    if (expr === "...unsummed" || expr === "read" || expr === "`tape.jsonl: ${e.message}`") continue;
    if (expr.startsWith("list.replace(")) continue;
    if (expr.startsWith("...(off.length")) {
      const m = /\?\s*off\s*:\s*\[\s*("[^"]+")\s*\]/.exec(expr);
      if (m) {
        recordingHelperTemplates.push({ template: collapseSlot(evalExpr(m[1]!, recordingConsts)), sourceFile: "src/recording.ts" });
      }
      continue;
    }
    recordingHelperTemplates.push({ template: collapseSlot(evalExpr(expr, recordingConsts)), sourceFile: "src/recording.ts" });
  }
  const mapCall = collectCallArgs(judgeBody, /list\.calls\s*\.map\s*\(/g)[0] ?? "";
  const offMapMatch = /\?\s*null\s*:\s*(`[^`]+`)\s*\)\s*$/.exec(mapCall);
  if (!offMapMatch) throw new Error("expected list.calls.map refusal in judgeSnapshot");
  recordingHelperTemplates.push({
    template: collapseSlot(evalExpr(offMapMatch[1]!, recordingConsts)),
    sourceFile: "src/recording.ts",
  });
  const readAnsBody = extractBody(recordingSrc, /\bexport function readAnsweredRecording\([^)]*\)[^{]*\{/);
  for (const m of readAnsBody.matchAll(/return\s*\{\s*usable:\s*false\s*,\s*refused:\s*\[\s*([^\]]+)\s*\]\s*\}/g)) {
    recordingHelperTemplates.push({
      template: collapseSlot(evalExpr(m[1]!, recordingConsts)),
      sourceFile: "src/recording.ts",
    });
  }

  // Helper scale/shape.ts templates used inside pinLine()
  const shapeConsts = collectConsts(shapeSrc, ["SHAPE_SCHEMA", "MAX_NAME_INPUT"], sharedConsts);
  const pinShapeTemplates: string[] = [];
  const lineForBody = extractBody(shapeSrc, /\bexport function lineFor\([^)]*\)[^{]*\{/);
  const lineForTemplates: string[] = [];
  for (const expr of collectReturnExprs(lineForBody)) {
    if (expr === "line") continue;
    lineForTemplates.push(collapseSlot(evalExpr(expr, shapeConsts)));
  }
  for (const fnPattern of [
    /\bexport function readField\b[^]*?\{/,
    /\bexport function bytesLength\b[^]*?\{/,
    /\bexport function copyBytes\b[^]*?\{/,
    /\bexport function inputObject\b[^]*?\{/,
    /\bexport function copyPinInput\b[^]*?\{/,
  ]) {
    const fnBody = extractBody(shapeSrc, fnPattern);
    for (const expr of collectCallArgs(fnBody, /\bthrow\s+new\s+ScaleError\s*\(/g)) {
      pinShapeTemplates.push(collapseSlot(evalExpr(expr, shapeConsts)));
    }
  }
  pinShapeTemplates.push(...lineForTemplates);
  const metaIdBody = extractBody(shapeSrc, /\bexport function metadataIdentityRefusal\([^)]*\)[^{]*\{/);
  for (const expr of collectReturnExprs(metaIdBody)) {
    if (expr === "null") continue;
    pinShapeTemplates.push(collapseSlot(evalExpr(expr, shapeConsts)));
  }
  const pinLineBody = extractBody(shapeSrc, /\bexport function pinLine\([^)]*\)[^{]*\{/);
  for (const expr of collectCallArgs(pinLineBody, /\brefuse\s*\(/g)) {
    if (expr === "e.message" || expr === "reviewed" || expr === "identity") continue;
    pinShapeTemplates.push(...expandOptionalTemplate(expr, shapeConsts));
  }
  pinShapeTemplates.push("the block's LastRuntimeUpgrade: <slot>");

  // Helper scale/block.ts runtimeOfBlock, decodeBlockEvents, decodeStorageValue, storageKeyOf
  const blockConsts = collectConsts(blockSrc, ["MAX_NAME_INPUT"], sharedConsts);
  const runtimeTemplates: string[] = ["no reviewed runtime: <slot>"];
  const runtimeBody = extractBody(blockSrc, /\bexport function runtimeOfBlock\([^)]*\)[^{]*\{/);
  for (const expr of collectCallArgs(runtimeBody, /\bthrow\s+new\s+ScaleError\s*\(/g)) {
    runtimeTemplates.push(`no reviewed runtime: ${collapseSlot(evalExpr(expr, blockConsts))}`);
  }
  for (const m of runtimeBody.matchAll(/found:\s*false\s*,\s*refused:\s*(`[^`]+`)/g)) {
    const tpl = collapseSlot(evalExpr(m[1]!, blockConsts));
    if (tpl === "no reviewed runtime: <slot>") continue;
    runtimeTemplates.push(tpl);
  }
  for (const named of [PENDING_1014058, normalizeSlots(UNREVIEWED_LINE)]) {
    if (runtimeTemplates.filter((t) => t === named).length !== 1) throw new Error(`expected runtimeOfBlock to refuse once with: ${named}`);
  }
  const genFallbackMatch = /\?\s*lineFor\([^)]*\)\s*:\s*(`[^`]+`)/.exec(runtimeBody);
  if (genFallbackMatch) {
    runtimeTemplates.push(`no reviewed runtime: ${collapseSlot(evalExpr(genFallbackMatch[1]!, blockConsts))}`);
  }
  for (const lf of lineForTemplates) runtimeTemplates.push(`no reviewed runtime: ${lf}`);

  const notDecodedTemplates: string[] = ["not decoded: <slot>", "System.Events: <slot>"];
  const absentMatch = /\bconst absent\s*=[^;]*?new InputRefusal\((`[^`]+`)\)/.exec(blockSrc);
  if (!absentMatch) throw new Error("expected absent() helper in src/scale/block.ts");
  {
    const absConsts = new Map([...blockConsts, ["what", "storage entry"]]);
    notDecodedTemplates.push(`not decoded: ${collapseSlot(evalExpr(absentMatch[1]!, absConsts))}`);
  }
  const namesOfBody = extractBody(blockSrc, /\bfunction namesOf\([^)]*\)[^{]*\{/);
  for (const expr of collectCallArgs(namesOfBody, /\bthrow\s+new\s+InputRefusal\s*\(/g)) {
    const nameConsts = new Map([...blockConsts, ["what", "entry"]]);
    notDecodedTemplates.push(`not decoded: ${collapseSlot(evalExpr(expr, nameConsts))}`);
  }
  const pageHasConcreteMarketStates = readPage().includes(
    "ModelRegistry.MarketStates is outside this runtime’s reviewed shape",
  );
  const normalizeScopedRefusal = (tpl: string): string =>
    tpl === "<slot>.<slot> is outside this runtime’s reviewed shape" && pageHasConcreteMarketStates
      ? "ModelRegistry.MarketStates is outside this runtime’s reviewed shape"
      : tpl;
  const doorBody = extractBody(blockSrc, /\bfunction door\([^)]*\)[^{]*\{/);
  for (const expr of collectCallArgs(doorBody, /\bthrow\s+new\s+InputRefusal\s*\(/g)) {
    if (expr === "pin.refused") continue;
    notDecodedTemplates.push(`not decoded: ${normalizeScopedRefusal(collapseSlot(evalExpr(expr, blockConsts)))}`);
  }
  for (const t of pinShapeTemplates) notDecodedTemplates.push(`not decoded: ${t}`);
  const doorConsts = new Map([...blockConsts, ["name", `${SLOT}.${SLOT}`]]);
  for (const expr of collectCallArgs(doorBody, /\bfail\s*\(/g)) {
    if (expr === "x.message") {
      notDecodedTemplates.push("<slot>.<slot>: <slot>");
      continue;
    }
    notDecodedTemplates.push(`<slot>.<slot>: ${collapseSlot(evalExpr(expr, doorConsts))}`);
  }

  const storageKeyTemplates: string[] = ["not derived: <slot>"];
  {
    const absConsts = new Map([...blockConsts, ["what", "storage entry"]]);
    storageKeyTemplates.push(`not derived: ${collapseSlot(evalExpr(absentMatch[1]!, absConsts))}`);
  }
  for (const expr of collectCallArgs(namesOfBody, /\bthrow\s+new\s+InputRefusal\s*\(/g)) {
    const nameConsts = new Map([...blockConsts, ["what", "entry"]]);
    storageKeyTemplates.push(`not derived: ${collapseSlot(evalExpr(expr, nameConsts))}`);
  }
  const skOfBody = extractBody(blockSrc, /\bexport function storageKeyOf\([^)]*\)[^{]*\{/);
  for (const expr of collectCallArgs(skOfBody, /\bthrow\s+new\s+InputRefusal\s*\(/g)) {
    if (expr === "pin.refused") continue;
    storageKeyTemplates.push(`not derived: ${normalizeScopedRefusal(collapseSlot(evalExpr(expr, blockConsts)))}`);
  }
  for (const t of pinShapeTemplates) storageKeyTemplates.push(`not derived: ${t}`);
  const skFailMatch = /refused:\s*(`[^`]+`)/.exec(skOfBody);
  if (skFailMatch) storageKeyTemplates.push(collapseSlot(evalExpr(skFailMatch[1]!, doorConsts)));

  const checkRefusals: SourceRefusal[] = [];
  const recordRefusals: SourceRefusal[] = [];

  // cli.ts parse() + need() + cmd === "check-payment"
  const cliConsts = collectConsts(cliSrc, baseConstNames, sharedConsts);
  const parseBody = extractBody(cliSrc, /\bfunction parse\([^)]*\)[^{]*\{/);
  for (const expr of [...collectCallArgs(parseBody, /\bfail\s*\(/g), ...collectCallArgs(parseBody, /\brefuse\s*\(/g)]) {
    if (expr.startsWith('cmd === "census"')) continue;
    const tpl = collapseSlot(evalExpr(expr, cliConsts));
    if (tpl.includes("--now must be an ISO 8601") || tpl.startsWith("census refused")) continue;
    checkRefusals.push({ command: "check-payment", exit: 2, template: tpl, sourceFile: "src/cli.ts" });
  }
  const checkBlock = extractBody(cliSrc, /if\s*\(\s*cmd\s*===\s*"check-payment"\s*\)\s*\{/);
  for (const m of checkBlock.matchAll(/\bneed\s*\(/g)) {
    const parenIdx = checkBlock.indexOf("(", m.index! + m[0].length - 1);
    const [argList] = balancedSlice(checkBlock, parenIdx, "(", ")");
    const flagArg = splitTopLevel(argList, ",")[1]?.trim() ?? "";
    checkRefusals.push({
      command: "check-payment",
      exit: 2,
      template: `missing ${collapseSlot(evalExpr(flagArg, cliConsts))}`,
      sourceFile: "src/cli.ts",
    });
  }
  for (const expr of collectCallArgs(checkBlock, /\bfail\s*\(/g)) {
    checkRefusals.push({
      command: "check-payment",
      exit: 2,
      template: collapseSlot(evalExpr(expr, cliConsts)),
      sourceFile: "src/cli.ts",
    });
  }

  // payment-check.ts + payment-receipt.ts throws -> exit 2
  const payConsts = collectConsts(payCheckSrc, baseConstNames, sharedConsts);
  const indexFile = "src/extrinsic-events.ts";
  for (const expr of collectCallArgs(readCleanTs(indexFile), /\bthrow\s+(?:new\s+)?Error\s*\(/g)) {
    const template = collapseSlot(evalExpr(expr, sharedConsts));
    checkRefusals.push({ command: "check-payment", exit: 2, template, sourceFile: indexFile });
    recordRefusals.push({ command: "record-payment", exit: 1, template, sourceFile: indexFile });
  }
  const forwardSeen = new Set<string>();
  for (const expr of collectCallArgs(payCheckSrc, /\bthrow\s+(?:new\s+)?Error\s*\(/g)) {
    if (expr === 'result.refused.join(", ")' || expr === "execution.refused" || expr === "decoded.refused" || expr === "m.decoded.refused") {
      forwardSeen.add(expr);
      continue;
    }
    let tpl = collapseSlot(evalExpr(expr, payConsts));
    if (tpl === "ambiguous recorded answer for state_getStorage") tpl = "ambiguous recorded answer for <slot>";
    checkRefusals.push({ command: "check-payment", exit: 2, template: tpl, sourceFile: "src/payment-check.ts" });
  }
  if (forwardSeen.size !== 4) {
    throw new Error(`expected 4 forwarded refusal throws in payment-check.ts, found ${forwardSeen.size}`);
  }
  for (const item of recordingHelperTemplates) {
    checkRefusals.push({ command: "check-payment", exit: 2, template: item.template, sourceFile: item.sourceFile });
  }
  for (const tpl of runtimeTemplates) {
    checkRefusals.push({ command: "check-payment", exit: 2, template: tpl, sourceFile: "src/scale/block.ts" });
  }
  for (const tpl of notDecodedTemplates) {
    checkRefusals.push({ command: "check-payment", exit: 2, template: tpl, sourceFile: "src/scale/block.ts" });
  }
  const notRegMatch = /super\(\s*("[^"]+")\s*\)/.exec(filesSrc);
  if (!notRegMatch) throw new Error("expected NotARegularFile message in src/files.ts");
  checkRefusals.push({
    command: "check-payment",
    exit: 2,
    template: collapseSlot(evalExpr(notRegMatch[1]!, sharedConsts)),
    sourceFile: "src/files.ts",
  });

  const rcptConsts = collectConsts(payReceiptSrc, baseConstNames, sharedConsts);
  for (const expr of collectCallArgs(payReceiptSrc, /\bthrow\s+(?:new\s+)?Error\s*\(/g)) {
    checkRefusals.push({
      command: "check-payment",
      exit: 2,
      template: collapseSlot(evalExpr(expr, rcptConsts)),
      sourceFile: "src/payment-receipt.ts",
    });
  }

  // run-command.ts readFlags -> record-payment exit 2
  const runCmdConsts = collectConsts(runCmdSrc, baseConstNames, sharedConsts);
  const readFlagsBody = extractBody(runCmdSrc, /\bexport function readFlags\([^)]*\)[^{]*\{/);
  for (const expr of collectReturnExprs(readFlagsBody)) {
    if (expr === "got") continue;
    recordRefusals.push({
      command: "record-payment",
      exit: 2,
      template: collapseSlot(evalExpr(expr, runCmdConsts)),
      sourceFile: "src/run-command.ts",
    });
  }

  // record-run.ts readyOutFolder -> record-payment exit 2
  const recRunConsts = collectConsts(recordRunSrc, baseConstNames, sharedConsts);
  const readyOutBody = extractBody(recordRunSrc, /\bexport function readyOutFolder\([^)]*\)[^{]*\{/);
  for (const expr of collectReturnExprs(readyOutBody)) {
    if (expr === "null") continue;
    let tpl = collapseSlot(evalExpr(expr, recRunConsts));
    if (expr.includes("${here}")) tpl = "the output folder <slot> cannot be used (<slot>)";
    else if (expr.includes("${up}")) tpl = "the folder <slot> that would hold the output folder <slot> cannot be used (<slot>)";
    recordRefusals.push({ command: "record-payment", exit: 2, template: tpl, sourceFile: "src/record-run.ts" });
  }

  // record-run.ts runRecord -> wrapped by recordStage as `${name}: ${runRes.reason}`
  const runRecordBody = extractBody(recordRunSrc, /\bexport async function runRecord\([^)]*\)[^{]*\{/);
  for (const m of runRecordBody.matchAll(/code = EXIT\.(crashed|refused);\s*reason = (`[^`]+`);/g)) {
    const code = m[1] === "refused" ? 4 : 1;
    const rawBody = m[2]!.slice(1, -1);
    if (rawBody.includes('guarded ? "refused" : "refused before anything was sent"')) {
      recordRefusals.push({ command: "record-payment", exit: code, template: "<slot>: refused: <slot>", sourceFile: "src/record-run.ts" });
      recordRefusals.push({
        command: "record-payment",
        exit: code,
        template: "<slot>: refused before anything was sent: <slot>",
        sourceFile: "src/record-run.ts",
      });
    } else {
      const inner = rawBody.replace(/\$\{[^}]+\}/g, "<slot>");
      recordRefusals.push({ command: "record-payment", exit: code, template: `<slot>: ${inner}`, sourceFile: "src/record-run.ts" });
    }
  }

  // record-payment.ts parseRecordPaymentArgs, runRecordPayment, and throws
  const recPayConsts = collectConsts(recordPaySrc, baseConstNames, sharedConsts);
  const parseRecPayBody = extractBody(recordPaySrc, /\bexport function parseRecordPaymentArgs\([^)]*\)[^{]*\{/);
  for (const expr of collectReturnExprs(parseRecPayBody)) {
    if (expr === "got" || expr.startsWith("{")) continue;
    recordRefusals.push({
      command: "record-payment",
      exit: 2,
      template: collapseSlot(evalExpr(expr, recPayConsts)),
      sourceFile: "src/record-payment.ts",
    });
  }
  const runRecPayBody = extractBody(recordPaySrc, /\bexport async function runRecordPayment\([^)]*\)[^{]*\{/);
  const recForwardSeen = new Set<string>();
  for (const m of runRecPayBody.matchAll(/return\s*\{/g)) {
    const braceIdx = m.index! + m[0].length - 1;
    const [objInner] = balancedSlice(runRecPayBody, braceIdx, "{", "}");
    const codeMatch = /^\s*code:\s*EXIT\.(usage|crashed)\s*$/.exec(splitTopLevel(objInner, ",")[0] ?? "");
    if (!codeMatch) continue;
    const kind = codeMatch[1]!;
    const reasonEntry = splitTopLevel(objInner, ",").find((p) => p.trim().startsWith("reason:"));
    if (!reasonEntry) continue;
    const expr = reasonEntry.trim().slice("reason:".length).trim();
    if (
      expr === "unusable" ||
      expr === "anchorRes.reason" ||
      expr === "headHeaderRes.reason" ||
      expr === "blockRes.reason" ||
      expr === "metaRes.reason" ||
      expr === "chanRes.reason" ||
      expr === "voucherStateRes.reason" ||
      expr === "voucherInstRes.reason" ||
      expr === "err" ||
      expr === "err instanceof Error ? err.message : String(err)"
    ) {
      continue;
    }
    if (expr === "execution.refused" || expr === "derivedKey.refused") {
      recForwardSeen.add(expr);
      continue;
    }
    recordRefusals.push({
      command: "record-payment",
      exit: kind === "usage" ? 2 : 1,
      template: collapseSlot(evalExpr(expr, recPayConsts)),
      sourceFile: "src/record-payment.ts",
    });
  }
  if (recForwardSeen.size !== 2) {
    throw new Error(`expected execution.refused and derivedKey.refused in runRecordPayment`);
  }
  for (const expr of collectCallArgs(recordPaySrc, /\bthrow\s+(?:new\s+)?Error\s*\(/g)) {
    recordRefusals.push({
      command: "record-payment",
      exit: 1,
      template: collapseSlot(evalExpr(expr, recPayConsts)),
      sourceFile: "src/record-payment.ts",
    });
  }
  if (!runRecPayBody.includes('`${name}: ${judged.refused.join(", ")}`')) {
    throw new Error("expected judged.refused stage wrapper in runRecordPayment");
  }
  for (const item of recordingHelperTemplates) {
    recordRefusals.push({ command: "record-payment", exit: 1, template: `<slot>: ${item.template}`, sourceFile: item.sourceFile });
  }
  for (const tpl of runtimeTemplates) {
    recordRefusals.push({ command: "record-payment", exit: 1, template: tpl, sourceFile: "src/scale/block.ts" });
  }
  for (const tpl of storageKeyTemplates) {
    recordRefusals.push({ command: "record-payment", exit: 1, template: tpl, sourceFile: "src/scale/block.ts" });
  }

  // UNKNOWN lines from renderPayment in src/payment-check.ts
  const renderBody = extractBody(payCheckSrc, /\bexport function renderPayment\([^)]*\)[^{]*\{/);
  for (const marker of [
    "Escrow account ",
    "Reported miner amount ",
    "Reported refund amount ",
    "Reported finalized head ",
    "Buyer",
    "Miner",
    "Escrow (raw)",
    "Miner payout (raw)",
    "Refund (raw)",
    "Measured compute (GN)",
    "Cooperative settlement",
    "Gross settlement (raw)",
    "Scoring evidence",
    "renderVoucherLines(",
    "Issuances UNKNOWN (",
    "Issuance asset ",
    "Transaction fee payer ",
    "Transaction fee payer role ",
    "Fees UNKNOWN (no attributable fee recorded)",
    "Channel after block: ",
    "Transcript commitment ",
    "Expected miner payout (raw) ",
    "Verified miner transfer matches caller amount ",
    "Ancestry to reported finalized head ",
    "Output delivery ",
    "Receipt claim ",
  ]) {
    if (!renderBody.includes(marker)) throw new Error(`renderPayment missing expected marker: ${marker}`);
  }
  const unknownLines: string[] = [
    "Escrow account UNKNOWN (PalletId unavailable) (ComputeChannel.PalletId in <slot>)",
    "Reported miner amount UNKNOWN (No ComputeChannel.Settled event for this channel was found in this recorded block; the payment may have settled here through an event this check does not read, in another block, or not at all.)",
    "Reported refund amount UNKNOWN (<slot>)",
    "Reported finalized head UNKNOWN (no chain_getFinalizedHead answer in the recording)",
    "Buyer UNKNOWN (<slot>)",
    "Miner UNKNOWN (<slot>)",
    "Escrow (raw) UNKNOWN (<slot>)",
    "Miner payout (raw) UNKNOWN (<slot>)",
    "Refund (raw) UNKNOWN (<slot>)",
    "Measured compute (GN) UNKNOWN (<slot>)",
    "Cooperative settlement UNKNOWN (<slot>)",
    "Gross settlement (raw) UNKNOWN (<slot>)",
    "Scoring evidence UNKNOWN (No buyer scoring pallet or activation block exists in runtime state.)",
    "Voucher evidence UNKNOWN (<slot>)",
    "Voucher campaign UNKNOWN (<slot>)",
    "Voucher pause UNKNOWN (<slot>)",
    "Voucher buyer issuance UNKNOWN (<slot>)",
    "Voucher miner issuance UNKNOWN (<slot>)",
    "Issuances UNKNOWN (<slot>)",
    "Issuance asset <slot> beneficiary <slot> (UNKNOWN (<slot>)) units (raw) <slot> [<slot>] (<slot>)",
    "Transaction fee payer UNKNOWN (event <slot> has no TransactionPayment.TransactionFeePaid.who)",
    "Transaction fee payer role UNKNOWN (<slot>)",
    "Fees UNKNOWN (no attributable fee recorded)",
    "Channel after block: record present; state <slot>; opening deposit <slot> raw; remaining reserved UNKNOWN (the record's escrow field is the opening deposit and does not fall on settle) (<slot>)",
    "Channel after block: UNKNOWN (record absent at block hash; <slot>)",
    "Channel after block: UNKNOWN (<slot>)",
    "Transcript commitment UNKNOWN (<slot>)",
    "Expected miner payout (raw) UNKNOWN (no --amount given)",
    "Verified miner transfer matches caller amount UNKNOWN (no --amount given)",
    "Verified miner transfer matches caller amount UNKNOWN (missing verified miner transfer)",
    "Ancestry to reported finalized head UNKNOWN (<slot>)",
    "Output delivery unlinked (<slot> Least evidence: <slot>)",
    "Receipt claim <slot> UNKNOWN [<slot>] (<slot>)",
  ];

  return { checkRefusals, recordRefusals, unknownLines };
}

function findMatchingRow<T extends { template: string }>(rows: readonly T[], concreteOrNormalized: string): T | undefined {
  return rows.find((r) => normalizeSlots(r.template) === concreteOrNormalized);
}

function isBareSlotTemplate(tpl: string): boolean {
  const norm = normalizeSlots(tpl);
  return norm === "<slot>" || norm === "<slot>: <slot>";
}

function validateBidirectional(pageText: string): void {
  const { checkRefusals, recordRefusals, unknowns } = parseRefusalPage(pageText);
  const src = extractSourceCatalog();

  for (const s of src.checkRefusals) {
    if (!findMatchingRow(checkRefusals, s.template)) {
      throw new Error(`source check-payment refusal missing from page: ${s.template} (${s.sourceFile})`);
    }
  }
  for (const s of src.recordRefusals) {
    if (!findMatchingRow(recordRefusals, s.template)) {
      throw new Error(`source record-payment refusal missing from page: ${s.template} (${s.sourceFile})`);
    }
  }
  for (const u of src.unknownLines) {
    if (!findMatchingRow(unknowns, u)) {
      throw new Error(`source UNKNOWN line missing from page: ${u}`);
    }
  }

  const isDepRow = (tpl: string) => tpl === "<dependency-error>";
  if (!checkRefusals.some((r) => isDepRow(r.template) && r.stream === "stderr" && r.exit === 2)) {
    throw new Error("check-payment table missing <dependency-error> catch-all row (stderr, exit 2)");
  }
  if (!recordRefusals.some((r) => isDepRow(r.template) && r.stream === "stderr" && r.exit === 1)) {
    throw new Error("record-payment table missing <dependency-error> catch-all row (stderr, exit 1)");
  }

  for (const row of checkRefusals) {
    if (isDepRow(row.template)) continue;
    if (isBareSlotTemplate(row.template)) {
      throw new Error(`check-payment refusal row cannot be a bare slot: ${row.template}`);
    }
    const hit = src.checkRefusals.some((s) => s.template === normalizeSlots(row.template));
    if (!hit) throw new Error(`page check-payment row absent from source: ${row.template}`);
  }
  for (const row of recordRefusals) {
    if (isDepRow(row.template)) continue;
    if (isBareSlotTemplate(row.template)) {
      throw new Error(`record-payment refusal row cannot be a bare slot: ${row.template}`);
    }
    const hit = src.recordRefusals.some((s) => s.template === normalizeSlots(row.template));
    if (!hit) throw new Error(`page record-payment row absent from source: ${row.template}`);
  }
  for (const row of unknowns) {
    const hit = src.unknownLines.some((u) => u === normalizeSlots(row.template) || templateToRegex(row.template).test(u));
    if (!hit) throw new Error(`page UNKNOWN row absent from source: ${row.template}`);
  }
}

function validateExitCodesAndStreams(pageText: string): void {
  const { checkRefusals, recordRefusals, unknowns } = parseRefusalPage(pageText);
  const src = extractSourceCatalog();

  for (const row of checkRefusals) {
    if (row.stream !== "stderr") throw new Error(`check-payment refusal must be stderr: ${row.template}`);
    if (row.exit !== 2) throw new Error(`check-payment refusal must exit 2 (got ${row.exit}): ${row.template}`);
  }
  for (const row of recordRefusals) {
    if (row.stream !== "stderr") throw new Error(`record-payment refusal must be stderr: ${row.template}`);
    if (row.exit === 3) throw new Error(`exit 3 is unassigned on record-payment: ${row.template}`);
    if (row.template === "<dependency-error>") {
      if (row.exit !== 1) throw new Error(`<dependency-error> on record-payment must exit 1 (got ${row.exit})`);
      continue;
    }
    const matches = src.recordRefusals.filter(
      (s) => s.template === normalizeSlots(row.template) || templateToRegex(row.template).test(s.template),
    );
    if (matches.length === 0 || !matches.some((m) => m.exit === row.exit)) {
      throw new Error(`record-payment exit mismatch (got ${row.exit}): ${row.template}`);
    }
  }
  for (const row of unknowns) {
    if (row.stream !== "stdout") throw new Error(`UNKNOWN row must be stdout: ${row.template}`);
    if (row.exit !== 0) throw new Error(`UNKNOWN row must exit 0 (got ${row.exit}): ${row.template}`);
  }
}

function validateNextStepsAndSafety(pageText: string): void {
  const { checkRefusals, recordRefusals, unknowns } = parseRefusalPage(pageText);

  for (const row of [...checkRefusals, ...recordRefusals]) {
    if (row.template === "<dependency-error>" && !/the recording was not judged/i.test(row.meaning)) {
      throw new Error("<dependency-error> row must state the recording was not judged");
    }
    if (/\b(?:key file|private key|signing key|seed phrase|mnemonic|sign and send|sign the transaction|spend flop)\b/i.test(row.nextStep)) {
      throw new Error(`refusal next step must not ask for a key, signing, or spending: ${row.template}`);
    }
    if (
      (row.command === "check-payment" || row.category === "usage" || row.category === "flag" || row.category === "folder") &&
      /\b(?:re-?record|record\s+the\s+`?[a-z-]+`?\s+stage|record\s+again|connect\s+to\s+rpc|query\s+the\s+node|open\s+a\s+network)\b|\brpc\s+node\b/i.test(
        row.nextStep,
      )
    ) {
      throw new Error(`offline refusal must not require opening a network connection: ${row.template}`);
    }
    if (row.command === "record-payment" && (row.category === "stage" || row.category === "guard")) {
      if (!/holds no key/i.test(`${row.meaning} ${row.nextStep}`)) {
        throw new Error(`record-payment ${row.category} row must note it holds no key: ${row.template}`);
      }
    }
    if (
      row.category === "usage" ||
      row.category === "flag" ||
      row.category === "folder" ||
      row.category === "recording" ||
      row.category === "receipt" ||
      row.category === "runtime"
    ) {
      if (/\b(?:retry|try again)\b/i.test(`${row.meaning} ${row.nextStep}`)) {
        throw new Error(`usage or bad-input refusal must not advise retry: ${row.template}`);
      }
    }
  }

  for (const row of unknowns) {
    const combined = `${row.meaning} ${row.nextStep}`;
    if (!/\bunknown\b|\bunproved\b|\bnot checked\b|\bomitted\b|\babsent\b/i.test(combined)) {
      throw new Error(`UNKNOWN row must treat value as unknown: ${row.template}`);
    }
    if (/\b(?:is|are)\s+safe\b|\bcounts as safe\b|\bmarks complete\b|\bpassed check\b|\bis final\b/i.test(combined)) {
      throw new Error(`UNKNOWN row must never claim safe, complete, passed, or final: ${row.template}`);
    }
    if (/(?:missing|null)[^\n.]*\b(?:is|equals|means)\s+0\b/i.test(combined)) {
      throw new Error(`UNKNOWN row must never equate missing value with 0: ${row.template}`);
    }
  }
}

function validateNoDuplicatesAndDistinctSentences(pageText: string): void {
  const { checkRefusals, recordRefusals, unknowns } = parseRefusalPage(pageText);

  for (const [label, rows] of [
    ["check-payment refusals", checkRefusals],
    ["record-payment refusals", recordRefusals],
    ["check-payment UNKNOWN reasons", unknowns],
  ] as const) {
    const seen = new Set<string>();
    for (const r of rows) {
      if (r.template === "<dependency-error>") {
        if (seen.has("<dependency-error>")) throw new Error(`duplicate normalized template in ${label}: ${r.template}`);
        seen.add("<dependency-error>");
        continue;
      }
      const norm = normalizeSlots(r.template.replace(/0x[0-9a-f]{64}/gi, "<slot>"));
      if (seen.has(norm)) {
        throw new Error(`duplicate normalized template in ${label}: ${r.template}`);
      }
      seen.add(norm);
    }
  }

  for (const tpl of ["expected a 32-byte channel ID", "<flag> is not a flag <command> reads"]) {
    if (!checkRefusals.some((r) => normalizeSlots(r.template) === normalizeSlots(tpl))) {
      throw new Error(`missing required check-payment row: ${tpl}`);
    }
  }

  for (const tpl of [
    "--height must be an integer between 1 and 4294967295",
    "height must be an integer between 1 and 4294967295",
    "expected a 32-byte channel ID (0x plus 64 lower case hex digits)",
    "<flag> is not a flag the <command> command reads",
  ]) {
    if (!recordRefusals.some((r) => normalizeSlots(r.template) === normalizeSlots(tpl))) {
      throw new Error(`missing required record-payment row: ${tpl}`);
    }
  }
}

function validateCleanPublicText(pageText: string): void {
  if (/(?:^|[\s(`"'])\/[A-Za-z]/.test(pageText)) {
    throw new Error("disallowed absolute path on page");
  }
  for (const bad of ["progress/", "field-1b", "door-out", "on this tree"]) {
    if (pageText.toLowerCase().includes(bad.toLowerCase())) {
      throw new Error(`disallowed local reference on page: ${bad}`);
    }
  }
}

function validateAgainstWordList(text: string, wordListFile: string): void {
  const raw = readFileSync(wordListFile, "utf8");
  const assign = /^[a-z_]+='([^'\n]+)'/m.exec(raw);
  const words = assign
    ? assign[1]!.split("|").filter(Boolean)
    : raw
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter((l) => l && !l.startsWith("#"));
  if (words.length === 0) throw new Error(`no words read from ${wordListFile}`);
  for (const w of words) {
    const re = new RegExp(`(?:^|[^a-zA-Z0-9])${w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?:[^a-zA-Z0-9]|$)`, "i");
    if (re.test(text)) throw new Error("disallowed word matched from word list");
  }
}

describe("payment refusal and UNKNOWN guide held against source messages", () => {
  it("every runtime-composed refusal and UNKNOWN template in the checker and recorder sources is documented with slot matching", () => {
    const pageText = readPage();
    validateBidirectional(pageText);
    const { checkRefusals, recordRefusals } = parseRefusalPage(pageText);

    const slotPairs: [RefusalRow[], string, string, string][] = [
      [
        checkRefusals,
        "missing recorded parent metadata at <parentHash>",
        "missing recorded parent metadata at 0x" + "1".repeat(64),
        "missing recorded parent metadata at 0x" + "2".repeat(64),
      ],
      [
        checkRefusals,
        "ambiguous recorded answer for <method>",
        "ambiguous recorded answer for chain_getHeader",
        "ambiguous recorded answer for custom_otherMethod",
      ],
      [
        checkRefusals,
        "receipt refused: invalid <field>",
        "receipt refused: invalid flopSettlement.minerPaid",
        "receipt refused: invalid cost.customField",
      ],
      [
        recordRefusals,
        "recorded header height does not match requested height <height>",
        "recorded header height does not match requested height 456258",
        "recorded header height does not match requested height 999999",
      ],
      [
        recordRefusals,
        "the output folder <out> is not empty; a record run writes only into a new one",
        "the output folder job-1 is not empty; a record run writes only into a new one",
        "the output folder /tmp/other-folder is not empty; a record run writes only into a new one",
      ],
    ];
    for (const [rows, tpl, ex1, ex2] of slotPairs) {
      const row = rows.find((r) => r.template === tpl);
      expect(row, tpl).toBeDefined();
      const re = templateToRegex(row!.template);
      expect(ex1).toMatch(re);
      expect(ex2).toMatch(re);
      const half = row!.template.slice(0, row!.template.indexOf("<")).trimEnd();
      expect(half).not.toMatch(re);
    }

    const dropMeta = pageText
      .split("\n")
      .filter((l) => !l.startsWith("| `missing recorded parent metadata at <parentHash>` |"))
      .join("\n");
    expect(() => validateBidirectional(dropMeta)).toThrow(/missing recorded parent metadata/);

    const dropHeight = pageText
      .split("\n")
      .filter((l) => !l.startsWith("| `recorded header height does not match requested height <height>` |"))
      .join("\n");
    expect(() => validateBidirectional(dropHeight)).toThrow(/recorded header height/);
  });

  it("names the pending refusal of runtime 1014058 for both commands, beside the row that 1014050 still gets", async () => {
    const pageText = readPage();
    const genesis = REVIEWED.find((r) => r.specName === "flop-testnet")!.genesisHash;
    const before = await blockWithout1014058();
    const refusalOf = (version: number, lookup = before.runtimeOfBlock): string => {
      const answer = lookup(markerBytes(version), genesis);
      return answer.found ? "found" : answer.refused;
    };
    const unreviewed = templateToRegex(UNREVIEWED_LINE);
    expect(refusalOf(1014058, runtimeOfBlock)).toBe("found");
    expect(refusalOf(1014058)).toBe(PENDING_1014058);
    expect(refusalOf(1014058)).not.toMatch(unreviewed);
    expect(refusalOf(1014050)).toMatch(unreviewed);

    const page = parseRefusalPage(pageText);
    for (const [command, rows, exit] of [["check-payment", page.checkRefusals, 2], ["record-payment", page.recordRefusals, 1]] as const) {
      const at = rows.findIndex((r) => r.template === UNREVIEWED_LINE);
      expect(rows.slice(at, at + 2), command).toMatchObject([
        { template: UNREVIEWED_LINE, stream: "stderr", exit, category: "runtime" },
        { template: PENDING_1014058, stream: "stderr", exit, category: "runtime" },
      ]);

      const own = `| \`${PENDING_1014058}\` | \`stderr\` | \`${exit}\` |`;
      const dropped = pageText.split("\n").filter((l) => !l.startsWith(own)).join("\n");
      expect(() => validateBidirectional(dropped)).toThrow(`source ${command} refusal missing from page: ${PENDING_1014058}`);
    }
  });

  it("dependency and library error rows exist for both commands with exact exit codes and state the recording was not judged", () => {
    const pageText = readPage();
    validateBidirectional(pageText);
    validateNextStepsAndSafety(pageText);

    const dropDep = pageText
      .split("\n")
      .filter((l) => !l.startsWith("| `<dependency-error>` |"))
      .join("\n");
    expect(() => validateBidirectional(dropDep)).toThrow(/<dependency-error>/);

    const dropNotJudged = pageText.replace("the recording was not judged", "the check continued");
    expect(() => validateNextStepsAndSafety(dropNotJudged)).toThrow(/not judged/);
  });

  it("every refusal and UNKNOWN row names the exact exit code produced by its source path and never assigns exit 3", async () => {
    const pageText = readPage();
    validateExitCodesAndStreams(pageText);

    expect(() => checkPayment(FIXTURE_318078, CH318078, "bad")).toThrow(/expected an exact FLOP amount/);
    expect(renderPayment(checkPayment(FIXTURE_318078, CH318078))).toContain("Expected miner payout (raw) UNKNOWN (no --amount given)");

    const nonEmptyDir = makeTempDir("obs-rec-full-");
    writeFileSync(join(nonEmptyDir, "keep.txt"), "x", "utf8");
    const folderMsg = readyOutFolder(nonEmptyDir);
    expect(folderMsg).toMatch(/is not empty; a record run writes only into a new one$/);

    const stageDir = join(makeTempDir("obs-rec-fail-"), "out");
    const crashed = await runRecordPayment(
      (rpcUrl) => network(() => ({ error: { code: -32000, message: "boom" } }), { rpcUrl }).t,
      { height: 456258, out: stageDir, channel: null, rpc: TESTNET_RPC_URL, sourceSha: null, clock: () => "2026-12-02T00:00:00Z" },
    );
    expect(crashed.code).toBe(1);

    const guardDir = join(makeTempDir("obs-rec-guard-"), "out");
    try {
      const refused = await runRecordPayment(
        (rpcUrl) => network(() => ({ result: "0x00" }), { rpcUrl }).t,
        {
          height: 456258,
          out: guardDir,
          channel: null,
          rpc: TESTNET_RPC_URL,
          sourceSha: null,
          clock: () => "2026-12-02T00:00:00Z",
          planner: {
            anchor: () => [{ method: "author_submitExtrinsic", params: ["0x00"], why: "disallowed" }],
            finalizedHeadHeader: () => [],
            block: () => [],
            parentMetadata: () => [],
            channel: () => [],
          },
        },
      );
      expect(refused.code).toBe(4);
      expect(refused.reason).toContain("refused before anything was sent:");
    } finally {
      resetAttempts();
    }

    const wrongCheckExit = pageText.replace(
      "| `expected an exact FLOP amount` | `stderr` | `2` |",
      "| `expected an exact FLOP amount` | `stderr` | `1` |",
    );
    expect(() => validateExitCodesAndStreams(wrongCheckExit)).toThrow(/must exit 2/);

    const exit3Rec = pageText.replace(
      "| `recorded block runtime is not reviewed for testnet` | `stderr` | `1` |",
      "| `recorded block runtime is not reviewed for testnet` | `stderr` | `3` |",
    );
    expect(() => validateExitCodesAndStreams(exit3Rec)).toThrow(/exit 3 is unassigned/);

    const nonZeroUnknown = pageText.replace(
      "| `Fees UNKNOWN (no attributable fee recorded)` | `stdout` | `0` |",
      "| `Fees UNKNOWN (no attributable fee recorded)` | `stdout` | `2` |",
    );
    expect(() => validateExitCodesAndStreams(nonZeroUnknown)).toThrow(/UNKNOWN row must exit 0/);
  });

  it("every refusal and UNKNOWN template on the page is still produced by the checker or recorder sources", () => {
    const pageText = readPage();
    validateBidirectional(pageText);

    const staleRow = pageText.replace(
      "\n## record-payment refusals\n",
      "| `stale invented refusal sentence` | `stderr` | `2` | `usage` | stale | none |\n\n## record-payment refusals\n",
    );
    expect(() => validateBidirectional(staleRow)).toThrow(/absent from source: stale invented refusal sentence/);

    const fieldRowCopied = pageText.replace(
      "\n## record-payment refusals\n",
      "| `expectedMinerRaw` | `stderr` | `2` | `usage` | JSON field name | none |\n\n## record-payment refusals\n",
    );
    expect(() => validateBidirectional(fieldRowCopied)).toThrow(/absent from source: expectedMinerRaw/);
  });

  it("no next step asks for a key, signing, spending, or undeclared network access", () => {
    const pageText = readPage();
    validateNextStepsAndSafety(pageText);

    const asksKey = pageText.replace(
      "Pass a plain non-negative decimal FLOP string",
      "Provide your key file and Pass a plain non-negative decimal FLOP string",
    );
    expect(() => validateNextStepsAndSafety(asksKey)).toThrow(/must not ask for a key/);

    const asksSpend = pageText.replace(
      "Pass the exact 32-byte channel ID",
      "Sign and send a transaction then Pass the exact 32-byte channel ID",
    );
    expect(() => validateNextStepsAndSafety(asksSpend)).toThrow(/must not ask for a key/);
  });

  it("no usage or bad-recording refusal advises retrying the unchanged command", () => {
    const pageText = readPage();
    validateNextStepsAndSafety(pageText);

    const retryUsage = pageText.replace(
      "Pass a plain non-negative decimal FLOP string",
      "Retry the command or Pass a plain non-negative decimal FLOP string",
    );
    expect(() => validateNextStepsAndSafety(retryUsage)).toThrow(/must not advise retry/);

    const retryRecording = pageText.replace(
      "Inspect the raw block events directly; the checker refuses multiple settlements for one channel in one block.",
      "Retry checking the same recording unchanged",
    );
    expect(() => validateNextStepsAndSafety(retryRecording)).toThrow(/must not advise retry/);
  });

  it("every UNKNOWN row treats the missing value as unknown and never calls null ancestry, missing fees, or null scoring safe, complete, or final", () => {
    const pageText = readPage();
    validateNextStepsAndSafety(pageText);

    const feesSafe = pageText.replace(
      "Attributable fee list is empty (`fees: []` in JSON, never `null`) for this block; an unlisted fee is always unknown, never `0`.",
      "Missing fees are safe to ignore.",
    );
    expect(() => validateNextStepsAndSafety(feesSafe)).toThrow(/safe, complete, passed, or final/);

    const ancestryFinal = pageText.replace(
      "| `Ancestry to reported finalized head UNKNOWN (<ancestry-reason>)` | `stdout` | `0` |",
      "| `Ancestry to reported finalized head UNKNOWN (<ancestry-reason>)` | `stdout` | `0` | Block is final. ",
    );
    expect(() => validateNextStepsAndSafety(ancestryFinal)).toThrow(/safe, complete, passed, or final/);
  });

  it("distinct sentences stay separate rows and no two rows differ only by a sample value", () => {
    const pageText = readPage();
    validateNoDuplicatesAndDistinctSentences(pageText);

    const twoHashes = pageText.replace(
      "\n## record-payment refusals\n",
      `| \`missing recorded parent metadata at 0x${"a".repeat(64)}\` | \`stderr\` | \`2\` | \`recording\` | sample | inspect recording |\n\n## record-payment refusals\n`,
    );
    expect(() => validateNoDuplicatesAndDistinctSentences(twoHashes)).toThrow(/duplicate normalized template/);

    const dropSecondHeight = pageText
      .split("\n")
      .filter((l) => !l.startsWith("| `height must be an integer between 1 and 4294967295` |"))
      .join("\n");
    expect(() => validateNoDuplicatesAndDistinctSentences(dropSecondHeight)).toThrow(/height must be an integer/);
  });

  it("every record-payment refusal and check-payment refusal is marked stderr, and every UNKNOWN line is marked stdout", () => {
    const pageText = readPage();
    validateExitCodesAndStreams(pageText);

    const badHeight = parseRecordPaymentArgs(["--height", "0", "--out", "out"]);
    expect(badHeight).toBe("--height must be an integer between 1 and 4294967295");
    expect(
      parseRefusalPage(pageText).recordRefusals.find((r) => r.template === badHeight)?.stream,
    ).toBe("stderr");

    const stdoutRefusal = pageText.replace(
      "| `missing --height` | `stderr` | `2` |",
      "| `missing --height` | `stdout` | `2` |",
    );
    expect(() => validateExitCodesAndStreams(stdoutRefusal)).toThrow(/must be stderr/);

    const recordInUnknown = pageText + "\n| `missing --height` | `stdout` | `0` | missed | fix |\n";
    expect(() => validateBidirectional(recordInUnknown)).toThrow(/absent from source: missing --height/);
  });

  it("the refusal page and its test contain no local paths, disallowed words, or runtime-joined words", () => {
    const pageText = readPage();
    validateCleanPublicText(pageText);
    expect(() => validateCleanPublicText(pageText + "\n/tmp/local\n")).toThrow(/absolute path/);
    expect(() => validateCleanPublicText(pageText + "\nSee progress/live.log\n")).toThrow(/local reference/);

    const wordDir = makeTempDir("obs-refusal-words-");
    const sampleList = join(wordDir, "words.txt");
    writeFileSync(sampleList, "sampleterm\n", "utf8");
    validateAgainstWordList(pageText, sampleList);
    expect(() => validateAgainstWordList(pageText + "\nsampleterm\n", sampleList)).toThrow(/disallowed word/);

    const externalList = process.env.OBSERVATORY_WORD_LIST_FILE;
    if (externalList) {
      validateAgainstWordList(pageText, externalList);
      const testSelf = readFileSync(new URL(import.meta.url), "utf8");
      validateAgainstWordList(testSelf, externalList);
    }

    const testSelf = readFileSync(new URL(import.meta.url), "utf8");
    expect(testSelf.match(/\[\s*"[^"\n]*"\s*(?:,\s*"[^"\n]*"\s*)+\]\.join\(""\)/g) ?? []).toEqual([]);
    const titles = [...testSelf.matchAll(/\b(?:it|test|describe)\(\s*["'`]([^"'`]*)["'`]/g)].map((m) => m[1]!);
    expect(titles.filter((t) => /\bway \d+\b|\bseat\b/i.test(t))).toEqual([]);
  });

  it("a recording refused by check-payment prints a concrete message listed on the page as its own row, not a bare slot", () => {
    const pageText = readPage();
    const copyDir = join(makeTempDir("obs-bad-sums-"), "rec");
    cpSync(FIXTURE_318078, copyDir, { recursive: true });
    const run = readdirSync(join(copyDir, "runs")).sort()[0]!;
    const tapePath = join(copyDir, "runs", run, "tape.jsonl");
    writeFileSync(tapePath, readFileSync(tapePath, "utf8") + "\n", "utf8");

    let thrown = "";
    try {
      checkPayment(copyDir, CH318078);
    } catch (e) {
      thrown = (e as Error).message;
    }
    expect(thrown).toBe("tape.jsonl differs from SHA256SUMS");

    const { checkRefusals, recordRefusals } = parseRefusalPage(pageText);
    const matching = checkRefusals.filter((r) => templateToRegex(r.template).test(thrown));
    expect(matching.length).toBeGreaterThan(0);
    expect(matching.filter((r) => !isBareSlotTemplate(r.template)).map((r) => r.template)).not.toEqual([]);
    for (const r of [...checkRefusals, ...recordRefusals]) {
      if (r.template !== "<dependency-error>") {
        expect(isBareSlotTemplate(r.template), r.template).toBe(false);
      }
    }
  });

  it("the Fees UNKNOWN line maps to an empty fees array in JSON and the page does not claim every UNKNOWN line is null", () => {
    const pageText = readPage();
    const finTest = readFileSync(join(OBS_ROOT, "test", "payment-finality.test.ts"), "utf8");
    const ch396572 = /^const CH396572 = "(0x[0-9a-f]{64})";$/m.exec(finTest)![1]!;
    const out = checkPayment(FIXTURE_318078, ch396572) as { fees: unknown };
    const text = renderPayment(out as never);
    expect(text).toContain("Fees UNKNOWN (no attributable fee recorded)");
    expect(Array.isArray(out.fees)).toBe(true);
    expect(out.fees).toEqual([]);

    const { unknowns } = parseRefusalPage(pageText);
    const feesRow = unknowns.find((r) => r.template === "Fees UNKNOWN (no attributable fee recorded)");
    expect(feesRow).toBeDefined();
    if (/corresponding to `null` in JSON|stays `UNKNOWN` \(`null` in JSON\)/.test(pageText)) {
      expect(out.fees).toBeNull();
    }
    expect(feesRow!.meaning).toContain("`fees: []`");
    expect(feesRow!.meaning).toContain("never `null`");
  });

  it("the ancestry UNKNOWN row matches compareFinalizedHeight when the reported finalized head is below the payment block", () => {
    const pageText = readPage();
    const block = "0x" + "a".repeat(64);
    const head = "0x" + "b".repeat(64);
    const other = "0x" + "c".repeat(64);
    const res = compareFinalizedHeight(block, 10, head, { number: "0x9", parentHash: other });
    expect(res).toBe(false);

    const { unknowns } = parseRefusalPage(pageText);
    const ancestryRow = unknowns.find((r) => r.template === "Ancestry to reported finalized head UNKNOWN (<ancestry-reason>)");
    expect(ancestryRow).toBeDefined();
    if (/only direct equality or parent link sets `true`\/`false`/.test(pageText)) {
      expect(res).not.toBe(false);
    }
    expect(ancestryRow!.nextStep).toMatch(/below the payment block/);
  });

  it("no next step of a check-payment refusal tells the user to record again or use an RPC node", () => {
    const pageText = readPage();
    const { checkRefusals } = parseRefusalPage(pageText);
    const toNetwork = /\b(?:re-?record|record\s+the\s+`?[a-z-]+`?\s+stage|record\s+again)\b|\brpc\s+node\b/i;
    const hits = checkRefusals.filter((r) => toNetwork.test(r.nextStep)).map((r) => r.template);
    expect(hits).toEqual([]);

    const mutated = pageText.replace(
      "Obtain a complete saved bundle that includes the anchor stage (`chain_getBlockHash(0)`).",
      "Re-record from a healthy testnet RPC node.",
    );
    expect(() => validateNextStepsAndSafety(mutated)).toThrow(/network connection/);
  });
});
