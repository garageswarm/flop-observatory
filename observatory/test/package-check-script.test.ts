import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const PKG_DIR = new URL("../", import.meta.url).pathname;

function readPackage(): { scripts?: Record<string, string> } {
  return JSON.parse(readFileSync(join(PKG_DIR, "package.json"), "utf8")) as {
    scripts?: Record<string, string>;
  };
}

function splitAndCommands(cmd: string): string[] {
  return cmd
    .split("&&")
    .map((s) => s.trim())
    .filter(Boolean);
}

/** Expand `npm run <name>` and `npm test` leaves into underlying shell commands in execution order. */
function expandNpmCommands(entry: string, scripts: Record<string, string>, seen = new Set<string>()): string[] {
  const out: string[] = [];
  for (const part of splitAndCommands(entry)) {
    const tokens = part.split(/\s+/);
    if (tokens[0] === "npm" && tokens[1] === "run" && tokens[2]) {
      const target = tokens[2];
      expect(seen.has(target), `cyclic npm script reference: ${target}`).toBe(false);
      const next = scripts[target];
      expect(typeof next, `missing script: ${target}`).toBe("string");
      seen.add(target);
      out.push(...expandNpmCommands(next!, scripts, seen));
      seen.delete(target);
    } else if (tokens[0] === "npm" && tokens[1] === "test") {
      expect(seen.has("test"), "cyclic npm script reference: test").toBe(false);
      const next = scripts.test;
      expect(typeof next, "missing script: test").toBe("string");
      seen.add("test");
      out.push(...expandNpmCommands(next!, scripts, seen));
      seen.delete("test");
    } else {
      out.push(part);
    }
  }
  return out;
}

function resolveAgentsPath(): string {
  const wholeRepoAgents = join(PKG_DIR, "../public-root/AGENTS.md");
  if (existsSync(wholeRepoAgents)) return wholeRepoAgents;
  return join(PKG_DIR, "../AGENTS.md");
}

describe("package.json check and test script truth", () => {
  it("check runs typecheck then test without building twice, and every script or file it names exists", () => {
    const pkg = readPackage();
    const scripts = pkg.scripts ?? {};
    const check = scripts.check;
    expect(typeof check).toBe("string");
    expect(check).toBe("npm run typecheck && npm test");

    const parts = splitAndCommands(check!);
    expect(parts.length).toBeGreaterThan(0);

    for (const part of parts) {
      const tokens = part.split(/\s+/);
      if (tokens[0] === "npm" && tokens[1] === "run" && tokens[2]) {
        expect(typeof scripts[tokens[2]]).toBe("string");
        expect(scripts[tokens[2]]!.length).toBeGreaterThan(0);
      } else if (tokens[0] === "npm" && tokens[1] === "test") {
        expect(typeof scripts.test).toBe("string");
        expect(scripts.test!.length).toBeGreaterThan(0);
      }
      for (const tok of tokens) {
        if (/^\.?\/?(?:scripts|tools|src|dist)\//.test(tok) || /\.(?:sh|mjs|js|py)$/.test(tok)) {
          const target = join(PKG_DIR, tok);
          expect(existsSync(target), `script file named by check must exist: ${tok}`).toBe(true);
          expect(statSync(target).isFile(), `script target must be a regular file: ${tok}`).toBe(true);
        }
      }
    }

    const expanded = expandNpmCommands(check!, scripts);
    expect(expanded).toEqual(["tsc -p tsconfig.check.json", "tsc -p tsconfig.json", "vitest run"]);
    expect(expanded.filter((cmd) => cmd === scripts.build)).toHaveLength(1);
  });

  it("test builds dist before invoking test:only, and test:only runs vitest directly", () => {
    const scripts = readPackage().scripts ?? {};
    expect(scripts["test:only"]).toBe("vitest run");
    expect(scripts.test).toBe("npm run build && npm run test:only");
    expect(expandNpmCommands("npm test", scripts)).toEqual(["tsc -p tsconfig.json", "vitest run"]);
  });

  it("package-bin.test.ts header documents npm test building first and test:only requiring a prior build", () => {
    const header = readFileSync(join(PKG_DIR, "test/package-bin.test.ts"), "utf8").split("\n").slice(0, 10).join("\n");
    expect(header).toContain("`npm test` builds before");
    expect(header).toContain("`npm run test:only`");
    expect(header).not.toContain("before `npm test` alone, run `npm run build`");
  });

  it("AGENTS.md does not tell callers to run build before npm test and explains check building once", () => {
    const agents = readFileSync(resolveAgentsPath(), "utf8");
    expect(agents).not.toMatch(/npm run build\nnpm test/);
    expect(agents).toContain("npm test");
    expect(agents).toContain("npm run test:only");
    expect(agents).toMatch(/`npm run check` runs the type check and `npm test` \(building once\)/);
  });

  it("CREDITS.md credits public PR #1 for the clean-checkout npm test build report without naming accounts", () => {
    const creditsPath = join(PKG_DIR, "CREDITS.md");
    expect(existsSync(creditsPath), "observatory/CREDITS.md must exist").toBe(true);
    const credits = readFileSync(creditsPath, "utf8");
    expect(credits).toMatch(/pull request #1/i);
    expect(credits).toMatch(/npm test/);
    expect(credits).not.toMatch(/@[A-Za-z0-9_-]+/);
    expect(credits).not.toMatch(/github\.com\/[A-Za-z0-9_-]+(?![\w-]*\/flop-observatory)/);
  });
});
