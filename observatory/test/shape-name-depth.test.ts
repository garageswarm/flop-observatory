// A type name nests at most MAX_NAME_DEPTH levels. The level under the limit is named.
// Mutant shape-name-depth-off-by-one allows a name at the limit, so the throw below fails.
import { describe, expect, it } from "vitest";
import { parseMetadata } from "../src/scale/metadata.js";
import { ScaleError } from "../src/scale/reader.js";
import { MAX_NAME_DEPTH, typeName } from "../src/scale/shape.js";
import { def, metadata } from "./helpers/scale-write.js";

describe("type name depth", () => {
  it("refuses a name at MAX_NAME_DEPTH and names the level under it", () => {
    const types = [{ def: def.primitive("u8") }];
    for (let i = 0; i < MAX_NAME_DEPTH; i++) types.push({ def: def.sequence(i) });
    const md = parseMetadata(metadata(types, []));
    const nested = (levels: number): string => `${"Vec<".repeat(levels)}u8${">".repeat(levels)}`;
    expect(typeName(md, MAX_NAME_DEPTH - 1)).toBe(nested(MAX_NAME_DEPTH - 1));
    expect(() => typeName(md, MAX_NAME_DEPTH)).toThrow(new ScaleError(`type ${MAX_NAME_DEPTH} nests too deeply to be named`));
  });
});
