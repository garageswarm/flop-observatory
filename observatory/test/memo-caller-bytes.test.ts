// The memo keeps a parse of its own copy of the bytes (the aliasing fault named in a read of the plan): a caller that writes into the
// array it handed to parseMetadata must not change what a later caller of the same bytes is given.
// Green on the build; red when the memo parses the caller's array (runs/mut314.py alias).
import { expect, it } from "vitest";
import { parseMetadata } from "../src/scale/metadata.js";
import { cat, def, metadata, str, u32 } from "./helpers/scale-write.js";

function synthetic(): Uint8Array {
  return metadata(
    [
      { def: def.primitive("u8") },
      { def: def.primitive("str") },
      { def: def.primitive("u32") },
      { path: ["RuntimeVersion"], def: def.composite([{ name: "spec_name", type: 1 }, { name: "spec_version", type: 2 }]) },
    ],
    [
      {
        name: "System",
        index: 0,
        entries: [{ name: "Tag", map: { hashers: ["Twox64Concat"], key: 0, value: 0 }, fallback: new Uint8Array([0x11, 0x22, 0x33, 0x44]) }],
        constants: [{ name: "Version", type: 3, value: cat(str("tzkv-runtime"), u32(920_001)) }],
      },
    ],
  );
}

it("a kept parse does not change when the caller later writes into the bytes it parsed", () => {
  const callers = synthetic();
  const pristine = Uint8Array.from(callers);
  const md = parseMetadata(callers);
  const fallback = Array.from(md.pallets[0]!.storage!.entries[0]!.fallback);
  const value = Array.from(md.pallets[0]!.constants[0]!.value);
  expect(fallback).toEqual([0x11, 0x22, 0x33, 0x44]);
  callers.fill(0xee);
  const again = parseMetadata(pristine);
  expect(again).toBe(md);
  expect(Array.from(again.pallets[0]!.storage!.entries[0]!.fallback)).toEqual(fallback);
  expect(Array.from(again.pallets[0]!.constants[0]!.value)).toEqual(value);
});
