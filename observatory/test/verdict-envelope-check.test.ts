import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { canonicalJson } from "../src/store.js";
import { checkVerdictEnvelope, type StoredVerdict } from "../src/verdict-envelopes.js";

type Json = Record<string, unknown>;

// Every id and hash here is made up.
const INPUT = "a1".repeat(32);
const REPORT = "b2".repeat(32);
const CONFIG = "c3".repeat(32);
const ZEROS = "0".repeat(64);
const NO_BYTES = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
const TWO_128 = (1n << 128n).toString();
const MAX = ((1n << 128n) - 1n).toString();
const V1 = "job-reconciliation/1";
const V2 = "job-reconciliation/2";
const SETTLED = "ComputeChannel.Settled";
const REFUNDED = "ComputeChannel.TimedOutRefunded";
const TWICE = "COULD_PAY_TWICE";
const DISCLOSURE =
  "Offline single-file verdict only. Replay across separate files is not checked. " +
  "Origin and finality repeat the input file (unrecognized FLOP finality values normalize to UNKNOWN) and are not checked. " +
  "Independent verifier is none on x402 and Tempo; fixture_trusted on FLOP is an input assumption, not consensus finality. " +
  "Charged 0 is a decision not to charge, not a payment fact. UNKNOWN is not a lower risk than COULD_PAY_TWICE and never means safe to retry.";

const check = (text: string, expectedDigest?: unknown): StoredVerdict => checkVerdictEnvelope({ text, maxBytes: 4_194_304 }, expectedDigest);
const sha256 = (text: string): string => createHash("sha256").update(Buffer.from(text, "utf8")).digest("hex");
const without = (value: Json, name: string): Json => Object.fromEntries(Object.entries(value).filter(([key]) => key !== name));

interface Row {
  rail: string; finished: unknown; paidTo: unknown; paidRaw: unknown; terminal: unknown; hold: unknown; checkReason: unknown; needsChecking: boolean;
  states: readonly unknown[]; charged: string; basis: string; verdict: string; verdictBasis: string;
}

function row(
  rail: string, finished: unknown, paidTo: unknown, paidRaw: unknown, terminal: unknown, hold: unknown, checkReason: unknown, needsChecking: boolean,
  states: readonly unknown[], charged: string, basis: string, verdict: string, verdictBasis: string,
): Row {
  return { rail, finished, paidTo, paidRaw, terminal, hold, checkReason, needsChecking, states, charged, basis, verdict, verdictBasis };
}

const EITHER = ["Open", "Closed"];
const ANY = ["Open", "Closed", null];
// rail, finished, paidTo, paidRaw, terminal, hold, checkReason, needsChecking, states, charged, basis, verdict, verdictBasis
const ROWS: readonly Row[] = [
  row("flop", true, "miner", "50", SETTLED, null, null, false, ["Closed"], "50", "settled-final", TWICE, "settled_trusted"),
  row("flop", true, "miner", "0", SETTLED, null, null, false, ["Closed"], "0", "settled-zero", "UNKNOWN", "settled_zero_trusted"),
  row("flop", true, "buyer", "50", REFUNDED, null, null, false, ["Closed"], "0", "refunded", "UNKNOWN", "refunded_trusted"),
  row("flop", false, null, null, null, null, "open-view", true, EITHER, "0", "not-finished", TWICE, "open"),
  row("flop", false, null, null, null, "reconcile", "reconcile", true, ANY, "0", "not-finished", TWICE, "hold"),
  row("flop", false, null, null, null, "expired-open", "expired-open", true, ANY, "0", "not-finished", TWICE, "hold"),
  row("flop", false, null, null, null, "closed-no-receipt", "closed-no-receipt", true, ANY, "0", "not-finished", TWICE, "hold"),
  row("flop", false, null, null, null, "unreadable", "unreadable", true, ANY, "0", "not-finished", TWICE, "hold"),
  row("flop", false, null, null, null, null, "asserted", true, [null], "0", "not-finished", "UNKNOWN", "asserted"),
  row("flop", false, null, null, null, null, "missing", true, [null], "0", "not-finished", "UNKNOWN", "missing"),
  row("flop", "UNKNOWN", "UNKNOWN", "UNKNOWN", "UNKNOWN", null, "finality", true, [null], "0", "unknown", TWICE, "untrusted_finality"),
  row("x402", false, null, null, null, null, "settlement_pending", true, [null], "0", "not-finished", TWICE, "pending_authorization"),
  row("x402", false, null, null, null, "reconcile", "reconcile", true, [null], "0", "not-finished", TWICE, "hold"),
  row("x402", false, null, null, null, "unreadable", "unreadable", true, [null], "0", "not-finished", TWICE, "hold"),
  row("x402", false, null, null, null, null, "asserted", true, [null], "0", "not-finished", "UNKNOWN", "asserted"),
  row("x402", false, null, null, null, null, "missing", true, [null], "0", "not-finished", "UNKNOWN", "missing"),
  row("x402", "UNKNOWN", "UNKNOWN", "UNKNOWN", "UNKNOWN", null, "finality", true, [null], "0", "unknown", TWICE, "unverified_claim"),
  row("tempo", false, null, null, null, null, "proof-no-payment", true, [null], "0", "not-finished", "UNKNOWN", "proof_no_payment"),
  row("tempo", false, null, null, null, "reconcile", "reconcile", true, [null], "0", "not-finished", TWICE, "hold"),
  row("tempo", false, null, null, null, "unreadable", "unreadable", true, [null], "0", "not-finished", TWICE, "hold"),
  row("tempo", false, null, null, null, null, "asserted", true, [null], "0", "not-finished", "UNKNOWN", "asserted"),
  row("tempo", false, null, null, null, null, "missing", true, [null], "0", "not-finished", "UNKNOWN", "missing"),
  row("tempo", "UNKNOWN", "UNKNOWN", "UNKNOWN", "UNKNOWN", null, "finality", true, [null], "0", "unknown", TWICE, "unverified_claim"),
];
const [SETTLE, SETTLE_ZERO, REFUND] = ROWS.slice(0, 3) as [Row, Row, Row];
const AMOUNTS: readonly Row[] = [
  ...["1", MAX].map((amount) => ({ ...SETTLE, paidRaw: amount, charged: amount })),
  ...["0", "1", MAX].map((amount) => ({ ...REFUND, paidRaw: amount })),
];

const nameOf = (value: Row): string => `${value.rail} ${value.checkReason ?? value.basis}`;
function rowOf(name: string): Row {
  const found = ROWS.find((value) => nameOf(value) === name);
  if (found === undefined) throw new Error(`no row ${name}`);
  return found;
}

/** The envelope of a row as a version 2 document gives it, with the source fields given on top. */
function envelope(value: Row, source: Json = {}, state: unknown = value.states[0]): Json {
  return {
    v: "evidence-envelope/2",
    offline: true,
    retry: "not_inferred",
    newPaidRequest: false,
    verdict: value.verdict,
    verdictBasis: value.verdictBasis,
    rail: value.rail,
    source: {
      inputSchema: V2,
      reportSchema: V2,
      rules: "track2-rules/1",
      inputSha256: INPUT,
      configSha256: value.rail === "flop" ? null : CONFIG,
      reportSha256: REPORT,
      origin: value.checkReason === "asserted" ? "asserted" : "observed",
      finality: value.finished === true ? "fixture_trusted" : null,
      independentVerifier: "none",
      ...source,
    },
    job: {
      id: "job1",
      rail: value.rail,
      finished: value.finished,
      paidTo: value.paidTo,
      paidRaw: value.paidRaw,
      terminal: value.terminal,
      hold: value.hold,
      checkReason: value.checkReason,
      needsChecking: value.needsChecking,
      state,
    },
    charge: { schema: "job-charge/1", charged: value.charged, basis: value.basis },
    disclosure: DISCLOSURE,
  };
}

/** Every source a row can have: its input schemas with their report schema, and its finality values. */
function sourcesOf(value: Row): Json[] {
  const evidence = value.checkReason !== "asserted" && value.checkReason !== "missing";
  if (value.rail !== "flop") return [{}, ...(evidence ? [{ inputSchema: `${value.rail}-evidence/1` }] : [])];
  const untrusted = [null, "RPC_REPORTED", "UNKNOWN"];
  const finalities = value.finished === true ? ["fixture_trusted"] : value.finished === "UNKNOWN" ? untrusted : [...untrusted, "fixture_trusted"];
  return finalities.flatMap((finality) => [{ finality }, { finality, inputSchema: V1, reportSchema: V1 }]);
}

const PERMITTED: readonly [string, Json][] = [...ROWS, ...AMOUNTS].flatMap((value) =>
  value.states.flatMap((state) => sourcesOf(value).map((source): [string, Json] => [
    `${nameOf(value)} ${String(value.paidRaw).slice(0, 9)} ${state} ${JSON.stringify(source)}`, envelope(value, source, state),
  ])));
const PERMITTED_TEXTS = new Set(PERMITTED.map(([, value]) => canonicalJson(value)));

const FLOP = envelope(rowOf("flop open-view"));
const FINAL = envelope(SETTLE);
const X402 = envelope(rowOf("x402 finality"));
const X402_HOLD = envelope(rowOf("x402 reconcile"));
const TEMPO_HOLD = envelope(rowOf("tempo reconcile"));
const BY_RAIL: readonly [string, Json][] = [["flop", FLOP], ["x402", X402_HOLD], ["tempo", TEMPO_HOLD]];

const part = (value: Json, name: string): Json => value[name] as Json;
/** The field "verdict" or "job.id" of an envelope. */
function field(value: Json, path: string): unknown {
  const [first, second] = path.split(".") as [string, string?];
  return second === undefined ? value[first] : part(value, first)[second];
}
/** A copy of the envelope with each of the fields set. */
function change(value: Json, fields: Json): Json {
  let out = value;
  for (const [path, replacement] of Object.entries(fields)) {
    const [first, second] = path.split(".") as [string, string?];
    out = { ...out, [first]: second === undefined ? replacement : { ...part(out, first), [second]: replacement } };
  }
  return out;
}

type Problem = "file" | "schema" | "digest_mismatch";
interface Trial { name: string; text: string; want: Problem | "accepted"; digest?: unknown }

const show = (value: unknown): string => (typeof value === "string" ? JSON.stringify(value) : JSON.stringify(value) ?? String(typeof value)).slice(0, 80);
const refused = (name: string, value: unknown): Trial => ({ name, text: canonicalJson(value), want: "schema" });
/** One refusal trial for one envelope with these fields set. */
const changed = (name: string, value: Json, fields: Json): Trial =>
  refused(`${name}: ${Object.entries(fields).map(([path, replacement]) => `${path} ${show(replacement)}`).join(", ")}`, change(value, fields));

/** The trials that did not end as they say, so that one failure names all of them. */
function misses(trials: readonly Trial[]): string[] {
  return trials.flatMap(({ name, text, want, digest }) => {
    const out = check(text, digest);
    const got = out.ok ? "accepted" : out.problem;
    return got === want ? [] : [`${name}: ${got}, not ${want}`];
  });
}

/** The word with the case of one letter changed, for each of its letters. */
const caseFlips = (word: string): string[] =>
  [...word].flatMap((letter, at) => {
    const other = letter === letter.toLowerCase() ? letter.toUpperCase() : letter.toLowerCase();
    return other === letter ? [] : [word.slice(0, at) + other + word.slice(at + 1)];
  });

/** Every value of another JSON type, and the value itself inside a list and an object. */
const otherTypes = (value: unknown): unknown[] =>
  [null, true, false, 0, 1, "", [], {}, [value], { value }].filter((other) => other !== value);

/** What a closed word must never be read from: spaces around it, another letter case, another type. */
const notTheWord = (word: string): unknown[] =>
  [word + " ", " " + word, word + "\n", word + "\u0000", ...caseFlips(word), "other", "constructor", "__proto__", ...otherTypes(word)];

const TOP_FIELDS = ["v", "offline", "retry", "newPaidRequest"];
const SOURCE_FIELDS = ["inputSchema", "reportSchema", "rules", "origin", "finality", "independentVerifier"].map((name) => "source." + name);
const ROW_FIELDS = [
  "verdict", "verdictBasis", "rail", "job.rail", "job.finished", "job.paidTo", "job.paidRaw", "job.terminal", "job.hold", "job.checkReason", "job.needsChecking",
  "job.state", "charge.schema", "charge.charged", "charge.basis",
];

describe("a stored verdict envelope that is accepted", () => {
  it("is every permitted row with every permitted source, with or without a final line feed and its digest", () => {
    // 11 flop, 6 x402 and 6 tempo rows with their states, finality values and input schemas, and five more amounts.
    expect(PERMITTED.length).toBe(140 + 10 + 10 + 10);
    expect(PERMITTED_TEXTS.size).toBe(PERMITTED.length);
    for (const [name, value] of PERMITTED) {
      const text = canonicalJson(value);
      const digest = sha256(text);
      const answer = { ok: true, digest, envelope: value };
      expect(check(text), name).toEqual(answer);
      expect(check(text + "\n"), name).toEqual(answer);
      expect(check(text, digest), name).toEqual(answer);
      expect(check(text + "\n", digest), name).toEqual(answer);
    }
  });

  it("covers each of the eleven verdict bases", () => {
    expect([...new Set(ROWS.map((value) => value.verdictBasis))].sort()).toEqual([
      "asserted", "hold", "missing", "open", "pending_authorization", "proof_no_payment", "refunded_trusted", "settled_trusted", "settled_zero_trusted",
      "untrusted_finality", "unverified_claim",
    ]);
  });

  it("may hold a row and state that no input gives", () => {
    const pairs: [string, unknown][] = [
      ["flop open-view", "Closed"], ["flop reconcile", null], ["flop expired-open", null], ["flop closed-no-receipt", "Open"], ["flop closed-no-receipt", null],
    ];
    for (const [name, state] of pairs) {
      const value = envelope(rowOf(name), {}, state);
      const text = canonicalJson(value);
      expect(check(text, sha256(text)), `${name} ${state}`).toEqual({ ok: true, digest: sha256(text), envelope: value });
    }
  });

  it("is exactly one line of text, written out here in full", () => {
    const flop =
      '{"charge":{"basis":"settled-final","charged":"50","schema":"job-charge/1"},"disclosure":"' + DISCLOSURE + '",' +
      '"job":{"checkReason":null,"finished":true,"hold":null,"id":"job1","needsChecking":false,"paidRaw":"50","paidTo":"miner","rail":"flop",' +
      '"state":"Closed","terminal":"ComputeChannel.Settled"},"newPaidRequest":false,"offline":true,"rail":"flop","retry":"not_inferred",' +
      '"source":{"configSha256":null,"finality":"fixture_trusted","independentVerifier":"none","inputSchema":"job-reconciliation/2",' +
      '"inputSha256":"' + INPUT + '","origin":"observed","reportSchema":"job-reconciliation/2","reportSha256":"' + REPORT + '","rules":"track2-rules/1"},' +
      '"v":"evidence-envelope/2","verdict":"COULD_PAY_TWICE","verdictBasis":"settled_trusted"}';
    const x402 =
      '{"charge":{"basis":"unknown","charged":"0","schema":"job-charge/1"},"disclosure":"' + DISCLOSURE + '",' +
      '"job":{"checkReason":"finality","finished":"UNKNOWN","hold":null,"id":"job1","needsChecking":true,"paidRaw":"UNKNOWN","paidTo":"UNKNOWN","rail":"x402",' +
      '"state":null,"terminal":"UNKNOWN"},"newPaidRequest":false,"offline":true,"rail":"x402","retry":"not_inferred",' +
      '"source":{"configSha256":"' + CONFIG + '","finality":null,"independentVerifier":"none","inputSchema":"job-reconciliation/2",' +
      '"inputSha256":"' + INPUT + '","origin":"observed","reportSchema":"job-reconciliation/2","reportSha256":"' + REPORT + '","rules":"track2-rules/1"},' +
      '"v":"evidence-envelope/2","verdict":"COULD_PAY_TWICE","verdictBasis":"unverified_claim"}';
    for (const [text, value] of [[flop, FINAL], [x402, X402]] as const) {
      expect(canonicalJson(value)).toBe(text);
      expect(check(text)).toEqual({ ok: true, digest: sha256(text), envelope: value });
    }
  });

  it("gives only its problem when it is refused", () => {
    const text = canonicalJson(FLOP);
    expect(check(text.slice(1))).toStrictEqual({ ok: false, problem: "file" });
    expect(check(canonicalJson(without(FLOP, "v")))).toStrictEqual({ ok: false, problem: "schema" });
    expect(check(text, ZEROS)).toStrictEqual({ ok: false, problem: "digest_mismatch" });
  });
});

describe("a stored verdict envelope with one fault", () => {
  it("is refused with a key missing, added or written another way, at each of its four levels", () => {
    const trials: Trial[] = [];
    for (const [rail, base] of BY_RAIL) {
      for (const at of ["", "source", "job", "charge"]) {
        const object = at === "" ? base : part(base, at);
        const put = (value: Json): Json => (at === "" ? value : { ...base, [at]: value });
        const level = `${rail} ${at || "top"}`;
        for (const name of Object.keys(object)) {
          trials.push(refused(`${level}: no ${name}`, put(without(object, name))));
          for (const other of [name[0]?.toUpperCase() + name.slice(1), name + " ", name + "\u0000"]) {
            trials.push(refused(`${level}: ${show(other)} for ${name}`, put({ ...without(object, name), [other]: object[name] })));
          }
        }
        for (const extra of ["digest", "retrySafe", "note", "V", "", "__proto__", "constructor", "toString", "chargeSha256", "commit"]) {
          for (const value of [null, false, "no", ZEROS]) trials.push(refused(`${level}: also ${show(extra)} ${show(value)}`, put({ ...object, [extra]: value })));
        }
      }
    }
    expect(trials.length).toBe(3 * (4 * (11 + 9 + 10 + 3) + 4 * 10 * 4));
    expect(misses(trials)).toEqual([]);
  });

  it("is refused when it, or one of its three objects, is another JSON value", () => {
    const trials: Trial[] = [null, true, false, 1, "", "x", [], {}, [FLOP], { envelope: FLOP }].map((value) => refused(`whole: ${show(value)}`, value));
    for (const [rail, base] of BY_RAIL) {
      for (const at of ["source", "job", "charge"]) {
        const object = part(base, at);
        for (const value of [null, true, false, 0, "", canonicalJson(object), [], {}, [object], Object.values(object), { [at]: object }]) {
          trials.push(refused(`${rail} ${at}: ${show(value)}`, { ...base, [at]: value }));
        }
      }
    }
    expect(misses(trials)).toEqual([]);
  });

  it("is refused for a closed word or constant with another letter case, a space, another type or an unknown value", () => {
    const trials: Trial[] = [];
    let permitted = 0;
    for (const value of ROWS) {
      const base = envelope(value);
      const every = [FLOP, X402_HOLD, TEMPO_HOLD].some((one) => canonicalJson(one) === canonicalJson(base));
      for (const path of every ? [...TOP_FIELDS, ...SOURCE_FIELDS, ...ROW_FIELDS] : ROW_FIELDS) {
        const old = field(base, path);
        for (const other of typeof old === "string" ? notTheWord(old) : [...otherTypes(old), String(old), "other"]) {
          const trial = changed(nameOf(value), base, { [path]: other });
          // A hold of a flop job may have no state.
          if (PERMITTED_TEXTS.has(trial.text)) permitted += 1;
          else trials.push(trial);
        }
      }
    }
    expect(permitted).toBe(4);
    expect(trials.length).toBeGreaterThan(5000);
    expect(misses(trials)).toEqual([]);
  });

  it("is refused for a disclosure that differs in one character", () => {
    const trials: Trial[] = [];
    const others = [
      ...notTheWord(DISCLOSURE), DISCLOSURE + ".", DISCLOSURE.replaceAll(". ", ".  "), DISCLOSURE.replaceAll(" ", "\u00a0"), DISCLOSURE.replaceAll("-", "\u2010"),
      DISCLOSURE.normalize("NFD") + "\u0301",
      ...[...DISCLOSURE].map((_, at) => DISCLOSURE.slice(0, at) + DISCLOSURE.slice(at + 1)),
    ];
    others.forEach((other, i) => trials.push(refused(`disclosure ${i}: ${show(other)}`, change(FLOP, { disclosure: other }))));
    expect(misses(trials)).toEqual([]);
  });

  it("is refused for a job id outside its form, and takes every other id", () => {
    const taken = ["a", "Z", "0", "a.b_c:d-e", "a" + ".".repeat(63), "constructor", "toString", "x".repeat(64), ...caseFlips("job1")];
    const outside = [
      ...otherTypes("job1"), "x".repeat(65), ".job", "_job", ":job", "-job", "__proto__", "a b", " job1", "job1 ", "job1\n", "\njob1", "a\nb", "a\u0000b", "a/b", "a\\b", 'a"b',
      "a,b", "a@b", "a%20b", "job\u00e9", "j\u043eb1", "job\uff11", "job\u{1d7cf}", "\u200bjob1", "\ufeffjob1",
    ];
    const trials = BY_RAIL.flatMap(([rail, base]) => [
      ...taken.map((id): Trial => ({ ...changed(rail, base, { "job.id": id }), want: "accepted" })),
      ...outside.map((id) => changed(rail, base, { "job.id": id })),
    ]);
    expect(misses(trials)).toEqual([]);
  });

  it("is refused for a file digest that is not 64 lower case hex digits, or that of no bytes, or all zeros", () => {
    const trials: Trial[] = [];
    for (const [rail, base] of BY_RAIL) {
      for (const path of ["source.inputSha256", "source.reportSha256", ...(rail === "flop" ? [] : ["source.configSha256"])]) {
        const digest = String(field(base, path));
        const bad = [
          ZEROS, NO_BYTES, digest.toUpperCase(), ...caseFlips(digest), digest.slice(1), digest + "0", digest + digest, "0x" + digest, "0x" + digest.slice(2),
          digest.slice(0, 63) + "g", " " + digest, digest + " ", digest + "\n", digest.slice(0, 63) + "\n", "-" + digest.slice(1), digest.slice(0, 63) + "\uff11",
          ...otherTypes(digest),
        ];
        // A config digest of null has its own rule.
        for (const other of bad) if (path !== "source.configSha256" || other !== null) trials.push(changed(rail, base, { [path]: other }));
        for (const other of [ZEROS.slice(1) + "1", NO_BYTES.slice(1) + "0", "f".repeat(64)]) {
          trials.push({ ...changed(rail, base, { [path]: other }), want: "accepted" });
        }
      }
    }
    expect(misses(trials)).toEqual([]);
  });

  it("is refused when the input schema does not fit the rail, the report schema, the origin or a missing job", () => {
    const flop = envelope(rowOf("flop reconcile"), {}, null);
    const evidence = (rail: string): Json => ({ "source.inputSchema": `${rail}-evidence/1` });
    const trials = [
      changed("x402 rail", X402_HOLD, { "source.inputSchema": V1, "source.reportSchema": V1 }),
      changed("tempo rail", TEMPO_HOLD, { "source.inputSchema": V1, "source.reportSchema": V1 }),
      changed("flop report", FLOP, { "source.inputSchema": V1 }),
      changed("flop report", FLOP, { "source.reportSchema": V1 }),
      changed("x402 report", X402_HOLD, { "source.reportSchema": V1 }),
      changed("tempo report", TEMPO_HOLD, { "source.reportSchema": V1 }),
      ...["x402", "tempo"].flatMap((rail) => [
        changed("flop rail", flop, evidence(rail)),
        changed(`${rail} rail`, rail === "x402" ? TEMPO_HOLD : X402_HOLD, evidence(rail)),
        changed(`${rail} report`, rail === "x402" ? X402_HOLD : TEMPO_HOLD, { ...evidence(rail), "source.reportSchema": V1 }),
        changed(`${rail} origin`, envelope(rowOf(`${rail} asserted`)), evidence(rail)),
        changed(`${rail} missing`, envelope(rowOf(`${rail} missing`)), evidence(rail)),
      ]),
      ...BY_RAIL.flatMap(([rail, base]) => ["job-reconciliation/3", "evidence-envelope/1", "x402-evidence/2", "tempo-evidence/2", "flop-evidence/1", ""].flatMap((other) => [
        changed(`${rail} input word`, base, { "source.inputSchema": other }),
        changed(`${rail} report word`, base, { "source.reportSchema": other }),
      ])),
      changed("flop report word", change(FLOP, { "source.inputSchema": V1 }), { "source.reportSchema": "x402-evidence/1" }),
      changed("x402 report word", change(X402_HOLD, evidence("x402")), { "source.reportSchema": "x402-evidence/1" }),
      changed("tempo report word", change(TEMPO_HOLD, evidence("tempo")), { "source.reportSchema": "tempo-evidence/1" }),
    ];
    expect(misses(trials)).toEqual([]);
  });

  it("is refused when the input and report digests are equal, or the config digest does not fit the rail", () => {
    const trials = [
      ...BY_RAIL.flatMap(([rail, base]) => [changed(`${rail} equal`, base, { "source.inputSha256": REPORT }), changed(`${rail} equal`, base, { "source.reportSha256": INPUT })]),
      ...ROWS.map((value) => changed(`${nameOf(value)} config`, envelope(value), { "source.configSha256": value.rail === "flop" ? CONFIG : null })),
    ];
    expect(misses(trials)).toEqual([]);
  });

  it("is refused when the origin does not fit the reason, or the finality does not fit the rail", () => {
    const trials: Trial[] = [];
    for (const value of ROWS) {
      const base = envelope(value);
      trials.push(changed(`${nameOf(value)} origin`, base, { "source.origin": value.checkReason === "asserted" ? "observed" : "asserted" }));
      if (value.finished === false && value.checkReason !== "asserted") {
        for (const other of ["bogus", "missing", "UNKNOWN"]) trials.push(changed(`${nameOf(value)} origin word`, base, { "source.origin": other }));
      }
      if (value.rail !== "flop") {
        for (const other of ["RPC_REPORTED", "UNKNOWN", "fixture_trusted"]) trials.push(changed(`${nameOf(value)} finality`, base, { "source.finality": other }));
      } else if (value.finished === false) {
        for (const other of ["finalized", 123, "", "trusted", "rpc_reported", "null", ...caseFlips("RPC_REPORTED"), ...caseFlips("UNKNOWN"), ...caseFlips("fixture_trusted")]) {
          trials.push(changed(`${nameOf(value)} finality word`, base, { "source.finality": other }));
        }
      }
    }
    expect(misses(trials)).toEqual([]);
  });

  it("is refused for a finished job without trusted finality, and for an unknown one with it", () => {
    const trials: Trial[] = [];
    for (const value of [SETTLE, SETTLE_ZERO, REFUND]) {
      for (const finality of [null, "RPC_REPORTED", "UNKNOWN"]) {
        trials.push(changed(nameOf(value), envelope(value), { "source.finality": finality }));
        trials.push(changed(`${nameOf(value)} in version 1`, envelope(value, { inputSchema: V1, reportSchema: V1 }), { "source.finality": finality }));
      }
    }
    trials.push(changed("flop finality", envelope(rowOf("flop finality")), { "source.finality": "fixture_trusted" }));
    trials.push(changed("flop finality in version 1", envelope(rowOf("flop finality"), { inputSchema: V1, reportSchema: V1 }), { "source.finality": "fixture_trusted" }));
    expect(misses(trials)).toEqual([]);
  });

  it.each<[string, Json, Json]>([
    ["a finished job on another rail", FINAL, { rail: "x402", "job.rail": "x402", "source.configSha256": CONFIG, "source.finality": null }],
    ["a finished job that is asserted", FINAL, { "source.origin": "asserted" }],
    ["a finished job with the basis of a hold", FINAL, { verdictBasis: "hold" }],
    ["an unknown job that is asserted", X402, { "source.origin": "asserted" }],
    ["an unknown job with the verdict UNKNOWN", X402, { verdict: "UNKNOWN" }],
    ["an unknown job that is charged", X402, { "charge.charged": "50" }],
    ["an unknown job with the charge of a finished one", X402, { "charge.basis": "settled-final" }],
    ["an unknown flop job with the basis of the other rails", envelope(rowOf("flop finality")), { verdictBasis: "unverified_claim" }],
    ["an unknown x402 job with the basis of a flop job", X402, { verdictBasis: "untrusted_finality" }],
    ["an unknown x402 job with a finality", X402, { "source.finality": "RPC_REPORTED" }],
  ])("is refused for %s", (name, value, fields) => {
    expect(misses([{ name, text: canonicalJson(value), want: "accepted" }, changed(name, value, fields)])).toEqual([]);
  });

  it("is refused for every other pair of verdict and basis on every row", () => {
    const bases = [...new Set(ROWS.map((value) => value.verdictBasis))];
    const trials = ROWS.flatMap((value) => [TWICE, "UNKNOWN"].flatMap((verdict) => bases.flatMap((verdictBasis) =>
      verdict === value.verdict && verdictBasis === value.verdictBasis ? [] : [changed(nameOf(value), envelope(value), { verdict, verdictBasis })])));
    for (const verdict of ["COULD_NOT_PAY_TWICE", "SAFE", "RETRY", "NO", "safe", "no"]) trials.push(changed("flop verdict word", FLOP, { verdict }));
    for (const verdictBasis of ["safe", "retry", "finality", "settled-final", "verified", "trusted", "open-view"]) trials.push(changed("flop basis word", FLOP, { verdictBasis }));
    expect(trials.length).toBe(23 * 21 + 13);
    expect(misses(trials)).toEqual([]);
  });

  it("is refused for a row with one field taken from another row, and for a row on another rail", () => {
    const holds = ["reconcile", "expired-open", "closed-no-receipt", "unreadable"];
    const columns: Record<string, readonly unknown[]> = {
      finished: [true, false, "UNKNOWN", null],
      paidTo: ["miner", "buyer", "UNKNOWN", null],
      paidRaw: ["0", "1", "50", MAX, "UNKNOWN", null],
      terminal: [SETTLED, REFUNDED, "UNKNOWN", null],
      hold: [...holds, null, "finality", "open-view"],
      checkReason: [...holds, null, "open-view", "asserted", "missing", "finality", "settlement_pending", "proof-no-payment"],
      needsChecking: [true, false],
      state: ["Open", "Closed", null, "Missing"],
      rail: ["flop", "x402", "tempo"],
    };
    const trials: Trial[] = [];
    let permitted = 0;
    let moved = 0;
    for (const value of ROWS) {
      for (const state of value.states) {
        const base = envelope(value, {}, state);
        const name = `${nameOf(value)} ${state}`;
        for (const [column, values] of Object.entries(columns)) {
          for (const other of values.filter((one) => one !== field(base, "job." + column))) {
            const trial = changed(name, base, { ["job." + column]: other });
            if (PERMITTED_TEXTS.has(trial.text)) permitted += 1;
            else trials.push(trial);
          }
        }
        for (const rail of ["flop", "x402", "tempo"].filter((one) => one !== value.rail)) {
          trials.push(changed(`${name} rail`, base, { rail }));
          const trial = refused(`${name} on ${rail}`, envelope({ ...value, rail }, {}, state));
          if (PERMITTED_TEXTS.has(trial.text)) moved += 1;
          else trials.push(trial);
        }
      }
    }
    // Two states of an open job, three of each flop hold, and the other three refunded amounts.
    expect(permitted).toBe(2 + 4 * 6 + 3);
    // Reconcile, unreadable, asserted and missing on three rails, and an unverified claim on two.
    expect(moved).toBe(4 * 6 + 2);
    expect(misses(trials)).toEqual([]);
  });

  it("is refused for a charge that is not the one of its row", () => {
    const trials: Trial[] = [];
    for (const value of [...ROWS, ...AMOUNTS]) {
      const base = envelope(value);
      const name = `${nameOf(value)} ${String(value.paidRaw).slice(0, 9)}`;
      for (const charged of ["0", "1", "50", "51", MAX, "00", "050", "0.0", "-0", "", "UNKNOWN", "paidRaw", null, 0, 50]) {
        if (charged !== value.charged) trials.push(changed(name, base, { "charge.charged": charged }));
      }
      for (const basis of ["settled-final", "settled-zero", "refunded", "not-finished", "unknown", "settled", "UNKNOWN", ""]) {
        if (basis !== value.basis) trials.push(changed(name, base, { "charge.basis": basis }));
      }
    }
    expect(misses(trials)).toEqual([]);
  });

  it("is refused for an amount that is not a canonical decimal below 2 to the 128, with its charge changed alike", () => {
    const digits = [
      "", "00", "01", "050", "-0", "-1", "+1", " 1", "1 ", "1\n", "1.0", "1.", "1e5", "0x10", "1_000", "1,000", "1n", "NaN", "Infinity", "UNKNOWN", TWO_128, "1" + "0".repeat(39),
      "9".repeat(1000), "\uff11", "\u0661", "1\u0661", null, 1, 50, true, ["50"],
    ];
    const trials = digits.flatMap((amount) => [
      changed("settled", FINAL, { "job.paidRaw": amount, "charge.charged": amount }),
      changed("refunded", envelope(REFUND), { "job.paidRaw": amount }),
    ]);
    for (const zero of ["00", "-0", "0.0", "0x0", "", "000", null, 0]) trials.push(changed("settled zero", envelope(SETTLE_ZERO), { "job.paidRaw": zero }));
    trials.push(changed("settled", FINAL, { "job.paidRaw": "0", "charge.charged": "0" }));
    trials.push(changed("settled zero", envelope(SETTLE_ZERO), { "job.paidRaw": "1", "charge.charged": "1" }));
    expect(misses(trials)).toEqual([]);
  });

  it("is refused when a claim nobody verified carries a payment fact, a charge or a trusted basis", () => {
    const trials = ["flop finality", "x402 finality", "tempo finality"].flatMap((name) => {
      const base = envelope(rowOf(name));
      return [
        ...[true, false, null].map((finished) => changed(name, base, { "job.finished": finished })),
        ...["miner", "buyer", null].map((paidTo) => changed(name, base, { "job.paidTo": paidTo })),
        ...["0", "50", null].map((paidRaw) => changed(name, base, { "job.paidRaw": paidRaw })),
        ...[SETTLED, REFUNDED, null].map((terminal) => changed(name, base, { "job.terminal": terminal })),
        changed(name, base, { "job.paidRaw": "50", "charge.charged": "50", "charge.basis": "settled-final" }),
        changed(name, base, { "charge.charged": "50" }),
        ...["settled-final", "settled-zero", "refunded", "not-finished"].map((basis) => changed(name, base, { "charge.basis": basis })),
        ...["settled_trusted", "settled_zero_trusted", "refunded_trusted", name === "flop finality" ? "unverified_claim" : "untrusted_finality"].map((verdictBasis) =>
          changed(name, base, { verdictBasis })),
      ];
    });
    expect(misses(trials)).toEqual([]);
  });
});

describe("the order of the problems of a stored verdict envelope", () => {
  const text = canonicalJson(FLOP);
  const digest = sha256(text);
  const faulty = canonicalJson(change(FLOP, { v: "evidence-envelope/1" }));
  const spaced = text.replace(":", ": ");
  const broken = text.slice(0, -1);
  const twice = text.replace("{", '{"v":"evidence-envelope/2",');
  // No string but 64 lower case hex digits is read, and nothing is turned into a string.
  const unread: readonly [string, (right: string) => unknown][] = [
    ["empty", () => ""], ["null", () => null], ["upper case", (right) => right.toUpperCase()], ["one upper case letter", (right) => caseFlips(right)[0]],
    ["63 characters", (right) => right.slice(0, 63)], ["the last 63 characters", (right) => right.slice(1)], ["65 characters", (right) => right + "0"],
    ["a space before", (right) => " " + right], ["a space after", (right) => right + " "], ["a line feed after", (right) => right + "\n"], ["0x before", (right) => "0x" + right],
    ["sha256 before", (right) => "sha256:" + right], ["true", () => true], ["false", () => false], ["0", () => 0], ["NaN", () => NaN], ["a bigint", () => 1n], ["an empty list", () => []],
    ["a list", (right) => [right]], ["an object", () => ({})], ["a String object", (right) => new String(right)], ["a function", (right) => () => right], ["a symbol", () => Symbol("digest")],
    ["an object that throws", () => ({ toString: () => { throw new Error("read"); } })],
    ["another digest", () => INPUT], ["zeros", () => ZEROS], ["the digest of no bytes", () => NO_BYTES],
    ["one digit changed", (right) => right.slice(0, 63) + (right.endsWith("0") ? "1" : "0")],
  ];

  it("names a digest that does not match before any fault of the envelope", () => {
    const trials = unread.flatMap(([name, make]) => [
      { name: `accepted: ${name}`, text, digest: make(digest), want: "digest_mismatch" as const },
      { name: `accepted with a line feed: ${name}`, text: text + "\n", digest: make(digest), want: "digest_mismatch" as const },
      { name: `schema fault: ${name}`, text: faulty, digest: make(sha256(faulty)), want: "digest_mismatch" as const },
      { name: `spaced: ${name}`, text: spaced, digest: make(sha256(spaced)), want: "digest_mismatch" as const },
      { name: `not an envelope: ${name}`, text: "null", digest: make(sha256("null")), want: "digest_mismatch" as const },
    ]);
    expect(misses(trials)).toEqual([]);
  });

  it("names a fault of the file before a digest that does not match", () => {
    const trials = [broken, twice, "", "\n"].flatMap((bad) => [
      { name: `right digest: ${show(bad)}`, text: bad, digest: sha256(bad), want: "file" as const },
      { name: `no digest: ${show(bad)}`, text: bad, want: "file" as const },
      ...unread.map(([name, make]) => ({ name: `${name}: ${show(bad)}`, text: bad, digest: make(sha256(bad)), want: "file" as const })),
    ]);
    expect(misses(trials)).toEqual([]);
  });

  it("names a schema fault when the digest of the stored bytes matches or none is given", () => {
    const accented = canonicalJson(change(FLOP, { "job.id": "job\u00e9\u{1f600}" }));
    const trials: Trial[] = [faulty, spaced, accented, "null", text + "\n"].flatMap((stored) => [
      { name: `right digest: ${show(stored.slice(-70))}`, text: stored + "\n", digest: sha256(stored), want: "schema" as const },
      { name: `undefined: ${show(stored.slice(-70))}`, text: stored + "\n", digest: undefined, want: "schema" as const },
    ]);
    expect(misses(trials)).toEqual([]);
  });

  it("takes the digest of the stored bytes less one line feed, never of the bytes it would write itself", () => {
    const trials: Trial[] = [
      { name: "with the line feed", text: text + "\n", digest: sha256(text + "\n"), want: "digest_mismatch" },
      { name: "without the last character", text, digest: sha256(text.slice(0, -1)), want: "digest_mismatch" },
      { name: "spaced", text: spaced, digest, want: "digest_mismatch" },
      { name: "a space after", text: text + " ", digest, want: "digest_mismatch" },
      { name: "a carriage return", text: text + "\r\n", digest, want: "digest_mismatch" },
      { name: "two line feeds", text: text + "\n\n", digest, want: "digest_mismatch" },
    ];
    expect(misses(trials)).toEqual([]);
  });
});

describe("the bytes of a stored verdict envelope", () => {
  it("are a file fault when they are more than the bound they were read with", () => {
    const text = canonicalJson(FLOP);
    expect(checkVerdictEnvelope({ text, maxBytes: text.length }).ok).toBe(true);
    expect(checkVerdictEnvelope({ text, maxBytes: text.length - 1 })).toEqual({ ok: false, problem: "file" });
  });

  const text = canonicalJson(FLOP);
  /** The text with one piece replaced. The piece must stand in it. */
  const swap = (piece: string, other: string, of = text): string => {
    if (!of.includes(piece)) throw new Error(`no ${piece}`);
    return of.replace(piece, () => other);
  };
  const id = (inside: string): string => swap('"job1"', `"job1${inside}"`);
  const nested = (levels: number): string => swap('"finality":null', '"finality":' + "[".repeat(levels) + "]".repeat(levels));
  const at = (want: Problem) => ([name, stored]: readonly [string, string]): Trial => ({ name, text: stored, want });

  it("are refused as another form of the same value", () => {
    const sorted = JSON.parse(text) as Json;
    const lastFirst = (value: Json): Json => Object.fromEntries([...Object.entries(value).slice(1), ...Object.entries(value).slice(0, 1)]);
    const forms: [string, string][] = [
      ["two line feeds", text + "\n\n"], ["a carriage return and a line feed", text + "\r\n"], ["a carriage return", text + "\r"], ["a line feed and a space", text + "\n "],
      ["a space after", text + " "], ["a space and a line feed after", text + " \n"], ["a tab after", text + "\t"], ["a space before", " " + text], ["a line feed before", "\n" + text],
      ["a space after a colon", swap(":", ": ")], ["a space after a comma", swap(",", ", ")], ["a space in the first brace", swap("{", "{ ")], ["a line feed after a comma", swap(",", ",\n")],
      ["indented", JSON.stringify(sorted, null, 2)],
      ["the order of the document", JSON.stringify(FLOP)],
      ["top keys in another order", JSON.stringify(lastFirst(sorted))],
      ...["charge", "job", "source"].map((name): [string, string] => [`${name} keys in another order`, JSON.stringify({ ...sorted, [name]: lastFirst(part(sorted, name)) })]),
      ["an escaped letter in a value", swap('"none"', '"\\u006eone"')], ["an escaped letter in a key", swap('"rail"', '"\\u0072ail"')],
      ["an escaped slash", swap("evidence-envelope/2", "evidence-envelope\\/2")], ["an escaped digit in the id", swap('"job1"', '"job\\u0031"')],
      ["an escaped letter in the disclosure", swap("Offline", "\\u004fffline")],
    ];
    expect(new Set(forms.map(([, stored]) => stored)).size).toBe(forms.length);
    expect(misses(forms.map(at("schema")))).toEqual([]);
    // Each one is the same value: written canonically, it is the accepted text.
    for (const [name, stored] of forms) expect(canonicalJson(JSON.parse(stored)), name).toBe(text);
    expect(misses([{ name: "canonical", text, want: "accepted" }])).toEqual([]);
  });

  it("are refused for any number, and one that no double holds is a schema fault and no file fault", () => {
    const trials = ["1e999", "-1e999", "9".repeat(400), "1e-999", "0", "-0", "1", "1.0", "123"].flatMap((number): [string, string][] => [
      [`finality ${number.slice(0, 9)}`, swap('"finality":null', `"finality":${number}`)],
      [`hold ${number.slice(0, 9)}`, swap('"hold":null', `"hold":${number}`)],
      [`charged ${number.slice(0, 9)}`, swap('"charged":"0"', `"charged":${number}`)],
      [`paidRaw ${number.slice(0, 9)}`, swap('"paidRaw":null', `"paidRaw":${number}`)],
      [`also ${number.slice(0, 9)}`, swap('"v":', `"note":${number},"v":`)],
      [`only ${number.slice(0, 9)}`, number],
    ]);
    expect(misses(trials.map(at("schema")))).toEqual([]);
  });

  it("are a file fault with one key twice at any level, also when a copy is escaped or equal", () => {
    const forms: [string, string][] = [
      ["top, equal", swap("{", '{"v":"evidence-envelope/2",')], ["top, first wrong", swap("{", '{"verdict":"UNKNOWN",')], ["top, last wrong", text.slice(0, -1) + ',"rail":"x402"}'],
      ["top, escaped", swap("{", '{"\\u0076":"evidence-envelope/2",')], ["source", swap('"source":{', '"source":{"origin":"observed",')], ["job", swap('"job":{', '"job":{"id":"job1",')],
      ["job, escaped", swap('"job":{', '"job":{"\\u0069d":"job1",')], ["charge", swap('"charge":{', '"charge":{"charged":"0",')],
      ["an unknown key", swap('"job":{', '"job":{"a":1,"a":1,')], ["below a field", swap('"hold":null', '"hold":{"a":1,"a":2}')], ["in a list", swap('"hold":null', '"hold":[{"a":1,"a":2}]')],
    ];
    expect(misses(forms.map(at("file")))).toEqual([]);
  });

  it("are a file fault with half a surrogate pair, and a schema fault with a whole one", () => {
    const halves = ["\ud800", "\udbff", "\udc00", "\udfff", "\udc00\ud800"];
    const escaped = (value: string): string => [...value].flatMap((one) => one.split("").map((unit) => "\\u" + unit.charCodeAt(0).toString(16))).join("");
    const forms = halves.flatMap((half): [string, string][] => [
      [`id ${escaped(half)}`, id(half)], [`id ${escaped(half)} escaped`, id(escaped(half))], [`id ${escaped(half)} inside`, id(half + "x")],
      [`key ${escaped(half)}`, swap('"v":', `"${half}":1,"v":`)], [`key ${escaped(half)} escaped`, swap('"v":', `"${escaped(half)}":1,"v":`)],
    ]);
    expect(misses(forms.map(at("file")))).toEqual([]);
    expect(misses([["pair", id("\u{1f600}")], ["escaped pair", id(escaped("\u{1f600}"))]].map((form) => at("schema")(form as [string, string])))).toEqual([]);
  });

  it("are a file fault below 64 levels, and a schema fault at 64", () => {
    // The envelope and its source are the first two levels.
    expect(misses([["3", nested(1)], ["63", nested(61)], ["64", nested(62)]].map((form) => at("schema")(form as [string, string])))).toEqual([]);
    expect(misses([["65", nested(63)], ["66", nested(64)], ["10000", nested(9998)]].map((form) => at("file")(form as [string, string])))).toEqual([]);
  });

  it("are a file fault when they are not one JSON text", () => {
    const forms: [string, string][] = [
      ["empty", ""], ["a line feed", "\n"], ["a space", " "], ["no last brace", text.slice(0, -1)], ["no first brace", text.slice(1)], ["one brace more", text + "}"],
      ["two envelopes", text + text], ["two lines", text + "\n" + text + "\n"], ["a comma after", text + ","], ["a comma before the brace", text.slice(0, -1) + ",}"], ["a zero byte after", text + "\u0000"],
      ["a no break space before", "\u00a0" + text], ["a no break space after", text + "\u00a0"], ["a line separator after", text + "\u2028"], ["a vertical tab after", text + "\u000b"],
      ["a form feed after", text + "\f"], ["a comment", text + "//"], ["single quotes", text.replaceAll('"', "'")], ["a bare key", swap('"v"', "v")],
      ["a line feed in a word", id("\n")], ["a zero byte in a word", id("\u0000")], ["a hex escape", id("\\x31")], ["a short escape", id("\\u003")],
      ["NaN", swap('"finality":null', '"finality":NaN')], ["Infinity", swap('"finality":null', '"finality":-Infinity')], ["undefined", swap('"finality":null', '"finality":undefined')],
      ["a leading zero", swap('"finality":null', '"finality":01')], ["a plus sign", swap('"finality":null', '"finality":+1')], ["a capital word", swap('"offline":true', '"offline":True')],
      ["only NaN", "NaN"], ["words", "evidence-envelope/2"],
    ];
    expect(misses(forms.map(at("file")))).toEqual([]);
  });
});

describe("the key order of canonical JSON", () => {
  it("sorts by UTF-16 code unit, so U+10000 stands before U+E000", () => {
    const text = '{"a":0,"\ud7ff":1,"\u{10000}":2,"\u{10ffff}":3,"\ue000":4,"\uffff":5}';
    const pairs: [string, number][] = [["\uffff", 5], ["\ue000", 4], ["\u{10ffff}", 3], ["\u{10000}", 2], ["\ud7ff", 1], ["a", 0]];
    expect(canonicalJson(Object.fromEntries(pairs))).toBe(text);
    expect(canonicalJson(Object.fromEntries([...pairs].reverse()))).toBe(text);
    expect(canonicalJson({ z: [Object.fromEntries(pairs)] })).toBe(`{"z":[${text}]}`);
    // UTF-8 bytes would sort the two the other way.
    expect(Buffer.compare(Buffer.from("\u{10000}"), Buffer.from("\ue000"))).toBe(1);
  });

  it("gives an envelope the same bytes and digest from any key order", () => {
    const reversed = (value: unknown): unknown =>
      value !== null && typeof value === "object" ? Object.fromEntries(Object.entries(value).reverse().map(([name, inner]) => [name, reversed(inner)])) : value;
    for (const value of ROWS.map((one) => envelope(one))) {
      const text = canonicalJson(value);
      expect(JSON.stringify(reversed(value))).not.toBe(text);
      expect(canonicalJson(reversed(value))).toBe(text);
      expect(check(canonicalJson(reversed(value)), sha256(text))).toEqual({ ok: true, digest: sha256(text), envelope: value });
    }
  });
});

describe("the words of a stored verdict envelope, generated", () => {
  const TARGETS: readonly [string, string, (word: string) => Json][] = [
    ["v", "evidence-envelope/2", (word) => ({ v: word })],
    ["verdict", TWICE, (word) => ({ verdict: word })],
    ["verdictBasis", "unverified_claim", (word) => ({ verdictBasis: word })],
    // Both copies change alike, so that their being equal is not what refuses them.
    ["rail", "x402", (word) => ({ rail: word, "job.rail": word })],
    ["job.id", "job1", (word) => ({ "job.id": word })],
    ["inputSha256", INPUT, (word) => ({ "source.inputSha256": word })],
  ];
  // All of U+0000 to U+00FF, then every space, format and default ignorable character. Of the large
  // unassigned ignorable blocks at U+E0000, only the ends.
  const RANGES: readonly (readonly [number, number])[] = [
    [0x0, 0xff], [0x34f, 0x34f], [0x600, 0x605], [0x61c, 0x61c], [0x6dd, 0x6dd], [0x70f, 0x70f], [0x890, 0x891], [0x8e2, 0x8e2], [0x115f, 0x1160], [0x1680, 0x1680], [0x17b4, 0x17b5],
    [0x180b, 0x180f], [0x2000, 0x200f], [0x2028, 0x202f], [0x205f, 0x206f], [0x3000, 0x3000], [0x3164, 0x3164], [0xfe00, 0xfe0f], [0xfeff, 0xfeff], [0xffa0, 0xffa0], [0xfff0, 0xfffb],
    [0x110bd, 0x110bd], [0x110cd, 0x110cd], [0x13430, 0x1343f], [0x1bca0, 0x1bca3], [0x1d173, 0x1d17a], [0xe0000, 0xe0002], [0xe001f, 0xe0080], [0xe00ff, 0xe01f0], [0xe0fff, 0xe0fff],
  ];
  const CHARACTERS = RANGES.flatMap(([first, last]) => Array.from({ length: last - first + 1 }, (_, i) => String.fromCodePoint(first + i)));

  it("are refused with any space, control, Latin-1, format or ignorable character before, inside or after them", () => {
    const trials: Trial[] = [];
    for (const [name, word, fields] of TARGETS) {
      const middle = word.length >> 1;
      for (const [place, start] of [["before", 0], ["inside", middle], ["after", word.length]] as const) {
        for (const character of CHARACTERS) {
          const text = canonicalJson(change(X402, fields(word.slice(0, start) + character + word.slice(start))));
          // A longer id of the same letters is another id, and it is accepted.
          const another = name === "job.id" && (place === "before" ? /^[A-Za-z0-9]$/ : /^[A-Za-z0-9._:-]$/).test(character);
          trials.push({ name: `${name} U+${character.codePointAt(0)?.toString(16)} ${place}`, text, want: another ? "accepted" : "schema" });
        }
      }
    }
    expect(trials.filter(({ want }) => want === "accepted").length).toBe(62 + 66 + 66);
    expect(trials.length).toBe(TARGETS.length * 3 * CHARACTERS.length);
    expect(misses(trials)).toEqual([]);
  });

  it("are refused with one letter or digit of another script or width that looks or folds the same", () => {
    const alike: Record<string, string> = {
      a: "\u0430", c: "\u0441", e: "\u0435", i: "\u0456\u0131\u0130", j: "\u0458", k: "\u212a", o: "\u043e\u03bf", p: "\u0440", s: "\u017f\u0455", v: "\u03bd\u2174", x: "\u0445", y: "\u0443",
      0: "\u0660", 1: "\u0661\u00b9", 2: "\u0662\u00b2", 4: "\u0664\u2074", "/": "\u2215\u2044", "-": "\u2010\u2212", _: "\u203f",
    };
    const trials: Trial[] = [];
    const more: typeof TARGETS = [
      ["rules", "track2-rules/1", (word) => ({ "source.rules": word })],
      ["origin", "observed", (word) => ({ "source.origin": word })],
    ];
    for (const [name, word, fields] of [...TARGETS, ...more]) {
      const seen = new Set<string>();
      [...word].forEach((letter, at) => {
        if (seen.has(letter)) return;
        seen.add(letter);
        const wide = String.fromCodePoint(letter.charCodeAt(0) + 0xfee0);
        for (const other of [wide, ...(alike[letter.toLowerCase()] ?? "")]) {
          trials.push(changed(name, X402, fields(word.slice(0, at) + other + word.slice(at + 1))));
        }
      });
    }
    expect(trials.length).toBeGreaterThan(60);
    expect(misses(trials)).toEqual([]);
  });
});
