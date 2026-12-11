import { describe, expect, it } from "vitest";
import { compareHeights, consecutiveHeights, heightFromText, isBoundedInteger } from "../src/height.js";
import { JsonNumberToken } from "../src/json-number.js";
import { strictJson } from "../src/transport.js";

describe("bounded height and count parser", () => {
  it("preserves the established eight-digit header bounds and valid spellings", () => {
    for (const [raw, expected] of [["0x0",0],["0x2",2],["0x00000002",2],["0XABCDEF",0xabcdef],["0xffffffff",0xffffffff]] as const) {
      expect(heightFromText(raw)).toBe(expected);
    }
    for (const raw of ["0x","0x"+"0".repeat(100)+"2","0x000000002","0x100000000","2","1.00000000000000001","0x-1","0x2\n"," 0x2",2,null]) {
      expect(heightFromText(raw)).toBeNull();
    }
    expect(heightFromText("0x0","header",1)).toBeNull();
    expect(heightFromText("0x1","header",1)).toBe(1);
  });
  it("preserves the wider safe RPC-header range without accepting padded overflow", () => {
    expect(heightFromText("0x1fffffffffffff","safe-header")).toBe(Number.MAX_SAFE_INTEGER);
    expect(heightFromText("0x20000000000000","safe-header")).toBeNull();
    expect(heightFromText("0x"+"0".repeat(100)+"2","safe-header")).toBeNull();
    expect(heightFromText("0X2","safe-header")).toBeNull();
  });
  it("uses canonical decimal cutoff and count text with exact safe boundary", () => {
    expect(heightFromText("0","decimal")).toBe(0);
    expect(heightFromText("9007199254740991","decimal")).toBe(Number.MAX_SAFE_INTEGER);
    for (const raw of ["9007199254740992","9007199254740993","1.00000000000000001","1e3","-0","-1","01","2\n","+2"]) {
      expect(heightFromText(raw,"decimal")).toBeNull();
    }
    expect(heightFromText("64","decimal",1,64)).toBe(64);
    expect(heightFromText("65","decimal",1,64)).toBeNull();
    expect(heightFromText("0002","padded-decimal")).toBe(2);
  });
  it("checks numeric operands before sorting or adjacency", () => {
    expect(isBoundedInteger(0)).toBe(true);
    expect(isBoundedInteger(0,1)).toBe(false);
    for (const n of [NaN,Infinity,-1,1.5,Number.MAX_SAFE_INTEGER+1,"2",null]) expect(isBoundedInteger(n)).toBe(false);
    expect(compareHeights(2,3)).toBeLessThan(0);
    expect(compareHeights(3,2)).toBeGreaterThan(0);
    expect(compareHeights(3,3)).toBe(0);
    expect(consecutiveHeights(Number.MAX_SAFE_INTEGER-1,Number.MAX_SAFE_INTEGER)).toBe(true);
    expect(consecutiveHeights(3,3)).toBe(false);
    expect(consecutiveHeights(3,2)).toBe(false);
    expect(()=>compareHeights(Number.MAX_SAFE_INTEGER+1,3)).toThrow(/invalid height/);
  });
  it("retains original number tokens without confusing quoted strings or duplicate keys", () => {
    const raw='{"height":1.00000000000000001,"amount":900719925474099312345678901,"string":"1","array":[1e3,true,null]}';
    const result=strictJson(Buffer.from(raw),true);
    expect("value" in result).toBe(true);
    if (!("value" in result)) throw Error("invalid test input");
    expect(result.value).toMatchObject({height:new JsonNumberToken("1.00000000000000001"),amount:new JsonNumberToken("900719925474099312345678901"),string:"1",array:[new JsonNumberToken("1e3"),true,null]});
    expect(strictJson(Buffer.from('{"height":1,"height":2}'),true)).toHaveProperty("problem");
    expect(strictJson(Buffer.from('{"height":1}'))).toEqual({value:{height:1}});
    for (const invalid of ['{1:2}','{"x":01}','{"x":1,}','[1,]','{"x":1} 2']) expect(strictJson(Buffer.from(invalid),true)).toHaveProperty("problem");
  });
});
