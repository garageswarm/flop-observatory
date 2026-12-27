// How a strict finality command refuses, once its flag is read as yes, and the verdict and retry commands always.
// Nothing else writes to stderr for a refusal, so a message that quotes a recording's names or contents
// is still one line of one shape, which says the kind its caller names.
// Stderr states no outcome: a strict view is on stdout or in board.json, and only with exit code 0.
import { writeSync } from "node:fs";

/**
 * A refusal's line: a fixed label of its kind, then the whole message as one JSON string in printable
 * ASCII, so text the message quotes can neither start a line nor leave the quotes. Every other
 * UTF-16 unit is \u and four lowercase hex digits, with no short form such as \n.
 */
export function strictRefusal(message: string, kind: "strict" | "verdict" | "retry"): string {
  const quoted = message.replace(/["\\]/g, "\\$&").replace(/[^ -~]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
  return `flop-observatory: ${kind} diagnostic: "${quoted}"\n`;
}

/**
 * Writes all of a text to stdout (1) or stderr (2) before it returns. A pipe takes a long text in
 * parts, and answers EAGAIN while it is full; the stream would hand the rest to a later turn, which
 * an exit cuts off. Any other failure is thrown here, a closed pipe's too.
 */
export function writeWhole(fd: 1 | 2, text: string): void {
  const bytes = Buffer.from(text, "utf8");
  let at = 0;
  while (at < bytes.length) {
    try {
      at += writeSync(fd, bytes, at);
    } catch (e) {
      if ((e as { code?: unknown }).code !== "EAGAIN") throw e;
    }
  }
}

/** Writes the line and ends the command. */
export function refuseStrict(code: number, message: string, kind: "strict" | "verdict" | "retry"): never {
  try {
    writeWhole(2, strictRefusal(message, kind));
  } catch {
    // Stderr is closed: the exit code alone says it.
  }
  process.exit(code);
}

/** The message of anything thrown. */
export function thrownMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
