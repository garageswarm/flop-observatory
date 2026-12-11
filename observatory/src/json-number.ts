// Retain raw JSON number tokens for offline readers that cannot tolerate numeric rounding.
export class JsonNumberToken {
  constructor(readonly text: string) {}
}

// Used after strict UTF-8 and nesting checks. JSON.parse only receives quoted string
// tokens, never a numeric token. Object entries retain the decoded original keys.
export function parseNumberTokens(text: string): unknown {
  let at = 0;
  const stringToken=/"(?:[^"\\\u0000-\u001f]|\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4}))*"/y;
  const numberToken=/-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?/y;
  const space=/[ \t\r\n]*/y;
  function take(pattern: RegExp): string {
    pattern.lastIndex=at;
    const match=pattern.exec(text);
    if (!match) throw Error("invalid JSON token");
    at=pattern.lastIndex;
    return match[0];
  }
  function skip() { take(space); }
  function eat(ch: string) {
    skip();
    if (text.charAt(at)!==ch) return false;
    at++;
    return true;
  }
  function need(ch: string) { if (!eat(ch)) throw Error("invalid JSON separator"); }
  function string(): string { return JSON.parse(take(stringToken)) as string; }
  function value(): unknown {
    skip();
    const ch=text.charAt(at);
    if (ch==='"') return string();
    if (ch==="{") {
      at++;
      const entries: [string, unknown][]=[];
      if (!eat("}")) {
        do { skip();const key=string();need(":");entries.push([key,value()]); } while (eat(","));
        need("}");
      }
      return Object.fromEntries(entries);
    }
    if (ch==="[") {
      at++;
      const entries: unknown[]=[];
      if (!eat("]")) { do { entries.push(value()); } while (eat(","));need("]"); }
      return entries;
    }
    if (text.startsWith("true",at)) { at+=4;return true; }
    if (text.startsWith("false",at)) { at+=5;return false; }
    if (text.startsWith("null",at)) { at+=4;return null; }
    return new JsonNumberToken(take(numberToken));
  }
  const parsed=value();
  skip();
  if (at!==text.length) throw Error("trailing JSON");
  return parsed;
}
