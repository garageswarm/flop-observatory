import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {test} from "node:test";

test("the package description uses public product language", () => {
  const manifest = JSON.parse(readFileSync("package.json", "utf8"));
  assert.doesNotMatch(manifest.description, /\bM0\b/);
});
