// src/scale/block.ts as it answers when the reviewed list has no line for testnet 1014058: the pending decision
// lives in the code that reads that list, so it is loaded over a list with the line left out.
import { vi } from "vitest";

export async function blockWithout1014058(): Promise<typeof import("../../src/scale/block.js")> {
  vi.resetModules();
  vi.doMock("../../src/scale/shape.js", async (original) => {
    const shape = await original<typeof import("../../src/scale/shape.js")>();
    const REVIEWED = Object.freeze(shape.REVIEWED.filter((r) => !(r.specName === "flop-testnet" && r.specVersion === 1014058)));
    return { ...shape, REVIEWED };
  });
  try {
    return await import("../../src/scale/block.js");
  } finally {
    vi.doUnmock("../../src/scale/shape.js");
    vi.resetModules();
  }
}
