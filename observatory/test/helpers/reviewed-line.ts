// The one helper over lineFor of src/scale/shape.ts, split out of the helper of the third
// recording so a test that finds a line loads no reader of a recording. It reads no file.
import { REVIEWED, type ReviewedShape, lineFor } from "../../src/scale/shape.js";

/** What finds a reviewed line: its spec name, its spec version and the genesis of the chain it was reviewed for. */
export type LineKey = Pick<ReviewedShape, "specName" | "specVersion" | "genesisHash">;

/**
 * The reviewed line of a spec for the chain of a genesis, through the one lookup, lineFor of
 * src/scale/shape.ts: by spec name, spec version and genesis together, never by a version alone.
 * The one helper over it; every test and helper finds a line through it or through
 * lineFor itself. Throws lineFor's own refusal when no line given is that one. The lines are the
 * reviewed list unless a test plants others.
 */
export function reviewedLine(key: LineKey, lines: readonly ReviewedShape[] = REVIEWED): ReviewedShape {
  const line = lineFor(key.specName, key.specVersion, key.genesisHash, lines);
  if (typeof line === "string") throw new Error(line);
  return line;
}
