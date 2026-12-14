import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { expect, it, vi } from "vitest";
import { insidePackage, mutationTarget, mutationTestTarget } from "../scripts/mutate.mjs";

function source(relative: string): string {
  return readFileSync(new URL(relative, import.meta.url), "utf8");
}

function body(text: string, name: string): string {
  const start = text.indexOf(`function ${name}(`);
  expect(start, name).toBeGreaterThanOrEqual(0);
  const end = text.indexOf("\n}", start);
  expect(end, name).toBeGreaterThan(start);
  return text.slice(start, end);
}

function runDriftCli(fixtureDir: string, ...extra: string[]) {
  return runDriftAt(undefined, fixtureDir, ...extra);
}

async function runDriftAt(entry: string | undefined, fixtureDir: string, ...extra: string[]): Promise<{ exits: Array<{ code: number; stdout: string; stderr: string }>; out: string; err: string }> {
  const saved = process.argv;
  const out: string[] = [];
  const err: string[] = [];
  const exits: Array<{ code: number; stdout: string; stderr: string }> = [];
  process.argv = [saved[0]!, "cli.js", "drift", "--fixtures", fixtureDir, ...extra];
  const exitSpy = vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
    exits.push({ code: code ?? 0, stdout: out.join(""), stderr: err.join("") });
    if (exits.length === 1) throw new Error("__CLI_EXIT__");
  }) as never);
  const soSpy = vi.spyOn(process.stdout, "write").mockImplementation(((chunk: unknown) => {
    out.push(String(chunk));
    return true;
  }) as never);
  const seSpy = vi.spyOn(process.stderr, "write").mockImplementation(((chunk: unknown) => {
    err.push(String(chunk));
    return true;
  }) as never);
  try {
    vi.resetModules();
    if (entry === undefined) await import("../src/cli.js");
    else await import(/* @vite-ignore */ entry);
    await new Promise((r) => setImmediate(r));
  } finally {
    process.argv = saved;
    exitSpy.mockRestore();
    soSpy.mockRestore();
    seSpy.mockRestore();
  }
  return { exits, out: out.join(""), err: err.join("") };
}

it("keeps the protected-account scan based on full runs and all supported address widths", () => {
  const text = source("../src/live-page.ts");
  const scan = body(text, "findDeniedAccounts");
  expect(text).toContain("const HEX_RUN = /[0-9a-fA-F]{64,}/g;");
  expect(text).toContain("const SS58_RUN = /[1-9A-HJ-NP-Za-km-z]{46,}/g;");
  expect(scan).toContain("text.matchAll(HEX_RUN)");
  expect(scan).toContain("text.matchAll(SS58_RUN)");
  expect(scan).toMatch(/Math\.min\(49, run\.length - start\); size >= 46;/);
  expect(scan).toMatch(/key !== null && deniedKeys\.has\(key\)/);
});

it.each([
  ["../scripts/mutate.mjs", "insidePackage"],
  ["../src/cli.ts", "insideFixture"],
])("keeps the root and parent exclusions in %s", (path, name) => {
  const containment = body(source(path), name);
  expect(containment).toContain('child !== ""');
  expect(containment).toContain('child !== ".."');
  expect(containment).toContain('!child.startsWith(".." + sep)');
  expect(containment).toContain("!isAbsolute(child)");
});

it("keeps the copied-package checks ahead of mutation file and test access", () => {
  const text = source("../scripts/mutate.mjs");
  const lookup = body(text, "mutationTarget");
  expect(lookup).toMatch(/if \(isAbsolute\(file\) \|\| win32\.isAbsolute\(file\) \|\| !insidePackage\(lexicalPath, root\)\)/);
  expect(lookup).toContain("target = realpathSync(lexicalPath)");
  expect(lookup).toMatch(/return insidePackage\(target, root\) \? \{ target \} : \{ error:/);
  const testLookup = body(text, "mutationTestTarget");
  expect(testLookup).toMatch(/if \(isAbsolute\(test\) \|\| win32\.isAbsolute\(test\) \|\| !insidePackage\(lexicalPath, root\)\)/);
  expect(testLookup).toContain("target = realpathSync(lexicalPath)");
  expect(testLookup).toMatch(/return insidePackage\(target, root\) \? \{ target \} : \{ error:/);
  expect(text).toContain(".filter((t) => !mutationTestTarget(t, copyPkg).error)");
  expect(text).toMatch(/const \{ target, error \} = mutationTarget\(m\.file, copyPkg\);[\s\S]*?const \{ error: testError \} = mutationTestTarget\(m\.test, copyPkg\);[\s\S]*?readFileSync\(target, "utf8"\)/);
});

it("keeps metadata spec resolution behind both fixture checks", () => {
  const text = source("../src/cli.ts");
  const lookup = body(text, "fixtureSpecPath");
  expect(lookup).toMatch(/if \(isAbsolute\(name\) \|\| win32\.isAbsolute\(name\) \|\| !insideFixture\(root, path\)\)/);
  expect(lookup).toContain("physicalPath = realpathSync(path)");
  expect(lookup).toMatch(/if \(!insideFixture\(physicalRoot, physicalPath\)\)/);
  expect(body(text, "driftFor")).toMatch(/const rel = specPath \?\? fixtureSpecPath\(dir, name!\);[\s\S]*?readRegularFile\(rel\)/);
});

it("passes the whole hexadecimal run directly to the candidate loop", () => {
  const scan = body(source("../src/live-page.ts"), "findDeniedAccounts");
  expect(scan).toMatch(/for \(const \[run\] of text\.matchAll\(HEX_RUN\)\) \{\s*const hex = run\.toLowerCase\(\);\s*for \(let start = 0;/);
});

it("passes the whole address run directly to the candidate loop", () => {
  const scan = body(source("../src/live-page.ts"), "findDeniedAccounts");
  expect(scan).toMatch(/for \(const \[run\] of text\.matchAll\(SS58_RUN\)\) \{\s*for \(let start = 0;/);
});

it.each([
  ["../scripts/mutate.mjs", "insidePackage"],
  ["../src/cli.ts", "insideFixture"],
])("uses all four exclusions as the entire containment decision in %s", (path, name) => {
  const containment = body(source(path), name);
  const decision = containment.match(/^  return (.+);$/m)?.[1];
  expect(decision).toBe('child !== "" && child !== ".." && !child.startsWith(".." + sep) && !isAbsolute(child)');
});

it("requires the lexical mutation refusal to return before filesystem work", () => {
  const lookup = body(source("../scripts/mutate.mjs"), "mutationTarget");
  expect(lookup).toMatch(/if \(isAbsolute\(file\) \|\| win32\.isAbsolute\(file\) \|\| !insidePackage\(lexicalPath, root\)\) \{\s*return \{ error: [^}]+ \};\s*\}/);
});

it("requires the physical fixture refusal to stop before returning the path", () => {
  const lookup = body(source("../src/cli.ts"), "fixtureSpecPath");
  expect(lookup).toMatch(/if \(!insideFixture\(physicalRoot, physicalPath\)\) \{\s*fail\("[^"]+"\);\s*\}\s*return physicalPath;/);
});

it("enforces mutationTarget and mutationTestTarget containment at runtime for parent paths, roots, absolute paths, and escaping symlinks", () => {
  const sandbox = realpathSync(mkdtempSync(join(tmpdir(), "mutate-guard-rt-")));
  try {
    const pkgDir = join(sandbox, "repo", "observatory");
    mkdirSync(join(pkgDir, "src"), { recursive: true });
    mkdirSync(join(pkgDir, "scripts"), { recursive: true });
    mkdirSync(join(pkgDir, "test"), { recursive: true });

    const insideSrc = join(pkgDir, "src", "sample.ts");
    const insideTest = join(pkgDir, "test", "sample.test.ts");
    const insideScript = join(pkgDir, "scripts", "check.mjs");
    const outsideVictim = join(sandbox, "outside.mjs");
    writeFileSync(insideSrc, "export const x = 1;\n", "utf8");
    writeFileSync(insideTest, "export {};\n", "utf8");
    writeFileSync(insideScript, "console.log('[]');\n", "utf8");
    writeFileSync(outsideVictim, "throw new Error('outside');\n", "utf8");

    symlinkSync(outsideVictim, join(pkgDir, "src", "link-out.ts"));
    symlinkSync(outsideVictim, join(pkgDir, "scripts", "link-out.mjs"));

    expect(insidePackage(insideSrc, pkgDir)).toBe(true);
    expect(insidePackage(pkgDir, pkgDir)).toBe(false);
    expect(insidePackage(join(sandbox, "repo"), pkgDir)).toBe(false);
    expect(insidePackage(outsideVictim, pkgDir)).toBe(false);

    expect(mutationTarget("src/sample.ts", pkgDir)).toEqual({ target: insideSrc });
    expect(mutationTarget("src/missing.ts", pkgDir)).toEqual({ error: "file not found" });

    for (const badFile of [
      "",
      ".",
      "..",
      "../outside.ts",
      "../../outside.mjs",
      "../../missing-outside.ts",
      outsideVictim,
      "C:\\temp\\outside.ts",
      "src/link-out.ts",
    ]) {
      expect(mutationTarget(badFile, pkgDir), badFile).toEqual({
        error: "file must stay inside the copied package",
      });
    }

    expect(mutationTestTarget("test/sample.test.ts", pkgDir)).toEqual({ target: insideTest });
    expect(mutationTestTarget("scripts/check.mjs", pkgDir)).toEqual({ target: insideScript });
    expect(mutationTestTarget("test/missing.test.ts", pkgDir)).toEqual({ error: "test file not found" });

    for (const badTest of [
      "",
      ".",
      "..",
      "../outside.mjs",
      "../../outside.mjs",
      "scripts/../../../../outside.mjs",
      "scripts/../../../outside.mjs",
      outsideVictim,
      "C:\\temp\\outside.mjs",
      "scripts/link-out.mjs",
    ]) {
      expect(mutationTestTarget(badTest, pkgDir), badTest).toEqual({
        error: "test file must stay inside the copied package",
      });
    }
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
});

it("enforces fixtureSpecPath containment through the drift command line at runtime for parent paths, roots, absolute paths, and escaping symlinks", async () => {
  const sandbox = realpathSync(mkdtempSync(join(tmpdir(), "fixture-guard-rt-")));
  try {
    const root = fileURLToPath(new URL("../", import.meta.url));
    const file = "flop-protocol-params.excerpt.yaml";
    for (const scenario of ["drift-seeded", "drift-all-match"]) {
      const local = join(root, "fixtures", scenario);
      const spec = join(local, file);
      const copy = join(sandbox, scenario);
      cpSync(local, copy, { recursive: true });
      const override = await runDriftCli(local, "--spec", spec);
      expect(JSON.parse(override.out).spec_source).toBe(relative(root, spec));
      const external = await runDriftCli(copy);
      expect(JSON.parse(external.out).spec_source).toBe(relative(root, join(copy, file)));
      const alias = join(sandbox, "alias-" + scenario);
      symlinkSync(local, alias, "dir");
      const aliased = await runDriftCli(alias);
      expect(aliased.exits).toEqual([]);
      expect(JSON.parse(aliased.out).spec_source).toBe(relative(root, spec));
      const packaged = await runDriftCli(local);
      expect.soft(JSON.parse(packaged.out).spec_source).toBe("fixtures/params/" + file);
    }

    // Vary a bundled default only in a disposable package, never in the checkout.
    const pkg = join(sandbox, "package");
    const seeded = join(pkg, "fixtures", "drift-seeded");
    const other = join(pkg, "fixtures", "other");
    cpSync(join(root, "src"), join(pkg, "src"), { recursive: true });
    cpSync(join(root, "package.json"), join(pkg, "package.json"));
    mkdirSync(join(pkg, "node_modules"));
    symlinkSync(join(root, "node_modules", "yaml"), join(pkg, "node_modules", "yaml"), "dir");
    cpSync(join(root, "fixtures", "drift-seeded"), seeded, { recursive: true });
    cpSync(seeded, other, { recursive: true });
    const entry = pathToFileURL(join(pkg, "src", "cli.ts")).href;
    async function label(folder: string, variant: string): Promise<string> {
      const result = await runDriftAt(entry + "?case=" + variant, folder);
      expect(result.exits).toEqual([]);
      return JSON.parse(result.out).spec_source;
    }
    expect(await label(seeded, "default")).toBe("fixtures/params/" + file);
    expect(await label(other, "other")).toBe(relative(pkg, join(other, file)));

    const meta = join(seeded, "meta.json");
    const original = readFileSync(meta, "utf8");
    writeFileSync(meta, JSON.stringify({ ...JSON.parse(original), params_spec: "./" + file }));
    expect(await label(seeded, "spelling")).toBe(relative(pkg, join(seeded, file)));
    writeFileSync(meta, original);
    const yaml = join(seeded, file);
    writeFileSync(yaml, readFileSync(yaml, "utf8") + "\n");
    expect(await label(seeded, "bytes")).toBe(relative(pkg, yaml));

    const srcFixture = fileURLToPath(new URL("../fixtures/drift-long-decimal", import.meta.url));
    const fxDir = join(sandbox, "fixture");
    cpSync(srcFixture, fxDir, { recursive: true });
    const baseMeta = JSON.parse(readFileSync(join(fxDir, "meta.json"), "utf8"));

    const outsideSpec = join(sandbox, "outside.yaml");
    writeFileSync(outsideSpec, readFileSync(join(fxDir, "spec.yaml"), "utf8"), "utf8");
    symlinkSync(outsideSpec, join(fxDir, "link-out.yaml"));

    const okRun = await runDriftCli(fxDir);
    expect(okRun.exits).toEqual([]);
    expect(JSON.parse(okRun.out).matches).toBe(2);

    writeFileSync(join(fxDir, "meta.json"), JSON.stringify({ ...baseMeta, params_spec: "missing-inside.yaml" }, null, 2), "utf8");
    const missingInside = await runDriftCli(fxDir);
    expect(missingInside.exits[0]?.code).toBe(2);
    expect(missingInside.exits[0]?.stderr).toContain("cannot read fixture params_spec:");

    for (const badSpec of [
      ".",
      "..",
      "../outside.yaml",
      "../missing-outside.yaml",
      outsideSpec,
      "C:\\temp\\outside.yaml",
      "link-out.yaml",
    ]) {
      writeFileSync(join(fxDir, "meta.json"), JSON.stringify({ ...baseMeta, params_spec: badSpec }, null, 2), "utf8");
      const refusedRun = await runDriftCli(fxDir);
      expect(refusedRun.exits[0], badSpec).toEqual({
        code: 2,
        stdout: "",
        stderr: "flop-observatory: params_spec must name a file inside the fixture directory\n",
      });
    }
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
});
