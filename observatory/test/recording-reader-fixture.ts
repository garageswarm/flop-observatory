import { feedText } from "../src/feed.js";
import { sumsOf } from "../src/sums.js";
import { readRequests, REQUESTS_SCHEMA } from "../src/requests.js";

export const endpoint = "rpc wss://rpc.devnet.flop.network";
export const calls = [{method:"chain_getHeader",params:[],why:"header"},{method:"chain_getHeader",params:[],why:"again"}];
export const list = feedText({schema:REQUESTS_SCHEMA,calls});
export const line = '{"answer":{"result":null},"request":{"kind":"rpc","method":"chain_getHeader","params":[]},"seq":0}';
export const tape = '{"schema":"flop-observatory/tape@0"}\n'+line+'\n'+line.replace('"seq":0','"seq":1')+'\n';
const parsed = readRequests(new TextEncoder().encode(list));
if (typeof parsed === "string") throw Error(parsed);
const listSha = parsed.sha256;
export function sealed(t = tape, changes = {}) {
  const run = feedText({schema:"flop-observatory/record-run@0",started_at:"2026-11-19T12:00:00.000Z",ended_at:"2026-11-19T12:00:01.000Z",source_sha:null,endpoint,request_list_sha256:listSha,calls:{asked:2,answered:2,failed:0},exit_code:0,exit_reason:"done",...changes});
  return {"run.json":run,"tape.jsonl":t,SHA256SUMS:sumsOf([["run.json",run],["tape.jsonl",t]])};
}
