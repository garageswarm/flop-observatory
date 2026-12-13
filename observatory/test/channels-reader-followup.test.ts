import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parseExactJSON, UNPARSED } from "../scripts/exact-integer-json.mjs";
import { renderSavedChannels, runChannelsReader } from "../scripts/channels-reader.mjs";

const synthetic = {
  statusKey: "status",
  settled: "synthetic-settled",
  notSettled: ["synthetic-open"],
  escrowScaleConfirmed: true,
};

const expectedUnknownEscrow = [
  "Row 1: settled | escrow: UNKNOWN | aggregateGn: 5 | G_n per FLOP: UNKNOWN | count: UNKNOWN",
];

function runCliOnBody(body: string) {
  const scratch = mkdtempSync(join(tmpdir(), "channels-defect3-"));
  try {
    const path = join(scratch, "envelope.json");
    writeFileSync(path, body, "utf8");
    let stdout = "";
    let stderr = "";
    const status = runChannelsReader(
      [path, "4"],
      { write: (text: string) => { stdout += text; } },
      { write: (text: string) => { stderr += text; } },
    );
    return { status, stdout, stderr };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

describe("public 23 channels-reader defect 3 follow-up checks (red-first)", () => {
  it("defect 3 (explorer envelope and CLI): settled row with null or empty quoted escrow stays UNKNOWN", () => {
    const absentEscrowEnv = '{"data":[{"status":"settled","aggregateGn":"5"}]}';
    const nullWorkEnv = '{"data":[{"status":"settled","escrow":"2000000000000000000","aggregateGn":null}]}';
    const nullEscrowEnv = '{"data":[{"status":"settled","escrow":null,"aggregateGn":"5"}]}';
    const emptyEscrowEnv = '{"data":[{"status":"settled","escrow":"","aggregateGn":"5"}]}';

    expect(renderSavedChannels(absentEscrowEnv, "4")).toEqual(expectedUnknownEscrow);
    expect(renderSavedChannels(nullWorkEnv, "4")).toEqual([
      "Row 1: settled | escrow: 2000000000000000000 | aggregateGn: missing | G_n per FLOP: missing | count: missing",
    ]);

    expect({
      envelopeNullEscrow: renderSavedChannels(nullEscrowEnv, "4"),
      envelopeEmptyEscrow: renderSavedChannels(emptyEscrowEnv, "4"),
      cliNullEscrow: runCliOnBody(nullEscrowEnv),
      cliEmptyEscrow: runCliOnBody(emptyEscrowEnv),
    }).toEqual({
      envelopeNullEscrow: expectedUnknownEscrow,
      envelopeEmptyEscrow: expectedUnknownEscrow,
      cliNullEscrow: { status: 0, stdout: expectedUnknownEscrow[0] + "\n", stderr: "" },
      cliEmptyEscrow: { status: 0, stdout: expectedUnknownEscrow[0] + "\n", stderr: "" },
    });
  });

  it("defect 3 (bare array with schema): settled row with null or empty quoted escrow stays UNKNOWN", () => {
    const absentEscrowBare = '[{"status":"synthetic-settled","aggregateGn":5}]';
    const nullEscrowBare = '[{"status":"synthetic-settled","escrow":null,"aggregateGn":5}]';
    const emptyEscrowBare = '[{"status":"synthetic-settled","escrow":"","aggregateGn":5}]';

    expect(renderSavedChannels(absentEscrowBare, "4", synthetic)).toEqual(expectedUnknownEscrow);

    expect({
      bareNullEscrow: renderSavedChannels(nullEscrowBare, "4", synthetic),
      bareEmptyEscrow: renderSavedChannels(emptyEscrowBare, "4", synthetic),
    }).toEqual({
      bareNullEscrow: expectedUnknownEscrow,
      bareEmptyEscrow: expectedUnknownEscrow,
    });
  });
});

describe("missing escrow parser scope", () => {
  const escrowOnly = { preserveStrings: false, allowMissingIntegerField: "escrow" };

  it("keeps null and empty integers unparsed without an opt-in", () => {
    expect(parseExactJSON('{"escrow":null,"fee":""}')).toEqual({ escrow: UNPARSED, fee: UNPARSED });
  });

  it("keeps other integer fields strict when escrow opts in", () => {
    expect(parseExactJSON('{"escrow":null,"fee":null,"nonce":""}', escrowOnly))
      .toEqual({ escrow: null, fee: UNPARSED, nonce: UNPARSED });
    expect(parseExactJSON('{"escrow":"","fee":""}', escrowOnly)).toEqual({ escrow: "", fee: UNPARSED });
  });

  it("parses canonical quoted escrow and rejects noncanonical quoted escrow", () => {
    expect(parseExactJSON('{"escrow":"10"}', escrowOnly)).toEqual({ escrow: 10n });
    expect(parseExactJSON('{"escrow":"01"}', escrowOnly)).toEqual({ escrow: UNPARSED });
  });

  it("rejects integer booleans even when escrow opts in", () => {
    for (const value of ["true", "false"]) {
      expect(parseExactJSON(`{"escrow":${value},"fee":${value}}`, escrowOnly))
        .toEqual({ escrow: UNPARSED, fee: UNPARSED });
    }
  });
});
