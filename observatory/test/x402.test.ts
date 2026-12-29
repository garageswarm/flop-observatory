import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { chargeJobs } from "../src/job-charge.js";
import { MAX_SAVED_JSON_BYTES, MAX_TOOL_JSON_BYTES } from "../scripts/bounded-json.mjs";
import { reconcileV2 } from "../src/job-v2.js";
import {
  EXACT_PERMIT2_PROXY, REPLAY_WARNING, X402_EVIDENCE, adaptX402Evidence, readX402Config, reconcileX402Text,
} from "../src/x402.js";

// Every address here is made up.
const NET = "eip155:8453";
const ASSET = "0x" + "a1".repeat(20);
const PAY = "0x" + "b2".repeat(20);
const P1 = "0x" + "c3".repeat(20);
const P2 = "0x" + "d4".repeat(20);
const N1 = "0x" + "11".repeat(32);
const N2 = "0x" + "22".repeat(32);
const TX1 = "0x" + "e5".repeat(32);
const TX2 = "0x" + "f6".repeat(32);
const CONFIG = { network: NET, asset: ASSET, payTo: PAY };
const TWO_256 = (1n << 256n).toString();
const BELOW_256 = ((1n << 256n) - 1n).toString();

const BOUND = MAX_TOOL_JSON_BYTES;

type Json = Record<string, unknown>;

interface Signed {
  from?: unknown; to?: unknown; value?: unknown; validAfter?: unknown; validBefore?: unknown; nonce?: unknown;
}

function payload3009(s: Signed = {}): Json {
  return {
    authorization: {
      from: s.from ?? P1, to: s.to ?? PAY, value: s.value ?? "1000", validAfter: s.validAfter ?? "0",
      validBefore: s.validBefore ?? "1760000000", nonce: s.nonce ?? N1,
    },
    signature: "0xsig",
  };
}

function payloadPermit2(over: Json = {}): Json {
  return {
    signature: "0xsig",
    permit2Authorization: {
      from: P1, permitted: { token: ASSET, amount: "1000" }, spender: EXACT_PERMIT2_PROXY, nonce: "7", deadline: "1760000000",
      witness: { to: PAY, validAfter: "0" }, ...over,
    },
  };
}

function accepted(over: Json = {}): Json {
  return { scheme: "exact", network: NET, asset: ASSET, amount: "1000", payTo: PAY, maxTimeoutSeconds: 60, extra: { name: "<b>x</b>" }, ...over };
}

function auth(job: string, over: { accepted?: Json; payload?: Json; version?: unknown; resource?: unknown } = {}): Json {
  const pp: Json = { x402Version: over.version ?? 2, accepted: accepted(over.accepted), payload: over.payload ?? payload3009() };
  if (over.resource !== undefined) pp.resource = over.resource;
  return { job, kind: "authorization", paymentPayload: pp };
}

function settle(job: string, response: Json = {}, over: { accepted?: Json; payload?: Json; resource?: unknown } = {}): Json {
  const record = auth(job, over);
  return { ...record, kind: "settle", settleResponse: { success: true, transaction: TX1, network: NET, ...response } };
}

function file(records: unknown[]): string {
  return JSON.stringify({ v: X402_EVIDENCE, records });
}

function adapt(records: unknown[], config: unknown = CONFIG) {
  return adaptX402Evidence(file(records), config, BOUND);
}

function events(records: unknown[], config: unknown = CONFIG): Json[] {
  const out = adapt(records, config);
  if (!out.ok) throw new Error("refused: " + out.problem);
  return (out.document.jobs as Json[]).flatMap((job) => job.events as Json[]);
}

function problemOf(record: unknown, config: unknown = CONFIG): unknown {
  const list = events([record], config);
  expect(list).toHaveLength(1);
  return list[0]?.kind === "marker" ? list[0]?.problem : "event";
}

/** Adapter then fold, as the command runs them. */
function rows(records: unknown[], config: unknown = CONFIG): Json[] {
  const out = adapt(records, config);
  if (!out.ok) throw new Error("refused: " + out.problem);
  const result = reconcileX402Text(JSON.stringify(out.document), config, BOUND);
  if (!result.ok) throw new Error("fold refused: " + result.problem);
  return result.report.jobs as unknown as Json[];
}

const reasonOf = (records: unknown[], config: unknown = CONFIG): unknown[] => rows(records, config).map((r) => r.checkReason);

describe("x402 configuration", () => {
  it("reads network, asset and payTo, lowercases the addresses and takes the configured asset's bound", () => {
    const config = readX402Config({ ...CONFIG, asset: ASSET.toUpperCase().replace("0X", "0x"), assetBounds: { [NET + ":" + ASSET]: "1000" } });
    expect(config).toMatchObject({ network: NET, asset: ASSET, payTo: PAY, amountLimit: 1000n });
    expect(readX402Config(CONFIG)?.amountLimit).toBe(1n << 256n);
    expect(readX402Config({ ...CONFIG, assetBounds: { [NET + ":0x" + "99".repeat(20)]: "5" } })?.amountLimit).toBe(1n << 256n);
  });

  it("refuses the run on any missing, extra or malformed entry, never falling back", () => {
    const bad: unknown[] = [
      null, [], {}, { asset: ASSET, payTo: PAY }, { network: NET, payTo: PAY }, { network: NET, asset: ASSET },
      { ...CONFIG, extra: 1 }, { ...CONFIG, network: "eip155:0" }, { ...CONFIG, network: "eip155:01" }, { ...CONFIG, network: "solana:x" },
      { ...CONFIG, network: "eip155:" + TWO_256 }, { ...CONFIG, asset: "0x" + "a".repeat(39) }, { ...CONFIG, payTo: 1 }, { ...CONFIG, payTo: "0x" + "b".repeat(39) }, { ...CONFIG, payTo: "0x" + "g".repeat(40) },
      { ...CONFIG, assetBounds: null }, { ...CONFIG, assetBounds: [] }, { ...CONFIG, assetBounds: { [NET + ":" + ASSET]: "0" } },
      { ...CONFIG, assetBounds: { [NET + ":" + ASSET]: (BigInt(TWO_256) + 1n).toString() } },
      { ...CONFIG, assetBounds: { [NET + ":" + ASSET]: 1000 } },
      { ...CONFIG, assetBounds: { [NET + ":" + ASSET.toUpperCase().replace("0X", "0x")]: "1000" } },
      { ...CONFIG, assetBounds: { ["eip155:1:" + ASSET]: "1000" } },
      { ...CONFIG, assetBounds: { ["eip155:0:" + ASSET]: "1000" } },
    ];
    for (const config of bad) {
      expect(readX402Config(config), JSON.stringify(config)).toBeNull();
      expect(adapt([auth("j1")], config)).toEqual({ ok: false, problem: "config" });
      expect(reconcileX402Text('{"v":"job-reconciliation/2","jobs":[]}', config, BOUND)).toEqual({ ok: false, problem: "config" });
    }
  });
});

describe("the evidence file", () => {
  it("refuses the whole file on any envelope, record or job id fault, before the configuration", () => {
    const faults: string[] = [
      JSON.stringify({ v: "x402-evidence/2", records: [] }),
      JSON.stringify({ v: X402_EVIDENCE }),
      JSON.stringify({ v: X402_EVIDENCE, records: [], extra: 1 }),
      JSON.stringify({ v: X402_EVIDENCE, records: {} }),
      file(Array.from({ length: 65 }, () => auth("j1"))),
      file([null]),
      file([[]]),
      file([{ kind: "authorization" }]),
      file([{ ...auth("j1"), job: 7 }]),
      file([auth("j1<script>")]),
      file([auth("Job1"), auth("job1")]),
      '{"v":"x402-evidence/1","records":[],"records":[]}',
      '{"v":"x402-evidence/1","records":[{"job":"j1","job":"j2","kind":"x"}]}',
      "﻿" + file([]),
      file([auth("j1", { resource: { url: "\ud800" } })]),
      "not json",
    ];
    for (const text of faults) {
      expect(adaptX402Evidence(text, CONFIG, BOUND), text.slice(0, 80)).toEqual({ ok: false, problem: "file" });
      expect(adaptX402Evidence(text, null, BOUND)).toEqual({ ok: false, problem: "file" });
    }
    expect(adapt(Array.from({ length: 64 }, () => auth("j1"))).ok).toBe(true);
    expect(adapt([auth("j1"), auth("j1")]).ok).toBe(true);
  });

  it("refuses a repeated key in a record whose escape spelling differs", () => {
    const text = '{"v":"x402-evidence/1","records":[{"job":"j1","\\u006aob":"j2","kind":"x"}]}';
    expect(adaptX402Evidence(text, CONFIG, BOUND)).toEqual({ ok: false, problem: "file" });
  });

  it("groups a job by its byte equal id in file order, records need not be adjacent", () => {
    const out = adapt([auth("a"), auth("b", { payload: payload3009({ nonce: N2 }) }), settle("a")]);
    expect(out.ok && (out.document.jobs as Json[]).map((j) => [j.id, (j.events as Json[]).map((e) => e.kind)])).toEqual([
      ["a", ["authorization", "settle"]],
      ["b", ["authorization"]],
    ]);
  });
});

describe("guards, first failure wins", () => {
  it("emits one authorization or settle event for each clean record, with lowercased ids", () => {
    const mixed = "0x" + "C3".repeat(20);
    const [a, s] = events([auth("j1", { payload: payload3009({ from: mixed, nonce: "0x" + "AB".repeat(32) }) }), settle("j1", {}, { payload: payload3009({ from: mixed, nonce: "0x" + "AB".repeat(32) }) })]);
    const pending = "x402:" + NET + ":" + P1 + ":0x" + "ab".repeat(32);
    expect(a).toEqual({ kind: "authorization", pendingId: pending, amount: "1000", validAfter: "0", deadline: "1760000000", to: PAY, asset: ASSET, resourceSha256: null });
    expect(s).toEqual({ ...a, kind: "settle", settledId: "x402:" + NET + ":" + TX1, settledAmount: null });
    const [p] = events([settle("j1", { amount: "1000" }, { payload: payloadPermit2() })]);
    expect(p).toMatchObject({ pendingId: "x402:" + NET + ":" + P1 + ":7", settledAmount: "1000" });
  });

  it("gives each guard's marker for one changed field", () => {
    const cases: [string, unknown][] = [
      ["refund-claim", { ...auth("j1"), kind: "Refund" }],
      ["refund-claim", { job: "j1", kind: "refund", anything: 1 }],
      ["shape", { ...auth("j1"), kind: "authorisation" }],
      ["shape", { ...auth("j1"), extra: 1 }],
      ["shape", { ...settle("j1"), kind: "authorization" }],
      ["shape", auth("j1", { payload: { ...payload3009(), ...payloadPermit2() } })],
      ["shape", auth("j1", { payload: { signature: "0x" } })],
      ["shape", auth("j1", { payload: { ...payload3009(), extra: 1 } })],
      ["shape", auth("j1", { payload: { permit2Authorization: (payloadPermit2() as { permit2Authorization: Json }).permit2Authorization } })],
      ["shape", auth("j1", { accepted: { extra: undefined } })],
      ["shape", auth("j1", { accepted: { amount: 1000 } })],
      ["shape", auth("j1", { payload: payload3009({ value: 1000 }) })],
      ["shape", auth("j1", { version: "2" })],
      ["shape", settle("j1", { amount: 1000 })],
      ["shape", settle("j1", { success: "true" })],
      ["shape", settle("j1", { bogus: 1 })],
      ["shape", auth("j1", { resource: { url: "u", tags: [1] } })],
      ["shape", auth("j1", { resource: { url: 1 } })],
      ["shape", auth("j1", { resource: { url: "u", other: "x" } })],
      ["version", auth("j1", { version: 1 })],
      ["scheme", auth("j1", { accepted: { scheme: "upto" } })],
      ["network", auth("j1", { accepted: { network: "eip155:1" } })],
      ["asset", auth("j1", { accepted: { asset: "0x" + "99".repeat(20) } })],
      ["asset", auth("j1", { payload: payloadPermit2({ permitted: { token: "0x" + "99".repeat(20), amount: "1000" } }) })],
      ["payee", auth("j1", { accepted: { payTo: P2 } })],
      ["payee", auth("j1", { payload: payload3009({ to: P2 }) })],
      ["payee", auth("j1", { payload: payloadPermit2({ witness: { to: P2, validAfter: "0" } }) })],
      ["spender", auth("j1", { payload: payloadPermit2({ spender: P2 }) })],
      ["amount", auth("j1", { accepted: { amount: "010" }, payload: payload3009({ value: "010" }) })],
      ["amount", auth("j1", { accepted: { amount: TWO_256 }, payload: payload3009({ value: TWO_256 }) })],
      ["amount-zero", auth("j1", { accepted: { amount: "0" }, payload: payload3009({ value: "0" }) })],
      ["signed-amount", auth("j1", { payload: payload3009({ value: "999" }) })],
      ["signed-amount", auth("j1", { payload: payloadPermit2({ permitted: { token: ASSET, amount: "01000" } }) })],
      ["identity", auth("j1", { payload: payload3009({ from: "0x" + "c".repeat(39) }) })],
      ["identity", auth("j1", { payload: payload3009({ nonce: "0x" + "1".repeat(63) }) })],
      ["identity", auth("j1", { payload: payloadPermit2({ nonce: "07" }) })],
      ["identity", auth("j1", { payload: payloadPermit2({ nonce: TWO_256 }) })],
      ["deadline", auth("j1", { payload: payload3009({ validBefore: "010" }) })],
      ["deadline", auth("j1", { payload: payload3009({ validBefore: TWO_256 }) })],
      ["deadline", auth("j1", { payload: payload3009({ validAfter: "1760000000" }) })],
      ["deadline", auth("j1", { payload: payload3009({ validAfter: "1760000001" }) })],
      ["deadline", auth("j1", { payload: payloadPermit2({ deadline: "0" }) })],
      ["success-false", settle("j1", { success: false, transaction: "" })],
      ["network", settle("j1", { network: "eip155:1" })],
      ["transaction", settle("j1", { transaction: TX1.toUpperCase().replace("0X", "0x") })],
      ["transaction", settle("j1", { transaction: "" })],
      ["identity", settle("j1", { payer: P2 })],
      ["identity", settle("j1", { payer: "0x" + "c".repeat(41) })],
      ["amount", settle("j1", { amount: "0100" })],
      ["amount", settle("j1", { amount: "-1" })],
      ["amount", settle("j1", { amount: TWO_256 })],
      ["amount", settle("j1", { amount: "<script>" })],
      ["event", settle("j1", { payer: P1.toUpperCase().replace("0X", "0x") })],
      ["event", auth("j1", { payload: payload3009({ validBefore: BELOW_256 }) })],
      ["event", auth("j1", { accepted: { amount: BELOW_256 }, payload: payload3009({ value: BELOW_256 }) })],
    ];
    for (const [want, record] of cases) expect(problemOf(record), want + " " + JSON.stringify(record).slice(0, 160)).toBe(want);
  });

  it("reads a guard field of the wrong type as shape, before every other guard, and never types a field no guard reads", () => {
    const wrong: unknown[] = [null, 1, true, ["1000"], { a: 1 }];
    const clean = (permit2: boolean): Json => settle("j1", { payer: P1, amount: "1000" }, {
      payload: permit2 ? payloadPermit2() : payload3009(),
      resource: { url: "u", description: "d", mimeType: "m", serviceName: "s", iconUrl: "i", tags: ["t"] },
    });
    /** A clean record with the value at one path replaced. */
    const put = (permit2: boolean, path: string, value: unknown): Json => {
      const record = JSON.parse(JSON.stringify(clean(permit2))) as Json;
      const names = path.split(".");
      const last = names.pop() as string;
      let here = record;
      for (const name of names) here = here[name] as Json;
      expect(Object.keys(here), path).toContain(last);
      here[last] = value;
      return record;
    };
    const accepted = ["scheme", "network", "asset", "amount", "payTo"].map((name) => "paymentPayload.accepted." + name);
    const response = ["transaction", "network", "payer", "amount"].map((name) => "settleResponse." + name);
    const resource = ["url", "description", "mimeType", "serviceName", "iconUrl"].map((name) => "paymentPayload.resource." + name);
    const eip3009 = ["from", "to", "value", "validAfter", "validBefore", "nonce"].map((name) => "paymentPayload.payload.authorization." + name);
    const permit2 = ["from", "permitted.token", "permitted.amount", "spender", "nonce", "deadline", "witness.to", "witness.validAfter"]
      .map((name) => "paymentPayload.payload.permit2Authorization." + name);
    const strings: [boolean, string][] = [
      ...[...accepted, ...response, ...resource, ...eip3009].map((path): [boolean, string] => [false, path]),
      ...[...accepted, ...permit2].map((path): [boolean, string] => [true, path]),
    ];
    const cases: [string, Json][] = strings.flatMap(([form, path]) => wrong.map((value): [string, Json] => [path + " " + JSON.stringify(value), put(form, path, value)]));
    for (const value of [null, 1, "true", [true], {}]) cases.push(["success " + JSON.stringify(value), put(false, "settleResponse.success", value)]);
    for (const value of [null, "2", true, [2], {}]) cases.push(["x402Version " + JSON.stringify(value), put(false, "paymentPayload.x402Version", value)]);
    for (const [name, record] of cases) {
      expect(problemOf(record), name).toBe("shape");
      if (!name.startsWith("x402Version")) {
        (record.paymentPayload as Json).x402Version = 1;
        expect(problemOf(record), name + " with another version").toBe("shape");
      }
    }
    for (const form of [false, true]) {
      expect(problemOf(clean(form))).toBe("event");
      for (const value of [...wrong, "x"]) expect(problemOf(put(form, "paymentPayload.accepted.maxTimeoutSeconds", value))).toBe("event");
      for (const value of [...wrong, "x"]) expect(problemOf(put(form, "paymentPayload.accepted.extra", value))).toBe("event");
      for (const value of [...wrong, "x"]) expect(problemOf(put(form, "paymentPayload.payload.signature", value))).toBe("event");
    }
  });

  it("checks success before the transaction, so a failed settle with an empty transaction is success-false", () => {
    expect(problemOf(settle("j1", { success: false, transaction: "" }))).toBe("success-false");
  });

  it("orders the guards: version before scheme before network before asset before payee before amount", () => {
    const all = { version: 1, accepted: { scheme: "upto", network: "eip155:1", asset: P2, payTo: P2, amount: "0" } };
    expect(problemOf(auth("j1", all))).toBe("version");
    expect(problemOf(auth("j1", { accepted: all.accepted }))).toBe("scheme");
    expect(problemOf(auth("j1", { accepted: { ...all.accepted, scheme: "exact" } }))).toBe("network");
    expect(problemOf(auth("j1", { accepted: { ...all.accepted, scheme: "exact", network: NET } }))).toBe("asset");
    expect(problemOf(auth("j1", { accepted: { ...all.accepted, scheme: "exact", network: NET, asset: ASSET } }))).toBe("payee");
  });
});

describe("asset bounds limit amount fields only", () => {
  const bounded = { ...CONFIG, assetBounds: { [NET + ":" + ASSET]: "1000" } };
  const amount = (n: string): Json => auth("j1", { accepted: { amount: n }, payload: payload3009({ value: n }) });

  it("reads an amount below the bound and refuses one at or over it", () => {
    expect(problemOf(amount("999"), bounded)).toBe("event");
    expect(problemOf(amount("1000"), bounded)).toBe("amount");
    expect(problemOf(amount("1500"), bounded)).toBe("amount");
    expect(problemOf(settle("j1", { amount: "1000" }, { accepted: { amount: "999" }, payload: payload3009({ value: "999" }) }), bounded)).toBe("amount");
  });

  it("applies the bound whatever the case of the configured asset", () => {
    for (const asset of [ASSET.toUpperCase().replace("0X", "0x"), "0xA1a1" + "a1".repeat(18)]) {
      expect(problemOf(amount("1500"), { ...bounded, asset }), asset).toBe("amount");
      expect(problemOf(amount("999"), { ...bounded, asset }), asset).toBe("event");
    }
  });

  it("never reads validAfter or deadline under the bound", () => {
    expect(problemOf(amount("999"), bounded)).toBe("event");
    expect(problemOf(auth("j1", { accepted: { amount: "999" }, payload: payload3009({ value: "999", validBefore: BELOW_256 }) }), bounded)).toBe("event");
    expect(problemOf(auth("j1", { accepted: { amount: "999" }, payload: payload3009({ value: "999", validAfter: "5000" }) }), bounded)).toBe("event");
    const late = { v: "job-reconciliation/2", jobs: [{ id: "j1", rail: "x402", origin: "observed", events: [event({ amount: "999", validAfter: "5000" })] }] };
    expect(reconcileX402Text(JSON.stringify(late), bounded, BOUND)).toMatchObject({ ok: true, report: { jobs: [{ checkReason: "settlement_pending" }] } });
    const direct = { v: "job-reconciliation/2", jobs: [{ id: "j1", rail: "x402", origin: "observed", events: [event({ amount: "999" })] }] };
    expect(reconcileX402Text(JSON.stringify(direct), bounded, BOUND)).toMatchObject({ ok: true, report: { jobs: [{ checkReason: "settlement_pending" }] } });
  });
});

describe("phase 0, the cross job scan before any guard", () => {
  it("marks every record of every job claiming one id", () => {
    const list = rows([settle("a"), settle("b", {}, { payload: payload3009({ nonce: N2 }) }), auth("c", { payload: payload3009({ from: P2 }) })]);
    expect(list.map((r) => [r.id, r.checkReason])).toEqual([["a", "unreadable"], ["b", "unreadable"], ["c", "settlement_pending"]]);
    expect(events([settle("a"), settle("b", {}, { payload: payload3009({ nonce: N2 }) })]).map((e) => e.problem)).toEqual(["cross-job-binding", "cross-job-binding"]);
  });

  it("binds through case variants of the transaction, payer and nonce, and through records that fail a guard", () => {
    const upperT = TX1.toUpperCase();
    expect(reasonOf([settle("a"), settle("b", { transaction: upperT }, { payload: payload3009({ nonce: N2 }) })])).toEqual(["unreadable", "unreadable"]);
    expect(reasonOf([auth("a"), auth("b", { payload: payload3009({ from: P1.toUpperCase().replace("0X", "0x") }) })])).toEqual(["unreadable", "unreadable"]);
    expect(reasonOf([auth("a"), auth("b", { payload: payload3009({ nonce: N1.toUpperCase() }) })])).toEqual(["unreadable", "unreadable"]);
    expect(reasonOf([auth("a"), auth("b", { version: 1 })])).toEqual(["unreadable", "unreadable"]);
    expect(reasonOf([settle("a"), { job: "b", kind: "refund", settleResponse: { network: NET, transaction: TX1 } }])).toEqual(["unreadable", "unreadable"]);
  });

  it("binds Permit2 decimal nonces, and a pending id twice inside one job is not a binding", () => {
    const permit = { payload: payloadPermit2() };
    expect(reasonOf([auth("a", permit), auth("b", permit)])).toEqual(["unreadable", "unreadable"]);
    expect(reasonOf([auth("a", permit), auth("b", { ...permit, version: 1 })])).toEqual(["unreadable", "unreadable"]);
    expect(reasonOf([auth("a"), settle("a")])).toEqual(["finality"]);
  });

  it("binds one pending id settled under two transactions in two jobs", () => {
    expect(reasonOf([settle("a"), settle("b", { transaction: TX2 })])).toEqual(["unreadable", "unreadable"]);
  });
});

describe("contradictions inside one job, and verdicts (sections 7 item 2 and 8 items 3 to 5)", () => {
  it("reads reconcile for identity-change, binding-conflict, authorization-change and amount-change", () => {
    expect(reasonOf([auth("j1"), auth("j1", { payload: payload3009({ nonce: N2 }) })])).toEqual(["reconcile"]);
    expect(reasonOf([settle("j1"), settle("j1", { transaction: TX2 })])).toEqual(["reconcile"]);
    expect(reasonOf([auth("j1"), settle("j1", {}, { accepted: { amount: "999" }, payload: payload3009({ value: "999" }) })])).toEqual(["reconcile"]);
    expect(reasonOf([auth("j1"), settle("j1", {}, { payload: payload3009({ validAfter: "1" }) })])).toEqual(["reconcile"]);
    expect(reasonOf([settle("j1", { amount: "999" })])).toEqual(["reconcile"]);
    expect(reasonOf([settle("j1", { amount: "0" })])).toEqual(["reconcile"]);
    expect(reasonOf([settle("j1", { amount: "1000" })])).toEqual(["finality"]);
  });

  it("compares the resource digest and never copies the resource", () => {
    const r1 = { url: "https://example.test/a", description: "<img src=x onerror=1>" };
    const r2 = { url: "https://example.test/b", description: "<img src=x onerror=1>" };
    expect(reasonOf([auth("j1", { resource: r1 }), settle("j1", {}, { resource: r2 })])).toEqual(["reconcile"]);
    expect(reasonOf([auth("j1", { resource: r1 }), settle("j1", {}, { resource: { description: r1.description, url: r1.url } })])).toEqual(["finality"]);
    expect(reasonOf([auth("j1"), settle("j1", {}, { resource: r1 })])).toEqual(["reconcile"]);
    const text = JSON.stringify(adapt([auth("j1", { resource: r1 })]));
    expect(text).not.toContain("example.test");
    expect(text).not.toContain("onerror");
  });

  it("puts reconcile over unreadable, and a clean settle beside a marker stays unreadable in either order", () => {
    expect(reasonOf([settle("j1"), auth("j1", { version: 1 })])).toEqual(["unreadable"]);
    expect(reasonOf([auth("j1", { version: 1 }), settle("j1")])).toEqual(["unreadable"]);
    expect(reasonOf([auth("j1", { version: 1 }), auth("j1"), auth("j1", { payload: payload3009({ nonce: N2 }) })])).toEqual(["reconcile"]);
  });

  it("reads settlement_pending without a settle, finality with one, and never finished true or paid", () => {
    const [pending] = rows([auth("j1")]);
    expect(pending).toEqual({ id: "j1", rail: "x402", finished: false, paidTo: null, paidRaw: null, terminal: null, hold: null, checkReason: "settlement_pending", needsChecking: true, state: null });
    const [settled] = rows([auth("j1"), settle("j1")]);
    expect(settled).toEqual({ id: "j1", rail: "x402", finished: "UNKNOWN", paidTo: "UNKNOWN", paidRaw: "UNKNOWN", terminal: "UNKNOWN", hold: null, checkReason: "finality", needsChecking: true, state: null });
  });

  it("charges every x402 row 0 through the charge table", () => {
    const records = [auth("p"), settle("s", {}, { payload: payload3009({ nonce: N2 }) }), auth("m", { version: 1 }), auth("r"), auth("r", { payload: payload3009({ from: P2 }) })];
    const out = adapt(records);
    const result = reconcileX402Text(JSON.stringify(out.ok && out.document), CONFIG, BOUND);
    const charge = chargeJobs(result);
    expect(charge.problem).toBeNull();
    expect(charge.total).toBe("0");
    expect(charge.charges.map((c) => [c.id, c.charged, c.basis])).toEqual([
      ["p", "0", "not-finished"], ["s", "0", "unknown"], ["m", "0", "not-finished"], ["r", "0", "not-finished"],
    ]);
  });

  it("never reads a clock, maxTimeoutSeconds or the recorder's time", () => {
    const one = rows([settle("j1", {}, { accepted: { maxTimeoutSeconds: 1 } })]);
    const two = rows([settle("j1", {}, { accepted: { maxTimeoutSeconds: 999999 } })]);
    expect(two).toEqual(one);
    const source = readFileSync(new URL("../src/x402.ts", import.meta.url), "utf8") + readFileSync(new URL("../src/strict-json.ts", import.meta.url), "utf8");
    expect(source).not.toMatch(/\bDate\b|\bperformance\b|hrtime|setTimeout|maxTimeoutSeconds"\)/);
  });

  it("reads no clock, no environment and no network", () => {
    const module = readFileSync(new URL("../src/x402.ts", import.meta.url), "utf8");
    const script = readFileSync(new URL("../scripts/x402-jobs.mjs", import.meta.url), "utf8");
    const importsOf = (source: string) => Array.from(
      source.matchAll(/^import (?:type )?\{([^}]+)\} from "([^"]+)";$/gm),
      ([, names = "", from = ""]) => [from, names.split(",").map((name) => name.trim()).filter(Boolean)],
    );

    for (const source of [module, script]) {
      expect(source).not.toMatch(/\bDate\b|\bperformance\b|hrtime|setTimeout|process\.env|\bfetch\b|node:(?:http|https|net|tls|dns)\b|4217|42431/);
      expect(source).not.toMatch(/\b(?:WebSocket|require|eval|Function|getBuiltinModule|globalThis)\b|process\.(?!argv|exitCode|stdout|stderr)|console\./);
      expect(source.match(/\bimport\b(?!\.meta)/g)).toHaveLength(importsOf(source).length);
    }
    expect(importsOf(module)).toEqual([
      ["node:crypto", ["createHash"]],
      ["./own.js", ["own"]],
      ["./strict-json.js", ["readStrictJson"]],
      ["./job-shape.js", ["JOB_ID", "isRecord", "keysAre"]],
      ["./job-v2.js", ["JOB_SCHEMA_V2", "LIMITS", "effectiveLimit", "readAssetBounds", "reconcileV2", "uintOf"]],
      ["./job-v2.js", ["JobRowV2", "ReconcileResultV2"]],
    ]);
    expect(importsOf(script)).toEqual([
      ["./bounded-json.mjs", ["BOUNDED_JSON_REFUSAL", "BoundedJsonRefusal", "MAX_SAVED_JSON_BYTES", "MAX_TOOL_JSON_BYTES", "readBoundedText"]],
      ["./is-main.mjs", ["isMain"]],
      ["../dist/strict-json.js", ["readStrictJson"]],
      ["../dist/x402.js", ["REPLAY_WARNING", "adaptX402Evidence", "reconcileX402Text"]],
    ]);
  });

  it("copies no hostile string from extra, extensions, error text or the signature", () => {
    const hostile = "<script>alert(1)</script>";
    const record = settle("j1", { errorReason: hostile, errorMessage: hostile, extra: { x: hostile }, extensions: { x: hostile } }, { accepted: { extra: { x: hostile } } });
    expect(JSON.stringify(rows([record]))).not.toContain("script");
    expect(JSON.stringify(adapt([record]))).not.toContain("script");
  });
});

function event(over: Json = {}): Json {
  return {
    kind: "authorization", pendingId: "x402:" + NET + ":" + P1 + ":" + N1, amount: "1000", validAfter: "0", deadline: "1760000000",
    to: PAY, asset: ASSET, resourceSha256: null, ...over,
  };
}

function settleEvent(over: Json = {}): Json {
  return { ...event(), kind: "settle", settledId: "x402:" + NET + ":" + TX1, settledAmount: null, ...over };
}

function direct(jobs: Json[]): string {
  return JSON.stringify({ v: "job-reconciliation/2", jobs: jobs.map((j) => ({ rail: "x402", origin: "observed", ...j })) });
}

const foldReasons = (text: string, config: unknown = CONFIG): unknown => {
  const out = reconcileX402Text(text, config, BOUND);
  return out.ok ? out.report.jobs.map((r) => r.checkReason) : out.problem;
};

describe("the fold on direct job-reconciliation/2 text", () => {
  it("reads two jobs sharing one pending and settled id as unreadable in both rows", () => {
    const text = direct([{ id: "a", events: [settleEvent()] }, { id: "b", events: [settleEvent()] }]);
    expect(foldReasons(text)).toEqual(["unreadable", "unreadable"]);
  });

  it("binds through upper case ids and through events that fail validation", () => {
    const upper = settleEvent({ pendingId: ("x402:" + NET + ":" + P1 + ":" + N1).toUpperCase().replace("X402:EIP155", "x402:eip155"), settledId: "x402:" + NET + ":" + TX1.toUpperCase().replace("0X", "0x") });
    expect(foldReasons(direct([{ id: "a", events: [settleEvent()] }, { id: "b", events: [upper] }]))).toEqual(["unreadable", "unreadable"]);
    expect(foldReasons(direct([{ id: "a", events: [settleEvent()] }, { id: "b", events: [settleEvent({ amount: "0" })] }]))).toEqual(["unreadable", "unreadable"]);
  });

  it("binds on a shared settledId alone and on a shared pendingId alone", () => {
    const other = "x402:" + NET + ":" + P2 + ":" + N2;
    expect(foldReasons(direct([{ id: "a", events: [settleEvent()] }, { id: "b", events: [settleEvent({ pendingId: other })] }]))).toEqual(["unreadable", "unreadable"]);
    expect(foldReasons(direct([{ id: "a", events: [settleEvent()] }, { id: "b", events: [settleEvent({ settledId: "x402:" + NET + ":" + TX2 })] }]))).toEqual(["unreadable", "unreadable"]);
    expect(foldReasons(direct([{ id: "a", events: [settleEvent()] }, { id: "b", events: [settleEvent({ pendingId: other, settledId: "x402:" + NET + ":" + TX2 })] }]))).toEqual(["finality", "finality"]);
  });

  it("keeps an asserted job's asserted row while its events bind the other job", () => {
    const text = JSON.stringify({ v: "job-reconciliation/2", jobs: [
      { id: "a", rail: "x402", origin: "asserted", events: [settleEvent()] },
      { id: "b", rail: "x402", origin: "observed", events: [settleEvent()] },
    ] });
    expect(foldReasons(text)).toEqual(["asserted", "unreadable"]);
  });

  it("refuses a document that repeats an id key as a whole, never two finality rows", () => {
    const shared = '"pendingId":"x402:' + NET + ":" + P1 + ":" + N1 + '","settledId":"x402:' + NET + ":" + TX1 + '"';
    const otherIds = '"pendingId":"x402:' + NET + ":" + P2 + ":" + N2 + '","settledId":"x402:' + NET + ":" + TX2 + '"';
    const rest = '"amount":"1000","validAfter":"0","deadline":"1760000000","to":"' + PAY + '","asset":"' + ASSET + '","resourceSha256":null,"settledAmount":null';
    const jobA = '{"id":"a","rail":"x402","origin":"observed","events":[{"kind":"settle",' + shared + "," + otherIds + "," + rest + "}]}";
    const jobB = '{"id":"b","rail":"x402","origin":"observed","events":[{"kind":"settle",' + shared + "," + rest + "}]}";
    const text = '{"v":"job-reconciliation/2","jobs":[' + jobA + "," + jobB + "]}";
    expect(JSON.parse(text).jobs[0].events[0].pendingId).toContain(P2);
    expect(reconcileX402Text(text, CONFIG, BOUND)).toEqual({ ok: false, problem: "schema" });
    expect(reconcileX402Text(text.replace('"settledId":"x402:' + NET + ":" + TX2, '"settled\\u0049d":"x402:' + NET + ":" + TX2), CONFIG, BOUND)).toEqual({ ok: false, problem: "schema" });
    expect(chargeJobs(reconcileX402Text(text, CONFIG, BOUND))).toMatchObject({ problem: "schema", total: "0", charges: [] });
  });

  it("refuses a repeated key at the top level, in a job, in an event and nested, with equal values too", () => {
    const base = direct([{ id: "a", events: [event()] }]);
    for (const text of [
      base.replace('{"v"', '{"v":"job-reconciliation/2","v"'),
      base.replace('"id":"a"', '"id":"a","id":"a"'),
      base.replace('"amount":"1000"', '"amount":"1000","amount":"1000"'),
      base.replace('"resourceSha256":null', '"resourceSha256":{"x":1,"x":2}'),
    ]) {
      expect(text).not.toBe(base);
      expect(reconcileX402Text(text, CONFIG, BOUND)).toEqual({ ok: false, problem: "schema" });
    }
  });

  it("revalidates every direct event, so a forged event reads unreadable", () => {
    const bad: Json[] = [
      { bogus: 1 }, event({ amount: TWO_256 }), event({ amount: "0" }), event({ amount: "01" }), event({ deadline: TWO_256 }),
      event({ validAfter: "1760000000" }), event({ to: P2 }), event({ asset: P2 }), event({ to: PAY.toUpperCase().replace("0X", "0x") }),
      event({ resourceSha256: "AB".repeat(32) }), event({ pendingId: "x402:eip155:1:" + P1 + ":" + N1 }), event({ pendingId: "x402:" + NET + ":" + P1 }), event({ pendingId: "x402:" + NET + ":" + P1 + ":" + N1 + ":" + N2 }),
      event({ extra: 1 }), settleEvent({ settledId: "x402:" + NET + ":" + TX1.toUpperCase().replace("0X", "0x") }), settleEvent({ settledAmount: "1" + "0".repeat(80) }),
      settleEvent({ settledAmount: 1000 }), { kind: "marker", record: "01", problem: "shape" }, { kind: "marker", record: "0", problem: "binding" },
      { kind: "marker", record: "0", problem: "shape", extra: 1 }, { ...event(), kind: "Settle" },
    ];
    for (const e of bad) expect(foldReasons(direct([{ id: "a", events: [e] }])), JSON.stringify(e)).toEqual(["unreadable"]);
    expect(foldReasons(direct([{ id: "a", events: [{ kind: "marker", record: "3", problem: "cross-job-binding" }] }]))).toEqual(["unreadable"]);
    expect(foldReasons(direct([{ id: "a", events: [event({ deadline: BELOW_256 })] }]))).toEqual(["settlement_pending"]);
  });

  it("keeps the schema envelope rules and the object path as they are", () => {
    expect(foldReasons(direct([{ id: "a", events: [], finality: "fixture_trusted" }]))).toBe("schema");
    expect(foldReasons(JSON.stringify({ v: "job-reconciliation/2", jobs: [{ id: "a", rail: "x402", origin: "observed", events: [] }, { id: "b", rail: "flop", origin: "observed", events: [] }] }))).toBe("schema");
    expect(foldReasons(direct([{ id: "a", events: [] }]))).toEqual(["missing"]);
    expect(foldReasons("{}")).toBe("schema");
    const object = { v: "job-reconciliation/2", jobs: [{ id: "a", rail: "x402", origin: "observed", events: [settleEvent()] }] };
    expect(reconcileV2(object)).toMatchObject({ ok: true, report: { jobs: [{ checkReason: "unreadable" }] } });
  });

  it("reads x402 jobs only: any other rail refuses the whole document, charge 0", () => {
    const refused = (jobs: unknown[]): void => {
      const text = JSON.stringify({ v: "job-reconciliation/2", jobs });
      const result = reconcileX402Text(text, CONFIG, BOUND);
      expect(result, text).toEqual({ ok: false, problem: "schema" });
      expect(chargeJobs(result)).toMatchObject({ problem: "schema", total: "0", charges: [] });
    };
    const open = { now: "10", channel: { id: "0x" + "11".repeat(32), state: "Open", expiry: "100", escrow: "50" }, receipts: [] };
    const x402Job = (id: string): Json => ({ id, rail: "x402", origin: "observed", events: [settleEvent()] });
    const flopOnly = { v: "job-reconciliation/2", jobs: [{ id: "f", rail: "flop", origin: "observed", events: [open] }] };
    const v2 = reconcileV2(flopOnly);
    expect(v2.ok && v2.report.jobs[0]?.checkReason).not.toBe("unreadable");
    refused(flopOnly.jobs);
    for (const rail of ["flop", "tempo", "bitcoin"]) {
      for (const events of [[settleEvent()], [open], []]) {
        refused([{ id: "o", rail, origin: "observed", events }]);
        refused([{ id: "first", rail, origin: "observed", events }, { id: "second", rail, origin: "asserted", events }, { id: "third", rail, origin: "observed", events: [] }]);
      }
      for (const at of [0, 1, 2]) {
        const jobs: Json[] = [x402Job("a"), x402Job("b"), x402Job("c")];
        jobs[at] = { id: "o", rail, origin: "observed", events: [settleEvent({ pendingId: "x" })] };
        refused(jobs);
      }
    }
    refused([x402Job("a"), { id: "b", origin: "observed", events: [] }]);
    refused([x402Job("a"), { id: "b", rail: "X402", origin: "observed", events: [] }]);
    refused([x402Job("a"), { id: "b", rail: null, origin: "observed", events: [] }]);
    refused([null]);
    refused([x402Job("a"), "b"]);
    for (const text of ["null", "[]", "5", '"x"', '{"v":"job-reconciliation/2","jobs":{}}']) {
      expect(reconcileX402Text(text, CONFIG, BOUND), text).toEqual({ ok: false, problem: "schema" });
    }
    const three = reconcileX402Text(JSON.stringify({ v: "job-reconciliation/2", jobs: [x402Job("a"), x402Job("b"), x402Job("c")] }), CONFIG, BOUND);
    expect(three.ok && three.report.jobs.map((r) => [r.id, r.rail])).toEqual([["a", "x402"], ["b", "x402"], ["c", "x402"]]);
    expect(reconcileX402Text('{"v":"job-reconciliation/2","jobs":[]}', CONFIG, BOUND)).toMatchObject({ ok: true, report: { jobs: [] } });
  });

  it("gives the adapter's own output the same rows when the fold reads it again", () => {
    const out = adapt([auth("a"), settle("b", {}, { payload: payload3009({ nonce: N2 }) }), auth("c", { version: 1, payload: payload3009({ from: P2 }) })]);
    const text = JSON.stringify(out.ok && out.document);
    expect(reconcileX402Text(text, CONFIG, BOUND)).toEqual(reconcileX402Text(text, CONFIG, BOUND));
    expect(foldReasons(text)).toEqual(["settlement_pending", "finality", "unreadable"]);
  });

  it("names the replay warning exactly", () => {
    expect(REPLAY_WARNING).toBe("warning: replay across files is not checked");
  });
});

describe("the byte bound is the loader's MAX_TOOL_JSON_BYTES, passed by the caller", () => {
  const size = (text: string): number => new TextEncoder().encode(text).length;
  const pad = (text: string, total: number): string => text + " ".repeat(total - size(text));
  const records = (count: number): Json[] =>
    Array.from({ length: count }, (_, i) =>
      settle("j" + i, { transaction: "0x" + i.toString(16).padStart(64, "0"), amount: "1000" }, {
        accepted: { extra: { name: "USD Coin", version: "2" } },
        payload: { ...payloadPermit2({ nonce: String(1000 + i) }), signature: "0x" + "ab".repeat(65) },
        resource: { url: "https://example.test/api/report/" + i, description: "one report", mimeType: "application/json" },
      }));

  it("reads a 64 record file larger than the configuration bound", () => {
    const text = file(records(64));
    expect(size(text)).toBeGreaterThan(MAX_SAVED_JSON_BYTES);
    const out = adaptX402Evidence(text, CONFIG, BOUND);
    expect(out.ok).toBe(true);
    const result = reconcileX402Text(JSON.stringify(out.ok && out.document), CONFIG, BOUND);
    expect(result.ok && result.report.jobs.map((r) => r.checkReason)).toEqual(Array.from({ length: 64 }, () => "finality"));
    expect(chargeJobs(result)).toMatchObject({ problem: null, total: "0" });
  });

  it("reads a file of exactly the bound and refuses one byte over as a whole file, charge 0", () => {
    const text = file(records(64));
    expect(adaptX402Evidence(pad(text, BOUND), CONFIG, BOUND).ok).toBe(true);
    expect(adaptX402Evidence(pad(text, BOUND + 1), CONFIG, BOUND)).toEqual({ ok: false, problem: "file" });
    const out = adaptX402Evidence(text, CONFIG, BOUND);
    const doc = JSON.stringify(out.ok && out.document);
    expect(reconcileX402Text(pad(doc, BOUND), CONFIG, BOUND).ok).toBe(true);
    const over = reconcileX402Text(pad(doc, BOUND + 1), CONFIG, BOUND);
    expect(over).toEqual({ ok: false, problem: "schema" });
    expect(chargeJobs(over)).toMatchObject({ problem: "schema", total: "0", charges: [] });
  });
});
