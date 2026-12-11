import { expect, it } from "vitest";
import { renderOfferFreshness } from "../scripts/offer-freshness.mjs";
it("does not report distinct overflow integer tokens as matching", () => {
  const proof=(token: string)=>({"proof.raw":'{"ready":'+token+'}'});
  const a="1"+"0".repeat(310), b="2"+"0".repeat(310);
  expect(a).not.toBe(b);
  expect(renderOfferFreshness(proof(a),proof(b))).toContain("Proof changed: ready\n");
});

import { exactInteger, hasUnparsed, parseExactJSON, UNPARSED } from "../scripts/exact-integer-json.mjs";

it("validates the canonical integer lexeme before exact ordering or equality", () => {
  const a="1"+"0".repeat(310), b="2"+"0".repeat(310);
  expect(exactInteger(a)).toBe(BigInt(a));
  expect(exactInteger(b)).toBe(BigInt(b));
  expect(BigInt(a) < BigInt(b)).toBe(true);
  expect(exactInteger("-"+b)).toBe(-BigInt(b));
  expect(exactInteger("0")).toBe(0n);
  for (const token of ["","01","-0","+1","1.0","1e3"," 1","1 ","1\n","1\r\n","0x10","invalid"]) {
    expect(exactInteger(token)).toBe(UNPARSED);
  }
});

it("reads all numeric tokens as exact integers without a floating conversion", () => {
  const a="1"+"0".repeat(310), b="2"+"0".repeat(310);
  const data=parseExactJSON('{"amount":'+a+',"nonce":"'+b+'","values":['+a+',-2,0,1.0,1e3],"label":"text 42","ready":true}');
  expect(data.amount).toBe(BigInt(a));
  expect(data.nonce).toBe(BigInt(b));
  expect(data.values).toEqual([BigInt(a),-2n,0n,UNPARSED,UNPARSED]);
  expect(data.label).toBe("text 42");
  expect(data.ready).toBe(true);
  expect(parseExactJSON('{"account":"example-address"}').account).toBe("example-address");
  expect(hasUnparsed(data.values)).toBe(true);
});

it("marks identical exponent or fractional tokens UNPARSED, never matching", () => {
  for (const raw of ["1.0","1e3","-0"]) {
    const proof={"proof.raw":'{"ready":'+raw+'}'};
    const text=renderOfferFreshness(proof,proof);
    expect(text).toContain("Proof UNPARSED: ready\n");
    expect(text).toContain("Proof matching: (none)\n");
    expect(text).toContain("Proof changed: (none)\n");
  }
});

it("compares escrow, nonce, expiry and nested amount and block fields without losing precision", () => {
  const a="1"+"0".repeat(310), b="2"+"0".repeat(310);
  const make=(integer:string, quote:boolean)=>({"mailbox.raw":'{"data":[{"offer":{"minEscrow":'+(quote?'"'+integer+'"':integer)+',"nonce":"'+integer+'","expiry":"'+integer+'"},"onChainFacts":{"blockHeight":'+integer+',"amount":"'+integer+'","settledVolumeGn":"'+integer+'"}}]}'});
  const same=renderOfferFreshness(make(a,true),make(a,false));
  expect(same).toContain("Earlier row 1 / Later row 1 offer matching: expiry, minEscrow, nonce\n");
  expect(same).toContain("Earlier row 1 / Later row 1 row matching: offer, onChainFacts\n");
  const changed=renderOfferFreshness(make(a,true),make(b,false));
  expect(changed).toContain("Earlier row 1 / Later row 1 offer changed: expiry, minEscrow, nonce\n");
  expect(changed).toContain("Earlier row 1 / Later row 1 row changed: offer, onChainFacts\n");
  expect(changed).not.toContain(a);expect(changed).not.toContain(b);
});

it("marks malformed decimal strings in integer fields UNPARSED through nested comparisons", () => {
  for (const invalid of ["01","+1","1.5","1e3","invalid"," 1","-0"]) {
    const raw={"mailbox.raw":JSON.stringify({data:[{offer:{minEscrow:invalid,nonce:invalid,expiry:invalid},onChainFacts:{blockHeight:invalid,settledVolumeGn:invalid,amount:invalid}}]})};
    const text=renderOfferFreshness(raw,raw);
    expect(text).toContain("Earlier row 1 / Later row 1 offer UNPARSED: expiry, minEscrow, nonce\n");
    expect(text).toContain("Earlier row 1 / Later row 1 offer matching: (none)\n");
    expect(text).toContain("Earlier row 1 / Later row 1 row UNPARSED: offer, onChainFacts\n");
  }
});

it("preserves escaped text and rejects malformed or ambiguous JSON rather than guessing", () => {
  const doc=parseExactJSON('{"note":"a \\"quoted\\" 123","array":[true,false,null,2]}');
  expect(doc.note).toBe('a "quoted" 123');
  expect(doc.array).toEqual([true,false,null,2n]);
  for (const bad of ["{","[01]",'{"a":1,"a":2}',"[1,]","1 2"]) {
    expect(()=>parseExactJSON(bad)).toThrow();
  }
});

it("refuses direct numeric inputs with no original integer lexeme", () => {
  for (const input of [12, 9007199254740992, 12n, true, null]) expect(exactInteger(input)).toBe(UNPARSED);
});

it("marks a quoted noncanonical numeric spelling under an ordinary key unparsed", () => {
  for (const text of ["01","+1","-0","1e1","1.0"]) expect(parseExactJSON(JSON.stringify({plain:text})).plain).toBe(UNPARSED);
});

it("normalizes separators in integer field names before validating text", () => {
  expect(parseExactJSON('{"issued_at_ms":"unavailable"}').issued_at_ms).toBe(UNPARSED);
});

it("recognizes a fixed integer field even when the value is not numeric-looking", () => {
  expect(parseExactJSON('{"total":"unavailable"}').total).toBe(UNPARSED);
});

it("recognizes a unit-suffixed integer field even when the value is not numeric-looking", () => {
  expect(parseExactJSON('{"settledVolumeGn":"unavailable"}').settledVolumeGn).toBe(UNPARSED);
});

it("marks an object in an integer field unparsed", () => {
  expect(parseExactJSON('{"nonce":{}}').nonce).toBe(UNPARSED);
});

it("marks an array in an integer field unparsed", () => {
  expect(parseExactJSON('{"nonce":[]}').nonce).toBe(UNPARSED);
});

it("marks a literal in an integer field unparsed", () => {
  for (const literal of ["null","true","false"]) expect(parseExactJSON('{"nonce":'+literal+'}').nonce).toBe(UNPARSED);
});

it("propagates a nested unparsed nonce through an object inside an array", () => {
  expect(hasUnparsed(parseExactJSON('{"x":[true,{"nonce":"invalid"}]}'))).toBe(true);
  expect(hasUnparsed(parseExactJSON('{"x":[true,{"nonce":"1"}]}'))).toBe(false);
});

it("refuses an object whose key and value have no colon separator", () => {
  expect(()=>parseExactJSON('{"a" 1}')).toThrow();
});
