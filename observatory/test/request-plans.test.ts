// The logical reads of the derived request lists (test/helpers/requests), in their order. The third,
// fourth and fifth plans are read with made up ids and hashes, so no record of a run is needed: what is
// held is which entry is asked, with which names as its keys. The sixth is held to the list its own
// recording keeps, byte for byte.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parseMetadata } from "../src/scale/metadata.js";
import { recorded } from "./helpers/recorded.js";
import * as core from "./helpers/requests/core.js";
import * as list3 from "./helpers/requests/list-3.js";
import * as list4 from "./helpers/requests/list-4.js";
import * as list5 from "./helpers/requests/list-5.js";
import * as list6 from "./helpers/requests/list-6.js";

const MD = parseMetadata(recorded().metadata);

/** A list's inputs under its own names, every id, hash and height made up and each one different. */
function planted<A extends string, C extends string, B extends string, M extends string>(names: core.Names<A, C, B, M>): core.Inputs<A, C, B, M> {
  let n = 0;
  const made = <T>(value: T) => ({ file: "planted", field: "planted", value });
  const hex = () => made("0x" + (++n).toString(16).padStart(2, "0").repeat(32));
  const height = () => made(1000 + ++n);
  const each = <K extends string, T>(keys: readonly K[], value: () => T) => Object.fromEntries(keys.map((k) => [k, value()])) as Record<K, T>;
  return {
    accounts: each(names.accounts, hex),
    channels: each(names.channels, hex),
    blocks: each(names.blocks, () => ({ height: height(), hash: hex() })),
    mentioned: each(names.mentioned, () => ({ height: height() })),
  };
}

/** A read as its entry and the names of its keys, in key order. */
const label = (r: { entry: string; keys: readonly object[] }) => `${r.entry}(${r.keys.map((k) => Object.values(k)[0]).join(",")})`;

describe("the third list: our records across the upgrade, and the deny list test", () => {
  it("asks the same records at both blocks, the pair that never had a session as device D1 then the owner", () => {
    const specs = list3.plan(planted(list3.NAMES));
    const records = ["device_1", "device_2", "device_3"].flatMap((d) => [`Sessions(owner,${d})`, `SessionNonces(owner,${d})`, `CircuitBreakers(${d})`]);
    for (const block of list3.ACROSS) {
      const asked = specs.flatMap((s) => (s.kind === "storage" && s.block === block && s.read.pallet !== "System" ? [label(s.read)] : []));
      expect(asked, block).toEqual([...records, "Channels(ours)", "Channels(gateway)", "SessionNonces(device_1,owner)"]);
    }
  });

  it("gives each deny list step the outcome its run had", () => {
    expect(list3.DENY.map((step) => step.error)).toEqual([null, "PalletNotAllowed", "ChannelNotFound", null, null]);
  });
});

describe("the fourth list: what each batch of the session rerun reads", () => {
  it("reads session B's records for dev2, the device it was made for, after the events and the runtime", () => {
    const specs = list4.plan(planted(list4.NAMES));
    const batch = specs.flatMap((s) => (s.kind === "batch" && s.block === list4.blockOf("B1") ? [s.reads.map(label)] : []));
    expect(batch).toEqual([["Events()", "LastRuntimeUpgrade()", "Sessions(owner,dev2)", "SessionNonces(owner,dev2)"]]);
  });

  it("reads the session record for a step that names only what was spent", () => {
    const reads = list4.readsAfter({ id: "B1", sent: "planted", expect: "success", fields: ["spent_raw"] });
    expect(reads.map(label)).toEqual(["Sessions(owner,dev2)"]);
  });
});

describe("the fifth list: the encoder test's batches and blocks", () => {
  const inputs = planted(list5.NAMES);
  const specs = list5.plan(inputs);

  it("asks the same eight keys in one order at each of the nine blocks", () => {
    const eight = [
      "Events()",
      "LastRuntimeUpgrade()",
      "Account(owner)",
      "Account(device)",
      "Sessions(owner,device)",
      "SessionNonces(owner,device)",
      "CircuitBreakers(device)",
      "Channels(t3)",
    ];
    expect(specs.flatMap((s) => (s.kind === "batch" ? [s.reads.map(label)] : []))).toEqual(Array(9).fill(eight));
  });

  it("gives T4 the outcome its run had, refused with ComputeChannel.BadState", () => {
    expect(list5.STEPS.find((step) => step.id === "T4")?.outcome).toBe("refused with ComputeChannel.BadState");
  });

  it("reads the block of every step that has one, T1's too", () => {
    expect(specs.flatMap((s) => (s.kind === "block" ? [s.block] : []))).toEqual(list5.STEP_IDS.map(list5.blockOf));
  });

  it("asks a block spec for the whole block, not its header alone", () => {
    const block = list5.blockOf("T1");
    const calls = core.deriveCalls([{ kind: "block", block, why: "planted" }], inputs, MD);
    expect(calls.map((d) => [d.call.method, d.call.params])).toEqual([["chain_getBlock", [inputs.blocks[block].hash.value]]]);
  });
});

it("derives the sixth list byte for byte as its recording keeps it, each parent's channel record among its reads", () => {
  const kept = (name: string) => readFileSync(new URL(`../fixtures/recording-20261114071524-9afba293ba8d1b2f/${name}`, import.meta.url), "utf8");
  expect(list6.deriveRequestsText(list6.readInputs(kept("requests-inputs.json")), MD)).toBe(kept("requests.json"));
});
