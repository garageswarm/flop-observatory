// The job id grammar and the object shape checks shared by the job modules.
// job-reconcile.ts, the release 38 reader, keeps its own copy and is never changed; a test holds
// its id acceptance equal to this grammar.

/** A job id: one letter or digit, then at most 63 letters, digits, dots, underscores, colons or hyphens. */
export const JOB_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;

export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function sameKeys(value: unknown, names: readonly string[]): value is Record<string, unknown> {
  if (!isRecord(value)) return false;
  const keys = Object.keys(value);
  if (keys.length !== names.length) return false;
  for (const name of names) {
    if (!Object.prototype.hasOwnProperty.call(value, name)) return false;
  }
  return true;
}

/** True when value is an object holding every required name, and no name outside required and optional. */
export function keysAre(value: unknown, required: readonly string[], optional: readonly string[] = []): value is Record<string, unknown> {
  if (!isRecord(value)) return false;
  for (const key of Object.keys(value)) {
    if (!required.includes(key) && !optional.includes(key)) return false;
  }
  for (const name of required) {
    if (!Object.prototype.hasOwnProperty.call(value, name)) return false;
  }
  return true;
}
