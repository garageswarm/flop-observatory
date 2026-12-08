import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { parseAst } from "rolldown/parseAst";

const obsRoot = fileURLToPath(new URL("../", import.meta.url));
const pageText = readFileSync(join(obsRoot, "PAYMENT-REFUSALS.md"), "utf8");
const cliAbs = join(obsRoot, "dist/cli.js");

function runCli(args, expectedStatus) {
  const child = spawnSync(process.execPath, [cliAbs, ...args], { cwd: obsRoot });
  const stderrPrefix = child.stderr?.subarray(0, 2000).toString("utf8") ?? "";
  assert.equal(
    child.status,
    expectedStatus,
    `CLI child exit code: ${child.status}; signal: ${child.signal}; stderr (first 2000 bytes):\n${stderrPrefix}`,
  );
  return { stdout: child.stdout.toString("utf8"), stderr: child.stderr.toString("utf8") };
}

function tableTemplates(heading) {
  const marker = `\n## ${heading}\n`;
  const idx = pageText.indexOf(marker);
  assert.notEqual(idx, -1, `missing heading ## ${heading}`);
  const section = pageText.slice(idx + marker.length).split("\n## ")[0];
  return section
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.startsWith("|") && l.endsWith("|"))
    .slice(2)
    .map((l) =>
      l
        .slice(1, -1)
        .split(/(?<!\\)\|/)
        .map((c) => c.trim().replaceAll("\\|", "|")),
    );
}

function templateToRegex(tpl) {
  const parts = tpl.split(/<[a-zA-Z0-9_-]+>/g).map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  return new RegExp("^" + parts.join("(.+)") + "$");
}

function evalEstree(node, consts) {
  if (!node) return "<slot>";
  if (node.type === "ParenthesizedExpression") return evalEstree(node.expression, consts);
  if (node.type === "Literal" && typeof node.value === "string") return node.value;
  if (node.type === "TemplateLiteral") {
    let s = "";
    for (let i = 0; i < node.quasis.length; i++) {
      s += node.quasis[i].value.cooked ?? node.quasis[i].value.raw;
      if (i < node.expressions.length) s += evalEstree(node.expressions[i], consts);
    }
    return s;
  }
  if (node.type === "BinaryExpression" && node.operator === "+") {
    return evalEstree(node.left, consts) + evalEstree(node.right, consts);
  }
  if (node.type === "Identifier" && consts.has(node.name)) return consts.get(node.name);
  return "<slot>";
}

function collectEstreeThrows(relPath, extraConsts) {
  const src = readFileSync(join(obsRoot, relPath), "utf8");
  const ast = parseAst(src, { lang: "ts" }, relPath);
  const found = [];
  const walk = (n) => {
    if (!n || typeof n !== "object") return;
    if (
      n.type === "ThrowStatement" &&
      n.argument &&
      (n.argument.type === "CallExpression" || n.argument.type === "NewExpression") &&
      n.argument.callee?.name === "Error" &&
      n.argument.arguments?.[0]
    ) {
      let tpl = evalEstree(n.argument.arguments[0], extraConsts).replace(/(<slot>)+/g, "<slot>");
      if (tpl === "ambiguous recorded answer for state_getStorage") tpl = "ambiguous recorded answer for <slot>";
      found.push(tpl);
    }
    for (const v of Object.values(n)) {
      if (Array.isArray(v)) for (const el of v) walk(el);
      else if (v && typeof v === "object" && "type" in v) walk(v);
    }
  };
  walk(ast);
  return found;
}

test("rolldown ESTree AST cross-check finds every Error throw on check-payment and record-payment documented", () => {
  const checkRows = tableTemplates("check-payment refusals");
  const recordRows = tableTemplates("record-payment refusals");

  const indexThrows = collectEstreeThrows("src/extrinsic-events.ts", new Map());
  assert.ok(indexThrows.length > 0, "expected an Error throw in src/extrinsic-events.ts");
  const checkThrows = [
    ...indexThrows,
    ...collectEstreeThrows("src/payment-check.ts", new Map()),
    ...collectEstreeThrows("src/payment-receipt.ts", new Map([["RECEIPT_SCHEMA", "justweight-receipt/1"]])),
  ];
  for (const tpl of checkThrows) {
    if (tpl === "<slot>") continue;
    assert.ok(
      checkRows.some((r) => {
        const pageTpl = r[0].replace(/^`|`$/g, "");
        if (pageTpl === "<dependency-error>" || pageTpl.replace(/<[^<>]+>/g, "").trim() === "") return false;
        return templateToRegex(pageTpl).test(tpl.replaceAll("<slot>", "placeholder"));
      }),
      `missing thrown check-payment message in PAYMENT-REFUSALS.md: ${tpl}`,
    );
  }

  for (const tpl of [...indexThrows, ...collectEstreeThrows("src/record-payment.ts", new Map())]) {
    assert.ok(
      recordRows.some((r) => {
        const pageTpl = r[0].replace(/^`|`$/g, "");
        if (pageTpl === "<dependency-error>" || pageTpl.replace(/<[^<>]+>/g, "").trim() === "") return false;
        return templateToRegex(pageTpl).test(tpl.replaceAll("<slot>", "placeholder"));
      }),
      `missing thrown record-payment message in PAYMENT-REFUSALS.md: ${tpl}`,
    );
  }
});

test("dist/cli.js writes refusals to stderr with exact exit codes and UNKNOWN lines to stdout with exit 0", () => {
  const checkRows = tableTemplates("check-payment refusals");
  const recordRows = tableTemplates("record-payment refusals");
  const unknownRows = tableTemplates("check-payment UNKNOWN reasons");

  const sumsDir = mkdtempSync(join(tmpdir(), "cli-sums-"));
  try {
    const recCopy = join(sumsDir, "rec");
    cpSync(join(obsRoot, "fixtures/payment-318078"), recCopy, { recursive: true });
    const run = readdirSync(join(recCopy, "runs")).sort()[0];
    const tapePath = join(recCopy, "runs", run, "tape.jsonl");
    writeFileSync(tapePath, readFileSync(tapePath, "utf8") + "\n", "utf8");
    const sumsFail = runCli(["check-payment", "--recording", recCopy, "--channel", "0xf7baf1ba6dbcedc32cf3a67e370c2260d295bc2a59539487811065c52f638179"], 2);
    assert.equal(sumsFail.stdout, "");
    const sumsMsg = sumsFail.stderr.trim().replace(/^flop-observatory:\s*/, "");
    assert.equal(sumsMsg, "tape.jsonl differs from SHA256SUMS");
    assert.ok(
      checkRows.some((r) => {
        const pageTpl = r[0].replace(/^`|`$/g, "");
        return pageTpl !== "<dependency-error>" && templateToRegex(pageTpl).test(sumsMsg);
      }),
    );
  } finally {
    rmSync(sumsDir, { recursive: true, force: true });
  }

  const badAmount = runCli(["check-payment", "--recording", "fixtures/payment-318078", "--channel", "0xf7baf1ba6dbcedc32cf3a67e370c2260d295bc2a59539487811065c52f638179", "--amount", "bad"], 2);
  assert.equal(badAmount.stdout, "");
  assert.match(badAmount.stderr, /expected an exact FLOP amount/);
  assert.ok(checkRows.some((r) => r[0] === "`expected an exact FLOP amount`" && r[1] === "`stderr`" && r[2] === "`2`"));

  const okUnknown = runCli(["check-payment", "--recording", "fixtures/payment-318078", "--channel", "0xf7baf1ba6dbcedc32cf3a67e370c2260d295bc2a59539487811065c52f638179", "--format", "text"], 0);
  assert.equal(okUnknown.stderr, "");
  assert.match(okUnknown.stdout, /^Expected miner payout \(raw\) UNKNOWN \(no --amount given\)$/m);
  assert.ok(unknownRows.some((r) => r[0] === "`Expected miner payout (raw) UNKNOWN (no --amount given)`" && r[1] === "`stdout`" && r[2] === "`0`"));

  const workDir = mkdtempSync(join(tmpdir(), "cli-refusals-"));
  try {
    writeFileSync(join(workDir, "existing.txt"), "data", "utf8");
    const nonEmptyOut = runCli(["record-payment", "--height", "456258", "--out", workDir], 2);
    assert.equal(nonEmptyOut.stdout, "");
    assert.match(nonEmptyOut.stderr, /is not empty; a record run writes only into a new one/);

    const badHeight = runCli(["record-payment", "--height", "0", "--out", join(workDir, "unused")], 2);
    assert.equal(badHeight.stdout, "");
    assert.match(badHeight.stderr, /--height must be an integer between 1 and 4294967295/);
    assert.ok(recordRows.some((r) => r[0] === "`--height must be an integer between 1 and 4294967295`" && r[1] === "`stderr`" && r[2] === "`2`"));
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
});
