import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { readCapture, renderOfferFreshness } from "../scripts/offer-freshness.mjs";

type Bundle = Record<string, string | undefined>;
const hash = "0x" + "a".repeat(64);
const sample: Bundle = {
  "mailbox.start": "2020-01-01T00:00:00.123Z\r\n", "mailbox.status": "201\n",
  "ad.status": "202\n", "proof.status": "203\n", "genesis.status": "200\n",
  "mailbox.raw": JSON.stringify({data:[{offer:{expiry:3},venue:"example"}], pagination:{limit:2,offset:0,hasMore:false,total:1}}),
  "ad.raw": '{"endpoint":"example"}', "proof.raw": '{"ready":true}',
  "proof.request": '{"challenge":"example"}', "genesis.raw": JSON.stringify({result:hash}),
};
const prior = { ...sample, "genesis.status":"429" };
const note = (a: Bundle = prior, b: Bundle = sample) => renderOfferFreshness(a,b);
const withFile = (file: string, value: string | undefined, base: Bundle = sample) => ({...base,[file]:value});
const rows = (data: unknown[]) => withFile("mailbox.raw", JSON.stringify({data}));
const proof = (value: unknown) => withFile("proof.raw",JSON.stringify(value));
const token = (value: string) => withFile("proof.raw", '{"ready":'+value+'}');
const line = (text: string, label: string, value: string) => {
  expect(text.split("\n").filter(s=>s.startsWith(label+": "))).toEqual([label+": "+value]);
};
const unknown = (text: string, label: string) => line(text,label,"UNKNOWN");

function captureDirs<T>(fn: (dirs: {earlier:string;later:string;empty:string})=>T): T {
  const root=mkdtempSync(join(tmpdir(),"offer-comparison-"));
  const dirs={earlier:join(root,"earlier"),later:join(root,"later"),empty:join(root,"empty")};
  try {
    for (const dir of Object.values(dirs)) mkdirSync(dir);
    for (const [dir,bundle] of [[dirs.earlier,prior],[dirs.later,sample]] as const) {
      for (const [name,value] of Object.entries(bundle)) writeFileSync(join(dir,name),value!);
    }
    return fn(dirs);
  } finally {
    rmSync(root,{recursive:true,force:true});
  }
}
async function asyncCaptureDirs<T>(fn: (dirs: {earlier:string;later:string;empty:string})=>Promise<T>): Promise<T> {
  const root=mkdtempSync(join(tmpdir(),"offer-comparison-"));
  const dirs={earlier:join(root,"earlier"),later:join(root,"later"),empty:join(root,"empty")};
  try {
    for (const dir of Object.values(dirs)) mkdirSync(dir);
    for (const [dir,bundle] of [[dirs.earlier,prior],[dirs.later,sample]] as const) {
      for (const [name,value] of Object.entries(bundle)) writeFileSync(join(dir,name),value!);
    }
    return await fn(dirs);
  } finally {
    rmSync(root,{recursive:true,force:true});
  }
}
const script=fileURLToPath(new URL("../scripts/offer-freshness.mjs",import.meta.url));

// Import the real entrypoint with only argv and the two output sinks isolated.
// No child process is needed, and the test setup's process/network guard stays active.
async function invokeEntry(args: string[], entry=script) {
  const oldArgv=process.argv,oldExit=process.exitCode;
  let out="",err="";
  const stdout=vi.spyOn(process.stdout,"write").mockImplementation(chunk=>{out+=String(chunk);return true;});
  const stderr=vi.spyOn(process.stderr,"write").mockImplementation(chunk=>{err+=String(chunk);return true;});
  try {
    process.argv=[oldArgv[0]!,entry,...args];
    process.exitCode=undefined;
    vi.resetModules();
    await import("../scripts/offer-freshness.mjs");
    return {out,err,exit:process.exitCode};
  } finally {
    process.argv=oldArgv;
    process.exitCode=oldExit;
    stdout.mockRestore();
    stderr.mockRestore();
  }
}

describe("saved offer comparison boundary cases",()=>{
  it("reads each capture file under its own name with the original bytes",()=>{
    captureDirs(({earlier})=>{
      const got=readCapture(earlier);
      expect(Object.keys(got).sort()).toEqual(Object.keys(prior).sort());
      for (const name of Object.keys(prior)) expect(got[name]).toBe(readFileSync(join(earlier,name),"utf8"));
    });
  });
  it("reads an empty directory without guessing evidence",()=>{
    captureDirs(({empty})=>{
      const got=readCapture(empty);
      expect(Object.keys(got)).toEqual([]);
      const text=note(got,got);
      for (const label of ["Earlier rows","Later rows","Offer comparison","Earlier genesis evidence","Later genesis evidence","Advertisement bytes"]) unknown(text,label);
    });
  });
  it("compares changed and matching pagination fields independently",()=>{
    const pagination={limit:2,offset:0,hasMore:false,total:1};
    for (const name of ["hasMore","limit","offset"] as const) {
      line(note(sample,sample),"Pagination matching","hasMore, limit, offset, total");
      const b={data:[{offer:{expiry:3},venue:"example"}],pagination:{...pagination,[name]:name==="hasMore"?true:9}};
      const text=note(sample,withFile("mailbox.raw",JSON.stringify(b)));
      line(text,"Pagination changed",name);
      line(text,"Pagination matching",Object.keys(pagination).filter(k=>k!==name).sort().join(", "));
    }
  });
  it("treats null and arrays as unknown proof records on either side",()=>{
    for (const value of [null,[]]) for (const [a,b] of [[proof(value),proof({ready:true})],[proof({ready:true}),proof(value)]]) {
      const text=note(a,b);
      unknown(text,"Proof changed");unknown(text,"Proof matching");
    }
  });
  it("preserves the difference between adjacent positive and negative unsafe integers",()=>{
    for (const [a,b] of [["9007199254740992","9007199254740993"],["-9007199254740992","-9007199254740993"]]) {
      const text=note(token(a!),token(b!));
      line(text,"Proof changed","ready");line(text,"Proof matching","(none)");
    }
  });
  it("marks exponent and fractional spellings UNPARSED, even if their numeric values would agree",()=>{
    for (const [a,b] of [["9.007199254740992e15","9.007199254740992e15"],["1","1.0"]]) {
      const text=note(token(a!),token(b!));
      line(text,"Proof changed","(none)");line(text,"Proof matching","(none)");
      line(text,"Proof UNPARSED","ready");
    }
    const canonical=note(token("1"),token("1"));
    line(canonical,"Proof matching","ready");
  });
  it("uses each metadata file, preserves fractional UTC timestamps and accepts CRLF",()=>{
    const text=note();
    line(text,"Earlier mailbox.start","2020-01-01T00:00:00.123Z");
    line(text,"Later mailbox.start","2020-01-01T00:00:00.123Z");
    line(text,"Earlier mailbox.status","201");line(text,"Earlier ad.status","202");
    line(text,"Earlier proof.status","203");line(text,"Earlier genesis.status","429");
    line(text,"Later genesis.status","200");
  });
  it("keeps missing, malformed and invalid-width metadata unknown",()=>{
    const absent=note({},{});
    for (const label of ["Earlier mailbox.start","Earlier mailbox.status","Earlier ad.status","Earlier proof.status","Earlier genesis.status","Later mailbox.start","Later mailbox.status","Later ad.status","Later proof.status","Later genesis.status"]) unknown(absent,label);
    const malformed=note(withFile("mailbox.start","not-a-date"),withFile("ad.status","77"));
    unknown(malformed,"Earlier mailbox.start");unknown(malformed,"Later ad.status");
  });
  it("reports missing earlier and later mailbox comparisons and pagination as unknown",()=>{
    for (const [a,b] of [[{},sample],[sample,{}],[withFile("mailbox.raw","{"),sample]]) {
      const text=note(a,b);
      unknown(text,"Offer comparison");unknown(text,"Pagination changed");unknown(text,"Pagination matching");
    }
  });
  it("names the permitted keys unique to each side",()=>{
    const text=note(proof({ready:true}),proof({image:"example"}));
    line(text,"Proof changed","image, ready");line(text,"Proof matching","(none)");
  });
  it("reports unrecognized names without publishing the synthetic unrecognized name",()=>{
    const text=note(proof({fixtureLabel:true,ready:true}),proof({ready:true}));
    line(text,"Proof matching","ready");line(text,"Proof unrecognized field names","UNKNOWN");
    expect(text).not.toContain("fixtureLabel");
  });
  it("reports genesis evidence from each capture's own status and body only",()=>{
    const text=note(prior,sample);
    unknown(text,"Earlier genesis evidence");
    line(text,"Later genesis evidence","recorded response (not independently verified)");
    const invalid=note(withFile("genesis.raw",'{"result":"invalid"}'),sample);
    unknown(invalid,"Earlier genesis evidence");line(invalid,"Later genesis evidence","recorded response (not independently verified)");
    const missing=note(sample,{});
    line(missing,"Earlier genesis evidence","recorded response (not independently verified)");unknown(missing,"Later genesis evidence");
  });
  it("refuses null, array-valued and short genesis responses even under status 200",()=>{
    for (const raw of ["null",JSON.stringify({result:[hash]}),JSON.stringify({result:"too-short"})]) {
      const text=note(sample,withFile("genesis.raw",raw));
      line(text,"Earlier genesis evidence","recorded response (not independently verified)");unknown(text,"Later genesis evidence");
    }
    unknown(note(sample,prior),"Later genesis evidence");
  });
  it("compares every cross-capture pair and each later pair exactly once",()=>{
    const text=note(rows([{offer:{}},{offer:{endpoint:"example"}}]),rows([{offer:{}},{offer:{price:2}}]));
    const got=text.split("\n").filter(s=>s.includes(" offer changed:")).map(s=>s.split(" offer changed:")[0]);
    expect(got).toEqual(["Earlier row 1 / Later row 1","Earlier row 1 / Later row 2","Earlier row 2 / Later row 1","Earlier row 2 / Later row 2","Later row 1 / Later row 2"]);
    expect(note(prior,sample)).not.toContain("Later row 1 / Later row 1");
  });
  it("claims absent only if all observed offers justify absence",()=>{
    const empty=note(rows([]),rows([]));
    unknown(empty,"Offer endpoint field");unknown(empty,"Offer price field");
    const malformed=note(rows([{offer:null}]),rows([{offer:{}}]));
    unknown(malformed,"Offer endpoint field");unknown(malformed,"Offer price field");
    const mixed=note(rows([{offer:{}},{offer:{endpoint:"example"}}]),rows([{offer:{}},{offer:{price:2}}]));
    unknown(mixed,"Offer endpoint field");unknown(mixed,"Offer price field");
    const left=note(rows([{offer:{price:2}}]),rows([{offer:{}}]));
    unknown(left,"Offer price field");line(left,"Offer endpoint field","absent");
    const right=note(rows([{offer:{}}]),rows([{offer:{endpoint:"example"}}]));
    unknown(right,"Offer endpoint field");line(right,"Offer price field","absent");
    const none=note(rows([{offer:{}}]),rows([{offer:{}}]));
    line(none,"Offer endpoint field","absent");line(none,"Offer price field","absent");
  });
  it("compares advertisement source text rather than parsed semantic equivalence",()=>{
    line(note(sample,sample),"Advertisement bytes","equal");
    line(note(sample,withFile("ad.raw",'{ "endpoint" : "example" }')),"Advertisement bytes","different");
    unknown(note(sample,withFile("ad.raw",undefined)),"Advertisement bytes");
    unknown(note({},{ }),"Advertisement bytes");
  });
  it("reports usage and exit 2 for zero, one or extra arguments",async()=>{
    await asyncCaptureDirs(async ({earlier,later})=>{
      for (const args of [[],[earlier],[earlier,later,"extra"]]) {
        const got=await invokeEntry(args);
        expect(got).toEqual({exit:2,out:"",err:"Usage: node scripts/offer-freshness.mjs <earlier capture> <later capture>\n"});
      }
    });
  });
  it("writes the two-directory comparison to stdout in the given order",async()=>{
    await asyncCaptureDirs(async ({earlier,later})=>{
      const got=await invokeEntry([earlier,later]);
      expect(got).toEqual({exit:undefined,out:note(prior,sample),err:""});
      expect(got.out).not.toBe(note(sample,prior));
    });
  });
  it("does not emit output or change the exit status when imported",async()=>{
    const got=await invokeEntry([],fileURLToPath(import.meta.url));
    expect(got).toEqual({exit:undefined,out:"",err:""});
  });
});
