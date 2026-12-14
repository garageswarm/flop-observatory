import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { renderFaucetGuidance, runFaucetGuidanceCli } from "../scripts/faucet-guidance.mjs";

it("refuses a saved quotation with an absolute, home-relative, or hostless-URL local path without emitting a partial report", () => {
  const refusal = "Refused: saved guidance quotation contains a local path.";
  const known = "Voucher count: 1.";
  for (const path of [join("/example", "document.txt"), "~/private.txt", "https://user@/tmp/private"]) {
    const sentence = "Holding a voucher refers to " + path + " in the saved guidance.";
    expect(() => renderFaucetGuidance(known + "\n" + sentence), path).toThrow(refusal);

    const directory = mkdtempSync(join(tmpdir(), "faucet-guidance-"));
    try {
      const input = join(directory, "guidance.txt");
      writeFileSync(input, known + "\n" + sentence);
      let stdout = "", stderr = "";
      const code = runFaucetGuidanceCli(
        [input],
        { write: (value: string) => { stdout += value; } },
        { write: (value: string) => { stderr += value; } },
      );
      expect({ code, stdout, stderr }, path).toEqual({ code: 2, stdout: "", stderr: refusal + "\n" });
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  }
});

it("keeps a quotation with a relative reference or a remote URL including parenthesized segments", () => {
  for (const ref of ["example/document.txt", "https://example.invalid/document", "https://example.invalid/(download)/file"]) {
    const sentence = "Holding a voucher refers to " + ref + " in the saved guidance.";
    expect(renderFaucetGuidance(sentence)).toContain("**Holding:** “" + sentence + "”");
  }
});
