import { describe, expect, it } from "vitest";
import { hasAbsoluteLocalPath } from "../src/compare-provenance.js";

describe("saved provenance path classification", () => {
  it.each([
    [":", "manual-fetch"],
    [":", "host"],
    [",", "capture job"],
    [";", "capture job"],
    ["|", "capture job"],
  ])("marks a local path after delimiter %s and label %s", (delimiter, label) => {
    expect(hasAbsoluteLocalPath(label + delimiter + "/example/artifact.txt")).toBe(true);
    expect(hasAbsoluteLocalPath(label + delimiter + "~/artifact.txt")).toBe(true);
  });

  it("marks file URL, plain absolute, home-relative, hostless URL authority, drive and UNC paths as local", () => {
    for (const text of [
      new URL("file:///example/artifact.txt").href,
      "file://example.invalid/share/artifact.txt",
      "FILE://example.invalid/share/artifact.txt",
      "/example/artifact.txt",
      "~/private.txt",
      String.raw`~\private.txt`,
      "Holding a voucher refers to ~/private.txt in the saved guidance.",
      "https://user@/tmp/private",
      "https://@/tmp/private",
      "https://a@b@c/x",
      "https://example.invalid*x",
      String.raw`https://host\Users\name\private.txt`,
      "user@/tmp/private",
      "C:/example/artifact.txt",
      String.raw`C:\example\artifact.txt`,
      String.raw`\\example\share\artifact.txt`,
      "capture job /example/artifact.txt",
      "/",
      "source https://example.invalid/result, /example/artifact.txt",
      "source https://example.invalid/result,/example/artifact.txt",
      "source https://example.invalid/result;/example/artifact.txt",
      "source https://example.invalid/result|/example/artifact.txt",
      "source (https://example.invalid/result)/example/artifact.txt",
      "source https:///example/artifact.txt",
    ]) expect(hasAbsoluteLocalPath(text), text).toBe(true);
  });

  it("keeps plain provenance, relative paths and remote URLs including balanced parentheses and tilde segments", () => {
    for (const text of [
      "manual-fetch",
      "scripts/fetch.sh",
      "docs/~draft/note.md",
      "approx ~1/2",
      "fetch v2.1/beta",
      "release (candidate / held)",
      "candidate / https://example.invalid/fetch",
      "https://a.example.invalid https://b.example.invalid/fetch",
      "https://example.invalid/fetch",
      "https://example.invalid/(download)/file",
      "https://example.invalid/~operator/capture.json",
      "https://user@example.invalid/(v1)/capture.json",
      "source=https://example.invalid/files/capture.json",
      "ftp://example.invalid/capture.json",
      "https://[2001:db8::1]/fetch",
    ]) expect(hasAbsoluteLocalPath(text), text).toBe(false);
  });
});
