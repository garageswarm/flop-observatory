// What a check workflow runs, read from its parsed YAML, for test/check-workflows.test.ts (the outside
// review's G16_2). The test holds each workflow to an exact list of what it runs; these read the
// lists out of a workflow as GitHub reads them:
// - every `uses:` anywhere in the file, in the file's order;
// - every `run:` with the folder it runs in, the working directory normalized as GitHub resolves it
//   (`./observatory`, `observatory/` and `imd-flop/../observatory` are all `observatory`, no
//   working directory is the checkout's root `.`, and `${{ matrix.<key> }}` is each value of that
//   matrix key, in order);
// - whether one run line calls the observatory's full check, by any spelling the test knows of.
// The test refuses `defaults`, `shell` and every other key the five do not use, so no default
// working directory or shell is left for these to read.
import { posix } from "node:path";

/** A step as the parsed YAML gives it. */
export type Step = Record<string, unknown> & { name?: string; uses?: string; run?: string; "working-directory"?: string; with?: Record<string, unknown> };
/** A job as the parsed YAML gives it. */
export type Job = Record<string, unknown> & { steps?: Step[]; strategy?: { matrix?: Record<string, unknown> } };

/** A working directory as GitHub resolves it from the checkout's root: none is the root, `.`. */
export function normalDir(dir: string | undefined): string {
  if (dir === undefined) return ".";
  return posix.normalize(dir).replace(/\/+$/, "") || ".";
}

const MATRIX = /^\$\{\{\s*matrix\.([A-Za-z0-9_-]+)\s*\}\}$/;

/** The folders a step runs in: one, or each value of the matrix key its working directory names. */
export function dirsOf(step: Step, job: Job): string[] {
  const dir = step["working-directory"];
  const key = typeof dir === "string" ? MATRIX.exec(dir.trim())?.[1] : undefined;
  if (key === undefined) return [normalDir(dir)];
  const values = job.strategy?.matrix?.[key];
  if (!Array.isArray(values)) throw new Error(`the working directory names matrix.${key}, which the job does not list`);
  return values.map((v) => normalDir(String(v)));
}

/** Every `run:` of the workflow's jobs, in order, as [folder, run line], once for each folder it runs in. */
export function runsOf(workflow: Record<string, unknown>): Array<[string, string]> {
  const out: Array<[string, string]> = [];
  for (const job of Object.values((workflow.jobs ?? {}) as Record<string, Job>)) {
    for (const step of job.steps ?? []) {
      if (step.run === undefined) continue;
      for (const dir of dirsOf(step, job)) out.push([dir, String(step.run)]);
    }
  }
  return out;
}

/** Every value of a `uses:` key anywhere in the workflow, in the file's order: a step's, or a job's that calls another workflow. */
export function usesOf(node: unknown): string[] {
  if (Array.isArray(node)) return node.flatMap((n) => usesOf(n));
  if (typeof node !== "object" || node === null) return [];
  return Object.entries(node).flatMap(([k, v]) => (k === "uses" ? [String(v)] : usesOf(v)));
}

/** Every key and every scalar value in the workflow, as text. */
export function textsOf(node: unknown): string[] {
  if (Array.isArray(node)) return node.flatMap((n) => textsOf(n));
  if (typeof node === "object" && node !== null) return Object.entries(node).flatMap(([k, v]) => [k, ...textsOf(v)]);
  return node === null || node === undefined ? [] : [String(node)];
}

/** Whether an action is actions/checkout, its name in any case: GitHub reads an action's owner and name without regard to case. */
export const isCheckout = (uses: unknown): boolean => typeof uses === "string" && /^\s*actions\/checkout(?:@|\/|\s*$)/i.test(uses);

/**
 * Whether a run line, in the folder it runs in, calls the observatory's full check:
 * - it names `check.sh` as a file of its own (`scripts/check.sh`, `../observatory/scripts/check.sh`),
 *   though not imd-flop's `offline-check.sh`;
 * - or it runs in observatory/ or names the observatory anywhere (`--prefix observatory`,
 *   `cd observatory`, `-C ./observatory/`), and names `check` as a word of its own, so `npm run
 *   check`, `npm run-script check` and `npm rum check` all count, while `npm run typecheck` does not.
 */
export function callsFullCheck(dir: string, run: string): boolean {
  if (/(?<![\w.-])check\.sh\b/i.test(run)) return true;
  const inObservatory = dir === "observatory" || dir.startsWith("observatory/") || /observatory/i.test(run);
  return inObservatory && /(?<![\w.-])check(?![\w.-])/i.test(run);
}
