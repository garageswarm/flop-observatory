// Hypothetical read responses for tests. Nothing here extends the real payment tape.
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { feedText } from "../../src/feed.js";
export const recording = new URL("../../fixtures/payment-396572/",import.meta.url).pathname;
export function sample(kind: "complete"|"foreign"|"other-head"|"child"|"null-header"|"unreviewed"="complete"){
 const dir=mkdtempSync(join(tmpdir(),"payment-sample-"));
 const get=(name:string)=>readFileSync(join(recording,name),"utf8");
 const rows=get("tape.jsonl").trimEnd().split("\n").map(t=>JSON.parse(t));
 const list=JSON.parse(get("requests.json")), run=JSON.parse(get("run.json"));
 const add=(method:string,params:unknown[],result:unknown)=>{
  list.calls.push({method,params,why:"synthetic payment reader test"});
  rows.push({answer:{result},request:{kind:"rpc",method,params},seq:rows.length-1});
 };
 const meta=readFileSync(new URL("../../fixtures/testnet-1014040-window/runs/meta-304224/tape.jsonl",import.meta.url),"utf8");
 add("state_getMetadata",[rows[3].answer.result.parentHash],JSON.parse(meta.split("\n")[1]!).answer.result);
 if(kind==="unreviewed"){
  // LastRuntimeUpgrade begins with Compact<u32>; preserve the recorded spec name.
  const marker = Buffer.from(rows[6].answer.result.slice(2), "hex");
  marker.writeUInt32LE(1014043 * 4 + 2);
  rows[6].answer.result = "0x" + marker.toString("hex");
 }
 if(kind==="child")add("chain_getHeader",[rows[2].answer.result],{...rows[3].answer.result,number:"0x60d1d",parentHash:rows[3].request.params[0]});
 if(kind==="null-header")add("chain_getHeader",[rows[2].answer.result],null);
 if(kind==="other-head")add("chain_getHeader",[rows[2].answer.result],{...rows[3].answer.result,number:"0x60d20"});
 if(kind==="foreign"){
  const dev=readFileSync(new URL("../../fixtures/recording-20261111160917-3c228907aa129a01/tape.jsonl",import.meta.url),"utf8").trimEnd().split("\n").slice(1).map(t=>JSON.parse(t));
  rows[1].answer=dev.find(r=>r.request.method==="chain_getBlockHash"&&r.request.params[0]===0).answer;
  rows[6].answer=dev.find(r=>r.request.method==="state_getStorage"&&r.request.params[0]===rows[6].request.params[0]).answer;
 }
 const sha=(t:string)=>createHash("sha256").update(t).digest("hex");
 const requests=feedText(list), tape=rows.map(r=>JSON.stringify(r)).join("\n")+"\n";
 run.calls.asked=run.calls.answered=list.calls.length;run.request_list_sha256=sha(requests);
 run.exit_reason="every call was made and recorded: "+list.calls.length+" answered, 0 failed on the way";
 const manifest=feedText(run);
 for(const [name,text] of Object.entries({"requests.json":requests,"run.json":manifest,"tape.jsonl":tape,"SHA256SUMS":sha(manifest)+"  run.json\n"+sha(tape)+"  tape.jsonl\n"}))writeFileSync(join(dir,name),text);
 return dir;
}
