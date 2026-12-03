import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const PKG_DIR = new URL("../", import.meta.url).pathname;

describe("package.json check script truth", () => {
  it("runs typecheck, build, and offline test suite and every script or file it names exists", () => {
    const pkg = JSON.parse(readFileSync(join(PKG_DIR, "package.json"), "utf8")) as {
      scripts?: Record<string, string>;
    };
    const check = pkg.scripts?.check;
    expect(typeof check).toBe("string");
    expect(check).toBe("npm run typecheck && npm run build && npm test");

    const parts = check!
      .split("&&")
      .map((s) => s.trim())
      .filter(Boolean);
    expect(parts.length).toBeGreaterThan(0);

    for (const part of parts) {
      const tokens = part.split(/\s+/);
      if (tokens[0] === "npm" && tokens[1] === "run" && tokens[2]) {
        expect(typeof pkg.scripts?.[tokens[2]]).toBe("string");
        expect(pkg.scripts![tokens[2]]!.length).toBeGreaterThan(0);
      } else if (tokens[0] === "npm" && tokens[1] === "test") {
        expect(typeof pkg.scripts?.test).toBe("string");
        expect(pkg.scripts!.test!.length).toBeGreaterThan(0);
      }
      for (const tok of tokens) {
        if (/^\.?\/?(?:scripts|tools|src|dist)\//.test(tok) || /\.(?:sh|mjs|js|py)$/.test(tok)) {
          const target = join(PKG_DIR, tok);
          expect(existsSync(target), `script file named by check must exist: ${tok}`).toBe(true);
          expect(statSync(target).isFile(), `script target must be a regular file: ${tok}`).toBe(true);
        }
      }
    }
  });

  it("npm test builds before it runs the suite, so a clean checkout passes without a manual build", () => {
    const pkg = JSON.parse(readFileSync(join(PKG_DIR, "package.json"), "utf8")) as {
      scripts?: Record<string, string>;
    };
    expect(pkg.scripts?.test).toBe("npm run build && vitest run");
    // The build-free runner stays available for people who built already.
    expect(pkg.scripts?.["test:only"]).toBe("vitest run");
  });
});
