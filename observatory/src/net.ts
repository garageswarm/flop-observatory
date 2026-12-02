// The live transport: JSON-RPC over one socket to the devnet RPC, and GET to the faucet and the
// gateway. Its trust is "trusted RPC": it trusts the one endpoint it reads, and proves nothing.
//
// It never names the global socket class or the global HTTP call. Both are handed to it, so a
// test hands it fakes and no test opens a socket. src/net-root.ts, the composition root, is the
// one module that names the real ones.
//
// Before anything is sent:
// - every RPC method passes guardRpc and every HTTP method passes guardHttp (src/guard.ts), so a
//   write is refused and recorded, and nothing goes out;
// - every URL must be on the allow list below, by scheme and host, with no port, user or password;
//   a URL off the list is refused and recorded as a network attempt, and nothing goes out.
// Every request has a time limit and every answer a size limit. An answer over the limit is
// refused, never cut short. The run uses one socket: once it closes, every later RPC call fails.
// A caller may state a larger limit for a named RPC method (the recorder does, for
// state_getMetadata), at most MAX_STATED_ANSWER_BYTES. Every other call keeps MAX_ANSWER_BYTES, and
// a caller that states none, the live run, reads every message under it exactly as before. In the
// same way a caller may state a longer time limit for a named RPC method (the recorder does, for
// state_getMetadata), at most MAX_STATED_TIMEOUT_MS. Every other call keeps the transport's time
// limit, REQUEST_TIMEOUT_MS unless the caller gives another, and the live run states none.
import { guardHttp, guardRpc, recordAttempt } from "./guard.js";
import { type Transport, TransportError, strictJson } from "./transport.js";
import type { HttpResult, Trust } from "./types.js";

/** The per request time limit, in milliseconds. */
export const REQUEST_TIMEOUT_MS = 15_000;

/**
 * The longest time limit a caller may state for one RPC method, in milliseconds: 120 s. It is twice
 * the one limit a caller states (the recorder's 60 s for state_getMetadata, src/record-run.ts), so a
 * slower node can be given more by a reviewed change of that map alone, while one call still ends
 * well within the record job's 25 minutes (.github/workflows/observatory-record.yml). It is far
 * below the 2147483647 ms past which a Node timer fires at once.
 */
export const MAX_STATED_TIMEOUT_MS = 120_000;

/** The largest answer read, in bytes. */
export const MAX_ANSWER_BYTES = 1_048_576;

/** The largest limit a caller may state for one RPC method, in bytes. */
export const MAX_STATED_ANSWER_BYTES = 8 * 1_048_576;

import { DEVNET_RPC_URL, offList, offRpcList } from "./rpc-address.js";
export { DEVNET_RPC_URL, ALLOWED_HOSTS, offList, offRpcList, RPC_URLS } from "./rpc-address.js";

/** One event a socket hands its listeners: a message's data, an error's message, a close's code. */
export interface SocketEvent {
  readonly data?: unknown;
  readonly message?: unknown;
  readonly code?: unknown;
}

/** What the transport uses of a socket: the standard browser and Node socket interface. */
export interface SocketLike {
  addEventListener(type: "open" | "message" | "error" | "close", listener: (event: SocketEvent) => void): void;
  send(data: string): void;
  close(): void;
}

export type SocketClass = new (url: string) => SocketLike;

/** What the transport uses of an HTTP answer. */
export interface ResponseLike {
  readonly status: number;
  readonly headers: { get(name: string): string | null };
  readonly body: { getReader(): ChunkReader } | null;
}

export interface ChunkReader {
  read(): Promise<{ done: boolean; value?: Uint8Array }>;
  cancel(): Promise<void>;
}

export interface RequestSettings {
  method: string;
  redirect: "error";
  signal: AbortSignal;
  headers: Record<string, string>;
}

export type HttpCall = (url: string, settings: RequestSettings) => Promise<ResponseLike>;

export interface NetOptions {
  socketClass: SocketClass;
  httpCall: HttpCall;
  rpcUrl?: string;
  timeoutMs?: number;
  maxAnswerBytes?: number;
  /** A larger (or smaller) answer limit for each RPC method named, in bytes, from 1 to MAX_STATED_ANSWER_BYTES. */
  answerLimits?: ReadonlyMap<string, number>;
  /** A longer (or shorter) time limit for each RPC method named, in milliseconds, from 1 to MAX_STATED_TIMEOUT_MS. */
  timeLimits?: ReadonlyMap<string, number>;
  clock?: () => string;
}

/** Refuses and records a URL that is off the allow list. */
function allow(url: string): void {
  const why = offList(url);
  if (why !== null) throw new TransportRefused(recordAttempt("network", `refused ${url}: ${why}`).what);
}

/** Refuses and records an address that is no RPC address the transport may open its socket to (offRpcList). */
function allowRpc(url: string): void {
  const why = offRpcList(url);
  if (why !== null) throw new TransportRefused(recordAttempt("network", `refused ${url}: ${why}`).what);
}

/**
 * The words of a node's JSON-RPC error, as a failed call gives them and the record command's tape
 * keeps them: "rpc error <code>: <message>", then, when the error holds a data field, " (data: <its
 * JSON>)". A node may give its reason in data and not in message ("State already discarded" among
 * them), so data is kept whole, whatever its value, null too. An error with no data field is worded
 * as before.
 */
export function rpcErrorWords(err: unknown): string {
  const o = err !== null && typeof err === "object" ? (err as { code?: unknown; message?: unknown; data?: unknown }) : undefined;
  const words = `rpc error ${String(o?.code)}: ${String(o?.message)}`;
  return o !== undefined && Object.hasOwn(o, "data") ? `${words} (data: ${JSON.stringify(o.data)})` : words;
}

/** A request the transport refused to send. Never a failed read: the run stops on it. */
export class TransportRefused extends Error {
  constructor(message: string) {
    super(`live transport refused ${message}`);
    this.name = "TransportRefused";
  }
}

interface Waiting {
  method: string;
  /** The largest answer this call takes, in bytes. */
  limit: number;
  resolve: (v: unknown) => void;
  reject: (e: unknown) => void;
  timer: ReturnType<typeof setTimeout>;
}

export class NetTransport implements Transport {
  readonly trust: Trust = "trusted RPC";
  readonly label: string;
  private readonly socketClass: SocketClass;
  private readonly httpCall: HttpCall;
  private readonly rpcUrl: string;
  private readonly timeoutMs: number;
  private readonly maxAnswerBytes: number;
  private readonly answerLimits: ReadonlyMap<string, number>;
  private readonly timeLimits: ReadonlyMap<string, number>;
  private readonly clock: () => string;
  private socket: SocketLike | null = null;
  private opened = false;
  /** Why the socket can no longer be used, once it cannot. */
  private dead: string | null = null;
  private readonly queue: string[] = [];
  private readonly waiting = new Map<number, Waiting>();
  private nextId = 1;

  constructor(o: NetOptions) {
    this.socketClass = o.socketClass;
    this.httpCall = o.httpCall;
    this.rpcUrl = o.rpcUrl ?? DEVNET_RPC_URL;
    // Held when the transport is built, before anything else, and again before each send (rpc).
    allowRpc(this.rpcUrl);
    this.timeoutMs = o.timeoutMs ?? REQUEST_TIMEOUT_MS;
    this.maxAnswerBytes = o.maxAnswerBytes ?? MAX_ANSWER_BYTES;
    this.answerLimits = new Map(o.answerLimits ?? []);
    for (const [method, limit] of this.answerLimits) {
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_STATED_ANSWER_BYTES) {
        throw new TypeError(`NetTransport: the answer limit for ${method} must be a whole number of bytes from 1 to ${MAX_STATED_ANSWER_BYTES}`);
      }
    }
    this.timeLimits = new Map(o.timeLimits ?? []);
    for (const [method, ms] of this.timeLimits) {
      if (!Number.isSafeInteger(ms) || ms < 1 || ms > MAX_STATED_TIMEOUT_MS) {
        throw new TypeError(`NetTransport: the time limit for ${method} must be a whole number of milliseconds from 1 to ${MAX_STATED_TIMEOUT_MS}`);
      }
    }
    this.clock = o.clock ?? (() => new Date().toISOString());
    this.label = `rpc ${this.rpcUrl}`;
  }

  now(): string {
    return this.clock();
  }

  async rpc(method: string, params: readonly unknown[]): Promise<unknown> {
    guardRpc(method);
    allow(this.rpcUrl);
    if (this.dead !== null) throw new TransportError(this.dead);
    const id = this.nextId++;
    const payload = JSON.stringify({ jsonrpc: "2.0", id, method, params });
    // The limit the caller stated for this method, else the transport's own.
    const ms = this.timeLimits.get(method) ?? this.timeoutMs;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiting.delete(id);
        reject(new TransportError(`rpc ${method} timed out after ${ms} ms`));
      }, ms);
      this.waiting.set(id, { method, limit: this.answerLimits.get(method) ?? this.maxAnswerBytes, resolve, reject, timer });
      this.sendRpc(payload);
    });
  }

  /** Sends one payload: at once on an open socket, else when the one socket opens. */
  private sendRpc(payload: string): void {
    if (this.socket === null) this.openSocket();
    if (this.opened && this.socket !== null) this.socket.send(payload);
    else this.queue.push(payload);
  }

  private openSocket(): void {
    let s: SocketLike;
    try {
      s = new this.socketClass(this.rpcUrl);
    } catch (e) {
      return this.fail(`rpc socket could not be made: ${e instanceof Error ? e.message : String(e)}`);
    }
    this.socket = s;
    s.addEventListener("open", () => {
      if (this.dead !== null) return;
      this.opened = true;
      for (const p of this.queue.splice(0)) s.send(p);
    });
    s.addEventListener("message", (e) => this.answer(e.data));
    s.addEventListener("error", (e) => this.fail(typeof e.message === "string" && e.message !== "" ? `rpc socket error: ${e.message}` : "rpc socket error"));
    s.addEventListener("close", (e) => this.fail(typeof e.code === "number" ? `rpc socket closed (code ${e.code})` : "rpc socket closed"));
  }

  /** Every waiting call fails with why, and the socket is never used again. */
  private fail(why: string): void {
    if (this.dead === null) this.dead = why;
    for (const [id, w] of [...this.waiting]) {
      clearTimeout(w.timer);
      this.waiting.delete(id);
      w.reject(new TransportError(why));
    }
  }

  /** The largest message read: the largest limit of any waiting call, and never below the default. */
  private ceiling(): number {
    let c = this.maxAnswerBytes;
    for (const w of this.waiting.values()) if (w.limit > c) c = w.limit;
    return c;
  }

  /**
   * One message from the socket. An answer that is larger than any waiting call takes, not text,
   * not strict JSON or not a JSON-RPC answer cannot be told apart from an answer to any call, so
   * the socket fails, and every waiting call with it. An answer held to its call by its id that is
   * larger than that call takes fails that call alone.
   */
  private answer(data: unknown): void {
    if (typeof data !== "string") return this.drop("an rpc answer is not text");
    const bytes = new TextEncoder().encode(data);
    const ceiling = this.ceiling();
    if (bytes.length > ceiling) return this.drop(`an rpc answer is larger than ${ceiling} bytes`);
    const read = strictJson(bytes);
    if ("problem" in read) return this.drop(`an rpc answer is ${read.problem}`);
    const m = read.value;
    if (m === null || typeof m !== "object" || Array.isArray(m)) return this.drop("an rpc answer is not a JSON object");
    const id = (m as { id?: unknown }).id;
    const w = typeof id === "number" ? this.waiting.get(id) : undefined;
    // An answer to no waiting call (one that timed out, say) changes nothing.
    if (w === undefined) return;
    clearTimeout(w.timer);
    this.waiting.delete(id as number);
    if (bytes.length > w.limit) {
      w.reject(new TransportError(`the rpc answer to ${w.method} is larger than ${w.limit} bytes`));
    } else if (Object.hasOwn(m, "error")) {
      w.reject(new TransportError(rpcErrorWords((m as { error: unknown }).error)));
    } else if (Object.hasOwn(m, "result")) {
      w.resolve((m as { result: unknown }).result);
    } else {
      w.reject(new TransportError("an rpc answer has neither result nor error"));
    }
  }

  /** Fails the socket for a message no call can be held to, and closes it. */
  private drop(why: string): void {
    this.fail(why);
    this.socket?.close();
  }

  async httpGet(url: string): Promise<HttpResult<unknown>> {
    return this.http("GET", url);
  }

  /**
   * One HTTP request. Only GET and HEAD pass the guard: any other method is refused and recorded
   * before anything is sent. httpGet is the only caller in src; this takes a method so a test can
   * show the guard stands in front of the send.
   */
  async http(method: string, url: string): Promise<HttpResult<unknown>> {
    guardHttp(method, url);
    allow(url);
    const stop = new AbortController();
    const timer = setTimeout(() => stop.abort(), this.timeoutMs);
    let http: number | null = null;
    try {
      const r = await this.httpCall(url, { method, redirect: "error", signal: stop.signal, headers: { accept: "application/json" } });
      http = r.status;
      const fetchedAt = this.clock();
      const bytes = await this.bodyOf(r, stop);
      if (typeof bytes === "string") return { http, body: null, error: bytes, fetched_at: fetchedAt };
      const read = strictJson(bytes);
      if ("problem" in read) return { http, body: null, error: `the body is ${read.problem}`, fetched_at: fetchedAt };
      return { http, body: read.value, error: null, fetched_at: fetchedAt };
    } catch (e) {
      const why = stop.signal.aborted ? `GET timed out after ${this.timeoutMs} ms` : `GET failed: ${e instanceof Error ? e.message : String(e)}`;
      return { http, body: null, error: why, fetched_at: null };
    } finally {
      clearTimeout(timer);
    }
  }

  /** The whole body, or why it was not read: larger than the limit, by its stated length or as it came. */
  private async bodyOf(r: ResponseLike, stop: AbortController): Promise<Uint8Array | string> {
    const tooLarge = `the body is larger than ${this.maxAnswerBytes} bytes`;
    const stated = r.headers.get("content-length");
    if (stated !== null && /^[0-9]+$/.test(stated) && Number(stated) > this.maxAnswerBytes) {
      stop.abort();
      return tooLarge;
    }
    if (r.body === null) return new Uint8Array(0);
    const reader = r.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value === undefined) continue;
      size += value.length;
      if (size > this.maxAnswerBytes) {
        await reader.cancel();
        stop.abort();
        return tooLarge;
      }
      chunks.push(value);
    }
    const all = new Uint8Array(size);
    let at = 0;
    for (const c of chunks) {
      all.set(c, at);
      at += c.length;
    }
    return all;
  }

  close(): void {
    this.fail("the run closed the rpc socket");
    this.socket?.close();
  }
}
