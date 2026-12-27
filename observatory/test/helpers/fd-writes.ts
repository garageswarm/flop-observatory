// Records what a command writes to stdout and stderr by file number (fs.writeSync on 1 and 2). A spy
// on process.stdout or process.stderr never sees such a write. Each of the two can be a pipe that
// takes only a part of a write, answers EAGAIN first, or is closed after some bytes. Nothing recorded
// here reaches the real stdout or stderr, and a write to any other file goes through as it is.
import { createRequire, syncBuiltinESMExports } from "node:module";

export type Fd = 1 | 2;

/** How one of the two pipes answers. Left out, it takes every write whole. */
export interface Pipe {
  /** The most bytes one write takes. */
  readonly takes?: number;
  /** How many times it answers EAGAIN before each write that takes something. */
  readonly again?: number;
  /** It takes this many bytes in all, then every write fails with EPIPE. */
  readonly closesAfter?: number;
}

export interface FdWrites {
  /** Every write that took something, in order: the file number and the bytes taken, as text. */
  readonly writes: readonly (readonly [fd: Fd, text: string])[];
  /** How many writes were tried, with those that failed. */
  readonly tries: Readonly<Record<Fd, number>>;
  /** Everything one of the two took, as text. */
  text(fd: Fd): string;
  /** Puts the system's own write back. */
  undo(): void;
}

const files = createRequire(import.meta.url)("node:fs") as typeof import("node:fs");

function failure(code: "EAGAIN" | "EPIPE"): Error {
  return Object.assign(new Error(`${code}: write`), { code, syscall: "write" });
}

/** The bytes one call of writeSync asks to write, in each of its forms. */
function asked(data: unknown, second: unknown, third: unknown): Uint8Array {
  if (typeof data === "string") return Buffer.from(data, typeof third === "string" ? (third as BufferEncoding) : "utf8");
  const view = data as NodeJS.ArrayBufferView;
  const bytes = new Uint8Array(view.buffer, view.byteOffset, view.byteLength);
  const o = second !== null && typeof second === "object" ? (second as { offset?: number | null; length?: number | null }) : { offset: second as number | null | undefined, length: third as number | null | undefined };
  const from = o.offset ?? 0;
  return bytes.subarray(from, from + (o.length ?? bytes.length - from));
}

/** Starts recording. sink, when given, is called with each text as it is taken. The caller calls undo in a finally. */
export function recordFdWrites(pipes: { readonly 1?: Pipe; readonly 2?: Pipe } = {}, sink?: (fd: Fd, text: string) => void): FdWrites {
  const real = files.writeSync;
  const writes: [Fd, string][] = [];
  const tries = { 1: 0, 2: 0 };
  const taken = { 1: 0, 2: 0 };
  const refused = { 1: 0, 2: 0 };
  // A character may be cut between two writes, so each pipe has one decoder for all of its writes.
  const decoders = { 1: new TextDecoder(), 2: new TextDecoder() };

  const write = (fd: Fd, bytes: Uint8Array): number => {
    const pipe = pipes[fd] ?? {};
    tries[fd] += 1;
    const room = (pipe.closesAfter ?? Infinity) - taken[fd];
    if (room <= 0) throw failure("EPIPE");
    if (refused[fd] < (pipe.again ?? 0)) {
      refused[fd] += 1;
      throw failure("EAGAIN");
    }
    refused[fd] = 0;
    const count = Math.min(bytes.length, pipe.takes ?? Infinity, room);
    const text = decoders[fd].decode(bytes.subarray(0, count), { stream: true });
    taken[fd] += count;
    writes.push([fd, text]);
    sink?.(fd, text);
    return count;
  };

  files.writeSync = ((fd: number, data: unknown, second?: unknown, third?: unknown, fourth?: unknown) =>
    fd === 1 || fd === 2
      ? write(fd, asked(data, second, third))
      : (real as (...args: unknown[]) => number)(fd, data, second, third, fourth)) as typeof files.writeSync;
  syncBuiltinESMExports();
  return {
    writes,
    tries,
    text: (fd) => writes.filter(([to]) => to === fd).map(([, text]) => text).join(""),
    undo: () => {
      files.writeSync = real;
      syncBuiltinESMExports();
    },
  };
}
