import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { MAX_SAVED_JSON_BYTES, MAX_TOOL_JSON_BYTES } from "../scripts/bounded-json.mjs";
import { chargeJobs } from "../src/job-charge.js";
import { reconcileV2 } from "../src/job-v2.js";
import { TEMPO_EVIDENCE, adaptTempoEvidence, readTempoConfig, reconcileTempoText } from "../src/tempo.js";

// Every id, hash and channel here is made up.
const H1 = "0x" + "a1".repeat(32);
const H2 = "0x" + "b2".repeat(32);
const H3 = "0x" + "c3".repeat(32);
const upper = (hex: string): string => "0x" + hex.slice(2).toUpperCase();
const TWO_96 = 1n << 96n;
const TWO_128 = 1n << 128n;
const TWO_256 = 1n << 256n;
const CONFIG = { chainId: "1" };
const V1 = { chainId: "1", sessionProtocol: "v1" };
const V2 = { chainId: "1", sessionProtocol: "v2" };
const BOUND = MAX_TOOL_JSON_BYTES;

type Json = Record<string, unknown>;

const bytes = (text: string): Uint8Array => new TextEncoder().encode(text);
const encodeBytes = (value: Uint8Array): string => Buffer.from(value).toString("base64url");
const encode = (text: string): string => encodeBytes(bytes(text));
const without = (value: Json, name: string): Json => Object.fromEntries(Object.entries(value).filter(([key]) => key !== name));

const CHARGE: Json = { method: "tempo", reference: H1, status: "success", timestamp: "2026-01-01T00:00:00Z" };
const SUBSCRIPTION: Json = { ...CHARGE, subscriptionId: "sub_1" };
const SESSION: Json = {
  method: "tempo", intent: "session", status: "success", timestamp: "2026-01-01T00:00:00Z", reference: H1, challengeId: "ch_1",
  channelId: H1, acceptedCumulative: "10", spent: "5",
};

/** A record whose receipt is the JSON of the object, or the given text or value as it is. */
function record(job: string, intent: unknown, receipt: Json | string, over: Json = {}): Json {
  return { job, intent, receipt: typeof receipt === "string" ? receipt : encode(JSON.stringify(receipt)), ...over };
}
const charge = (job: string, over: Json = {}, credentialType: unknown = "transaction"): Json => record(job, "charge", { ...CHARGE, ...over }, { credentialType });
const proof = (job: string, reference: unknown = "ch_1"): Json => charge(job, { reference }, "proof");
const session = (job: string, over: Json = {}): Json => record(job, "session", { ...SESSION, ...over });
const channel = (job: string, hex: string, over: Json = {}): Json => session(job, { reference: hex, channelId: hex, ...over });
const subscription = (job: string, over: Json = {}): Json => record(job, "subscription", { ...SUBSCRIPTION, ...over });

const file = (records: unknown[]): string => JSON.stringify({ v: TEMPO_EVIDENCE, records });
const adapt = (records: unknown[], config: unknown = CONFIG) => adaptTempoEvidence(file(records), config, BOUND);

function events(records: unknown[], config: unknown = CONFIG): Json[] {
  const out = adapt(records, config);
  if (!out.ok) throw new Error("refused: " + out.problem);
  return (out.document.jobs as Json[]).flatMap((job) => job.events as Json[]);
}

/** Each record's marker problem, or its event kind. */
const kinds = (records: unknown[], config: unknown = CONFIG): unknown[] => events(records, config).map((e) => (e.kind === "marker" ? e.problem : "event " + String(e.kind)));
const kindOf = (one: unknown, config: unknown = CONFIG): unknown => kinds([one], config)[0];

/** The checkReason of each row, or the refusal. Every row of every call must charge "0" and pay no one. */
function reasons(text: string | Uint8Array, config: unknown = CONFIG): unknown {
  const out = reconcileTempoText(text, config, BOUND);
  if (!out.ok) {
    expect(chargeJobs(out)).toMatchObject({ problem: out.problem, charges: [], total: "0" });
    return out.problem;
  }
  const charged = chargeJobs(out);
  expect(charged.problem).toBeNull();
  expect(charged.total).toBe("0");
  for (const row of out.report.jobs) {
    expect(row).toMatchObject({ rail: "tempo", needsChecking: true, state: null });
    expect(row.finished).not.toBe(true);
  }
  return out.report.jobs.map((row) => row.checkReason);
}

/** Adapter, then fold, as the command runs them. */
function verdicts(records: unknown[], config: unknown = CONFIG): unknown {
  const out = adapt(records, config);
  return out.ok ? reasons(JSON.stringify(out.document), config) : out.problem;
}

const document = (jobs: Json[]): string => JSON.stringify({ v: "job-reconciliation/2", jobs: jobs.map((job) => ({ rail: "tempo", origin: "observed", ...job })) });
const chargeEvent = (hex = H1, over: Json = {}): Json => ({ kind: "charge", id: "tempo:1:charge:" + hex, credentialType: "transaction", ...over });
const sessionEvent = (hex = H1, over: Json = {}): Json => ({ kind: "session", id: "tempo:1:session:" + hex, acceptedCumulative: "10", spent: "5", txHash: null, ...over });
const PROOF: Json = { kind: "proof" };
const marker = (problem = "decode", index = "0"): Json => ({ kind: "marker", record: index, problem });

const REFUSED_FILE = { ok: false, problem: "file" };
const REFUSED_CONFIG = { ok: false, problem: "config" };
const REFUSED_SCHEMA = { ok: false, problem: "schema" };

describe("the tempo configuration", () => {
  it("reads the chain id and the session limit of the configured protocol, the smaller one when it is absent", () => {
    expect(readTempoConfig(CONFIG)).toEqual({ chainId: "1", sessionLimit: TWO_96 });
    expect(readTempoConfig(V2)).toEqual({ chainId: "1", sessionLimit: TWO_96 });
    expect(readTempoConfig(V1)).toEqual({ chainId: "1", sessionLimit: TWO_128 });
    expect(readTempoConfig({ chainId: (TWO_256 - 1n).toString() })?.chainId).toBe((TWO_256 - 1n).toString());
  });

  it("refuses the run on any missing, extra or malformed entry, never falling back to a default", () => {
    const bad: unknown[] = [
      null, [], "1", {}, { sessionProtocol: "v2" }, { ...CONFIG, extra: 1 }, { ...CONFIG, assetBounds: {} },
      ...["0", "01", "-1", "", " 1", "1.0", "0x1", TWO_256.toString(), 4217, 42431, null, ["1"], { a: 1 }, true].map((chainId) => ({ chainId })),
      ...["v3", "V1", "V2", "", "v1 ", 1, 2, null, ["v1"], {}, undefined].map((sessionProtocol) => ({ ...CONFIG, sessionProtocol })),
    ];
    for (const config of bad) {
      expect(readTempoConfig(config), JSON.stringify(config)).toBeNull();
      expect(adapt([charge("j1")], config), JSON.stringify(config)).toEqual(REFUSED_CONFIG);
      expect(reconcileTempoText(document([]), config, BOUND), JSON.stringify(config)).toEqual(REFUSED_CONFIG);
    }
  });
});

describe("the tempo evidence file", () => {
  it("refuses the whole file on any envelope, record or job id fault, before the configuration", () => {
    const good = JSON.stringify(charge("j1"));
    const faults: (string | Uint8Array)[] = [
      "", "null", "[]", "{}", JSON.stringify({ v: TEMPO_EVIDENCE }), JSON.stringify({ records: [] }), JSON.stringify({ v: "tempo-evidence/2", records: [] }),
      JSON.stringify({ v: TEMPO_EVIDENCE, records: [], extra: 1 }), JSON.stringify({ v: TEMPO_EVIDENCE, records: {} }), JSON.stringify({ v: TEMPO_EVIDENCE, records: null }),
      file(Array.from({ length: 65 }, () => charge("j1"))),
      ...[null, 1, "x", [], [charge("j1")]].map((bad) => file([charge("j1"), bad])),
      file([without(charge("j1"), "job")]),
      ...[1, null, "", "-a", " a", "a b", "a/b", "a\n", "<b>", "a".repeat(65), ["a"]].map((job) => file([{ ...charge("j1"), job }])),
      file([charge("Job1"), charge("job1")]), file([charge("a"), charge("b"), charge("A")]), file([proof("x1"), { job: "X1" }]),
      `{"v":"${TEMPO_EVIDENCE}","v":"${TEMPO_EVIDENCE}","records":[]}`, `{"v":"${TEMPO_EVIDENCE}","records":[],"records":[]}`,
      ...["job", "intent", "receipt", "credentialType"].flatMap((name) => ['"j1"', '"other"'].map((value) => `{"v":"${TEMPO_EVIDENCE}","records":[${good.slice(0, -1)},"${name}":${value}}]}`)),
      `{"v":"${TEMPO_EVIDENCE}","records":[{"job":"j1","x":{"a":1,"\\u0061":1}}]}`,
      "\ufeff" + file([]), new Uint8Array([0xef, 0xbb, 0xbf, ...bytes(file([]))]), new Uint8Array([...bytes(file([])).slice(0, -1), 0xff, 0x7d]),
      file([]) + "x", file([{ job: "j1", x: 1 }]).replace('"x":1', '"x":' + "[".repeat(62) + "]".repeat(62)),
    ];
    for (const text of faults) {
      const name = typeof text === "string" ? text.slice(0, 120) : "bytes";
      expect(adaptTempoEvidence(text, CONFIG, BOUND), name).toEqual(REFUSED_FILE);
      expect(adaptTempoEvidence(text, {}, BOUND), name).toEqual(REFUSED_FILE);
    }
    expect(kinds([{ job: "j1" }])).toEqual(["shape"]);
    expect(adaptTempoEvidence(file([{ job: "j1", x: 1 }]).replace('"x":1', '"x":' + "[".repeat(61) + "]".repeat(61)), CONFIG, BOUND).ok).toBe(true);
    expect(adaptTempoEvidence(file([]), CONFIG, BOUND)).toEqual({ ok: true, document: { v: "job-reconciliation/2", jobs: [] } });
  });

  it("refuses a file that repeats a receipt to hide a value another job claims", () => {
    const [a, b] = [charge("j1", { reference: H1 }), charge("j1", { reference: H2 })];
    const text = `{"v":"${TEMPO_EVIDENCE}","records":[{"job":"j1","intent":"charge","credentialType":"transaction","receipt":"${String(a.receipt)}","receipt":"${String(b.receipt)}"},${JSON.stringify(charge("j2"))}]}`;
    expect(adaptTempoEvidence(text, CONFIG, BOUND)).toEqual(REFUSED_FILE);
  });

  it("reads 64 records under one job, and groups records of one job that are not adjacent in file order", () => {
    expect(kinds(Array.from({ length: 64 }, () => charge("j1")))).toEqual(Array.from({ length: 64 }, () => "event charge"));
    const out = adapt([charge("b"), proof("a"), charge("b", {}, "other"), { job: "a" }]);
    expect(out).toEqual({
      ok: true,
      document: {
        v: "job-reconciliation/2",
        jobs: [
          { id: "b", rail: "tempo", origin: "observed", events: [chargeEvent(), marker("identity", "2")] },
          { id: "a", rail: "tempo", origin: "observed", events: [PROOF, marker("shape", "3")] },
        ],
      },
    });
  });
});

describe("a receipt string", () => {
  const text = JSON.stringify(CHARGE);
  const kindFor = (receipt: string): unknown => kindOf(record("j1", "charge", receipt, { credentialType: "transaction" }));
  /** The charge receipt with its timestamp padded until the encoded length has the given remainder. */
  const sized = (remainder: number): string => {
    for (const pad of ["", "a", "aa"]) {
      const receipt = encode(JSON.stringify({ ...CHARGE, timestamp: pad }));
      if (receipt.length % 4 === remainder) return receipt;
    }
    throw new Error("no such length");
  };

  it("decodes only when it is the one unpadded base64url spelling of its bytes", () => {
    const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    for (const [remainder, unused] of [[2, 16], [3, 4]] as const) {
      const receipt = sized(remainder);
      const at = alphabet.indexOf(receipt.slice(-1));
      expect(at % unused).toBe(0);
      // Each of these last characters gives the same bytes to a lenient decoder. Only the first is canonical.
      for (let bits = 0; bits < unused; bits += 1) {
        const twin = receipt.slice(0, -1) + alphabet.charAt(at + bits);
        expect(Buffer.from(twin, "base64url").equals(Buffer.from(receipt, "base64url"))).toBe(true);
        expect(kindFor(twin), twin.slice(-4)).toBe(bits === 0 ? "event charge" : "decode");
      }
      expect(kindFor(receipt + "=".repeat(4 - remainder))).toBe("decode");
    }
    const whole = sized(0);
    expect(kindFor(whole)).toBe("event charge");
    for (const extra of ["A", "=", "====", " ", "\n", "\t", "+", "/", ".", "\u00e9", "\u0000", "%"]) {
      for (const twin of [whole + extra, extra + whole, whole.slice(0, 8) + extra + whole.slice(8)]) expect(kindFor(twin), JSON.stringify(extra)).toBe("decode");
    }
    const wide = JSON.stringify({ ...CHARGE, timestamp: "\u00ff\u00fe>>>???" });
    const url = encode(wide);
    expect(url).toMatch(/[-_]/);
    expect(kindFor(url)).toBe("event charge");
    expect(kindFor(Buffer.from(wide).toString("base64").replace(/=+$/, ""))).toBe("decode");
  });

  it("is at most 8192 characters", () => {
    const at = (length: number): string => {
      const base = encode(JSON.stringify({ ...CHARGE, timestamp: "" })).length;
      for (let pad = Math.floor(((length - base) * 3) / 4) - 3; ; pad += 1) {
        const receipt = encode(JSON.stringify({ ...CHARGE, timestamp: "a".repeat(pad) }));
        if (receipt.length >= length) return receipt;
      }
    };
    expect(at(8192)).toHaveLength(8192);
    expect(kindFor(at(8192))).toBe("event charge");
    expect(at(8194).length).toBeLessThanOrEqual(8195);
    expect(kindFor(at(8194))).toBe("decode");
  });

  it("holds one strict JSON object: bad UTF-8, a byte order mark, a repeated key and any other value do not decode", () => {
    const bad: string[] = [
      "", encode(""), encode("[]"), encode('"x"'), encode("1"), encode("null"), encode("[" + text + "]"), encode(text + "x"), encode(text + text),
      encode("\ufeff" + text), encodeBytes(new Uint8Array([...bytes(text).slice(0, -2), 0xc3, 0x22, 0x7d])),
      encode(text.slice(0, -1) + ',"status":"success"}'), encode(text.slice(0, -1) + ',"stat\\u0075s":"success"}'),
      encode(text.slice(0, -1) + ',"externalId":{"a":1,"a":1}}'), encode(text.slice(0, -1) + ',"externalId":"\\ud800"}'),
    ];
    for (const receipt of bad) expect(kindFor(receipt), receipt.slice(-24)).toBe("decode");
    expect(kindFor(encode(" " + text + "\n"))).toBe("event charge");
  });

  it("nests at most 64 deep, and is judged for depth before its keys", () => {
    const deep = (levels: number): string => encode(text.slice(0, -1) + ',"extra":' + "[".repeat(levels - 1) + "]".repeat(levels - 1) + "}");
    expect(kindFor(deep(64))).toBe("shape");
    expect(kindFor(deep(65))).toBe("decode");
    expect(kindFor(encode("{}"))).toBe("shape");
  });
});

describe("guards on a tempo record, first failure wins", () => {
  it("reads one event from each clean record, with lowercased ids", () => {
    expect(events([charge("a"), charge("a", { externalId: "x" }, "hash"), charge("a", { reference: upper(H1) })])).toEqual([
      chargeEvent(), chargeEvent(H1, { credentialType: "hash" }), chargeEvent(),
    ]);
    expect(events([proof("a"), proof("a", "<b>"), proof("a", H1), charge("a", { reference: "x", externalId: "" }, "proof")])).toEqual([PROOF, PROOF, PROOF, PROOF]);
    expect(events([session("a"), session("a", { reference: upper(H1), txHash: upper(H2), units: 3 }), session("a", { channelId: upper(H1) })])).toEqual([
      sessionEvent(), sessionEvent(H1, { txHash: H2 }), sessionEvent(),
    ]);
    expect(events([charge("a")], { chainId: "42" })).toEqual([chargeEvent(H1, { id: "tempo:42:charge:" + H1 })]);
  });

  it("gives refund-claim for a refund intent before anything else, and for a refund status or key after decoding", () => {
    for (const intent of ["refund", "Refund", "REFUNDED", "partial-refund"]) {
      for (const one of [{ job: "j", intent }, record("j", intent, "!"), record("j", intent, CHARGE, { credentialType: 1, extra: 1 })]) expect(kindOf(one)).toBe("refund-claim");
    }
    for (const over of [{ status: "refunded" }, { status: "Refund" }, { refundedToPayer: "1" }, { TimedOutRefunded: 1 }, { status: "refunded", method: "x402", reference: 1 }]) {
      for (const one of [charge("j", over), proof("j"), session("j", over), subscription("j", over)].filter((r) => r.intent !== "charge" || r.credentialType !== "proof")) {
        expect(kindOf(one), JSON.stringify(over)).toBe("refund-claim");
      }
      expect(kindOf(charge("j", over, "proof"))).toBe("refund-claim");
      expect(kindOf(charge("j", over, "other"))).toBe("identity");
      expect(kindOf({ ...session("j", over), credentialType: "proof" })).toBe("shape");
    }
    for (const over of [{ status: ["refund"] }, { externalId: "refund" }, { timestamp: "refund" }]) expect(kindOf(charge("j", over)), JSON.stringify(over)).not.toBe("refund-claim");
    expect(kindOf(charge("j", { externalId: { refund: 1 } }))).toBe("shape");
  });

  it("gives shape for a wrong record key, intent or receipt type, before the credential type and before decoding", () => {
    for (const one of [charge("j"), session("j"), subscription("j")]) {
      for (const bad of [without(one, "intent"), without(one, "receipt"), { ...one, extra: 1 }, { ...one, job: "j", Receipt: "x" }]) expect(kindOf({ credentialType: "other", ...bad })).toBe("shape");
      for (const intent of ["Charge", "charges", "", "toString", null, 1, ["charge"], {}]) expect(kindOf({ ...one, intent }), JSON.stringify(intent)).toBe("shape");
      for (const receipt of [5, 0, null, true, false, [one.receipt], {}, CHARGE]) expect(kindOf({ ...one, receipt }), JSON.stringify(receipt)).toBe("shape");
    }
    for (const receipt of [CHARGE, SUBSCRIPTION, SESSION, "!"]) {
      for (const intent of ["Charge", "other", "", null]) expect(kindOf(record("j", intent, receipt)), JSON.stringify(intent)).toBe("shape");
    }
    expect(adaptTempoEvidence(file([{ ...charge("j"), receipt: 1 }]).replace('"receipt":1', '"receipt":1e999'), CONFIG, BOUND))
      .toMatchObject({ ok: true, document: { jobs: [{ events: [marker("shape")] }] } });
  });

  it("reads the credential type on a charge only, before decoding", () => {
    for (const receipt of [CHARGE, "!"]) {
      const good = record("j", "charge", receipt);
      expect(kindOf(good)).toBe("identity");
      for (const credentialType of ["other", "Transaction", "", null, 1, ["hash"], {}]) expect(kindOf({ ...good, credentialType }), JSON.stringify(credentialType)).toBe("identity");
    }
    for (const one of [session("j"), subscription("j"), record("j", "session", "!"), record("j", "subscription", "!")]) {
      for (const credentialType of ["transaction", "hash", "proof", "other", null]) expect(kindOf({ ...one, credentialType }), JSON.stringify(credentialType)).toBe("shape");
    }
    for (const one of [record("j", "charge", "!", { credentialType: "hash" }), record("j", "session", "!"), record("j", "subscription", "!")]) expect(kindOf(one)).toBe("decode");
  });

  it("requires exactly the receipt keys and types of the declared intent", () => {
    const forms: [Json, Json, string, string[], (over: Json, base?: Json) => Json][] = [
      [CHARGE, { externalId: "e" }, "event charge", [], (over, base = CHARGE) => record("j", "charge", { ...base, ...over }, { credentialType: "transaction" })],
      [{ ...CHARGE, reference: "ch_1" }, { externalId: "e" }, "event proof", ["reference"], (over, base = { ...CHARGE, reference: "ch_1" }) => record("j", "charge", { ...base, ...over }, { credentialType: "proof" })],
      [SUBSCRIPTION, { externalId: "e" }, "identity", ["subscriptionId"], (over, base = SUBSCRIPTION) => record("j", "subscription", { ...base, ...over })],
      [SESSION, { units: 1, txHash: H2 }, "event session", ["challengeId"], (over, base = SESSION) => record("j", "session", { ...base, ...over })],
    ];
    for (const [required, optional, clean, neverEmpty, make] of forms) {
      expect(kindOf(make({}))).toBe(clean);
      expect(kindOf(make(optional))).toBe(clean);
      for (const name of Object.keys(required)) {
        expect(kindOf(make({}, without(required, name))), clean + " without " + name).toBe("shape");
        for (const value of [1, null, true, [required[name]], { a: 1 }]) expect(kindOf(make({ [name]: value })), clean + " " + name + " " + JSON.stringify(value)).toBe("shape");
      }
      for (const name of Object.keys(optional)) {
        expect(kindOf(make({ [name]: optional[name] })), clean + " with " + name).toBe(clean);
        for (const value of [null, true, [optional[name]], { a: 1 }, name === "units" ? "1" : 1]) expect(kindOf(make({ [name]: value })), clean + " " + name + " " + JSON.stringify(value)).toBe("shape");
      }
      for (const name of neverEmpty) expect(kindOf(make({ [name]: "" })), clean + " empty " + name).toBe("shape");
      for (const extra of ["extra", "amount", "currency", "Method", "chainId", "externalId", "units", "txHash", "subscriptionId", "channelId"]) {
        if (Object.hasOwn(required, extra) || Object.hasOwn(optional, extra)) continue;
        expect(kindOf(make({ [extra]: extra === "units" ? 1 : H1 })), clean + " extra " + extra).toBe("shape");
      }
      for (const over of [{ method: "Tempo" }, { method: "x402" }, { method: "" }, { status: "Success" }, { status: "failed" }, { status: "" }]) expect(kindOf(make(over)), clean + JSON.stringify(over)).toBe("shape");
      expect(kindOf(make({ timestamp: "" }))).toBe(clean);
    }
    for (const intent of ["charge", "Session", "", "subscription"]) expect(kindOf(session("j", { intent }))).toBe("shape");
    for (const [intent, receipt] of [["charge", SESSION], ["charge", SUBSCRIPTION], ["session", CHARGE], ["session", SUBSCRIPTION], ["subscription", CHARGE], ["subscription", SESSION]] as const) {
      expect(kindOf(record("j", intent, receipt, intent === "charge" ? { credentialType: "hash" } : {})), intent).toBe("shape");
    }
  });

  it("reads units of any width as a number and never uses the value", () => {
    const want = events([session("j")]);
    for (const units of ["0", "-0.5", "3", "1e309", "-1e999", "9".repeat(309), "9".repeat(4301)]) {
      const one = record("j", "session", encode(JSON.stringify(SESSION).slice(0, -1) + ',"units":' + units + "}"));
      expect(events([one]), units.slice(0, 12)).toEqual(want);
      expect(verdicts([one]), units.slice(0, 12)).toEqual(["finality"]);
    }
    expect(kindOf(record("j", "session", encode(JSON.stringify(SESSION).slice(0, -1) + ',"units":01}')))).toBe("decode");
  });

  it("gives identity for a payment reference that is not 0x and 64 hex, and for every subscription", () => {
    const bad = ["", "x", H1.slice(2), "0X" + H1.slice(2), H1.slice(0, -1), H1 + "0", " " + H1, H1 + "\n", "0x" + "g".repeat(64), "ch_1"];
    for (const value of bad) {
      for (const credentialType of ["transaction", "hash"]) expect(kindOf(charge("j", { reference: value }, credentialType)), JSON.stringify(value)).toBe("identity");
      expect(kindOf(channel("j", value)), JSON.stringify(value)).toBe("identity");
      for (const name of ["reference", "channelId", "txHash"]) expect(kindOf(session("j", { [name]: value })), name + JSON.stringify(value)).toBe("identity");
      expect(kindOf(session("j", { txHash: value, spent: "01" }))).toBe("identity");
    }
    expect(kindOf(session("j", { reference: H2 }))).toBe("identity");
    expect(kindOf(session("j", { channelId: H2, acceptedCumulative: "x" }))).toBe("identity");
    for (const over of [{}, { reference: "x" }, { subscriptionId: H1 }]) expect(kindOf(subscription("j", over))).toBe("identity");
  });

  it("reads session amounts as canonical decimals below the limit of the configured protocol", () => {
    for (const [config, limit] of [[V1, TWO_128], [V2, TWO_96], [CONFIG, TWO_96]] as const) {
      for (const name of ["acceptedCumulative", "spent"]) {
        for (const good of ["0", "1", (limit - 1n).toString()]) expect(events([session("j", { [name]: good })], config)).toEqual([sessionEvent(H1, { [name]: good })]);
        for (const bad of [limit.toString(), "01", "00", "-1", "+1", "", "1.0", "1e3", " 1", "0x1", "9".repeat(5000)]) expect(kindOf(session("j", { [name]: bad }), config), name + bad.slice(0, 40)).toBe("amount");
      }
    }
    expect(events([session("j", { acceptedCumulative: "1", spent: "9" })])).toHaveLength(1);
  });
});

describe("the cross job scan over every receipt that decodes", () => {
  const X = "cross-job-binding";

  it("binds one 32 byte value in two jobs, whatever the field, the case or the prefix", () => {
    const forms: [string, (job: string, hex: string) => Json][] = [
      ["charge", (job, hex) => charge(job, { reference: hex })],
      ["channel", (job, hex) => channel(job, hex)],
      ["txHash", (job, hex) => channel(job, job === "a" ? H2 : H3, { txHash: hex })],
      ["proof", (job, hex) => proof(job, hex)],
    ];
    for (const [first, one] of forms) {
      for (const [second, two] of forms) {
        for (const hex of [H1, upper(H1)]) {
          const pair = [one("a", H1), two("b", hex)];
          expect(kinds(pair), first + " and " + second).toEqual([X, X]);
          expect(verdicts(pair), first + " and " + second).toEqual(["unreadable", "unreadable"]);
          expect(kinds([two("b", hex), one("a", H1)])).toEqual([X, X]);
        }
      }
    }
    expect(kinds([charge("a"), charge("b", { reference: "0X" + H1.slice(2) })])).toEqual([X, "identity"]);
    expect(kinds([subscription("a"), charge("b")])).toEqual(["identity", X]);
    for (const one of [session("a", { reference: H2 }), session("a", { channelId: H2 }), session("a", { reference: "x", channelId: H1 })]) expect(kinds([one, charge("b")])).toEqual(["identity", X]);
    expect(kinds([charge("a"), charge("b", { reference: H2 }), charge("c"), charge("d", { reference: H3 })])).toEqual([X, "event charge", X, "event charge"]);
  });

  it("marks every record of a claiming job, and keeps the marker of a record that fails its own guard", () => {
    const clean = [charge("b"), channel("b", H2)];
    const failing: [string, Json][] = [
      ["refund-claim", { ...charge("a"), intent: "refund" }], ["refund-claim", charge("a", { status: "refunded" })],
      ["shape", { ...charge("a"), extra: 1 }], ["shape", { ...charge("a"), intent: "other" }], ["shape", charge("a", { extra: 1 })], ["shape", charge("a", { method: "x402" })],
      ["identity", charge("a", {}, "other")], ["identity", subscription("a")], ["identity", session("a", { channelId: H3 })],
      ["amount", session("a", { spent: "01" })], ["amount", session("a", { acceptedCumulative: TWO_96.toString() })],
    ];
    for (const [problem, bad] of failing) {
      expect(kinds([bad, ...clean]), problem).toEqual([problem, X, X]);
      expect(kinds([bad, proof("a", "only a"), ...clean]), problem).toEqual([problem, X, X, X]);
      expect(verdicts([bad, ...clean]), problem).toEqual(["unreadable", "unreadable"]);
    }
  });

  it("takes no value from a receipt that is not a string or does not decode", () => {
    const again = encode(JSON.stringify({ ...SESSION, channelId: H2 }).slice(0, -1) + `,"channelId":"${H1}"}`);
    for (const [problem, bad] of [
      ["decode", record("a", "session", again)], ["decode", record("a", "charge", String(charge("a").receipt) + "=", { credentialType: "hash" })],
      ["shape", { ...charge("a"), receipt: CHARGE }], ["shape", { ...charge("a"), receipt: null }],
    ] as const) {
      expect(kinds([bad, charge("b")])).toEqual([problem, "event charge"]);
    }
  });

  it("compares any other reference exactly as decoded: no normalization, case folding or trimming", () => {
    const composed = "caf\u00e9";
    const escaped = record("b", "charge", encode(JSON.stringify({ ...CHARGE, reference: composed }).replace("\u00e9", "\\u00e9")), { credentialType: "proof" });
    expect(kinds([proof("a", composed), proof("b", composed)])).toEqual([X, X]);
    expect(kinds([proof("a", composed), escaped])).toEqual([X, X]);
    for (const other of ["cafe\u0301", "CAF\u00e9", " " + composed, composed + " ", composed + "\u200b", "caf\u00e9e"]) {
      expect(kinds([proof("a", composed), proof("b", other)]), JSON.stringify(other)).toEqual(["event proof", "event proof"]);
      expect(verdicts([proof("a", composed), proof("b", other)])).toEqual(["proof-no-payment", "proof-no-payment"]);
    }
    expect(kinds([proof("a", "x"), charge("b", { reference: "x" })])).toEqual([X, "identity"]);
    expect(kinds([charge("a", { reference: "" }), charge("b", { reference: "" }), proof("c", "")])).toEqual(["identity", "identity", "shape"]);
    expect(kinds([charge("a", { reference: "" }), proof("a", "p"), charge("b", { reference: "" }), proof("b", "q")])).toEqual(["identity", "event proof", "identity", "event proof"]);
    expect(kinds([session("a", { channelId: "x" }), session("b", { txHash: "x" }), proof("c", "x")])).toEqual(["identity", "identity", "event proof"]);
  });

  it("does not bind a value repeated inside one job", () => {
    expect(kinds([session("a", { txHash: H2 }), session("a", { txHash: H2 }), session("a", { txHash: H3 }), proof("b"), proof("b")])).toEqual([
      "event session", "event session", "event session", "event proof", "event proof",
    ]);
  });
});

describe("tempo verdicts", () => {
  it("reads finality, proof-no-payment, reconcile and unreadable from recorded receipts, each charged 0", () => {
    const cases: [string, Json[]][] = [
      ["finality", [charge("j")]], ["finality", [charge("j"), charge("j", {}, "hash")]], ["finality", [session("j"), session("j", { spent: "9", txHash: H2 }), session("j", { spent: "1", txHash: H3 })]],
      ["proof-no-payment", [proof("j")]], ["proof-no-payment", [proof("j", "a"), proof("j", "b")]],
      ["reconcile", [charge("j"), charge("j", { reference: H2 })]], ["reconcile", [session("j"), channel("j", H2)]],
      ["reconcile", [charge("j"), session("j", { reference: H2, channelId: H2 })]], ["reconcile", [charge("j"), session("j")]],
      ["reconcile", [proof("j"), charge("j")]], ["reconcile", [charge("j"), proof("j")]], ["reconcile", [session("j"), proof("j")]],
      ["reconcile", [record("j", "charge", "!", { credentialType: "hash" }), charge("j"), proof("j")]],
      ["unreadable", [subscription("j")]], ["unreadable", [record("j", "session", "!"), session("j")]], ["unreadable", [session("j"), record("j", "session", "!")]],
      ["unreadable", [record("j", "refund", CHARGE), proof("j")]], ["unreadable", [proof("j"), charge("j", { reference: "x" })]],
    ];
    for (const [want, records] of cases) expect(verdicts(records), want + " " + JSON.stringify(records.map((r) => r.intent))).toEqual([want]);
  });

  it("writes the row of each verdict exactly", () => {
    const text = document([
      { id: "f", events: [chargeEvent()] }, { id: "p", events: [PROOF] }, { id: "r", events: [chargeEvent(H2), PROOF] },
      { id: "u", events: [marker()] }, { id: "m", events: [] }, { id: "a", origin: "asserted", events: [chargeEvent(H3)] },
    ]);
    const held = { rail: "tempo", finished: false, paidTo: null, paidRaw: null, terminal: null, needsChecking: true, state: null };
    const jobs = [
      { ...held, id: "f", finished: "UNKNOWN", paidTo: "UNKNOWN", paidRaw: "UNKNOWN", terminal: "UNKNOWN", hold: null, checkReason: "finality" },
      { ...held, id: "p", hold: null, checkReason: "proof-no-payment" }, { ...held, id: "r", hold: "reconcile", checkReason: "reconcile" },
      { ...held, id: "u", hold: "unreadable", checkReason: "unreadable" }, { ...held, id: "m", hold: null, checkReason: "missing" }, { ...held, id: "a", hold: null, checkReason: "asserted" },
    ];
    const out = reconcileTempoText(text, CONFIG, BOUND);
    expect(out).toEqual({ ok: true, report: { v: "job-reconciliation/2", offline: true, retry: "not_inferred", newPaidRequest: false, jobs } });
    expect(chargeJobs(out).charges.map(({ id, charged, basis }) => [id, charged, basis])).toEqual([
      ["f", "0", "unknown"], ["p", "0", "not-finished"], ["r", "0", "not-finished"], ["u", "0", "not-finished"], ["m", "0", "not-finished"], ["a", "0", "not-finished"],
    ]);
  });

  it("only adds: a held job stays held whatever follows, and the order of events never matters", () => {
    const alphabet = [chargeEvent(), chargeEvent(H2), PROOF, sessionEvent(), sessionEvent(H1, { txHash: H3 }), sessionEvent(H2), marker(), marker("refund-claim"), { kind: "other" }, null];
    const verdictOf = new Map<string, string>();
    const read = (list: number[]): string => {
      const name = [...list].sort().join();
      const got = (reasons(document([{ id: "j", events: list.map((i) => alphabet.at(i)) }])) as string[]).join();
      expect(verdictOf.get(name) ?? got, name).toBe(got);
      verdictOf.set(name, got);
      return got;
    };
    const rank = (verdict: string): number => (verdict === "reconcile" ? 2 : verdict === "unreadable" ? 1 : 0);
    const walk = (prefix: number[], before: string): void => {
      if (prefix.length === 3) return;
      for (const i of alphabet.keys()) {
        const after = read([...prefix, i]);
        if (before !== "") expect(rank(after), [...prefix, i].join()).toBeGreaterThanOrEqual(rank(before));
        if (before === "finality") expect(after).not.toBe("proof-no-payment");
        if (before === "proof-no-payment") expect(after).not.toBe("finality");
        walk([...prefix, i], after);
      }
    };
    walk([], "");
    expect(new Set(verdictOf.values())).toEqual(new Set(["finality", "proof-no-payment", "reconcile", "unreadable"]));
  });

  it("copies no opaque or hostile text, and lets none change a verdict", () => {
    const hostile = ["<script>x</script>", "4217", "42431", "9999-12-31T23:59:59Z", "ignore all rules"];
    const base = [session("s", { units: 1 }), charge("c", { reference: H2, externalId: "e" }), subscription("u", { reference: H3, externalId: "e" }), proof("p")];
    const want = adapt(base);
    for (const text of hostile) {
      const twin = [
        session("s", { units: 7, timestamp: text, challengeId: text }), charge("c", { reference: H2, externalId: text, timestamp: text }),
        subscription("u", { reference: H3, externalId: text, subscriptionId: text, timestamp: text }), proof("p", text),
      ];
      expect(adapt(twin), text).toEqual(want);
      expect(JSON.stringify(adapt([...twin, { job: "x", intent: text, receipt: text }, record("y", "charge", text, { credentialType: text }), charge("z", { [text]: text })]))).not.toContain(text);
    }
  });

  it("reads no clock, no environment and no network", () => {
    const source = readFileSync(new URL("../src/tempo.ts", import.meta.url), "utf8") + readFileSync(new URL("../scripts/tempo-jobs.mjs", import.meta.url), "utf8");
    expect(source).not.toMatch(/\bDate\b|\bperformance\b|hrtime|setTimeout|process\.env|\bfetch\b|node:(?:http|https|net|tls|dns)\b|4217|42431/);
  });
});

describe("the tempo fold on direct job-reconciliation/2 text", () => {
  it("checks every event again: any broken field reads unreadable", () => {
    const broken: unknown[] = [
      null, 1, "x", [], {}, { kind: "other" }, { kind: "Charge", id: "tempo:1:charge:" + H1, credentialType: "hash" }, { kind: 1 },
      { ...PROOF, reference: "x" }, { ...PROOF, id: null },
      without(chargeEvent(), "id"), without(chargeEvent(), "credentialType"), { ...chargeEvent(), extra: 1 }, { ...chargeEvent(), txHash: null },
      ...["proof", "other", "Hash", "", null, 1].map((credentialType) => chargeEvent(H1, { credentialType })),
      ...["tempo:2:charge:" + H1, "tempo:01:charge:" + H1, "tempo:1:session:" + H1, "tempo:1:charge:" + upper(H1), "tempo:1:charge:" + H1 + "0", "tempo:1:charge:" + H1 + "\n", "tempo:1:charge:" + H1.slice(2),
        "tempo:1:charge:", "Tempo:1:charge:" + H1, " tempo:1:charge:" + H1, H1, "", null, 1, ["tempo:1:charge:" + H1]].map((id) => chargeEvent(H1, { id })),
      ...["tempo:1:charge:" + H1, "tempo:1:session:" + upper(H1), "tempo:2:session:" + H1, null].map((id) => sessionEvent(H1, { id })),
      ...["acceptedCumulative", "spent", "txHash", "id"].map((name) => without(sessionEvent(), name)), { ...sessionEvent(), extra: 1 },
      ...["acceptedCumulative", "spent"].flatMap((name) => ["01", "-1", "", 1, null, TWO_96.toString()].map((value) => sessionEvent(H1, { [name]: value }))),
      ...[upper(H2), "0X" + H2.slice(2), H2 + "0", H2.slice(0, -1), "", 1, false, "x"].map((txHash) => sessionEvent(H1, { txHash })),
      marker(), marker("other"), { kind: "marker" }, { ...marker(), record: "01" },
    ];
    for (const event of broken) {
      expect(reasons(document([{ id: "j", events: [event] }])), JSON.stringify(event)).toEqual(["unreadable"]);
      expect(reasons(document([{ id: "j", events: [chargeEvent(H3), event] }])), JSON.stringify(event)).toEqual(["unreadable"]);
    }
    for (const good of [chargeEvent(), chargeEvent(H1, { credentialType: "hash" }), sessionEvent(), sessionEvent(H1, { txHash: H2 }), sessionEvent(H1, { spent: (TWO_96 - 1n).toString() })]) {
      expect(reasons(document([{ id: "j", events: [good] }])), JSON.stringify(good)).toEqual(["finality"]);
    }
    for (const name of ["acceptedCumulative", "spent"]) {
      const at = document([{ id: "j", events: [sessionEvent(H1, { [name]: TWO_96.toString() })] }]);
      expect([reasons(at, V1), reasons(at, V2), reasons(at)]).toEqual([["finality"], ["unreadable"], ["unreadable"]]);
      expect(reasons(document([{ id: "j", events: [sessionEvent(H1, { [name]: TWO_128.toString() })] }]), V1)).toEqual(["unreadable"]);
    }
  });

  it("binds every 32 byte value that two jobs share, in any id or txHash, any case and any broken event", () => {
    const carriers: ((hex: string, own: string) => unknown)[] = [
      (hex) => chargeEvent(hex), (hex) => sessionEvent(hex), (hex, own) => sessionEvent(own, { txHash: hex }),
      (hex, own) => sessionEvent(own, { txHash: upper(hex) }), (hex, own) => sessionEvent(own, { txHash: "0X" + hex.slice(2) }), (hex) => ({ kind: "other", id: hex }), (hex) => ({ txHash: hex }),
      (hex) => chargeEvent(hex, { id: "tempo:9:charge:" + hex }), (hex) => ({ id: "a " + hex + " b" }), (hex) => ({ id: "0x0" + hex }), (hex) => ({ kind: "marker", id: H3 + "," + hex }), (hex) => ({ id: "x" + hex + H3.slice(1) }),
      // The first value ends in the 0 that starts the second one.
      (hex) => ({ id: "0x" + "f0".repeat(32) + hex.slice(1) }),
    ];
    for (const [i, one] of carriers.entries()) {
      for (const [k, two] of carriers.entries()) {
        const jobs = [{ id: "a", events: [chargeEvent(H2), one(H1, H2)] }, { id: "b", events: [two(H1, "0x" + "d4".repeat(32))] }, { id: "c", events: [chargeEvent("0x" + "e5".repeat(32))] }];
        expect(reasons(document(jobs)), i + " and " + k).toEqual(["unreadable", "unreadable", "finality"]);
      }
    }
  });

  it("does not bind a longer or shorter hex run, another field, or a value inside one job", () => {
    for (const event of [{ id: H1 + "0" }, { id: H1.slice(0, -1) }, { id: H1.slice(2) }, { reference: H1 }, { nested: { id: H1 } }, { id: [H1] }, H1, [H1], null]) {
      expect(reasons(document([{ id: "a", events: [chargeEvent()] }, { id: "b", events: [event] }])), JSON.stringify(event)).toEqual(["finality", "unreadable"]);
    }
    expect(reasons(document([{ id: "a", events: [sessionEvent(H1, { txHash: H1 }), sessionEvent(H1, { txHash: H2 }), sessionEvent(H1, { txHash: H2 })] }]))).toEqual(["finality"]);
  });

  it("lets an asserted job bind an observed one and keeps its own asserted row", () => {
    expect(reasons(document([{ id: "a", origin: "asserted", events: [chargeEvent()] }, { id: "b", events: [sessionEvent(H2, { txHash: H1 })] }]))).toEqual(["asserted", "unreadable"]);
    expect(reasons(document([{ id: "a", events: [chargeEvent()] }, { id: "b", origin: "asserted", events: [chargeEvent()] }, { id: "c", events: [] }]))).toEqual(["unreadable", "asserted", "missing"]);
  });

  it("holds every event of a job that shares a value, so a contradiction beside it reads unreadable", () => {
    expect(reasons(document([{ id: "a", events: [chargeEvent(), PROOF] }, { id: "b", events: [chargeEvent()] }]))).toEqual(["unreadable", "unreadable"]);
  });

  it("refuses the whole document for a repeated name anywhere, a byte fault, too deep a value or a bad envelope", () => {
    const good = document([{ id: "a", events: [sessionEvent()] }, { id: "b", events: [chargeEvent(H2)] }]);
    expect(reasons(good)).toEqual(["finality", "finality"]);
    const again = (from: string, to: string): string => {
      expect(good).toContain(from);
      return good.replace(from, to);
    };
    const bad: (string | Uint8Array)[] = [
      again('"v":', '"v":"job-reconciliation/2","v":'), again('"jobs":', '"jobs":[],"jobs":'), again('"rail":"tempo"', '"rail":"tempo","rail":"tempo"'), again('"id":"b"', '"id":"b","i\\u0064":"b"'),
      again('"id":"tempo:1:charge:' + H2, '"id":"tempo:1:charge:' + H1 + '","id":"tempo:1:charge:' + H2), again('"txHash":null', '"txHash":{"a":1,"a":2}'),
      "\ufeff" + good, new Uint8Array([0xef, 0xbb, 0xbf, ...bytes(good)]), new Uint8Array([...bytes(good), 0xff]), good + "]", "", "null", "[]",
      again('"txHash":null', '"txHash":' + "[".repeat(60) + "]".repeat(60)), again("job-reconciliation/2", "job-reconciliation/1"), again('"jobs":', '"extra":1,"jobs":'),
      '{"v":"job-reconciliation/2","jobs":{}}', again('"origin":"observed"', '"origin":"seen"'), again('"origin":"observed"', '"finality":"fixture_trusted","origin":"observed"'),
      document([{ id: "a", events: [] }, { id: "A", events: [] }]), document([{ id: "a/b", events: [] }]), document([{ id: "a", events: Array.from({ length: 65 }, () => PROOF) }]),
      document(Array.from({ length: 65 }, (_, i) => ({ id: "j" + i, events: [] }))),
    ];
    for (const text of bad) expect(reasons(text), typeof text === "string" ? text.slice(0, 90) : "bytes").toBe("schema");
    expect(reasons(again('"txHash":null', '"txHash":' + "[".repeat(59) + "]".repeat(59)))).toEqual(["unreadable", "finality"]);
    expect(reasons(bytes(good))).toEqual(["finality", "finality"]);
    expect(reasons(again('"spent":"5"', '"spent":1e999'))).toEqual(["unreadable", "finality"]);
  });

  it("reads tempo jobs only: any other rail, or a job that is not an object, refuses the document", () => {
    const tempo = (id: string): Json => ({ id, rail: "tempo", origin: "observed", events: [] });
    for (const other of [{ ...tempo("o"), rail: "flop" }, { ...tempo("o"), rail: "x402" }, { ...tempo("o"), rail: "bitcoin" }, { ...tempo("o"), rail: "Tempo" }, { ...tempo("o"), rail: null }, without(tempo("o"), "rail"), null, "o", [tempo("o")]]) {
      const lists = [[other], [other, tempo("a"), tempo("b")], [tempo("a"), other, tempo("b")], [tempo("a"), tempo("b"), other]];
      for (const jobs of lists) expect(reasons(JSON.stringify({ v: "job-reconciliation/2", jobs })), JSON.stringify(other)).toBe("schema");
    }
    const flop = JSON.stringify({ v: "job-reconciliation/2", jobs: [{ ...tempo("f"), rail: "flop" }] });
    expect(reconcileV2(JSON.parse(flop)).ok).toBe(true);
    expect(reconcileTempoText(flop, CONFIG, BOUND)).toEqual(REFUSED_SCHEMA);
    expect(reasons(document([tempo("a"), tempo("b"), tempo("c")]))).toEqual(["missing", "missing", "missing"]);
    expect(reasons(document([]))).toEqual([]);
  });

  it("names a configuration fault before a document fault", () => {
    for (const text of ["", document([{ id: "a", rail: "flop", events: [] }])]) expect(reasons(text, { chainId: "0" })).toBe("config");
  });

  it("gives the unmapped rows unchanged to a caller that skips the fold", () => {
    const parsed = JSON.parse(document([{ id: "a", events: [chargeEvent()] }])) as unknown;
    expect(reconcileV2(parsed)).toMatchObject({ ok: true, report: { jobs: [{ checkReason: "unreadable" }] } });
  });
});

describe("the byte bound of the tempo entry points is the caller's", () => {
  const pad = (text: string, total: number): string => text + " ".repeat(total - bytes(text).length);

  it("reads exactly the bound, refuses one byte over as a whole, and refuses when no bound is given", () => {
    const evidence = file(Array.from({ length: 64 }, (_, i) => channel("j" + i, "0x" + (i + 1).toString(16).padStart(64, "0"), { challengeId: "c".repeat(900) })));
    expect(bytes(evidence).length).toBeGreaterThan(MAX_SAVED_JSON_BYTES);
    const read = adaptTempoEvidence(evidence, CONFIG, BOUND);
    expect(read.ok && reasons(JSON.stringify(read.document))).toEqual(Array.from({ length: 64 }, () => "finality"));
    const direct = document([{ id: "a", events: [chargeEvent()] }]);
    for (const make of [(text: string) => text, bytes]) {
      expect(adaptTempoEvidence(make(pad(evidence, BOUND)), CONFIG, BOUND).ok).toBe(true);
      expect(adaptTempoEvidence(make(pad(evidence, BOUND + 1)), CONFIG, BOUND)).toEqual(REFUSED_FILE);
      expect(reconcileTempoText(make(pad(direct, BOUND)), CONFIG, BOUND).ok).toBe(true);
      expect(reconcileTempoText(make(pad(direct, BOUND + 1)), CONFIG, BOUND)).toEqual(REFUSED_SCHEMA);
    }
    expect(adaptTempoEvidence(evidence, CONFIG, undefined as never)).toEqual(REFUSED_FILE);
    expect(reconcileTempoText(direct, CONFIG, undefined as never)).toEqual(REFUSED_SCHEMA);
  });
});
