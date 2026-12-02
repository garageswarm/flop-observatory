// The live transport with a fake socket class and a fake HTTP call: no test opens a socket.
import { afterEach, describe, expect, it, vi } from "vitest";
import { ReadOnlyViolation, attemptLog, resetAttempts } from "../src/guard.js";
import { LIVE_URLS } from "../src/live-source.js";
import {
  ALLOWED_HOSTS,
  type ChunkReader,
  DEVNET_RPC_URL,
  type HttpCall,
  MAX_ANSWER_BYTES,
  MAX_STATED_ANSWER_BYTES,
  MAX_STATED_TIMEOUT_MS,
  NetTransport,
  REQUEST_TIMEOUT_MS,
  type RequestSettings,
  type ResponseLike,
  type SocketEvent,
  type SocketLike,
  TransportRefused,
  offList,
  offRpcList,
} from "../src/net.js";
import { realTransport } from "../src/net-root.js";
import { RECORD_ANSWER_LIMITS, RECORD_TIME_LIMITS } from "../src/record-run.js";
import { TransportError } from "../src/transport.js";

const CLOCK = "2026-11-11T06:00:00.500Z";

/**
 * Changed: an rpc address is only an exact string the list holds, so devnet's address with its last
 * slash written is no longer one; the address on the list these tests take is DEVNET_RPC_URL.
 */
const ON_LIST_RPC = DEVNET_RPC_URL;
/** Why devnet's address in another spelling is no rpc address. */
// Changed: the words name both wss addresses of the list, devnet's and testnet's.
const NOT_EXACT = `it is not written exactly as the allow list holds it, "${DEVNET_RPC_URL}" or "wss://testnet.flop.network": an rpc address has no other spelling`;
/** Each spelling of devnet's address that the URL parser read as devnet's, measured at 2239c642. */
const SPELLINGS: [string, string][] = [
  ["its last slash", `${DEVNET_RPC_URL}/`],
  ["an upper case host", "wss://RPC.DEVNET.FLOP.NETWORK"],
  ["an upper case scheme", "WSS://rpc.devnet.flop.network"],
  ["a leading space", " wss://rpc.devnet.flop.network"],
  ["a trailing space", "wss://rpc.devnet.flop.network "],
  ["a tab inside", "wss://rpc.devnet.\tflop.network"],
  ["a leading tab", "\twss://rpc.devnet.flop.network"],
  ["a new line at its end", "wss://rpc.devnet.flop.network\n"],
  ["%77 for a w", "wss://rpc.devnet.flop.net%77ork"],
  ["the port :443", "wss://rpc.devnet.flop.network:443"],
  ["an empty user and password", "wss://:@rpc.devnet.flop.network"],
  ["an empty user", "wss://@rpc.devnet.flop.network"],
  ["no slashes", "wss:rpc.devnet.flop.network"],
  ["backslashes", "wss:\\\\rpc.devnet.flop.network"],
  ["dot segments", "wss://rpc.devnet.flop.network/a/.."],
  ["one dot segment", "wss://rpc.devnet.flop.network/."],
];

function takeAttempts() {
  const log = attemptLog();
  resetAttempts();
  return log.map((a) => [a.kind, a.what]);
}

/** A socket class whose every instance is kept, so a test can drive it and count them. */
function fakeSockets() {
  const made: FakeSocket[] = [];
  class FakeSocket implements SocketLike {
    readonly url: string;
    readonly sent: string[] = [];
    closed = false;
    private readonly listeners: [string, (e: SocketEvent) => void][] = [];
    constructor(url: string) {
      this.url = url;
      made.push(this);
    }
    addEventListener(type: string, listener: (e: SocketEvent) => void): void {
      this.listeners.push([type, listener]);
    }
    send(data: string): void {
      if (this.closed) throw new Error("send on a closed fake socket");
      this.sent.push(data);
    }
    close(): void {
      this.closed = true;
    }
    emit(type: string, e: SocketEvent = {}): void {
      for (const [t, l] of this.listeners) if (t === type) l(e);
    }
    /** The id of the n-th payload sent. */
    idOf(n: number): number {
      return (JSON.parse(this.sent.at(n) as string) as { id: number }).id;
    }
    answer(n: number, body: Record<string, unknown>): void {
      this.emit("message", { data: JSON.stringify({ jsonrpc: "2.0", id: this.idOf(n), ...body }) });
    }
  }
  return { made, socketClass: FakeSocket };
}

/** A response whose body comes in the given chunks. */
function response(status: number, chunks: Uint8Array[], headers: Record<string, string> = {}): ResponseLike & { reads: number } {
  const queue = [...chunks];
  const r = {
    status,
    reads: 0,
    headers: { get: (name: string) => headers[name] ?? null },
    body: {
      getReader(): ChunkReader {
        return {
          read: async () => {
            r.reads++;
            const value = queue.shift();
            return value === undefined ? { done: true } : { done: false, value };
          },
          cancel: async () => undefined,
        };
      },
    },
  };
  return r;
}

const bytes = (s: string) => new TextEncoder().encode(s);

/** An HTTP call that hands back the given response, and keeps every call. */
function fakeHttp(answer: (url: string, s: RequestSettings) => Promise<ResponseLike>) {
  const calls: [string, RequestSettings][] = [];
  const httpCall: HttpCall = (url, s) => {
    calls.push([url, s]);
    return answer(url, s);
  };
  return { calls, httpCall };
}

function transport(o: Partial<ConstructorParameters<typeof NetTransport>[0]> = {}) {
  const sockets = fakeSockets();
  const http = fakeHttp(async () => response(200, [bytes('{"status":"ok"}')]));
  const t = new NetTransport({ socketClass: sockets.socketClass, httpCall: http.httpCall, clock: () => CLOCK, ...o });
  return { t, sockets, http };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("NetTransport", () => {
  it("is trusted RPC, names its endpoint, and its limits are 15 s and 1 MiB", () => {
    const { t } = transport();
    expect(t.trust).toBe("trusted RPC");
    expect(t.label).toBe("rpc wss://rpc.devnet.flop.network");
    expect(REQUEST_TIMEOUT_MS).toBe(15_000);
    expect(MAX_ANSWER_BYTES).toBe(1_048_576);
    expect(t.now()).toBe(CLOCK);
  });

  it("opens one socket for the run, waits for it to open, and sends JSON-RPC calls on it", async () => {
    const { t, sockets } = transport();
    const a = t.rpc("system_chain", []);
    const b = t.rpc("chain_getBlockHash", [0]);
    expect(sockets.made.length).toBe(1);
    const s = sockets.made.at(0)!;
    expect(s.url).toBe(DEVNET_RPC_URL);
    // Nothing goes out before the socket opens.
    expect(s.sent).toEqual([]);
    s.emit("open");
    expect(s.sent.map((p) => JSON.parse(p))).toEqual([
      { jsonrpc: "2.0", id: 1, method: "system_chain", params: [] },
      { jsonrpc: "2.0", id: 2, method: "chain_getBlockHash", params: [0] },
    ]);
    // Answers are matched by id, in any order.
    s.answer(1, { result: "0xabc" });
    s.answer(0, { result: "FLOP Devnet" });
    expect(await a).toBe("FLOP Devnet");
    expect(await b).toBe("0xabc");
    const c = t.rpc("chain_getFinalizedHead", []);
    s.answer(2, { result: "0xdef" });
    expect(await c).toBe("0xdef");
    expect(sockets.made.length).toBe(1);
  });

  it("calls the guard before every RPC send: a write method is refused and recorded, and nothing is sent", async () => {
    const { t, sockets } = transport();
    await expect(t.rpc("author_submitExtrinsic", ["0x00"])).rejects.toBeInstanceOf(ReadOnlyViolation);
    expect(takeAttempts()).toEqual([["rpc-write", "rpc author_submitExtrinsic"]]);
    // Refused before the socket was even made.
    expect(sockets.made.length).toBe(0);
    const ok = t.rpc("system_chain", []);
    const s = sockets.made.at(0)!;
    s.emit("open");
    await expect(t.rpc("author_insertKey", ["babe", "x", "0x00"])).rejects.toBeInstanceOf(ReadOnlyViolation);
    expect(takeAttempts()).toEqual([["rpc-write", "rpc author_insertKey"]]);
    expect(s.sent.map((p) => (JSON.parse(p) as { method: string }).method)).toEqual(["system_chain"]);
    s.answer(0, { result: "FLOP Devnet" });
    await ok;
  });

  it("calls the guard before every HTTP send: a POST is refused and recorded, and nothing is sent", async () => {
    const { t, http } = transport();
    await expect(t.http("POST", "https://faucet.flop.network/fund")).rejects.toBeInstanceOf(ReadOnlyViolation);
    await expect(t.http("delete", "https://api.flop.network/v1/models")).rejects.toBeInstanceOf(ReadOnlyViolation);
    expect(takeAttempts()).toEqual([
      ["http-write", "POST https://faucet.flop.network/fund"],
      ["http-write", "DELETE https://api.flop.network/v1/models"],
    ]);
    expect(http.calls).toEqual([]);
  });

  it("GETs with redirects refused and nothing but an accept header, and reads a JSON body", async () => {
    const { t, http } = transport();
    expect(await t.httpGet("https://faucet.flop.network/health")).toEqual({ http: 200, body: { status: "ok" }, error: null, fetched_at: CLOCK });
    expect(http.calls.length).toBe(1);
    const [url, s] = http.calls.at(0)!;
    expect(url).toBe("https://faucet.flop.network/health");
    expect([s.method, s.redirect, s.headers]).toEqual(["GET", "error", { accept: "application/json" }]);
    expect(s.signal).toBeInstanceOf(AbortSignal);
  });

  it.each([
    ["another host", "https://example.com/health", "the host example.com is not allowed for https:"],
    ["a host that only ends like an allowed one", "https://evilfaucet.flop.network/health", "the host evilfaucet.flop.network is not allowed for https:"],
    ["plain http", "http://faucet.flop.network/health", "the scheme http: is not allowed"],
    ["the RPC host over https", "https://rpc.devnet.flop.network/", "the host rpc.devnet.flop.network is not allowed for https:"],
    ["a port", "https://faucet.flop.network:8443/health", "a port, user or password is not allowed"],
    ["a user", "https://me@mail.example@faucet.flop.network/health", "a port, user or password is not allowed"],
    ["no URL at all", "faucet.flop.network/health", "it is not a URL"],
  ])("refuses a GET to %s, records it, and sends nothing", async (_name, url, why) => {
    const { t, http } = transport();
    const err = await t.httpGet(url).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(TransportRefused);
    expect(takeAttempts()).toEqual([["network", `refused ${url}: ${why}`]]);
    expect(http.calls).toEqual([]);
  });

  it.each([
    ["wss://rpc.example.com", "the host rpc.example.com is not allowed for wss:"],
    ["https://faucet.flop.network", "an rpc address is wss:, not https:"],
    ["http://rpc.devnet.flop.network", "the scheme http: is not allowed"],
    ["ws://rpc.devnet.flop.network", "the scheme ws: is not allowed"],
    ["wss://rpc.devnet.flop.network/recorder", "an rpc address has the path /, not /recorder"],
    ["wss://rpc.devnet.flop.network/?x=1", "an rpc address has no query"],
    ["wss://rpc.devnet.flop.network/#f", "an rpc address has no fragment"],
    ["", "it is not a URL"],
  ])("is never built with the RPC address %j, which is no rpc address on the allow list: it refuses, records it, and makes no socket", (rpcUrl, why) => {
    const sockets = fakeSockets();
    expect(() => new NetTransport({ socketClass: sockets.socketClass, httpCall: fakeHttp(async () => response(200, [])).httpCall, rpcUrl })).toThrow(new TransportRefused(`refused ${rpcUrl}: ${why}`));
    expect(takeAttempts()).toEqual([["network", `refused ${rpcUrl}: ${why}`]]);
    expect(sockets.made.length).toBe(0);
  });

  // Changed: testnet's node joins the wss hosts.
  it("allows exactly the hosts the live reading uses", () => {
    expect([...ALLOWED_HOSTS].map(([k, v]) => [k, [...v]])).toEqual([
      ["wss:", ["rpc.devnet.flop.network", "testnet.flop.network"]],
      ["https:", ["faucet.flop.network", "api.flop.network"]],
    ]);
    for (const url of [DEVNET_RPC_URL, ...Object.values(LIVE_URLS)]) expect(offList(url), url).toBeNull();
  });

  it("times out an RPC call after 15 s by default, and the socket stays in use", async () => {
    vi.useFakeTimers();
    const { t, sockets } = transport();
    const a = t.rpc("chain_getFinalizedHead", []);
    const caught = a.catch((e: unknown) => e);
    const s = sockets.made.at(0)!;
    s.emit("open");
    await vi.advanceTimersByTimeAsync(REQUEST_TIMEOUT_MS - 1);
    let settled = false;
    void caught.then(() => {
      settled = true;
    });
    await Promise.resolve();
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await caught).toEqual(new TransportError("rpc chain_getFinalizedHead timed out after 15000 ms"));
    // A late answer to it changes nothing, and the next call works on the same socket.
    s.answer(0, { result: "0xlate" });
    const b = t.rpc("system_chain", []);
    s.answer(1, { result: "FLOP Devnet" });
    expect(await b).toBe("FLOP Devnet");
    expect(sockets.made.length).toBe(1);
  });

  it("times out a GET with no answer, as no response", async () => {
    const http = fakeHttp(
      (_url, s) =>
        new Promise((_res, rej) => {
          s.signal.addEventListener("abort", () => rej(new Error("aborted")));
        }),
    );
    const { t } = transport({ httpCall: http.httpCall, timeoutMs: 20 });
    expect(await t.httpGet("https://api.flop.network/v1/models")).toEqual({ http: null, body: null, error: "GET timed out after 20 ms", fetched_at: null });
  });

  it("times out a GET whose body never ends, keeping its status", async () => {
    const http = fakeHttp(async (_url, s) => ({
      status: 200,
      headers: { get: () => null },
      body: {
        getReader: () => ({
          read: () => new Promise((_res, rej) => s.signal.addEventListener("abort", () => rej(new Error("aborted")))),
          cancel: async () => undefined,
        }),
      },
    }));
    const { t } = transport({ httpCall: http.httpCall, timeoutMs: 20 });
    expect(await t.httpGet("https://api.flop.network/v1/models")).toEqual({ http: 200, body: null, error: "GET timed out after 20 ms", fetched_at: null });
  });

  it("reads an RPC answer of exactly the size limit, and refuses one byte more: the socket fails and is closed", async () => {
    const { t, sockets } = transport();
    const a = t.rpc("chain_getHeader", []);
    const s = sockets.made.at(0)!;
    s.emit("open");
    const frame = (pad: number) => `{"jsonrpc":"2.0","id":${s.idOf(s.sent.length - 1)},"result":"${"x".repeat(pad)}"}`;
    const base = frame(0).length;
    s.emit("message", { data: frame(MAX_ANSWER_BYTES - base) });
    expect(((await a) as string).length).toBe(MAX_ANSWER_BYTES - base);
    const b = t.rpc("chain_getHeader", []);
    s.emit("message", { data: frame(MAX_ANSWER_BYTES - base + 1) });
    await expect(b).rejects.toEqual(new TransportError("an rpc answer is larger than 1048576 bytes"));
    expect(s.closed).toBe(true);
    // One socket for the run: every later call fails at once, and no second socket is made.
    await expect(t.rpc("system_chain", [])).rejects.toEqual(new TransportError("an rpc answer is larger than 1048576 bytes"));
    expect(sockets.made.length).toBe(1);
  });

  it("gives a method a larger limit only when the caller states one, at most 8 MiB, and no other call is changed by it", async () => {
    expect(MAX_STATED_ANSWER_BYTES).toBe(8 * 1_048_576);
    const { t, sockets } = transport({ answerLimits: new Map([["state_getMetadata", MAX_STATED_ANSWER_BYTES]]) });
    const meta = t.rpc("state_getMetadata", ["0xab"]);
    const s = sockets.made.at(0)!;
    s.emit("open");
    const frame = (n: number, pad: number) => `{"jsonrpc":"2.0","id":${s.idOf(n)},"result":"${"x".repeat(pad)}"}`;
    const base = frame(0, 0).length;
    // While the metadata call waits, a large answer to another call fails that call alone: it can
    // be told apart by its id, so the socket stays in use.
    const other = t.rpc("state_getStorage", ["0x26aa"]);
    s.emit("message", { data: frame(1, MAX_ANSWER_BYTES - base + 1) });
    await expect(other).rejects.toEqual(new TransportError("the rpc answer to state_getStorage is larger than 1048576 bytes"));
    s.emit("message", { data: frame(0, MAX_STATED_ANSWER_BYTES - base) });
    expect(((await meta) as string).length).toBe(MAX_STATED_ANSWER_BYTES - base);
    // With no call waiting under the larger limit, 1 MiB holds for every message, as for the live run.
    const after = t.rpc("chain_getHeader", []);
    s.emit("message", { data: frame(2, MAX_ANSWER_BYTES - base + 1) });
    await expect(after).rejects.toEqual(new TransportError("an rpc answer is larger than 1048576 bytes"));
    expect(s.closed).toBe(true);
  });

  it("refuses an answer one byte over a stated limit, as a failed call", async () => {
    const { t, sockets } = transport({ answerLimits: new Map([["state_getMetadata", MAX_STATED_ANSWER_BYTES]]) });
    const meta = t.rpc("state_getMetadata", []);
    const s = sockets.made.at(0)!;
    s.emit("open");
    const frame = (pad: number) => `{"jsonrpc":"2.0","id":${s.idOf(0)},"result":"${"x".repeat(pad)}"}`;
    s.emit("message", { data: frame(MAX_STATED_ANSWER_BYTES - frame(0).length + 1) });
    await expect(meta).rejects.toEqual(new TransportError("an rpc answer is larger than 8388608 bytes"));
  });

  it.each([
    ["above 8 MiB", MAX_STATED_ANSWER_BYTES + 1],
    ["zero", 0],
    ["not a whole number", 1.5],
  ])("refuses a stated limit that is %s when it is made", (_what, limit) => {
    expect(() => transport({ answerLimits: new Map([["state_getMetadata", limit]]) })).toThrow(
      new TypeError(`NetTransport: the answer limit for state_getMetadata must be a whole number of bytes from 1 to ${MAX_STATED_ANSWER_BYTES}`),
    );
  });

  it("gives a method a longer time limit only when the caller states one, and every other call keeps 15 s", async () => {
    vi.useFakeTimers();
    const { t, sockets } = transport({ timeLimits: new Map([["state_getMetadata", 60_000]]) });
    const meta = t.rpc("state_getMetadata", ["0xab"]);
    const other = t.rpc("chain_getHeader", []).catch((e: unknown) => e);
    const s = sockets.made.at(0)!;
    s.emit("open");
    await vi.advanceTimersByTimeAsync(REQUEST_TIMEOUT_MS);
    expect(await other).toEqual(new TransportError("rpc chain_getHeader timed out after 15000 ms"));
    // The metadata call still waits, past 15 s, and its answer is taken.
    await vi.advanceTimersByTimeAsync(60_000 - REQUEST_TIMEOUT_MS - 1);
    s.answer(0, { result: "0x6d657461" });
    expect(await meta).toBe("0x6d657461");
    // A call of no stated limit made after it keeps 15 s too.
    const later = t.rpc("state_getStorage", ["0x26aa"]).catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(REQUEST_TIMEOUT_MS);
    expect(await later).toEqual(new TransportError("rpc state_getStorage timed out after 15000 ms"));
  });

  it("times out a call of a stated time limit at that limit, in words that name it", async () => {
    vi.useFakeTimers();
    const { t, sockets } = transport({ timeLimits: new Map([["state_getMetadata", 60_000]]) });
    const caught = t.rpc("state_getMetadata", []).catch((e: unknown) => e);
    sockets.made.at(0)!.emit("open");
    let settled = false;
    void caught.then(() => {
      settled = true;
    });
    await vi.advanceTimersByTimeAsync(60_000 - 1);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await caught).toEqual(new TransportError("rpc state_getMetadata timed out after 60000 ms"));
  });

  it("takes a stated time limit at its bounds, 1 ms and 120 s", () => {
    expect(MAX_STATED_TIMEOUT_MS).toBe(120_000);
    for (const ms of [1, MAX_STATED_TIMEOUT_MS]) expect(() => transport({ timeLimits: new Map([["state_getMetadata", ms]]) }), String(ms)).not.toThrow();
  });

  it.each([
    ["above 120 s", 120_001],
    ["zero", 0],
    ["not a whole number", 1.5],
    ["not a number", Number.NaN],
  ])("refuses a stated time limit that is %s when it is made", (_what, ms) => {
    expect(() => transport({ timeLimits: new Map([["state_getMetadata", ms]]) })).toThrow(
      new TypeError(`NetTransport: the time limit for state_getMetadata must be a whole number of milliseconds from 1 to ${MAX_STATED_TIMEOUT_MS}`),
    );
  });

  it("counts the size limit in bytes, not characters", async () => {
    const { t, sockets } = transport({ maxAnswerBytes: 40 });
    const a = t.rpc("system_chain", []);
    const s = sockets.made.at(0)!;
    s.emit("open");
    // 37 characters, 43 bytes in UTF-8.
    s.emit("message", { data: `{"id":1,"result":"${"é".repeat(6)}xxxxxxxxxxx"}` });
    await expect(a).rejects.toEqual(new TransportError("an rpc answer is larger than 40 bytes"));
  });

  it("reads a body of exactly the size limit, and refuses one byte more, as it comes or by its stated length", async () => {
    const exact = bytes(JSON.stringify("x".repeat(MAX_ANSWER_BYTES - 2)));
    expect(exact.length).toBe(MAX_ANSWER_BYTES);
    const half = exact.length / 2;
    const ok = transport({ httpCall: fakeHttp(async () => response(200, [exact.subarray(0, half), exact.subarray(half)])).httpCall }).t;
    expect(((await ok.httpGet("https://faucet.flop.network/health")).body as string).length).toBe(MAX_ANSWER_BYTES - 2);
    const over = bytes(JSON.stringify("x".repeat(MAX_ANSWER_BYTES - 1)));
    const big = transport({ httpCall: fakeHttp(async () => response(200, [over.subarray(0, half), over.subarray(half)])).httpCall }).t;
    expect(await big.httpGet("https://faucet.flop.network/health")).toEqual({ http: 200, body: null, error: "the body is larger than 1048576 bytes", fetched_at: CLOCK });
    const stated = response(200, [bytes("{}")], { "content-length": String(MAX_ANSWER_BYTES + 1) });
    const declared = transport({ httpCall: fakeHttp(async () => stated).httpCall }).t;
    expect(await declared.httpGet("https://faucet.flop.network/health")).toEqual({ http: 200, body: null, error: "the body is larger than 1048576 bytes", fetched_at: CLOCK });
    expect(stated.reads).toBe(0);
  });

  it.each([
    ["not JSON", "{", "an rpc answer is not valid JSON"],
    ["a key twice", '{"id":1,"result":1,"result":2}', 'an rpc answer is the key "result" appears twice in one object'],
    ["not an object", "[1]", "an rpc answer is not a JSON object"],
    ["nested too deep", `{"id":1,"result":${"[".repeat(70)}${"]".repeat(70)}}`, "an rpc answer is nested deeper than 64 levels"],
  ])("fails the socket on an answer that is %s", async (_name, data, why) => {
    const { t, sockets } = transport();
    const a = t.rpc("system_chain", []);
    const s = sockets.made.at(0)!;
    s.emit("open");
    s.emit("message", { data });
    await expect(a).rejects.toEqual(new TransportError(why));
    expect(s.closed).toBe(true);
  });

  it("fails the socket on an answer that is not text", async () => {
    const { t, sockets } = transport();
    const a = t.rpc("system_chain", []);
    sockets.made.at(0)!.emit("open");
    sockets.made.at(0)!.emit("message", { data: new Uint8Array([123, 125]) });
    await expect(a).rejects.toEqual(new TransportError("an rpc answer is not text"));
  });

  it("reads an RPC error, and an answer with neither result nor error, as failed calls; an unknown id changes nothing", async () => {
    const { t, sockets } = transport();
    const a = t.rpc("system_chain", []);
    const s = sockets.made.at(0)!;
    s.emit("open");
    s.emit("message", { data: '{"jsonrpc":"2.0","id":99,"result":"stray"}' });
    s.answer(0, { error: { code: -32601, message: "Method not found" } });
    await expect(a).rejects.toEqual(new TransportError("rpc error -32601: Method not found"));
    const b = t.rpc("system_chain", []);
    s.answer(1, {});
    await expect(b).rejects.toEqual(new TransportError("an rpc answer has neither result nor error"));
    expect(s.closed).toBe(false);
  });

  // A node may give its reason in the JSON-RPC error's data, not in its message ("State already discarded" among them), so the error keeps data, as its JSON.
  it.each([
    ["a string", { code: 4003, message: "Client error", data: "State already discarded for 0xab" }, 'rpc error 4003: Client error (data: "State already discarded for 0xab")'],
    ["an object", { code: -32000, message: "Unknown block", data: { reason: "State already discarded" } }, 'rpc error -32000: Unknown block (data: {"reason":"State already discarded"})'],
    ["null", { code: -32603, message: "Internal error", data: null }, "rpc error -32603: Internal error (data: null)"],
    ["a number", { code: -32603, message: "Internal error", data: 7 }, "rpc error -32603: Internal error (data: 7)"],
  ])("keeps a JSON-RPC error's data whose value is %s in the failed call's words, after its code and its message", async (_name, error, why) => {
    const { t, sockets } = transport();
    const a = t.rpc("state_getStorage", ["0x01", `0x${"ab".repeat(32)}`]);
    const s = sockets.made.at(0)!;
    s.emit("open");
    s.answer(0, { error });
    await expect(a).rejects.toEqual(new TransportError(why));
    expect(s.closed).toBe(false);
  });

  it("words a JSON-RPC error with no data as before: its code and its message alone", async () => {
    const { t, sockets } = transport();
    const a = t.rpc("state_getStorage", ["0x01", `0x${"ab".repeat(32)}`]);
    const s = sockets.made.at(0)!;
    s.emit("open");
    s.answer(0, { error: { code: 4003, message: "Client error: UnknownBlock: State already discarded for 0xab" } });
    await expect(a).rejects.toEqual(new TransportError("rpc error 4003: Client error: UnknownBlock: State already discarded for 0xab"));
  });

  it("fails every waiting call when the socket errors or closes, and never opens another", async () => {
    const { t, sockets } = transport();
    const a = t.rpc("system_chain", []);
    const b = t.rpc("chain_getBlockHash", [0]);
    sockets.made.at(0)!.emit("error");
    sockets.made.at(0)!.emit("close");
    await expect(a).rejects.toEqual(new TransportError("rpc socket error"));
    await expect(b).rejects.toEqual(new TransportError("rpc socket error"));
    await expect(t.rpc("chain_getFinalizedHead", [])).rejects.toEqual(new TransportError("rpc socket error"));
    expect(sockets.made.length).toBe(1);
  });

  it("says why the socket failed, when the socket says it", async () => {
    const one = transport();
    const a = one.t.rpc("system_chain", []);
    one.sockets.made.at(0)!.emit("error", { message: "getaddrinfo ENOTFOUND rpc.devnet.flop.network" });
    await expect(a).rejects.toEqual(new TransportError("rpc socket error: getaddrinfo ENOTFOUND rpc.devnet.flop.network"));
    const two = transport();
    const b = two.t.rpc("system_chain", []);
    two.sockets.made.at(0)!.emit("open");
    two.sockets.made.at(0)!.emit("close", { code: 1006 });
    await expect(b).rejects.toEqual(new TransportError("rpc socket closed (code 1006)"));
  });

  it("fails the call when the socket cannot be made", async () => {
    class Refusing implements SocketLike {
      constructor() {
        throw new Error("bad url");
      }
      addEventListener(): void {}
      send(): void {}
      close(): void {}
    }
    const { t } = transport({ socketClass: Refusing });
    await expect(t.rpc("system_chain", [])).rejects.toEqual(new TransportError("rpc socket could not be made: bad url"));
  });

  it("reads a body that is not JSON as an error with its status, and a failed call as no response", async () => {
    const html = transport({ httpCall: fakeHttp(async () => response(503, [bytes("<html>down</html>")])).httpCall }).t;
    expect(await html.httpGet("https://faucet.flop.network/health")).toEqual({ http: 503, body: null, error: "the body is not valid JSON", fetched_at: CLOCK });
    const bad = transport({ httpCall: fakeHttp(async () => response(200, [new Uint8Array([0xff])])).httpCall }).t;
    expect((await bad.httpGet("https://faucet.flop.network/health")).error).toBe("the body is not valid UTF-8");
    const gone = transport({ httpCall: fakeHttp(async () => Promise.reject(new TypeError("fetch failed"))).httpCall }).t;
    expect(await gone.httpGet("https://faucet.flop.network/health")).toEqual({ http: null, body: null, error: "GET failed: fetch failed", fetched_at: null });
  });

  it("closes its socket at the end of the run, failing any call still waiting", async () => {
    const { t, sockets } = transport();
    const a = t.rpc("system_chain", []);
    t.close();
    await expect(a).rejects.toEqual(new TransportError("the run closed the rpc socket"));
    expect(sockets.made.at(0)!.closed).toBe(true);
  });
});

describe("offRpcList: an RPC address is wss and on the allow list, the one list in source", () => {
  // Changed: only the exact string, never its last slash written.
  // Changed: devnet's host is no longer the one wss host, so the name no longer says so.
  it("takes exactly the string the allow list holds for devnet's wss host: wss:// and the host", () => {
    expect(offRpcList(DEVNET_RPC_URL)).toBeNull();
    expect(offRpcList("wss://rpc.devnet.flop.network")).toBeNull();
  });

  it("takes testnet's address only as wss://testnet.flop.network, never as the pages write it with its last slash", () => {
    expect(offRpcList("wss://testnet.flop.network")).toBeNull();
    expect(offRpcList("wss://testnet.flop.network/")).toBe(NOT_EXACT);
    expect(offRpcList("wss://TESTNET.flop.network")).toBe(NOT_EXACT);
    expect(offRpcList("wss://testnet.flop.network:443")).toBe(NOT_EXACT);
    expect(offRpcList("https://testnet.flop.network")).toBe("the host testnet.flop.network is not allowed for https:");
  });

  it.each(SPELLINGS)("refuses devnet's address written with %s: only the exact string the list holds, no other spelling", (_what, url) => {
    expect(offRpcList(url)).toBe(NOT_EXACT);
  });

  it("builds no transport for devnet's address in another spelling, and records the refusal", () => {
    for (const [, url] of SPELLINGS) {
      expect(() => realTransport(RECORD_ANSWER_LIMITS, RECORD_TIME_LIMITS, url)).toThrow(new TransportRefused(`refused ${url}: ${NOT_EXACT}`));
      expect(takeAttempts()).toEqual([["network", `refused ${url}: ${NOT_EXACT}`]]);
    }
  });

  it.each([
    ["http://rpc.devnet.flop.network", "the scheme http: is not allowed"],
    ["wss://rpc.devnet.flop.network/recorder", "an rpc address has the path /, not /recorder"],
    ["wss://rpc.devnet.flop.network//", "an rpc address has the path /, not //"],
    ["wss://rpc.devnet.flop.network/?x=1", "an rpc address has no query"],
    ["wss://rpc.devnet.flop.network?x=1", "an rpc address has no query"],
    ["wss://rpc.devnet.flop.network/?", "an rpc address has no query"],
    ["wss://rpc.devnet.flop.network/#f", "an rpc address has no fragment"],
    ["wss://rpc.devnet.flop.network#", "an rpc address has no fragment"],
    ["", "it is not a URL"],
  ])("refuses %j: an rpc address has the path / alone, no query and no fragment", (url, why) => {
    expect(offRpcList(url)).toBe(why);
  });

  it.each([
    ["wss://rpc.example.com", "the host rpc.example.com is not allowed for wss:"],
    ["https://faucet.flop.network", "an rpc address is wss:, not https:"],
    ["https://api.flop.network", "an rpc address is wss:, not https:"],
    ["ws://rpc.devnet.flop.network", "the scheme ws: is not allowed"],
    ["wss://rpc.devnet.flop.network:8443", "a port, user or password is not allowed"],
    ["wss://owner@rpc.devnet.flop.network", "a port, user or password is not allowed"],
    ["rpc.devnet.flop.network", "it is not a URL"],
  ])("refuses %s: off the list or not wss", (url, why) => {
    expect(offRpcList(url)).toBe(why);
  });

  it("takes each refusal of the allow list as it is: an address off the list is off it for the same reason", () => {
    for (const url of ["wss://rpc.example.com", "ws://rpc.devnet.flop.network", "wss://rpc.devnet.flop.network:8443", "rpc.devnet.flop.network"]) expect(offRpcList(url), url).toBe(offList(url));
  });
});

describe("realTransport, the composition root", () => {
  it("hands the one transport the RPC address it is given, and with none DEVNET_RPC_URL as before; nothing is opened until a call", () => {
    expect(realTransport().label).toBe(`rpc ${DEVNET_RPC_URL}`);
    expect(realTransport(RECORD_ANSWER_LIMITS, RECORD_TIME_LIMITS).label).toBe(`rpc ${DEVNET_RPC_URL}`);
    expect(realTransport(RECORD_ANSWER_LIMITS, RECORD_TIME_LIMITS, ON_LIST_RPC).label).toBe(`rpc ${ON_LIST_RPC}`);
    expect(attemptLog()).toEqual([]);
  });

  it("is never handed an address off the list: the transport it would build refuses it, and records it", () => {
    expect(() => realTransport(RECORD_ANSWER_LIMITS, RECORD_TIME_LIMITS, "wss://rpc.example.com")).toThrow(TransportRefused);
    expect(takeAttempts()).toEqual([["network", "refused wss://rpc.example.com: the host rpc.example.com is not allowed for wss:"]]);
  });
});
