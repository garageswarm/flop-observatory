import { describe, expect, it } from "vitest";
import { feedText } from "../src/feed.js";
import { REQUESTS_SCHEMA } from "../src/requests.js";
import { judgeRecording } from "../src/recording.js";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";

const entry = "flop-observatory/recording";
import { calls, endpoint, line, list, sealed, tape } from "./recording-reader-fixture.js";
describe("offline recording entry",()=>{
  it("exports the reader and preserves exact witnesses, duplicates and null",async()=>{
    const api = await import(entry);
    expect(Object.keys(api).sort()).toEqual(["readAnsweredRecording","readRequests","requestListText"]);
    expect(api.requestListText(calls)).toBe(list);
    expect(api.readAnsweredRecording(sealed(),list,endpoint,"try-1")).toMatchObject({usable:true,calls:[
      {...calls[0],result:null,attemptName:"try-1",tapeFilename:"tape.jsonl",seq:0,line:2,lineText:line},
      {...calls[1],result:null,attemptName:"try-1",tapeFilename:"tape.jsonl",seq:1,line:3,lineText:line.replace('"seq":0','"seq":1')}
    ]});
  });
  it("refuses missing or different list, corrupted tape, wrong counts and endpoint",async()=>{
    const {readAnsweredRecording:read} = await import(entry);
    const alternative = feedText({schema:REQUESTS_SCHEMA,calls:[calls[0],{...calls[1],why:"different"}]});
    const distinct = tape.replace(line.replace('"seq":0','"seq":1'),line.replace('"seq":0','"seq":1').replace("chain_getHeader","chain_getBlock"));
    const cases = [
      [sealed(),undefined,endpoint,"original request list"],
      [sealed(),list+" ",endpoint,"written form"],
      [sealed(),alternative,endpoint,"another request list"],
      [{...sealed(),"tape.jsonl":tape+" "},list,endpoint,"differs from SHA256SUMS"],
      [sealed(distinct),list,endpoint,"not call 1"],
      [sealed(tape,{calls:{asked:1,answered:1,failed:0}}),list,endpoint,"tape holds"],
      [sealed(),list,"rpc wss://testnet.flop.network","differs from expected endpoint"]
    ] as const;
    for(const [files,requests,expected,reason] of cases) {
      const result = read(files,requests,expected,"try-1");
      expect(result.usable).toBe(false);
      expect(result.refused.join(" ")).toContain(reason);
    }
  });
  it("refuses failed RPC but preserves generic judge and reads tape once",async()=>{
    const {readAnsweredRecording:read} = await import(entry);
    const failed = sealed(tape.replace('"result":null','"error":"unavailable"'),{calls:{asked:2,answered:1,failed:1}});
    expect(judgeRecording(failed).usable).toBe(true);
    expect(read(failed,list,endpoint,"try-1").usable).toBe(false);
    let reads=0;
    const files={...sealed(),get "tape.jsonl"(){return ++reads===1?tape:"changed";}};
    expect(read(files,list,endpoint,"try-1")).toMatchObject({usable:true,calls:[{lineText:line},{}]});
    expect(reads).toBe(1);
  });
  it("has an offline emitted dependency closure",()=>{
    const visited=new Set<string>();
    function walk(path:string){
      if(visited.has(path)) return;
      visited.add(path);
      expect(path).not.toMatch(/\/(?:net(?:-root)?|record-run|live[^/]*|[^/]*-bin)\.js$/);
      const body=readFileSync(path,"utf8");
      for(const match of body.matchAll(/(?:from\s*|import\s*)["']([^"']+)["']/g)){
        const spec=match[1]!;
        expect(spec).not.toMatch(/^(?:node:)?(?:net|tls|http|https|child_process|dgram|worker_threads|ws)$/);
        if(spec.startsWith(".")) walk(resolve(dirname(path),spec));
      }
    }
    walk(createRequire(import.meta.url).resolve(entry));
  });
});
