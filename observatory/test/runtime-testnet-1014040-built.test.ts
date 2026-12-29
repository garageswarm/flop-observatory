// The recorded window of flop-testnet 1014040 through the decoder as built: the module package.json
// exports as flop-observatory/scale/block, dist/scale/block.js,
// the build of src/scale/block.ts that another package imports (imd-flop reaches the decoder so).
// The check builds before it tests (scripts/check.sh: build, then test), so the build read here is
// the build of this commit. Every block of the window is decoded through it, and the answer must be,
// value for value, the answer of src/scale/block.ts in test/runtime-testnet-1014040.test.ts: the same
// blocks decoded, the same events, the same refusals (none) and the same pending reads (none). No
// mutant names this file: the mutation runner's copy of the repo holds no build, so the mutants of
// the window are killed in test/runtime-testnet-1014040.test.ts, through the source.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import * as source from "../src/scale/block.js";
import { parseMetadata } from "../src/scale/metadata.js";
import { type BlockDoor, decodeWindow, recordedWindow } from "./helpers/recorded-testnet-window.js";
import { reviewedLine } from "./helpers/reviewed-line.js";
import { cat, compact, u32, u8 } from "./helpers/scale-write.js";

const pkg = (rel: string) => readFileSync(new URL(`../${rel}`, import.meta.url), "utf8");
/** The file the package exports for ./scale/block, read from package.json, never typed here. */
const EXPORTED = (JSON.parse(pkg("package.json")) as { exports: Record<string, { default: string }> }).exports["./scale/block"]?.default as string;
const built = (await import(new URL(`../${EXPORTED}`, import.meta.url).href)) as typeof source;
const BUILT: BlockDoor = { runtimeOfBlock: built.runtimeOfBlock, decodeBlockEvents: built.decodeBlockEvents };
const SOURCE: BlockDoor = { runtimeOfBlock: source.runtimeOfBlock, decodeBlockEvents: source.decodeBlockEvents };
const W = recordedWindow();
const H = W.blocks[0] as (typeof W.blocks)[number];

describe("the window of 1014040 through the decoder as built, dist/scale/block.js", () => {
  it("reads the door the package exports for ./scale/block: the build of src/scale/block.ts", () => {
    expect(EXPORTED).toBe("./dist/scale/block.js");
    expect(Object.keys(built).sort()).toEqual(Object.keys(source).sort());
  });

  for (const first of [304224, 304324, 304424, 304524, 304624, 304724]) {
    const last = first + 99;
    it(`decodes blocks ${first}–${last} through the build exactly as through the source`, () => {
      expect([W.size, W.blocks.length, W.first, W.height]).toEqual([600, 600, 304224, 304823]);
      const offset = first - W.first;
      const blocks = W.blocks.slice(offset, offset + 100);
      expect(blocks).toHaveLength(100);
      expect(blocks.map((block) => block.n)).toEqual(Array.from({ length: 100 }, (_, i) => first + i));

      const window = { ...W, first, height: last, size: blocks.length, blocks };
      const fromBuild = decodeWindow(window, BUILT, pkg);
      expect([fromBuild.size, fromBuild.decoded.length, fromBuild.refused, fromBuild.pending, fromBuild.complete]).toEqual([window.size, window.size, [], [], true]);
      expect(fromBuild).toEqual(decodeWindow(window, SOURCE, pkg));
    }, 120_000);
  }

  it("reads the new permission byte through the build: two Proxy.ProxyAdded records, ValidatorActivation then Any", () => {
    const line = reviewedLine({ specName: H.parentVersion?.specName as string, specVersion: H.parentVersion?.specVersion as number, genesisHash: W.genesis });
    const md = parseMetadata(W.executing.bytes);
    const variantsOf = (id: number | null | undefined) => {
      const d = id === null || id === undefined ? undefined : md.types.at(id)?.def;
      if (d?.kind !== "variant") throw new Error(`type ${id} is not an enum`);
      return d.variants;
    };
    const list = md.types.at(md.pallets.find((p) => p.name === "System")?.storage?.entries.find((e) => e.name === "Events")?.value as number)?.def;
    const record = list?.kind === "sequence" ? md.types.at(list.type)?.def : undefined;
    const phase = variantsOf(record?.kind === "composite" ? record.fields.find((f) => f.name === "phase")?.type : undefined).find((v) => v.name === "Initialization")?.index as number;
    const proxy = md.pallets.find((p) => p.name === "Proxy");
    const added = variantsOf(proxy?.event).find((v) => v.name === "ProxyAdded");
    const index = (name: string) => variantsOf(added?.fields.find((f) => f.name === "proxy_type")?.type).find((v) => v.name === name)?.index as number;
    const entry = (permission: number) => cat(u8(phase), u8(proxy?.index as number), u8(added?.index as number), new Uint8Array(32).fill(0x11), new Uint8Array(32).fill(0x22), u8(permission), u32(0), compact(0));
    const vector = cat(compact(2), entry(index("ValidatorActivation")), entry(index("Any")));
    const got = built.decodeBlockEvents({ specName: line.specName, specVersion: line.specVersion, genesisHash: W.genesis, metadata: W.executing.bytes, lastRuntimeUpgrade: H.lastRuntimeUpgrade as Uint8Array, shapeText: pkg(line.shapeFile), events: vector });
    expect(got.decoded ? got.events.map((e) => [`${e.pallet}.${e.event}`, (e.fields as { proxy_type: { variant: string } }).proxy_type.variant]) : got.refused).toEqual([["Proxy.ProxyAdded", "ValidatorActivation"], ["Proxy.ProxyAdded", "Any"]]);
    expect(got).toEqual(source.decodeBlockEvents({ specName: line.specName, specVersion: line.specVersion, genesisHash: W.genesis, metadata: W.executing.bytes, lastRuntimeUpgrade: H.lastRuntimeUpgrade as Uint8Array, shapeText: pkg(line.shapeFile), events: vector }));
  });
});
