import { createHash } from "node:crypto";
import { lstatSync, readdirSync, realpathSync } from "node:fs";
import { join, posix } from "node:path";
import { readRegularFile } from "../dist/files.js";
import { judgeRecording } from "../dist/recording.js";

export const folder = "fixtures/testnet-1014049-note";
const manifest = folder + "/SHA256SUMS";
const manifestHash = "e6b3fce8757264808717ce6977da370ad2bcd55cb01080c9d697fac61e4b331c";
export const sha = bytes => createHash("sha256").update(bytes).digest("hex");

export function requireFact(condition, reason) {
  if (!condition) throw new Error(reason);
}

// Load once. The same buffers that match the manifest supply the recorder and decoder.
export function readEvidence(root) {
  function regular(path) {
    const absolute = join(root, path);
    let regularPath;
    try {
      regularPath = realpathSync(absolute) === absolute && lstatSync(absolute).isFile();
    } catch {
      throw new Error(path + ": missing or unreadable");
    }
    requireFact(regularPath, path + ": expected regular file");
    return readRegularFile(absolute);
  }
  const sums = regular(manifest);
  requireFact(sha(sums) === manifestHash, manifest + ": wrong digest");
  const files = new Map();
  let size = 0;
  for (const line of sums.toString().trimEnd().split("\n")) {
    const [digest, relative] = line.split("  ");
    const path = posix.join(folder, relative);
    requireFact(path.startsWith("fixtures/") && posix.relative(folder, path) === relative && !files.has(path), manifest + ": invalid path");
    const bytes = regular(path);
    requireFact(sha(bytes) === digest, path + ": wrong digest");
    files.set(path, bytes);
    size += bytes.length;
  }
  requireFact(files.size === 385 && size === 14097786, manifest + ": wrong inventory");
  function checkDirectory(path) {
    for (const entry of readdirSync(join(root, path), { withFileTypes: true })) {
      const child = path + "/" + entry.name;
      if (entry.isDirectory()) {
        requireFact([...files.keys()].some(p => p.startsWith(child + "/")), child + ": unexpected directory");
        checkDirectory(child);
      } else {
        requireFact(entry.isFile() && (files.has(child) || child === manifest), child + ": unexpected evidence");
      }
    }
  }
  checkDirectory(folder);

  function bytes(path) {
    requireFact(files.has(path), path + ": missing from inventory");
    return files.get(path);
  }
  function run(base, stage, directory) {
    const list = base + "/lists/" + stage + ".json";
    const names = ["run.json", "tape.jsonl", "SHA256SUMS"];
    const source = Object.fromEntries(names.map(name => [name, bytes(directory + "/" + name).toString()]));
    const result = judgeRecording(source, bytes(list).toString());
    requireFact(result.usable, directory + ": " + result.refused?.join(", "));
    requireFact(result.run.endpoint === "rpc wss://testnet.flop.network" && result.run.calls.failed === 0,
      directory + ": incomplete testnet recording");
    return result.calls.map((call, seq) => ({ ...call, value: call.answer.result, seq, tape: directory + "/tape.jsonl" }));
  }
  return { files, bytes, run };
}
