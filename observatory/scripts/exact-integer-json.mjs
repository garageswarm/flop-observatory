import { assertBoundedJsonText, MAX_JSON_DEPTH, MAX_SAVED_JSON_BYTES } from "./bounded-json.mjs";

// Keep the integer lexeme until it can be validated and converted to BigInt.
export const UNPARSED = Symbol("UNPARSED");
const canonical = /^(?:0|-?[1-9][0-9]*)(?![\s\S])/;
const numericText = /^[+-]?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:[eE][+-]?[0-9]+)?$/;

export function exactInteger(text) {
  return typeof text === "string" && canonical.test(text) ? BigInt(text) : UNPARSED;
}

function integerField(key) {
  const name = key.replace(/[_-]/g, "").toLowerCase();
  if (name.endsWith("account")) return false;
  return /^(?:feeprofile|precision|capacityhint|maxturns|maxduration|reattestevery|issuedatms|registryversion|publishedat|recentpaidsettlementat|limit|offset|total|minimum|maximum|min|max|disputesopened|fraudupheld|completed|expired|incorrect|issued|lastfailedacks|lastfailedofferopens)$/.test(name)
    || /(?:amount|escrow|minimum|maximum|nonce|expiry|block(?:height|number)?|height|stake|slashed|balance|deposit|refund|fee|cost|price|volume|spent|count)(?:raw|gn|flop|units)?$/.test(name);
}

// JSON.parse would convert a numeric token before a reviver could see its source.
// This small reader consumes JSON syntax itself. Only quoted string tokens are
// handed to JSON.parse, to decode escapes; bare numeric tokens go straight to BigInt
// or UNPARSED. Quoted chain integers are checked by the same helper.
export function parseExactJSON(
  text,
  {
    preserveStrings = false,
    preserveNumberText = false,
    allowMissingIntegerField,
    maxBytes = MAX_SAVED_JSON_BYTES,
    maxDepth = MAX_JSON_DEPTH,
  } = {},
) {
  if (typeof text !== "string") throw new Error("missing JSON");
  assertBoundedJsonText(text, { maxBytes, maxDepth });
  let at = 0;
  const stringToken = /"(?:[^"\\\u0000-\u001f]|\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4}))*"/y;
  const numberToken = /-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?/y;
  const spaces = /[ \t\r\n]*/y;
  function take(pattern) {
    pattern.lastIndex = at;
    const match = pattern.exec(text);
    if (!match) throw new Error("invalid JSON token");
    at = pattern.lastIndex;
    return match[0];
  }
  function skip() { take(spaces); }
  function eat(character) {
    skip();
    if (text[at] !== character) return false;
    at++;
    return true;
  }
  function need(character) {
    if (!eat(character)) throw new Error("invalid JSON separator");
  }
  function string() { return JSON.parse(take(stringToken)); }
  function value(key = "") {
    skip();
    const start = text[at];
    const strictField = !preserveNumberText && integerField(key);
    const allowMissing = key === allowMissingIntegerField;
    if (start === '"') {
      const quoted = string();
      if (preserveStrings || preserveNumberText || (allowMissing && quoted === "")) return quoted;
      return strictField || numericText.test(quoted) ? exactInteger(quoted) : quoted;
    }
    if (start === "{") {
      at++;
      const object = Object.create(null);
      if (!eat("}")) {
        do {
          skip();
          const name = string();
          if (Object.hasOwn(object, name)) throw new Error("duplicate JSON field");
          need(":");
          object[name] = value(name);
        } while (eat(","));
        need("}");
      }
      return strictField ? UNPARSED : object;
    }
    if (start === "[") {
      at++;
      const array = [];
      if (!eat("]")) {
        do { array.push(value()); } while (eat(","));
        need("]");
      }
      return strictField ? UNPARSED : array;
    }
    for (const [literal, parsed] of [["true", true], ["false", false], ["null", null]]) {
      if (text.startsWith(literal, at)) {
        at += literal.length;
        return strictField && !(allowMissing && parsed === null) ? UNPARSED : parsed;
      }
    }
    const number = take(numberToken);
    return preserveNumberText ? number : exactInteger(number);
  }
  const parsed = value();
  skip();
  if (at !== text.length) throw new Error("trailing JSON");
  return parsed;
}

export function hasUnparsed(value) {
  const stack = [value];
  while (stack.length > 0) {
    const current = stack.pop();
    if (current === UNPARSED) return true;
    if (current !== null && typeof current === "object") {
      for (const child of Object.values(current)) stack.push(child);
    }
  }
  return false;
}
