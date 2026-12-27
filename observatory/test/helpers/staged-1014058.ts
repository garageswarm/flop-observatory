// Testnet 1014058 with a made up reviewed line, for the decisions around it only: which runtime a record belongs
// to, and whether its decoder is asked at all. Nothing is known about its records, so the decoder gives no value
// for one here. Everything else a recording needs is read with 1014049's line.
import { vi } from "vitest";
import * as block from "../../src/scale/block.js";
import { type ChannelDecoderApproval, REVIEWED, type ReviewedShape } from "../../src/scale/shape.js";
import { hexOf, markerBytes, markerOf } from "./scale-write.js";

const BASE = 1014049;
export const STAGED = 1014058;
/** The decoder's answer to a channel record of 1014058: the gate let it through, and there is no value. */
export const NO_VALUE = "ComputeChannel.Channels: no 1014058 record is known";
export const stagedLine: ReviewedShape = { ...REVIEWED.find((r) => r.specName === "flop-testnet" && r.specVersion === BASE)!, specVersion: STAGED };
export const stagedApproval: ChannelDecoderApproval = {
  genesisHash: stagedLine.genesisHash, specName: stagedLine.specName, specVersion: STAGED,
  metadataSha256: stagedLine.metadataSha256, shapeSha256: stagedLine.shapeSha256, reviewSha256: "ab".repeat(32),
};

/** Admits 1014058 until the mocks are restored. The approvals stand in for the shipped, empty list. */
export function stage1014058(approvals: readonly ChannelDecoderApproval[] = []): void {
  const base = <T extends { specVersion: number; lastRuntimeUpgrade: Uint8Array }>(input: T): T =>
    input.specVersion === STAGED ? { ...input, specVersion: BASE, lastRuntimeUpgrade: markerBytes(BASE) } : input;
  const { runtimeOfBlock, channelDecoderApproved, decodeBlockEvents, decodeStorageValue, storageKeyOf, storagePrefixOf, decodeConstantValue, escrowAccountOf } = { ...block };
  vi.spyOn(block, "runtimeOfBlock").mockImplementation((marker, genesis) =>
    hexOf(marker) === markerOf(STAGED) && genesis === stagedLine.genesisHash ? { found: true, reviewed: { ...stagedLine } } : runtimeOfBlock(marker, genesis));
  vi.spyOn(block, "channelDecoderApproved").mockImplementation((line) => channelDecoderApproved(line, approvals));
  vi.spyOn(block, "decodeBlockEvents").mockImplementation((input) => decodeBlockEvents(base(input)));
  vi.spyOn(block, "decodeStorageValue").mockImplementation((input) =>
    input.specVersion === STAGED && input.pallet === "ComputeChannel" && input.answer !== null ? { decoded: false, refused: NO_VALUE } : decodeStorageValue(base(input)));
  vi.spyOn(block, "storageKeyOf").mockImplementation((input) => storageKeyOf(base(input)));
  vi.spyOn(block, "storagePrefixOf").mockImplementation((input) => storagePrefixOf(base(input)));
  vi.spyOn(block, "decodeConstantValue").mockImplementation((input) => decodeConstantValue(base(input)));
  vi.spyOn(block, "escrowAccountOf").mockImplementation((input) => escrowAccountOf(base(input)));
}
