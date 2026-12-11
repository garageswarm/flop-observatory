import { fileURLToPath } from "node:url";
import {test,onTestFinished,vi} from 'vitest';
import assert from 'node:assert/strict';
import {copyFileSync,cpSync,mkdirSync,mkdtempSync,readdirSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {join,relative,resolve} from 'node:path';
import {feedText} from '../src/feed.js';
import {canonicalJson} from '../src/store.js';
import {DEVNET_GENESIS} from '../src/status.js';
import {cat, compact, str} from './helpers/scale-write.js';
import {tmpdir} from 'node:os';
import {createHash} from 'node:crypto';
import {readBlocks,readJoinedWalletBlocks,view,render} from '../src/channel-cost/index.js';
import { readFeeTarget } from "../src/channel-cost/recordings.js";
import * as scaleBlock from "../src/scale/block.js";
import { analyzeFees } from "../scripts/note-fees.mjs";
import { readEvidence } from "../scripts/note-recordings.mjs";
const root=new URL('../fixtures/issue-1987-first',import.meta.url).pathname;
const run='block-317951';
const channel='0xf7baf1ba6dbcedc32cf3a67e370c2260d295bc2a59539487811065c52f638179';
test('text and JSON agree on the scoped miner net',()=>{
 const result=view(readBlocks(root),channel);
 const text=render(result);
 const json=JSON.parse(JSON.stringify(result));
 assert.ok(text.includes(json.parties.find((p:{role:string})=>p.role==='miner').net));
 assert.ok(text.includes(json.netLabel)&&text.includes(json.limits));
});
for(const kind of ['missing tape','wrong endpoint','incorrect metadata'])test(kind+' refuses before presentation',()=>{
 const copy=mkdtempSync(join(tmpdir(),'cost-'));onTestFinished(()=>rmSync(copy,{recursive:true,force:true}));cpSync(root,copy,{recursive:true});
 const dir=join(copy,'runs',kind==='incorrect metadata'?'parent-metadata-317951':run);
 const file=join(dir,'tape.jsonl'),runFile=join(dir,'run.json');
 if(kind==='missing tape')rmSync(file);
 else{
   if(kind==='wrong endpoint')writeFileSync(runFile,readFileSync(runFile,'utf8').replace('wss://testnet.flop.network','wss://rpc.devnet.flop.network'));
   else writeFileSync(file,readFileSync(file,'utf8').replace('"result":"0x6d','"result":"0x00'));
   writeFileSync(join(dir,'SHA256SUMS'),['run.json','tape.jsonl'].map(name=>createHash('sha256').update(readFileSync(join(dir,name))).digest('hex')+'  '+name+'\n').join(''));
 }
 assert.throws(()=>readBlocks(copy),kind==='wrong endpoint'?/endpoint/:kind==='missing tape'?/ENOENT/:/metadata|conflicting/);
});

const windowRoot=new URL('../fixtures/testnet-1014040-window/',import.meta.url).pathname;
for(const change of ['conflicting answer','wrong child hash','wrong parent hash']){
 test('sealed window subset refuses '+change,()=>{
   const dir=mkdtempSync(join(tmpdir(),'cost-window-'));
   onTestFinished(()=>rmSync(dir,{recursive:true,force:true}));
   const hashRun='hashes-304223';
   const names=['anchor',hashRun,'meta-304224','scan-304224'];
   if(change==='conflicting answer')names.push('second-anchor');
   for(const name of names){
     const source=name==='second-anchor'?'anchor':name;
     cpSync(join(windowRoot,'lists',source+'.json'),join(dir,'lists',name+'.json'));
     cpSync(join(windowRoot,'runs',source),join(dir,'runs',name),{recursive:true});
   }
   const runDir=join(dir,'runs',change==='conflicting answer'?'second-anchor':hashRun);
   const tapeFile=join(runDir,'tape.jsonl'), lines=readFileSync(tapeFile,'utf8').split('\n');
   // The first scanned child is 304224; its parent is 304223.
   const height=change==='wrong child hash'?304224:change==='wrong parent hash'?304223:0;
   const i=lines.findIndex(line=>line && JSON.parse(line).request?.params[0]===height);
   assert.ok(i>0);
   const record=JSON.parse(lines[i]!);record.answer.result='0x'+'f'.repeat(64);
   lines[i]=JSON.stringify(record);writeFileSync(tapeFile,lines.join('\n'));
   writeFileSync(join(runDir,'SHA256SUMS'),['run.json','tape.jsonl'].map(name=>
     createHash('sha256').update(readFileSync(join(runDir,name))).digest('hex')+'  '+name+'\n').join(''));
   assert.throws(()=>readBlocks(dir),change==='conflicting answer'?/conflicting recorded answer/:change==='wrong child hash'?/block hash mismatch at 304224/:/parent hash mismatch at 304224/);
 });
}

test('refuses an unlisted run directory in recordings/runs',()=>{
 const copy=mkdtempSync(join(tmpdir(),'cost-extra-'));
 onTestFinished(()=>rmSync(copy,{recursive:true,force:true}));
 cpSync(root,copy,{recursive:true});
 mkdirSync(join(copy,'runs','unlisted-run'));
 assert.throws(()=>readBlocks(copy),/missing its original list/);
});
test('refuses conflicting metadata payloads for the same specName and specVersion',()=>{
 const copy=mkdtempSync(join(tmpdir(),'cost-meta-'));
 onTestFinished(()=>rmSync(copy,{recursive:true,force:true}));
 cpSync(root,copy,{recursive:true});
 const blockTape=readFileSync(join(copy,'runs','block-317967','tape.jsonl'),'utf8').split('\n');
 const parentHash=JSON.parse(blockTape[1]!).answer.result.block.header.parentHash;
 const metaList=JSON.parse(readFileSync(join(copy,'lists','parent-metadata-317951.json'),'utf8'));
 const meta2List={...metaList,calls:metaList.calls.map((c:{method:string;params:unknown[]})=>({...c,params:[parentHash]}))};
 const listText=JSON.stringify(meta2List,null,2)+'\n';
 writeFileSync(join(copy,'lists','parent-metadata-317967.json'),listText);
 const origDir=join(copy,'runs','parent-metadata-317951');
 const dstDir=join(copy,'runs','parent-metadata-317967');
 cpSync(origDir,dstDir,{recursive:true});
 const runJson=JSON.parse(readFileSync(join(dstDir,'run.json'),'utf8'));
 runJson.request_list_sha256=createHash('sha256').update(listText).digest('hex');
 writeFileSync(join(dstDir,'run.json'),JSON.stringify(runJson,null,2)+'\n');
 const tapeLines=readFileSync(join(dstDir,'tape.jsonl'),'utf8').split('\n');
 const call0=JSON.parse(tapeLines[1]!);
 call0.request.params=[parentHash];
 call0.answer.result='0xdeadbeef';
 tapeLines[1]=JSON.stringify(call0);
 writeFileSync(join(dstDir,'tape.jsonl'),tapeLines.join('\n'));
 writeFileSync(join(dstDir,'SHA256SUMS'),['run.json','tape.jsonl'].map(name=>
   createHash('sha256').update(readFileSync(join(dstDir,name))).digest('hex')+'  '+name+'\n').join(''));
 assert.throws(()=>readBlocks(copy),/conflicting runtime metadata/);
});
test('each block names the recorded genesis, its runtime name and the metadata answer it was decoded with, each as the tapes hold them',()=>{
 const tape=(r:string)=>readFileSync(join(root,'runs',r,'tape.jsonl'),'utf8').split('\n').filter(Boolean).map(l=>JSON.parse(l));
 const runs=readdirSync(join(root,'runs'));
 const calls=runs.flatMap(r=>tape(r).slice(1));
 const genesis=calls.filter(c=>c.request.method==='chain_getBlockHash'&&JSON.stringify(c.request.params)==='[0]').map(c=>c.answer.result);
 const names=new Set(calls.filter(c=>c.request.method==='state_getRuntimeVersion').map(c=>c.answer.result.specName));
 assert.equal(new Set(genesis).size,1);assert.equal(names.size,1);
 const blocks=readBlocks(root);assert.ok(blocks.length>0);
 for(const b of blocks){
  assert.equal(b.genesis,genesis[0]);assert.equal(b.specName,[...names][0]);
  const m=b.metadataSource!;const call=tape(m.run)[m.seq+1];
  assert.deepEqual([call.request.method,call.request.params[0]],['state_getMetadata',m.at]);
 }
});
test('a recording with no runtime metadata answer refuses, naming it',()=>{
 const copy=mkdtempSync(join(tmpdir(),'cost-nometa-'));onTestFinished(()=>rmSync(copy,{recursive:true,force:true}));cpSync(root,copy,{recursive:true});
 const gone=readdirSync(join(copy,'runs')).filter(r=>readFileSync(join(copy,'runs',r,'tape.jsonl'),'utf8').includes('"state_getMetadata"'));
 assert.ok(gone.length>0);
 for(const r of gone){rmSync(join(copy,'runs',r),{recursive:true});rmSync(join(copy,'lists',r+'.json'));}
 assert.throws(()=>readBlocks(copy),/missing recorded runtime metadata/);
});
// The command line, run in this process: src/cli.ts reads process.argv and runs as it loads, so each run loads it
// fresh with the arguments set, and process.exit, stdout and stderr are recorded, not acted on. No child process.
function cli(...args: string[]) {
  return runCli(args);
}
type ExitSnapshot = { code: number; stdout: string; stderr: string };
async function runCli(args: readonly string[], onExit?: (snapshot: ExitSnapshot) => void) {
 const saved=process.argv,out:string[]=[],err:string[]=[],exits:number[]=[];
 process.argv=[saved[0]!,'cli.js',...args];
 const exit=vi.spyOn(process,'exit').mockImplementation(((c?:number)=>{
   exits.push(c??0);
   onExit?.({code: c??0, stdout: out.join(''), stderr: err.join('')});
 })as never);
 const so=vi.spyOn(process.stdout,'write').mockImplementation(((t:unknown)=>{out.push(String(t));return true;})as never);
 const se=vi.spyOn(process.stderr,'write').mockImplementation(((t:unknown)=>{err.push(String(t));return true;})as never);
 try{vi.resetModules();await import('../src/cli.js');await new Promise(r=>setImmediate(r));}
 finally{process.argv=saved;exit.mockRestore();so.mockRestore();se.mockRestore();}
 return {out:out.join(''),err:err.join(''),exits};
}
test('channel-cost takes --network testnet, the same as without it, and refuses any other network with exit 2',async()=>{
 const [present]=JSON.parse(readFileSync(new URL('../fixtures/issue-1987-ids.json',import.meta.url),'utf8'));
 const args=['channel-cost','--recordings',root,'--channel',present];
 const plain=await cli(...args),named=await cli(...args,'--network','testnet'),other=await cli(...args,'--network','devnet');
 assert.deepEqual([plain.exits,named.exits],[[],[]]);
 assert.equal(plain.out,render(view(readBlocks(root),present))+'\n');assert.equal(named.out,plain.out);
 assert.equal(other.exits[0],2);assert.match(other.err.split('\n')[0]!,/channel-cost requires a testnet recording/);
});

const cliSource = readFileSync(new URL('../src/cli.ts', import.meta.url), 'utf8');
const commandRows = [...cliSource.matchAll(/\["([\w-]+)", \{ one: \[([^\]]*)\], many: \[([^\]]*)\] \}\]/g)];
const optionNames = (list: string) => list.match(/--[\w-]+/g) ?? [];

test('root help lists every command and returns before parsing trailing arguments', async () => {
  assert.equal(commandRows.length, 15);
  for (const alias of ['--help', '-h']) {
    const result = await cli(alias, '--extra');
    assert.deepEqual(result.exits, []);
    assert.equal(result.err, '');
    const sections = result.out.trimEnd().split('\n\n');
    assert.equal(sections.length, 4);
    assert.equal(sections[0], 'Usage: node dist/cli.js <command> [options]');
    assert.equal(sections[3], "Run these commands from observatory after the build.\nStart with node dist/cli.js self-check to check the two saved examples offline.\nTestnet payment commands read recorded payment evidence; they cannot explain why an inference failed.\nDevnet commands work with saved monitoring readings, not your testnet payment.\nRun node dist/cli.js check-payment --help to see its options.");
    assert.match(result.out, /^[\x20-\x7e\n]+$/);
    const groups = [
      ['Testnet', ['verify-endpoint-ad', 'self-check', 'channel-cost', 'channel-outcomes', 'check-payment', 'fee-level', 'record-payment', 'miner-board', 'record-stuck-escrow', 'check-stuck-escrow']],
      ['Devnet', ['status', 'escrow', 'census', 'drift', 'snapshot']],
    ] as const;
    const columns = new Set<number>();
    const names: string[] = [];
    for (const [index, [label, commands]] of groups.entries()) {
      const [heading, ...rows] = sections[index + 1]!.split('\n');
      assert.equal(heading, label);
      const seen = rows.map(line => {
        const match = /^  ([\w-]+) {2,}([A-Z].*\.)$/.exec(line);
        assert.ok(match, line);
        columns.add(line.indexOf(match[2]!));
        return match[1]!;
      });
      assert.deepEqual(seen, commands);
      names.push(...seen);
    }
    assert.equal(columns.size, 1);
    assert.deepEqual(names.sort(), commandRows.map(row => row[1]).sort());
    assert.match(result.out, /snapshot +Write a snapshot from saved readings and optionally append it to a log\./);
  }
});

const helpDetails: Record<string, {intro: string; rows: string[]}> = {
  "verify-endpoint-ad": {
    "intro": "Read local JSON files. Matching fields do not authenticate a miner or establish current availability.",
    "rows": [
      "  --offer <value> (required)",
      "  --endpoint <value> (required)",
      "  --ad <value> (optional)",
      "  --genesis <value> (optional)",
      "  --proof <value> (optional)"
    ]
  },
  "self-check": {
    "intro": "Check the two shipped payment receipts offline. PASS means both saved examples matched; it does not check a live service or your own payment.",
    "rows": []
  },
  "channel-cost": {
    "intro": "Show costs from saved channel evidence, not a current fee quote or proof of delivery.",
    "rows": [
      "  --recordings <value> (required, local recorded block window folder containing lists and runs)",
      "  --channel <value> (required, Job's channel ID: 0x plus 64 lowercase hex digits. In justweight-receipt/1, use flopSettlement.channelId. If missing, ask the service that ran the job.)",
      "  --wallet <value> (optional, starting balance in raw units at recorded levels)",
      "  --join-recordings <value> (optional, second original recording directory for --wallet)"
    ]
  },
  "channel-outcomes": {
    "intro": "Show, side by side, the recorded outcome of the channel in each saved recording folder: opened, settled or timed out, at its extrinsic. Which miners are online now is not in the recordings.",
    "rows": [
      "  --recordings <value> (required, repeatable, local saved recording folder whose channel list reads one channel; give it once per folder)"
    ]
  },
  "check-payment": {
    "intro": "Read one saved payment block. Missing evidence can give UNKNOWN, with a reason. See PAYMENT-REFUSALS.md and PAYMENT-JSON.md in observatory for refusal reasons and answer fields.",
    "rows": [
      "  --amount <value> (optional, expected miner payout in exact decimal FLOP, not gross cost or fees. Omit to skip the amount comparison.)",
      "  --receipt <value> (optional, local justweight-receipt/1 file; compare receipt claims with the recorded block. This does not look up a height or channel ID)",
      "  --fee-split <value> (optional, choices: testnet-1014042, compare the recorded distribution with the historical 85% miner, 14% validator, 1% audit and 0% burn split; transaction fee separate)"
    ]
  },
  "fee-level": {
    "intro": "Show recorded transaction fees and the fee multiplier at the block's parent when available. Missing multiplier evidence is UNKNOWN. This is not a quote for a new job.",
    "rows": [
      "  --recording <value> (required, local saved payment bundle folder; recorded multiplier only; fee estimates for capped or refunded calls are UNKNOWN)"
    ]
  },
  "record-payment": {
    "intro": "Save payment evidence from a public testnet node to disk. No wallet or signing is needed; this does not make a payment.",
    "rows": [
      "  --out <value> (required, new local recording folder; use a new folder when retrying)",
      "  --channel <value> (optional, Job's channel ID: 0x plus 64 lowercase hex digits. In justweight-receipt/1, use flopSettlement.channelId. If missing, ask the service that ran the job. Required for the later check-payment command.)",
      "  --rpc <value> (optional, choices: wss://testnet.flop.network, default: wss://testnet.flop.network)",
      "  --source-sha <value> (optional, source revision label recorded as provenance)",
      "  --voucher <value> (optional, choices: yes | no, default: no, yes requests voucher evidence on supported runtimes; it does not claim rewards)"
    ]
  },
  "miner-board": {
    "intro": "Summarize recorded miner activity, not live miner availability or a recommendation.",
    "rows": [
      "  --recordings <value> (required, saved block window folder containing lists and runs)",
      "  --ours <value> (required, local text file of public miner accounts, one per line; no keys or wallet credentials)",
      "  --sources <value> (optional, show recorded source references for a miner account; give --sources or --fact-sources, not both)",
      "  --fact-sources <value> (optional, choices: settledMinerUnknown | timedOutMinerUnknown | askedNoOutcomeDeadlinePassed, show recorded source references for the selected fact; give --sources or --fact-sources, not both)"
    ]
  },
  "record-stuck-escrow": {
    "intro": "Save finalized ComputeChannel.Channels keys (single page, max 1000) and records from a public testnet node to disk. No wallet or signing is needed.",
    "rows": [
      "  --out <value> (required, new local recording bundle folder; use a new folder when retrying)",
      "  --rpc <value> (optional, choices: wss://testnet.flop.network, default: wss://testnet.flop.network)",
      "  --count <value> (optional, default: 1000, maximum keys requested in the single-page listing (1..1000; full count marks scan truncated))"
    ]
  },
  "check-stuck-escrow": {
    "intro": "Read one saved stuck-escrow recording bundle offline. Excludes Closed channels from held sums and leaves truncated or unproven aggregates UNKNOWN.",
    "rows": [
      "  --recording <value> (required, local bundle folder created by record-stuck-escrow --out)",
      "  --format <value> (optional, choices: text | json, default: json)",
      "  --network <value> (optional, choices: testnet, default: testnet)"
    ]
  },
  "status": {
    "intro": "Read saved network status, not current live health.",
    "rows": [
      "  --fixtures <value> (required, saved network-status fixture folder)",
      "  --now <value> (optional, ISO 8601 time with a zone; defaults to meta.json now)"
    ]
  },
  "escrow": {
    "intro": "Reconstruct escrow states from the events present in saved readings.",
    "rows": [
      "  --fixtures <value> (required, saved escrow-event fixture folder)",
      "  --now <value> (optional, ISO 8601 time with a zone; defaults to meta.json now)",
      "  --id <value> (optional, repeatable, escrow identifier, not a testnet payment channel ID; defaults to the fixture's escrow IDs in meta.json)"
    ]
  },
  "census": {
    "intro": "Count events in a saved block range, not a live scan.",
    "rows": [
      "  --fixtures <value> (required, saved event-range fixture folder)",
      "  --genesis <value> (optional, chain genesis hash; defaults to the fixture's pin, then the devnet pin)",
      "  --from <value> (optional, starting block height; defaults to meta.json census_request.from_block)",
      "  --to <value> (optional, ending block height; defaults to meta.json census_request.to_block)",
      "  --now <value> (optional, ISO 8601 time with a zone; defaults to meta.json now)"
    ]
  },
  "drift": {
    "intro": "Compare saved runtime constants with protocol parameters, not a live upgrade check.",
    "rows": [
      "  --fixtures <value> (required, saved runtime-constants fixture folder)",
      "  --spec <value> (optional, protocol parameter file, not a runtime version; defaults to the file named by meta.json params_spec relative to the fixture)",
      "  --now <value> (optional, ISO 8601 time with a zone; defaults to meta.json now)"
    ]
  },
  "snapshot": {
    "intro": "Build a snapshot from saved readings for one chain. This command writes local output files.",
    "rows": [
      "  --status <value> (required, saved network-status fixture folder)",
      "  --escrows <value> (optional, saved escrow-event fixture folder)",
      "  --census <value> (optional, saved census fixture folder with census_request in meta.json)",
      "  --drift <value> (optional, saved runtime-constants fixture folder with params_spec in meta.json)",
      "  --upgrade <value> (optional, saved upgrade fixture folder)",
      "  --out <value> (required, local output folder for feeds and page)",
      "  --log <value> (optional, local snapshot history file; append after checking the existing history)",
      "  --now <value> (optional, ISO 8601 time with a zone; defaults to the status fixture's meta.json now)",
      "  --source-sha <value> (optional, source revision label recorded as provenance)"
    ]
  }
};

test('both help aliases show only the selected command options and mark repeatable values', async () => {
  for (const [, name, one, many] of commandRows) {
    assert.ok(name && one !== undefined && many !== undefined);
    for (const alias of ['--help', '-h']) {
      const result = await cli(name, alias, '--extra');
      assert.deepEqual(result.exits, [], name);
      assert.equal(result.err, '', name);
      const suffix: string = one.length + many.length > 0 ? ' [options]' : '';
      assert.equal(result.out.split('\n')[0], 'Usage: node dist/cli.js ' + name + suffix);
      const expected: { intro: string; rows: string[] } = helpDetails[name]!;
      assert.equal(result.out.split('\n\n')[1], expected.intro, name);
      for (const row of expected.rows) assert.ok(result.out.split('\n').includes(row), name + ': ' + row);
      const options = [...result.out.matchAll(/^  (--[\w-]+) <value>(.*)$/gm)];
      assert.deepEqual(options.map(row => row[1]), [...optionNames(one), ...optionNames(many)], name);
      assert.deepEqual(options.filter(row => row[2]!.includes('repeatable')).map(row => row[1]), optionNames(many), name);
    }
  }
});

test('help outside its leading positions preserves normal flag parsing and refusals', async () => {
  const cases: [string[], string][] = [
    [['unknown-command', '--help'], 'usage: node dist/cli.js'],
    [['check-payment', '--recording', '-h'], 'missing --channel'],
    [['check-payment', '--recording', 'x', '--help'], '--help is not a flag check-payment reads'],
    [['check-payment', '--recording', '--help'], '--recording needs a value'],
    [['check-payment', '--format=json'], "give a flag's value as the next argument, not after ="],
    [['check-payment', '--=value'], "give a flag's value as the next argument, not after ="],
  ];
  for (const [args, reason] of cases) {
    const result = await cli(...args);
    assert.equal(result.exits[0], 2, args.join(' '));
    assert.ok(result.err.startsWith('flop-observatory: '));
    assert.equal(result.out, '');
    assert.ok(result.err.split('\n')[0]!.includes(reason), result.err);
  }
});

test('command help distinguishes every required flag from its optional flags', async () => {
  const required: Record<string, string[]> = {
    'verify-endpoint-ad': ['--offer', '--endpoint'], 'self-check': [], 'channel-cost': ['--recordings', '--channel'], 'channel-outcomes': ['--recordings'],
    'check-payment': ['--recording', '--channel'],
    'fee-level': ['--recording'], 'record-payment': ['--height', '--out'], 'miner-board': ['--recordings', '--ours'],
    'record-stuck-escrow': ['--out'], 'check-stuck-escrow': ['--recording'],
    status: ['--fixtures'], escrow: ['--fixtures'], census: ['--fixtures'], drift: ['--fixtures'], snapshot: ['--status', '--out'],
  };
  for (const [, name, one, many] of commandRows) {
    assert.ok(name && one !== undefined && many !== undefined);
    for (const alias of ['--help', '-h']) {
      const result = await cli(name, alias);
      assert.deepEqual([result.err, result.exits], ['', []]);
      const lines = result.out.split('\n');
      const flags: string[] = [...optionNames(one), ...optionNames(many)];
      for (const flag of flags) {
        const line: string | undefined = lines.find(s => s.startsWith('  ' + flag + ' <value>'));
        assert.ok(line);
        assert.equal(/\brequired\b/.test(line), required[name]!.includes(flag), name + ': ' + line);
        assert.equal(/\boptional\b/.test(line), !required[name]!.includes(flag), name + ': ' + line);
      }
    }
  }
});

test('help lists the choices belonging to each command and the miner-board exclusion', async () => {
  const cases: [string, Record<string, string>][] = [
    ['channel-cost', {'--format': 'text | json', '--network': 'testnet'}],
    ['check-payment', {'--format': 'text | json | human', '--network': 'testnet', '--fee-split': 'testnet-1014042'}],
    ['record-payment', {'--voucher': 'yes | no', '--rpc': 'wss://testnet.flop.network'}],
    ['miner-board', {'--format': 'text | json', '--network': 'testnet',
      '--fact-sources': 'settledMinerUnknown | timedOutMinerUnknown | askedNoOutcomeDeadlinePassed'}],
    ['record-stuck-escrow', {'--rpc': 'wss://testnet.flop.network', '--events': 'yes | no'}],
    ['check-stuck-escrow', {'--format': 'text | json', '--network': 'testnet'}],
  ];
  for (const [name, choices] of cases) {
    const result = await cli(name, '--help');
    for (const [flag, values] of Object.entries(choices)) {
      const line = result.out.split('\n').find(s => s.startsWith('  ' + flag + ' <value>'));
      assert.ok(line, name + ' ' + flag);
      assert.equal(/choices: ([^,)]+)/.exec(line)?.[1], values, line);
    }
    if (name === 'miner-board') assert.match(result.out, /give --sources or --fact-sources, not both/i);
  }
});

test('an empty invocation prints only the help hint to stderr and exits 2', async () => {
  assert.deepEqual(await cli(), {out: '', err: 'Run node dist/cli.js --help to list commands.\n', exits: [2]});
});

test('self-check verifies both shipped receipts and writes one success line', async () => {
  const result = await cli('self-check');
  assert.deepEqual(result, {
    out: 'PASS: 2 offline payment examples matched (blocks 456258 and 318078).\n',
    err: '', exits: [],
  });
});

test('self-check help explains that it takes no options', async () => {
  for (const alias of ['--help', '-h']) {
    const result = await cli('self-check', alias);
    assert.deepEqual(result, {
      out: "Usage: node dist/cli.js self-check\n\nCheck the two shipped payment receipts offline. PASS means both saved examples matched; it does not check a live service or your own payment.\n\nOptions: none.\n",
      err: '', exits: [],
    });
  }
});

test('self-check refuses a changed second digest without printing a partial success', async () => {
  vi.doMock('../src/files.js', async importOriginal => {
    const files = await importOriginal<typeof import('../src/files.js')>();
    return { ...files, readRegularFile(path: string) {
      const bytes = files.readRegularFile(path);
      if (!path.endsWith('/brief-goldens.json')) return bytes;
      const golden = JSON.parse(bytes.toString('utf8'));
      golden.receipt_text_sha256['payment-318078'] = '0'.repeat(64);
      return Buffer.from(JSON.stringify(golden));
    } };
  });
  try {
    const result = await cli('self-check');
    assert.deepEqual(result.exits, [2]);
    assert.equal(result.out, '');
    assert.match(result.err, /payment-318078.*digest mismatch/);
  } finally {
    vi.doUnmock('../src/files.js');
  }
});

test('payment help identifies the two locators and where a buyer gets missing values', async () => {
  for (const alias of ['--help', '-h']) {
    for (const name of ['record-payment', 'check-payment']) {
      const result = await cli(name, alias);
      assert.deepEqual([result.exits, result.err], [[], '']);
      assert.match(result.out, /^[\x20-\x7e\n]+$/);
      const line = (flag: string) => result.out.split('\n').find(s => s.startsWith('  ' + flag + ' <value>')) ?? '';
      assert.match(line('--channel'), /0x.*64 lowercase hex digits.*flopSettlement\.channelId/);
      assert.ok(line('--channel').includes(name === 'record-payment' ? '(optional,' : '(required,'));
      assert.match(line('--channel'), /ask the service that ran the job/i);
      if (name === 'record-payment') {
        assert.match(line('--height'), /required.*decimal.*settlement block.*justweight-receipt\/1.*flopSettlement\.settledBlock.*null.*ask/i);
      } else {
        assert.match(line('--recording'), /local folder.*record-payment --out/);
        assert.match(line('--receipt'), /compare.*claims.*height or channel/i);
      }
    }
  }
});

test("the wallet CLI reports observed upper bounds and leaves unrecorded levels unknown", async () => {
  const args = ["channel-cost", "--recordings", root, "--channel", channel, "--wallet", "1000"];
  const text = await cli(...args);
  assert.deepEqual(text.exits, [], text.err);
  assert.match(text.out, /the extrinsic that emitted Settled \(upper bound\)/);
  assert.match(text.out, /multiplier raw UNKNOWN/);
  assert.match(text.out, /Recorded path: UNKNOWN/);
  const json = await cli(...args, "--format", "json");
  assert.deepEqual(json.exits, [], json.err);
  const result = JSON.parse(json.out);
  assert.equal(result.wallet.walletRaw, "1000");
  assert.equal(result.wallet.decision, "UNKNOWN");
  assert.ok(result.wallet.steps.some((s: { weight: unknown }) => s.weight !== null));
  const plain = await cli(...args.slice(0, -2), "--format", "json");
  assert.equal(Object.hasOwn(JSON.parse(plain.out), "wallet"), false);
});

test("wallet input is canonical unsigned raw units", async () => {
  for (const bad of ["-1", "1.5", "01", String(1n << 128n)]) {
    const r = await cli("channel-cost", "--recordings", root, "--channel", channel, "--wallet", bad);
    assert.deepEqual(r.exits, [2]);
    assert.equal(r.out, "");
    assert.match(r.err, /canonical unsigned u128/);
  }
});

test("wallet terms join a multiplier by exact parent and take decimals only from the recorded properties", () => {
  const copy = mkdtempSync(join(tmpdir(), "wallet-terms-"));
  onTestFinished(() => rmSync(copy, { recursive: true, force: true }));
  cpSync(root, copy, { recursive: true });
  const dir = join(copy, "runs", "wallet-terms");
  mkdirSync(dir);
  const parent = JSON.parse(readFileSync(join(root, "lists", "parent-metadata-317951.json"), "utf8")).calls[0].params[0];
  const key = "0x3f1467a096bcd71a5b6a0c8155e208103f2edf3bdf381debe331ab7446addfdc";
  const calls = [{ method: "system_properties", params: [], why: "Read recorded token units." },
    { method: "state_getStorage", params: [key, parent], why: "Read the exact parent multiplier." }];
  const listText = JSON.stringify({ calls, schema: "flop-observatory/requests@0" }, null, 2) + "\n";
  const sum = (data: string) => createHash("sha256").update(data).digest("hex");
  writeFileSync(join(copy, "lists", "wallet-terms.json"), listText);
  const header = JSON.parse(readFileSync(join(root, "runs", "anchor", "run.json"), "utf8"));
  const runText = JSON.stringify({ ...header, request_list_sha256: sum(listText) }, null, 2) + "\n";
  writeFileSync(join(dir, "run.json"), runText);
  const results = [{ tokenDecimals: 3, tokenSymbol: "FLOP" }, "0x" + "01".repeat(16)];
  const tape = [{ schema: "flop-observatory/tape@0" }, ...calls.map((c, seq) => ({
    answer: { result: results[seq] }, request: { kind: "rpc", method: c.method, params: c.params }, seq,
  }))].map(x => JSON.stringify(x)).join("\n") + "\n";
  writeFileSync(join(dir, "tape.jsonl"), tape);
  writeFileSync(join(dir, "SHA256SUMS"), sum(runText) + "  run.json\n" + sum(tape) + "  tape.jsonl\n");
  const blocks = readBlocks(copy, true);
  const matched = blocks.find(b => b.height === 317951)!.walletTerms!;
  assert.deepEqual([matched.decimals, matched.unitSource, matched.parent], [3, "wallet-terms/tape.jsonl seq 0", parent]);
  assert.equal(matched.multiplier.source, "wallet-terms/tape.jsonl seq 1");
  assert.equal(matched.multiplier.raw, null);
  assert.match(matched.multiplier.reason!, /not a storage entry/);
  assert.equal(matched.deposit.raw, null);
  assert.match(matched.deposit.reason!, /not a constant|outside this runtime/);
  for (const b of blocks.filter(b => b.height !== 317951)) {
    assert.equal(b.walletTerms!.multiplier.source, null);
    assert.equal(b.walletTerms!.multiplier.raw, null);
  }
});


test("fee-level help keeps capped and refunded fee estimates unknown", async () => {
  const result = await cli("fee-level", "--help");
  assert.deepEqual(result.exits, []);
  assert.match(result.out, /recorded multiplier only; fee estimates for capped or refunded calls are UNKNOWN/);
});

const noteBundles = new URL("../fixtures/testnet-1014049-note/bundles/", import.meta.url).pathname;
const settleBundle = join(noteBundles, "settle-1064136");
const openBundle = join(noteBundles, "open-1064137");
const offerChannel = "0xc4272da136f0381041cde93368f905a60902efa312189963546daa656adaac4e";

function copyBundle(source: string) {
  const dir = mkdtempSync(join(tmpdir(), "wallet-session-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  cpSync(source, dir, { recursive: true });
  return dir;
}

function copiedAnswer(dir: string, name: string, seq: number, change: (value: unknown) => unknown) {
  const run = join(dir, "runs", name);
  const file = join(run, "tape.jsonl");
  const lines = readFileSync(file, "utf8").trimEnd().split("\n");
  const row = JSON.parse(lines[seq + 1]!);
  row.answer.result = change(row.answer.result);
  lines[seq + 1] = JSON.stringify(row);
  writeFileSync(file, lines.join("\n") + "\n");
  writeFileSync(join(run, "SHA256SUMS"), ["run.json", "tape.jsonl"].map(name =>
    createHash("sha256").update(readFileSync(join(run, name))).digest("hex") + "  " + name + "\n").join(""));
}

test("joined wallets order by recorded height and cite each original input even when run names collide", async () => {
  const args = ["channel-cost", "--channel", offerChannel, "--wallet", "1000"];
  async function read(first: string, second: string) {
    const r = await cli(...args, "--recordings", first, "--join-recordings", second, "--format", "json");
    assert.deepEqual(r.exits, [], r.err);
    return JSON.parse(r.out);
  }
  const f = await read(settleBundle, openBundle), r = await read(openBundle, settleBundle);
  assert.deepEqual(f.coverage.decoding.map((b: { height: number }) => b.height), [1064136, 1064137]);
  assert.deepEqual(f.coverage.decoding.map((b: { metadata: { run: string } }) => b.metadata.run),
    ["input-1/runs/parent-metadata", "input-2/runs/parent-metadata"]);
  assert.deepEqual(JSON.parse(JSON.stringify(r.wallet).replace(/input-([12])\/runs/g, (_, n) => n === "1" ? "input-2/runs" : "input-1/runs")), f.wallet);
  assert.ok(f.wallet.steps.length > 0);
  assert.match(f.wallet.steps[0].source, /^input-1\/runs\/block\/tape.jsonl seq 2$/);
  assert.match(f.wallet.scope, /ancestry.*intervening activity.*unproved.*[Ff]inality.*unproved/);
  const copy = copyBundle(openBundle);
  copiedAnswer(copy, "anchor", 1, () => "0x" + "22".repeat(32));
  assert.deepEqual((await read(settleBundle, copy)).wallet, f.wallet);
  const text = await cli(...args, "--recordings", settleBundle, "--join-recordings", copy);
  assert.ok(text.out.includes(f.wallet.scope));
  const missing = await cli("channel-cost", "--recordings", settleBundle, "--join-recordings", copy, "--channel", offerChannel);
  assert.match(missing.err, /needs --wallet/);
});

test("a joined wallet refuses damaged recordings, duplicate blocks and incompatible anchored answers", () => {
  const copy = copyBundle(openBundle);
  const joinPair = () => readJoinedWalletBlocks(settleBundle, copy);
  const both = (err: unknown) => err instanceof Error && err.message.includes("input-1/runs/") && err.message.includes("input-2/runs/");
  assert.throws(() => readJoinedWalletBlocks(copy, copy), both);
  const hash = "0x" + "aa".repeat(32);
  for (const [name, seq, value] of [["anchor", 0, hash], ["anchor", 3, hash],
    ["parent-metadata", 1, { specVersion: 0 }]] as const) {
    copiedAnswer(copy, name, seq, () => value);
    assert.throws(joinPair, both);
    cpSync(join(openBundle, "runs", name), join(copy, "runs", name), { recursive: true });
  }
  // Both height lookups are unchanged. Only the explicit headers disagree with the previous height.
  for (const seq of [0, 1]) copiedAnswer(copy, "block", seq, value => {
    const obj = value as { parentHash: string; block: { header: { parentHash: string } } };
    (seq === 0 ? obj : obj.block.header).parentHash = hash;
    return obj;
  });
  assert.throws(joinPair, both);
  cpSync(join(openBundle, "runs", "block"), join(copy, "runs", "block"), { recursive: true });
  writeFileSync(join(copy, "lists", "anchor.json"), "{}\n");
  assert.throws(joinPair, /input-2\/runs\/anchor/);
});

function copyRun(src: string, dst: string, oldName: string, name: string) {
  cpSync(join(src, "lists", oldName + ".json"), join(dst, "lists", name + ".json"));
  cpSync(join(src, "runs", oldName), join(dst, "runs", name), { recursive: true });
}

test("a second session cannot supply a missing parent multiplier even if it holds the exact read", () => {
  const left = copyBundle(settleBundle), right = copyBundle(openBundle);
  // Move the complete original parent run to the other session. Keep a reviewed
  // metadata read locally as a fallback by copying the second bundle's parent run.
  copyRun(left, right, "parent-metadata", "other-parent");
  copyRun(right, left, "parent-metadata", "parent-metadata");
  const first = readJoinedWalletBlocks(left, right)[0]!;
  assert.equal(first.exactParent, false);
  assert.equal(first.walletTerms?.deposit.raw, null);
  assert.equal(first.walletTerms?.multiplier.raw, null);
  assert.equal(view([first], offerChannel, 10n ** 30n).wallet!.steps[0]!.decision, "UNKNOWN");
});

test("two supplied sessions answer YES at the observed threshold and NO one raw unit below", async () => {
  // Synthetic earlier block containing only the seven relevant records from
  // 1064074 #38, in tape order. The settlement is the shipped original.
  const earlier = copyBundle(join(noteBundles, "fixed-1024893"));
  const records = [
    // ChannelFeeProfilePinned
    "0026000000673ec4272da136f0381041cde93368f905a60902efa312189963546daa656adaac4e0100",
    // AssuranceClassPinned
    "0026000000672dc4272da136f0381041cde93368f905a60902efa312189963546daa656adaac4e0000",
    // ChannelOpened
    "00260000006700c4272da136f0381041cde93368f905a60902efa312189963546daa656adaac4eaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaabbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb805188ea2813e68900000000000000004f8fcb1427199f8eaeaab751b6df123366a5792d021a695223c2c78e9e2634ce00",
    // CalibrationSnapshotted
    "00260000006728c4272da136f0381041cde93368f905a60902efa312189963546daa656adaac4ebbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb6d180000000000000003000000a861000000",
    // OfferAccepted
    "00260000006701c4272da136f0381041cde93368f905a60902efa312189963546daa656adaac4ebbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbba8ddb54133ecb7465a3e100000",
    // TransactionFeePaid
    "00260000000500aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa00135e66621d2b0000000000000000000000000000000000000000000000000000",
    // ExtrinsicSuccess
    "0026000000000003104fab90b68c1400000000",
  ];
  copiedAnswer(earlier, "block", 2, () => "0x1c" + records.join(""));
  for (const [first, second] of [[earlier, settleBundle], [settleBundle, earlier]] as const) {
    for (const [amount, expected] of [["9978888357919972730", "YES"], ["9978888357919972729", "NO"]]) {
      const result = await cli("channel-cost", "--recordings", first, "--join-recordings", second,
        "--channel", offerChannel, "--wallet", amount!, "--format", "json");
      assert.deepEqual(result.exits, [], result.err);
      const { wallet } = JSON.parse(result.out);
      assert.equal(wallet.decision, expected);
      assert.deepEqual(wallet.steps.map((s: { event: string }) => s.event), ["ChannelOpened", "Settled"]);
      assert.equal(wallet.steps[1].requiredStartingWalletRaw, "9978888357919972730");
    }
  }
});

test("joined wallets compare recorded token declarations and keep unrelated properties session-local", () => {
  const left = copyBundle(settleBundle), right = copyBundle(openBundle);
  function properties(dir: string, decimals: number, symbol: string, display: string) {
    const list = JSON.stringify({ calls: [{ method: "system_properties", params: [], why: "Read token units." }],
      schema: "flop-observatory/requests@0" }, null, 2) + "\n";
    const sum = (s: string) => createHash("sha256").update(s).digest("hex");
    const run = JSON.parse(readFileSync(join(dir, "runs", "anchor", "run.json"), "utf8"));
    run.calls = { answered: 1, asked: 1, failed: 0 };
    run.request_list_sha256 = sum(list);
    const header = JSON.stringify(run, null, 2) + "\n";
    const tape = '{"schema":"flop-observatory/tape@0"}\n' + JSON.stringify({
      answer: { result: { display, tokenDecimals: decimals, tokenSymbol: symbol } },
      request: { kind: "rpc", method: "system_properties", params: [] }, seq: 0 }) + "\n";
    const dest = join(dir, "runs", "properties");
    mkdirSync(dest, { recursive: true });
    writeFileSync(join(dir, "lists", "properties.json"), list);
    writeFileSync(join(dest, "run.json"), header);
    writeFileSync(join(dest, "tape.jsonl"), tape);
    writeFileSync(join(dest, "SHA256SUMS"), sum(header) + "  run.json\n" + sum(tape) + "  tape.jsonl\n");
  }
  properties(left, 18, "FLOP", "a");
  properties(right, 18, "FLOP", "b");
  assert.deepEqual(readJoinedWalletBlocks(left, right).map(b => b.walletTerms?.decimals), [18, 18]);
  for (const [decimals, symbol] of [[12, "FLOP"], [18, "other"]] as const) {
    properties(right, decimals, symbol, "b");
    assert.throws(() => readJoinedWalletBlocks(left, right), /token.*input-1\/runs\/properties.*input-2\/runs\/properties/);
  }
});

test("joining checks a block header against the standalone header for the same hash", () => {
  const changed = copyBundle(openBundle);
  copiedAnswer(changed, "block", 0, header => ({
    ...(header as Record<string, unknown>),
    stateRoot: "0x" + "ee".repeat(32),
  }));
  assert.ok(readBlocks(changed, true).length > 0);
  assert.throws(() => readJoinedWalletBlocks(settleBundle, changed), /conflicting header/);
});

test("the second input cannot use parent evidence held only in the first input", () => {
  const first = copyBundle(openBundle);
  const second = copyBundle(settleBundle);
  copyRun(second, first, "parent-metadata", "other-parent");
  copyRun(first, second, "parent-metadata", "parent-metadata");

  const settled = readJoinedWalletBlocks(first, second).find(block => block.height === 1064136);
  assert.ok(settled);
  assert.equal(settled.exactParent, false);
  assert.equal(settled.walletTerms?.multiplier.raw, null);
});

test("joining refuses a recorded head header whose number is not a height", () => {
  const changed = copyBundle(openBundle);
  copiedAnswer(changed, "head-header", 0, header => ({
    ...(header as Record<string, unknown>),
    number: "0xzz",
  }));
  assert.ok(readBlocks(changed, true).length > 0);
  assert.throws(() => readJoinedWalletBlocks(settleBundle, changed), /invalid recorded header height/);
});

test("joined block heights are ascending even when the later bundle is first", () => {
  for (const [first, second] of [[openBundle, settleBundle], [settleBundle, openBundle]] as const) {
    const heights = readJoinedWalletBlocks(first, second).map(block => block.height);
    assert.deepEqual(heights, [1064136, 1064137]);
  }
});

test("a reviewed target level does not admit a runtime fee rule", async () => {
  const r = await cli("channel-cost", "--recordings", settleBundle, "--channel", offerChannel,
    "--wallet", "10000000000000000000", "--fee-at", openBundle, "--format", "json");
  assert.deepEqual(r.exits, [], r.err);
  const p = JSON.parse(r.out).projection;
  assert.equal(p.target.height, 1064137);
  assert.equal(p.target.terms.multiplier.raw, "1000000000000000000");
  assert.match(p.target.terms.multiplier.source, /target\/runs\/parent-metadata/);
  assert.equal(p.decision, "UNKNOWN");
  assert.equal(p.steps[0].split, null);
  assert.equal(p.steps[0].feeExcludingTipRaw, null);
  assert.ok(p.steps[0].reasons.includes("no reviewed runtime fee rule"));
});

test("the fee body must carry the recorded header", () => {
  const bundle = copyBundle(settleBundle);
  copiedAnswer(bundle, "block", 1, value => {
    const answer = value as { block: { header: Record<string, unknown> } };
    return { ...answer, block: { ...answer.block, header: { ...answer.block.header, stateRoot: "0x" + "ee".repeat(32) } } };
  });
  assert.throws(() => readBlocks(bundle, true, true), /invalid recorded fee body or header/);
});

test("the fee body refuses an extrinsic longer than its length prefix", () => {
  const bundle = copyBundle(settleBundle);
  copiedAnswer(bundle, "block", 1, value => {
    const answer = value as { block: { extrinsics: string[] } };
    const [first, ...rest] = answer.block.extrinsics;
    assert.ok(first);
    return { ...answer, block: { ...answer.block, extrinsics: [first + "00", ...rest] } };
  });
  assert.throws(() => readBlocks(bundle, true, true), /length prefix disagrees/);
});

test("the fee target hash must agree with its recorded height", () => {
  const bundle = copyBundle(openBundle);
  copiedAnswer(bundle, "anchor", 2, () => "0x" + "ee".repeat(32));
  assert.throws(() => readFeeTarget(bundle), /anchor mismatch/);
});

test("the fee target parent must agree with the recorded height below it", () => {
  const bundle = copyBundle(openBundle);
  copiedAnswer(bundle, "anchor", 3, () => "0x" + "ee".repeat(32));
  assert.throws(() => readFeeTarget(bundle), /anchor mismatch/);
});

test("the fee target marker must agree with the parent runtime version", () => {
  const bundle = copyBundle(openBundle);
  copiedAnswer(bundle, "parent-metadata", 1, value => {
    const version = value as { specVersion: number };
    return { ...version, specVersion: version.specVersion + 1 };
  });
  assert.throws(() => readFeeTarget(bundle), /parent runtime disagrees/);
});

test("channel-cost refuses a fee target without a wallet", async () => {
  const result = await cli("channel-cost", "--recordings", settleBundle, "--channel", offerChannel, "--fee-at", openBundle);
  assert.equal(result.exits[0], 2);
  assert.match(result.err, /--fee-at needs --wallet/);
});

type FixtureCall = { method: string; params: unknown[]; result: unknown };

function fixtureCalls(dir: string, name: string): FixtureCall[] {
  const tape = readFileSync(join(dir, "runs", name, "tape.jsonl"), "utf8");
  return tape.trimEnd().split("\n").slice(1).map(line => {
    const row = JSON.parse(line);
    return { method: row.request.method, params: row.request.params, result: row.answer.result };
  });
}

// Make a self-contained recorder input for an edge case; list, tape and checksums agree.
function fixtureRun(dir: string, name: string, calls: FixtureCall[], prefix = "runs") {
  const folder = join(dir, prefix, name);
  mkdirSync(folder, { recursive: true });
  mkdirSync(join(dir, "lists"), { recursive: true });
  const digest = (text: string) => createHash("sha256").update(text).digest("hex");
  const list = feedText({ schema: "flop-observatory/requests@0",
    calls: calls.map(({ method, params }) => ({ method, params, why: "Read fixture evidence." })) });
  const run = JSON.parse(readFileSync(join(openBundle, "runs", "anchor", "run.json"), "utf8"));
  run.calls = { answered: calls.length, asked: calls.length, failed: 0 };
  run.request_list_sha256 = digest(list);
  run.exit_reason = 'every call was made and recorded: ' + calls.length + ' answered, 0 failed on the way';
  const header = feedText(run);
  const tape = ['{"schema":"flop-observatory/tape@0"}', ...calls.map(({ method, params, result }, seq) =>
    canonicalJson({ request: { kind: "rpc", method, params }, answer: { result }, seq }))].join("\n") + "\n";
  writeFileSync(join(dir, "lists", name + ".json"), list);
  writeFileSync(join(folder, "run.json"), header);
  writeFileSync(join(folder, "tape.jsonl"), tape);
  writeFileSync(join(folder, "SHA256SUMS"), digest(header) + "  run.json\n" + digest(tape) + "  tape.jsonl\n");
}

test("joined wallets compare only token declarations present in both sessions", () => {
  const left = copyBundle(settleBundle), right = copyBundle(openBundle);
  const props = (dir: string, result: object) => fixtureRun(dir, "properties", [{ method: "system_properties", params: [], result }]);
  for (const [full, partial] of [[left, right], [right, left]] as const) {
    props(full, { tokenDecimals: 18, tokenSymbol: "FLOP" });
    for (const result of [{ tokenSymbol: "FLOP" }, { tokenDecimals: 18 }]) {
      props(partial, result);
      const blocks = readJoinedWalletBlocks(left, right);
      assert.deepEqual(blocks.map(b => b.walletTerms?.decimals), full === left ? [18, null] : [null, 18]);
    }
  }
});

test("joined fee inventory reads bodies from both sessions only when requested", () => {
  const plain = readJoinedWalletBlocks(settleBundle, openBundle);
  assert.ok(plain.every(b => !b.feeBody));
  const withFees = readJoinedWalletBlocks(settleBundle, openBundle, true);
  assert.deepEqual(withFees.map(b => b.feeBody?.source),
    ["input-1/runs/block/tape.jsonl seq 1", "input-2/runs/block/tape.jsonl seq 1"]);
  assert.ok(withFees.every(b => b.feeBody!.extrinsics.length > 0));
});

test("a missing or null block body is unknown while malformed hex is refused", () => {
  const dir = copyBundle(openBundle);
  const original = fixtureCalls(dir, "block");
  fixtureRun(dir, "block", original.filter(c => c.method !== "chain_getBlock"));
  assert.equal(readBlocks(dir, true, true)[0]!.feeBody, null);
  fixtureRun(dir, "block", original.map(c => c.method === "chain_getBlock" ? { ...c, result: null } : c));
  assert.equal(readBlocks(dir, true, true)[0]!.feeBody, null);
  fixtureRun(dir, "block", original);
  copiedAnswer(dir, "block", 1, value => {
    const body = (value as { block: object }).block;
    return { block: { ...body, extrinsics: ["0x04ffxx"] } };
  });
  assert.throws(() => readBlocks(dir, true, true), /invalid recorded fee body or header/);
});

test("a target needs one execution marker and a distinct parent below its height", () => {
  const dir = copyBundle(openBundle);
  const calls = fixtureCalls(dir, "block"), anchor = fixtureCalls(dir, "anchor");
  const marker = calls[3]!, hash = marker.params[1];
  fixtureRun(dir, "block", [...calls, { ...marker, params: [marker.params[0], anchor[3]!.result] }]);
  assert.throws(() => readFeeTarget(dir), /needs one execution marker/);
  const header = calls[0]!.result as object;
  fixtureRun(dir, "block", [{ ...calls[0]!, result: { ...header, parentHash: hash } }, ...calls.slice(1)]);
  fixtureRun(dir, "anchor", anchor.map((c, i) => i === 3 ? { ...c, result: hash } : c));
  assert.throws(() => readFeeTarget(dir), /child or parent anchor mismatch/);
});

test("a target distinguishes unknown runtime wrong network and mismatched parent identity", () => {
  const dir = copyBundle(openBundle);
  const encode = (version: number, name: string) => "0x" + Buffer.from(cat(compact(version), str(name))).toString("hex");
  copiedAnswer(dir, "block", 3, () => encode(9000000, "flop-testnet"));
  const unknown = readFeeTarget(dir);
  assert.equal(unknown.terms, null);
  assert.match(unknown.reason!, /no reviewed runtime/);
  copiedAnswer(dir, "block", 3, () => encode(1014038, "tzkv-runtime"));
  copiedAnswer(dir, "anchor", 0, () => DEVNET_GENESIS);
  assert.throws(() => readFeeTarget(dir), /requires reviewed testnet genesis/);
  const parent = copyBundle(openBundle);
  copiedAnswer(parent, "parent-metadata", 1, value => ({ ...value as object, specName: "other" }));
  assert.throws(() => readFeeTarget(parent), /parent runtime disagrees/);
});

test("the target distinguishes missing parent metadata from a missing multiplier read", () => {
  const dir = copyBundle(openBundle);
  const calls = fixtureCalls(dir, "parent-metadata");
  fixtureRun(dir, "parent-metadata", calls.filter(c => c.method !== "state_getMetadata"));
  const missing = readFeeTarget(dir);
  assert.deepEqual([missing.specVersion, missing.terms, missing.reason], [1014049, null, "missing exact-parent metadata"]);
  fixtureRun(dir, "parent-metadata", calls.filter(c => c.method !== "state_getStorage"));
  const target = readFeeTarget(dir);
  assert.equal(target.reason, "no exact-parent multiplier read");
  assert.equal(target.terms?.multiplier.raw, null);
});

test("joined target projections print the scope in JSON and the estimate in text", async () => {
  const args = ["channel-cost", "--recordings", settleBundle, "--join-recordings", openBundle, "--wallet", "1000",
    "--channel", offerChannel, "--fee-at", openBundle];
  const json = await cli(...args, "--format", "json");
  assert.deepEqual(json.exits, [], json.err);
  const result = JSON.parse(json.out);
  assert.match(result.wallet.scope, /ancestry and intervening activity are unproved/);
  const text = await cli(...args);
  assert.deepEqual(text.exits, [], text.err);
  assert.ok(text.out.includes(result.wallet.scope));
  assert.ok(text.out.includes("At recorded target block 1064137 " + result.projection.target.hash));
  assert.ok(text.out.endsWith("Wallet at target level: UNKNOWN\n"));
});

test("fee target help discloses capped refunded and unreviewed cases", async () => {
  const r = await cli("channel-cost", "--help");
  assert.deepEqual(r.exits, []);
  assert.match(r.out, /--fee-at.*target recording for --wallet; capped or refunded fees and unreviewed fee rules give UNKNOWN/);
});

// The scan layout and complete bundle below describe the same recorded block.
// The scan's metadata is cited at its head; it cannot supply parent-state terms.
function temporaryInventory() {
  const dir = mkdtempSync(join(tmpdir(), "fee-inventory-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function oneBlockScan(dir: string) {
  const block = fixtureCalls(openBundle, "block"), anchor = fixtureCalls(openBundle, "anchor");
  const hash = anchor[2]!.result, metadata = fixtureCalls(openBundle, "parent-metadata")[0]!;
  const anchorCalls = [anchor[0]!, { ...anchor[1]!, result: hash }];
  const head = [block[0]!, block[3]!, { ...metadata, params: [hash] }];
  fixtureRun(dir, "anchor", anchorCalls, "");
  fixtureRun(dir, "head", head, "");
  fixtureRun(dir, "batch-001-hashes", [anchor[2]!], "scan");
  fixtureRun(dir, "batch-001-events", [block[2]!], "scan");
  return { hash, hashCall: anchor[2]!, vector: block[2]!, anchorCalls, head };
}

const inventoryProgram = new URL("../scripts/fee-inventory.mjs", import.meta.url).pathname;
async function inventory(...roots: string[]) {
  const prior = process.argv;
  const output = vi.spyOn(console, "log").mockImplementation(() => {});
  try {
    process.argv = [prior[0]!, inventoryProgram, ...roots];
    vi.resetModules();
    await import(/* @vite-ignore */ inventoryProgram);
    assert.equal(output.mock.calls.length, 1);
    return JSON.parse(String(output.mock.calls[0]![0]));
  } finally {
    process.argv = prior;
    output.mockRestore();
  }
}

test("inventory requires input roots and verifies the recorded scan before using it", async () => {
  await assert.rejects(inventory(), /supply the recording roots/);
  const dir = temporaryInventory();
  oneBlockScan(dir);
  writeFileSync(join(dir, "scan", "batch-001-events", "SHA256SUMS"), "");
  const r = await inventory(dir);
  assert.match(r.refusals[0].reason, /batch-001-events:.*SHA256SUMS/);
  assert.deepEqual(r.fees, []);
});

test("scan inputs require a unique head answer an anchored window and a reviewed runtime", async () => {
  const dir = temporaryInventory();
  const { anchorCalls, head } = oneBlockScan(dir);
  const reason = async () => (await inventory(dir)).refusals[0]?.reason;
  fixtureRun(dir, "anchor", [...anchorCalls, anchorCalls[1]!], "");
  assert.match(await reason(), /missing or ambiguous chain_getFinalizedHead/);
  fixtureRun(dir, "anchor", [anchorCalls[0]!, { ...anchorCalls[1]!, result: anchorCalls[0]!.result }], "");
  assert.match(await reason(), /no scan anchor at first hash/);
  fixtureRun(dir, "anchor", anchorCalls, "");
  fixtureRun(dir, "head", head.filter(c => c.method !== "state_getMetadata"), "");
  assert.match(await reason(), /missing or ambiguous state_getMetadata/);
  fixtureRun(dir, "head", head.map(c => c.method === "state_getStorage" ? { ...c, result: "0x00" } : c), "");
  assert.match(await reason(), /unreviewed scan head/);
  rmSync(join(dir, "scan", "batch-001-events"), { recursive: true });
  assert.match(await reason(), /no answered scan batches/);
});

test("scan batches require equal counts contiguous distinct hashes and decodable stable events", async () => {
  const dir = temporaryInventory();
  const { hashCall, vector } = oneBlockScan(dir);
  const reason = async () => (await inventory(dir)).refusals[0]?.reason;
  const hashes = (calls: FixtureCall[]) => fixtureRun(dir, "batch-001-hashes", calls, "scan");
  const events = (calls: FixtureCall[]) => fixtureRun(dir, "batch-001-events", calls, "scan");
  hashes([hashCall, { ...hashCall, params: [1064136] }]);
  assert.match(await reason(), /hash\/vector counts disagree/);
  const other = "0x" + "ab".repeat(32);
  events([vector, { ...vector, params: [vector.params[0], other] }]);
  assert.match(await reason(), /no longer contiguous/);
  hashes([hashCall, { ...hashCall, params: [1064135], result: other }]);
  assert.match(await reason(), /no longer contiguous/);
  hashes([hashCall]);
  events([{ ...vector, result: "0x01" }]);
  assert.match(await reason(), /runtime boundary or undecodable vector/);
  // Vec of one Finalization/System.CodeUpdated record with no topics.
  events([{ ...vector, result: "0x04010002" + "00".repeat(32) + "00" }]);
  assert.match(await reason(), /runtime boundary or undecodable vector/);
});

test("scan rows carry head metadata but cannot claim exact parent terms or lengths", async () => {
  const dir = temporaryInventory();
  const { hash } = oneBlockScan(dir);
  const result = await inventory(dir);
  assert.deepEqual(result.refusals, []);
  assert.deepEqual(result.inputs, [{ bundle: "input-1", scanBlocks: 1, basis: "contiguous window from reviewed head without a code update" }]);
  assert.equal(result.fees.length, 7);
  for (const row of result.fees) {
    assert.deepEqual(row.metadata, { at: hash, run: "input-1/head", seq: 2 });
    assert.deepEqual([row.parent, row.levelSource, row.multiplier, row.bodySource, row.length], [null, null, null, null, null]);
    assert.equal(row.source, "input-1/scan/batch-001-events/tape.jsonl seq 0");
  }
});

test("recursive inventory labels complete scan and refused layouts at their original relative paths", async () => {
  const root = temporaryInventory();
  cpSync(openBundle, join(root, "archives", "complete"), { recursive: true });
  oneBlockScan(join(root, "archives", "window"));
  mkdirSync(join(root, "incomplete", "lists"), { recursive: true });
  const result = await inventory(root);
  assert.deepEqual(result.inputs.map((i: { bundle: string }) => i.bundle), ["input-1/archives/complete", "input-1/archives/window"]);
  assert.deepEqual(result.refusals, [{ bundle: "input-1/incomplete", reason: "lists without a runs directory; session layout requires separate verification" }]);
  for (const row of result.fees) {
    for (const citation of [row.source, row.bodySource, row.metadata.run, row.levelSource])
      assert.match(citation, /^input-1\/archives\/complete\/runs\//);
  }
});

test("duplicate fee observations retain the complete session and report incompatible evidence", async () => {
  const scan = temporaryInventory();
  oneBlockScan(scan);
  const original = await inventory(openBundle);
  const r = await inventory(openBundle, scan, openBundle);
  assert.deepEqual(r.conflicts, []);
  assert.deepEqual(r.fees, original.fees);
  const changed = copyBundle(openBundle);
  copiedAnswer(changed, "parent-metadata", 2, () => null);
  const conflict = await inventory(openBundle, changed);
  assert.equal(conflict.conflicts.length, 7);
  assert.equal(conflict.fees.length, 7);
  assert.match(conflict.conflicts[0].reason, /conflicting fee evidence at input-1.*input-2/);
  const { hashCall, head } = oneBlockScan(scan);
  fixtureRun(scan, "batch-001-hashes", [{ ...hashCall, params: [1064138] }], "scan");
  fixtureRun(scan, "head", head.map(c => c.method === "chain_getHeader"
    ? { ...c, result: { ...c.result as object, number: '0x103cca' } } : c), "");
  const observed = await inventory(openBundle, scan);
  assert.deepEqual(observed.refusals, []);
  assert.equal(observed.conflicts.length, 7);
  assert.equal(observed.conflicts[0].reason, "conflicting scan observation");
});

test("runtime inventory reports coverage and withholds replay status without a reviewed rule", async () => {
  const r = await inventory(openBundle);
  assert.deepEqual(r.summaries, [{ spec: 1014049, total: 7, withLength: 7, withMultiplier: 7, knownOrPossibleCapOrRefund: 1,
    distinctLevels: ["1000000000000000000"], audits: [], matched: 0, missingRule: 7, mismatched: null,
    firstUnpriced: "input-1/runs/block/tape.jsonl seq 2 event 10", reason: "no reviewed fee-rule profile for this corpus", status: "UNKNOWN" }]);
  // Exercise the status decision independently of the currently empty profile registry.
  const modulePath = new URL("../dist/channel-cost/fee-projection.js", import.meta.url).pathname;
  vi.doMock(modulePath, async (original) => ({
    ...await original<object>(), runtimeReplay: () => [{ admitted: true }],
  }));
  try {
    assert.equal((await inventory(openBundle)).summaries[0].status, "replayed");
    const invalid = temporaryInventory();
    mkdirSync(join(invalid, "lists"));
    assert.equal((await inventory(openBundle, invalid)).summaries[0].status, "UNKNOWN");
    const changed = copyBundle(openBundle);
    copiedAnswer(changed, "parent-metadata", 2, () => null);
    assert.equal((await inventory(openBundle, changed)).summaries[0].status, "UNKNOWN");
  } finally {
    vi.doUnmock(modulePath);
    vi.resetModules();
  }
});

test("rejects non-canonical and overflowing decoded wallet terms", () => {
  const realConst = scaleBlock.decodeConstantValue;
  const realStorage = scaleBlock.decodeStorageValue;
  const overU128 = String(1n << 128n);
  const maxU128 = String((1n << 128n) - 1n);
  try {
    for (const [bad, good] of [["01", "0"], [overU128, maxU128]] as const) {
      vi.spyOn(scaleBlock, "decodeConstantValue").mockReturnValueOnce({
        decoded: true, value: bad, reviewed: {} as never,
      });
      vi.spyOn(scaleBlock, "decodeStorageValue").mockReturnValueOnce({
        decoded: true, stored: true, value: bad, reviewed: {} as never,
      });
      const rejected = readBlocks(openBundle, true)[0]!.walletTerms!;
      assert.deepEqual(rejected.deposit.raw, null);
      assert.equal(rejected.deposit.reason, "invalid decoded u128");
      assert.deepEqual(rejected.multiplier.raw, null);
      assert.equal(rejected.multiplier.reason, "invalid decoded u128");

      vi.spyOn(scaleBlock, "decodeConstantValue").mockReturnValueOnce({
        decoded: true, value: good, reviewed: {} as never,
      });
      vi.spyOn(scaleBlock, "decodeStorageValue").mockReturnValueOnce({
        decoded: true, stored: true, value: good, reviewed: {} as never,
      });
      const accepted = readBlocks(openBundle, true)[0]!.walletTerms!;
      assert.equal(accepted.deposit.raw, good);
      assert.equal(accepted.multiplier.raw, good);
    }
    assert.equal(typeof realConst, "function");
    assert.equal(typeof realStorage, "function");
  } finally {
    vi.restoreAllMocks();
  }
});

test("exposes recorded FLOP units only for integer decimals in range", () => {
  const dir = copyBundle(openBundle);
  const props = (result: object) => fixtureRun(dir, "properties", [{ method: "system_properties", params: [], result }]);
  for (const bad of [
    { tokenSymbol: "OTHER", tokenDecimals: 18 },
    { tokenSymbol: "FLOP", tokenDecimals: 18.5 },
    { tokenSymbol: "FLOP", tokenDecimals: -1 },
    { tokenSymbol: "FLOP", tokenDecimals: 256 },
  ]) {
    props(bad);
    const terms = readBlocks(dir, true)[0]!.walletTerms!;
    assert.deepEqual([terms.decimals, terms.unitSource], [null, null]);
  }
  for (const good of [0, 255]) {
    props({ tokenSymbol: "FLOP", tokenDecimals: good });
    const terms = readBlocks(dir, true)[0]!.walletTerms!;
    assert.equal(terms.decimals, good);
    assert.equal(terms.unitSource, "properties/tape.jsonl seq 0");
  }
});

test("reports null missing-metadata and wrong-length multipliers and flags wallet parent mismatches", () => {
  const nullMult = copyBundle(openBundle);
  copiedAnswer(nullMult, "parent-metadata", 2, () => null);
  const nullTerms = readBlocks(nullMult, true)[0]!.walletTerms!;
  assert.deepEqual([nullTerms.multiplier.raw, nullTerms.multiplier.reason], [null, "null multiplier read"]);

  const noExactMeta = copyBundle(openBundle);
  const pmCalls = fixtureCalls(noExactMeta, "parent-metadata");
  const blkCalls = fixtureCalls(noExactMeta, "block");
  const blockHash = blkCalls[0]!.params[0];
  fixtureRun(noExactMeta, "parent-metadata", pmCalls.map((c) =>
    c.method === "state_getMetadata" ? { ...c, params: [blockHash] } : c,
  ));
  fixtureRun(noExactMeta, "block", blkCalls.map((c) =>
    c.method === "state_getRuntimeVersion" ? c : c,
  ).concat(pmCalls.filter((c) => c.method === "state_getRuntimeVersion").map((c) => ({ ...c, params: [blockHash] }))));
  const noMetaTerms = readBlocks(noExactMeta, true)[0]!.walletTerms!;
  assert.deepEqual([noMetaTerms.multiplier.raw, noMetaTerms.multiplier.reason], [null, "no exact-parent metadata"]);

  const shortMult = copyBundle(openBundle);
  copiedAnswer(shortMult, "parent-metadata", 2, () => "0x01");
  const shortTerms = readBlocks(shortMult, true)[0]!.walletTerms!;
  assert.deepEqual([shortTerms.multiplier.raw, shortTerms.multiplier.reason], [null, "multiplier needs exactly 16 recorded bytes"]);

  const badAnchor = copyBundle(openBundle);
  copiedAnswer(badAnchor, "anchor", 3, () => "0x" + "11".repeat(32));
  assert.throws(() => readBlocks(badAnchor, true), /; wallet path UNKNOWN/);
});

const obsRoot = new URL("..", import.meta.url).pathname.replace(/\/$/, "");
const noteRecordingsPath = new URL("../scripts/note-recordings.mjs", import.meta.url).pathname;
const replayNotePath = new URL("../scripts/replay-1014049-note.mjs", import.meta.url).pathname;
const distRecordingPath = new URL("../dist/recording.js", import.meta.url).pathname;
const distFilesPath = new URL("../dist/files.js", import.meta.url).pathname;
const distScaleBlockPath = new URL("../dist/scale/block.js", import.meta.url).pathname;
const distFeeLevelPath = new URL("../dist/fee-level.js", import.meta.url).pathname;

type NoteCall = { method: string; params: unknown[]; value: unknown; seq: number; tape: string; answer?: { result: unknown } };
type EvidenceStore = { files: Map<string, Buffer>; runs: Map<string, NoteCall[]> };
let cachedEvidenceStore: EvidenceStore | null = null;
function loadEvidenceStore(): EvidenceStore {
  if (cachedEvidenceStore) return cachedEvidenceStore;
  const real = readEvidence(obsRoot);
  const runs = new Map<string, NoteCall[]>();
  cachedEvidenceStore = {
    files: new Map(real.files),
    runs,
  };
  const origRun = real.run;
  // Populate lazily via a wrapper stored on first use.
  void origRun;
  const wrapped = (base: string, stage: string, directory: string) => {
    const key = `${base}\0${stage}\0${directory}`;
    let hit = runs.get(key);
    if (!hit) {
      hit = real.run(base, stage, directory) as NoteCall[];
      runs.set(key, hit);
    }
    return structuredClone(hit);
  };
  cachedRunReader = wrapped;
  return cachedEvidenceStore;
}
let cachedRunReader: ((base: string, stage: string, directory: string) => NoteCall[]) | null = null;
function getCachedEvidence() {
  const store = loadEvidenceStore();
  return {
    files: new Map(store.files),
    run: cachedRunReader!,
  };
}

const cachedDecodedEvents = new Map<string, unknown>();
const cachedFeeLevels = new Map<string, unknown>();
const bufDigestCache = new WeakMap<Uint8Array, string>();
function bytesDigest(bytes: unknown): string {
  if (!(bytes instanceof Uint8Array)) return String(bytes);
  let hit = bufDigestCache.get(bytes);
  if (!hit) {
    hit = createHash("sha256").update(bytes).digest("hex");
    bufDigestCache.set(bytes, hit);
  }
  return hit;
}
function cachedFeeLevel(dir: string, orig: (d: string) => unknown) {
  let hit = cachedFeeLevels.get(dir);
  if (hit === undefined) {
    hit = orig(dir);
    cachedFeeLevels.set(dir, hit);
  }
  return structuredClone(hit);
}

async function runNoteReplayProcess(
  args: string[],
  hooks?: {
    files?: (files: Map<string, Buffer>) => void;
    bytes?: (path: string, buf: Buffer, orig: (p: string) => Buffer) => Buffer;
    run?: (base: string, stage: string, directory: string, orig: (b: string, s: string, d: string) => NoteCall[]) => NoteCall[];
    mockModules?: () => void;
    unmockModules?: () => void;
  },
) {
  const prevArgv = process.argv;
  const prevExitCode = process.exitCode;
  let stdout = "";
  let stderr = "";
  const outSpy = vi.spyOn(process.stdout, "write").mockImplementation((chunk: unknown) => {
    stdout += String(chunk);
    return true;
  });
  const errSpy = vi.spyOn(process.stderr, "write").mockImplementation((chunk: unknown) => {
    stderr += String(chunk);
    return true;
  });
  try {
    const base = getCachedEvidence();
    const files = new Map(base.files);
    if (hooks?.files) hooks.files(files);
    const origBytes = (p: string) => {
      if (!files.has(p)) throw Error(p + ": missing from inventory");
      return Buffer.from(files.get(p)!);
    };
    const origRun = base.run;
    vi.doMock(noteRecordingsPath, async (origMod) => {
      const mod = await origMod<Record<string, unknown>>();
      return {
        ...mod,
        readEvidence: () => ({
          files,
          bytes: (p: string) => {
            const buf = origBytes(p);
            return hooks?.bytes ? hooks.bytes(p, buf, origBytes) : buf;
          },
          run: (b: string, s: string, d: string) => (hooks?.run ? hooks.run(b, s, d, origRun) : origRun(b, s, d)),
        }),
      };
    });
    vi.doMock(distScaleBlockPath, async (origMod) => {
      const mod = await origMod<typeof import("../src/scale/block.js")>();
      return {
        ...mod,
        decodeBlockEvents: (input: Parameters<typeof mod.decodeBlockEvents>[0]) => {
          const rec = input as unknown as Record<string, unknown>;
          const key = [
            String(rec.specName ?? ""),
            String(rec.specVersion ?? ""),
            String(rec.genesisHash ?? ""),
            bytesDigest(rec.metadata),
            bytesDigest(rec.lastRuntimeUpgrade),
            bytesDigest(rec.events),
            String(rec.shapeText ?? ""),
          ].join("\0");
          let hit = cachedDecodedEvents.get(key);
          if (hit === undefined) {
            hit = mod.decodeBlockEvents(input);
            cachedDecodedEvents.set(key, hit);
          }
          return structuredClone(hit) as ReturnType<typeof mod.decodeBlockEvents>;
        },
      };
    });
    vi.doMock(distFeeLevelPath, async (origMod) => {
      const mod = await origMod<typeof import("../src/fee-level.js")>();
      return {
        ...mod,
        feeLevel: (dir: string) => cachedFeeLevel(dir, mod.feeLevel) as ReturnType<typeof mod.feeLevel>,
      };
    });
    hooks?.mockModules?.();
    process.argv = [prevArgv[0]!, replayNotePath, ...args];
    process.exitCode = undefined;
    vi.resetModules();
    await import(/* @vite-ignore */ `${replayNotePath}?t=${Date.now()}-${Math.random()}`);
    return { stdout, stderr, exitCode: process.exitCode ?? 0 };
  } finally {
    process.argv = prevArgv;
    process.exitCode = prevExitCode;
    outSpy.mockRestore();
    errSpy.mockRestore();
    hooks?.unmockModules?.();
    vi.doUnmock(noteRecordingsPath);
    vi.doUnmock(distScaleBlockPath);
    vi.doUnmock(distFeeLevelPath);
    vi.resetModules();
  }
}

function syntheticFeeBlocks() {
  const ok = (index: number, phase: number, pallet: string, event: string, fields: Record<string, unknown> = {}) => ({
    index, phase: { variant: "ApplyExtrinsic", fields: phase }, pallet, event, fields,
  });
  const payer = "0x" + "11".repeat(32);
  const feeGroup = (ext: number, domain: Array<[string, string]>, actual = "100", tip = "5", withdraw?: [string, string]) => {
    const out = domain.map(([p, e], i) => ok(ext * 10 + i, ext, p, e, {}));
    if (withdraw) {
      out.push(ok(ext * 10 + 6, ext, "Balances", "Withdraw", { who: payer, amount: withdraw[0] }));
      out.push(ok(ext * 10 + 7, ext, "Balances", "Deposit", { who: payer, amount: withdraw[1] }));
    }
    out.push(ok(ext * 10 + 8, ext, "TransactionPayment", "TransactionFeePaid", { who: payer, actual_fee: actual, tip }));
    out.push(ok(ext * 10 + 9, ext, "System", "ExtrinsicSuccess", {}));
    return out;
  };
  const makeSide = (side: "before" | "after", height: number) => ({
    height,
    hash: "0x" + (side === "before" ? "aa" : "bb").repeat(32),
    side,
    callCount: 10,
    source: `${side}/tape.jsonl`,
    seq: 1,
    events: [
      ...feeGroup(0, [["ComputeChannel", "ChannelOpened"], ["ComputeChannel", "CalibrationSnapshotted"]]),
      ...feeGroup(1, [["ComputeChannel", "TimedOutRefunded"]]),
      ...feeGroup(2, [["ComputeChannel", "ValidatorFeeAccrued"], ["ComputeChannel", "AuditFeeEarmarked"], ["ComputeChannel", "Settled"]]),
      ...feeGroup(3, [["DaRegistry", "BlobRegistered"], ["ComputeChannel", "SessionEvidenceRegistered"]], "100", "5", ["150", "50"]),
      ...feeGroup(4, [["Balances", "Transfer"]]),
    ],
  });
  return [makeSide("before", 10), makeSide("after", 20)];
}

test("refuses note evidence byte reads for paths absent from the verified inventory", () => {
  const evidence = readEvidence(obsRoot);
  assert.throws(
    () => evidence.bytes("fixtures/testnet-1014049-note/not-in-manifest.json"),
    /missing from inventory/,
  );
});

test("classifies session evidence fees only when paired with a blob registration", () => {
  const blocks = syntheticFeeBlocks();
  blocks[0]!.events.push(
    { index: 90, phase: { variant: "ApplyExtrinsic", fields: 5 }, pallet: "ComputeChannel", event: "ChannelClosed", fields: {} },
    { index: 91, phase: { variant: "ApplyExtrinsic", fields: 5 }, pallet: "ComputeChannel", event: "SessionEvidenceRegistered", fields: {} },
    { index: 92, phase: { variant: "ApplyExtrinsic", fields: 5 }, pallet: "TransactionPayment", event: "TransactionFeePaid", fields: { who: "0x" + "11".repeat(32), actual_fee: "999", tip: "0" } },
    { index: 93, phase: { variant: "ApplyExtrinsic", fields: 5 }, pallet: "System", event: "ExtrinsicSuccess", fields: {} },
  );
  const report = analyzeFees(blocks);
  assert.equal(report.evidence.before.count, 1);
  assert.equal((report.fees as unknown as Record<string, { before: { actualFee: { raw: string } } }>).evidence!.before.actualFee.raw, "100");
});

test("enforces call-count bounds failed-extrinsic skipping unique fee events and tip bounds in note fees", () => {
  const outOfRange = syntheticFeeBlocks();
  outOfRange[0]!.events[0]!.phase = { variant: "ApplyExtrinsic", fields: outOfRange[0]!.callCount };
  assert.throws(() => analyzeFees(outOfRange), /invalid ApplyExtrinsic index/);

  const failedSkipped = syntheticFeeBlocks();
  failedSkipped[0]!.events.push(
    { index: 90, phase: { variant: "ApplyExtrinsic", fields: 5 }, pallet: "ComputeChannel", event: "ChannelOpened", fields: {} },
    { index: 91, phase: { variant: "ApplyExtrinsic", fields: 5 }, pallet: "ComputeChannel", event: "CalibrationSnapshotted", fields: {} },
    { index: 92, phase: { variant: "ApplyExtrinsic", fields: 5 }, pallet: "System", event: "ExtrinsicFailed", fields: {} },
  );
  assert.equal((analyzeFees(failedSkipped).fees as unknown as Record<string, { before: { actualFee: { raw: string } } }>).opened!.before.actualFee.raw, "100");

  const dupFee = syntheticFeeBlocks();
  const feeEv = dupFee[0]!.events.find((e) => e.event === "TransactionFeePaid" && e.phase.fields === 0)!;
  dupFee[0]!.events.push({ ...feeEv, index: 99 });
  assert.throws(() => analyzeFees(dupFee), /expected one fee event/);

  const noSuccess = syntheticFeeBlocks();
  noSuccess[0]!.events = noSuccess[0]!.events.filter((e) => !(e.event === "ExtrinsicSuccess" && e.phase.fields === 0));
  assert.throws(() => analyzeFees(noSuccess), /expected one successful outcome/);

  const badTip = syntheticFeeBlocks();
  badTip[0]!.events.find((e) => e.event === "TransactionFeePaid" && e.phase.fields === 0)!.fields.tip = "101";
  assert.throws(() => analyzeFees(badTip), /fee below tip/);
});

test("requires net payer withdrawal to match actual fee in note fee analysis", () => {
  const mismatch = syntheticFeeBlocks();
  mismatch[0]!.events.find((e) => e.pallet === "Balances" && e.event === "Deposit" && e.phase.fields === 3 && e.fields.amount === "50")!.fields.amount = "49";
  assert.throws(() => analyzeFees(mismatch), /withdrawal minus refund differs from fee/);
});

test("refuses note fee analysis when any required kind lacks a before or after example", () => {
  const missingPair = syntheticFeeBlocks();
  missingPair[1]!.events = missingPair[1]!.events.filter((e) => e.phase.fields !== 4);
  assert.throws(() => analyzeFees(missingPair), /no matching successful before\/after pair for transfer/);
});

test("checks metadata digests on-disk reviewed shapes and decoded event status during note replay", async () => {
  const badMeta = await runNoteReplayProcess(["switch"], {
    bytes: (path, buf) => {
      if (path.endsWith("metadata.scale")) {
        const copy = Buffer.from(buf);
        copy[copy.length - 1] = (copy[copy.length - 1] ?? 0) ^ 0xff;
        return copy;
      }
      return buf;
    },
  });
  assert.equal(badMeta.exitCode, 1);
  assert.match(badMeta.stderr, /unreviewed metadata/);

  const badShape = await runNoteReplayProcess(["switch"], {
    mockModules: () => {
      vi.doMock(distFilesPath, async (origMod) => {
        const mod = await origMod<typeof import("../src/files.js")>();
        return {
          ...mod,
          readRegularFile: (p: string) => {
            const raw = mod.readRegularFile(p);
            return p.endsWith("shapes/flop-testnet-1014049.json") ? Buffer.from("{}\n") : raw;
          },
        };
      });
    },
    unmockModules: () => vi.doUnmock(distFilesPath),
  });
  assert.equal(badShape.exitCode, 1);
  assert.match(badShape.stderr, /reviewed shape mismatch/);

  const badDecode = await runNoteReplayProcess(["switch"], {
    mockModules: () => {
      vi.doMock(distScaleBlockPath, async (origMod) => {
        const mod = await origMod<typeof import("../src/scale/block.js")>();
        return {
          ...mod,
          decodeBlockEvents: () => ({ decoded: false, refused: "corrupt event bytes" }),
        };
      });
    },
    unmockModules: () => vi.doUnmock(distScaleBlockPath),
  });
  assert.equal(badDecode.exitCode, 1);
  assert.match(badDecode.stderr, /corrupt event bytes/);
}, 60000);

test("prints each named note-replay section and refuses unknown CLI selectors", async () => {
  const switchRes = await runNoteReplayProcess(["switch"]);
  assert.equal(switchRes.exitCode, 0);
  const sw = JSON.parse(switchRes.stdout);
  assert.ok(sw.carrier && sw.firstNew);

  const metaRes = await runNoteReplayProcess(["metadata"]);
  assert.equal(metaRes.exitCode, 0);
  const md = JSON.parse(metaRes.stdout);
  assert.ok(md.before && md.after && Array.isArray(md.changes));

  const sampleRes = await runNoteReplayProcess(["sample"]);
  assert.equal(sampleRes.exitCode, 0);
  const sm = JSON.parse(sampleRes.stdout);
  assert.equal(sm.symbol, "FLOP");

  const evRes = await runNoteReplayProcess(["evidence"]);
  assert.equal(evRes.exitCode, 0);
  assert.ok(JSON.parse(evRes.stdout).before);

  const multRes = await runNoteReplayProcess(["multipliers"]);
  assert.equal(multRes.exitCode, 0);
  assert.equal(JSON.parse(multRes.stdout).length, 5);

  const feeRes = await runNoteReplayProcess(["fee", "opened"]);
  assert.equal(feeRes.exitCode, 0);
  assert.ok(JSON.parse(feeRes.stdout).before && JSON.parse(feeRes.stdout).after);

  const badRes = await runNoteReplayProcess(["unknown-section"]);
  assert.equal(badRes.exitCode, 1);
  assert.match(badRes.stderr, /usage: node scripts\/replay-1014049-note\.mjs/);
}, 60000);

test("refuses unusable wrong-endpoint and partially failed note recordings", async () => {
  let judged: Record<string, unknown> = {};
  vi.doMock(distRecordingPath, async (origMod) => {
    const mod = await origMod<Record<string, unknown>>();
    return { ...mod, judgeRecording: () => judged };
  });
  try {
    vi.resetModules();
    const { readEvidence: mockedRead } = await import(/* @vite-ignore */ `${noteRecordingsPath}?m=${Date.now()}`);
    const ev = mockedRead(obsRoot);

    judged = { usable: false, refused: ["tampered tape"], run: { endpoint: "rpc wss://testnet.flop.network", calls: { failed: 0 } } };
    assert.throws(() => ev.run("fixtures/testnet-1014049-note/fees", "anchor", "fixtures/testnet-1014049-note/fees/anchor"), /tampered tape/);

    judged = { usable: true, refused: [], run: { endpoint: "rpc wss://wrong.example", calls: { failed: 0 } } };
    assert.throws(() => ev.run("fixtures/testnet-1014049-note/fees", "anchor", "fixtures/testnet-1014049-note/fees/anchor"), /incomplete testnet recording/);

    judged = { usable: true, refused: [], run: { endpoint: "rpc wss://testnet.flop.network", calls: { failed: 1 } } };
    assert.throws(() => ev.run("fixtures/testnet-1014049-note/fees", "anchor", "fixtures/testnet-1014049-note/fees/anchor"), /incomplete testnet recording/);
  } finally {
    vi.doUnmock(distRecordingPath);
    vi.resetModules();
  }
});

test("enforces unique RPC answers valid hex bytes and reviewed runtimes in note replay", async () => {
  const dup = await runNoteReplayProcess(["switch"], {
    run: (b, s, d, orig) => {
      const calls = orig(b, s, d);
      return d.endsWith("fees/anchor") ? [...calls, calls[0]!] : calls;
    },
  });
  assert.equal(dup.exitCode, 1);
  assert.match(dup.stderr, /expected one chain_getBlockHash/);

  const badHex = await runNoteReplayProcess(["switch"], {
    run: (b, s, d, orig) => {
      const calls = orig(b, s, d);
      if (d.endsWith("/p01-h1044045-lru")) calls[0]!.value = "0xzz";
      return calls;
    },
  });
  assert.equal(badHex.exitCode, 1);
  assert.match(badHex.stderr, /invalid hex/);

  const unreviewed = await runNoteReplayProcess(["switch"], {
    run: (b, s, d, orig) => {
      const calls = orig(b, s, d);
      if (d.endsWith("/p01-h1044045-lru")) calls[0]!.value = "0x00";
      return calls;
    },
  });
  assert.equal(unreviewed.exitCode, 1);
  assert.match(unreviewed.stderr, /no reviewed runtime/);
}, 60000);

test("requires nineteen adjacent switch probes with a matching post-state runtime", async () => {
  const missingProbe = await runNoteReplayProcess(["switch"], {
    files: (files) => { files.delete("fixtures/testnet-1014049-note/switch/lists/p01-h1044045-hash.json"); },
  });
  assert.equal(missingProbe.exitCode, 1);
  assert.match(missingProbe.stderr, /incomplete or ambiguous transition/);

  const nonAdjacent = await runNoteReplayProcess(["switch"], {
    files: (files) => {
      const listKey = "fixtures/testnet-1014049-note/switch/lists/p19-h1024893-hash.json";
      const buf = files.get(listKey)!;
      files.delete(listKey);
      files.set("fixtures/testnet-1014049-note/switch/lists/p19-h1024894-hash.json", buf);
    },
    run: (b, s, d, orig) => {
      if (s === "p19-h1024894-hash") {
        const calls = orig(b, "p19-h1024893-hash", "fixtures/testnet-1014049-note/switch/probes/p19-h1024893-hash");
        calls[0]!.params = [1024894];
        return calls;
      }
      if (s === "p19-h1024894-lru") {
        return orig(b, "p19-h1024893-lru", "fixtures/testnet-1014049-note/switch/probes/p19-h1024893-lru");
      }
      return orig(b, s, d);
    },
  });
  assert.equal(nonAdjacent.exitCode, 1);
  assert.match(nonAdjacent.stderr, /do not bound adjacent blocks/);

  const badRtv = await runNoteReplayProcess(["switch"], {
    run: (b, s, d, orig) => {
      const calls = orig(b, s, d);
      if (s === "corroborate-h1024892-rtv") (calls[0]!.value as { specVersion: number }).specVersion = 1;
      return calls;
    },
  });
  assert.equal(badRtv.exitCode, 1);
  assert.match(badRtv.stderr, /post-state version disagrees/);
}, 60000);

test("verifies carrier headers fee levels first-block parent linkage and lifecycle anchors in note multipliers", async () => {
  const badCarrier = await runNoteReplayProcess(["multipliers"], {
    run: (b, s, d, orig) => {
      const calls = orig(b, s, d);
      if (b.endsWith("bundles/fixed-1024892") && s === "header-events") {
        const hdr = calls.find((c) => c.method === "chain_getHeader")!;
        (hdr.value as { number: string }).number = "0x1";
      }
      return calls;
    },
  });
  assert.equal(badCarrier.exitCode, 1);
  assert.match(badCarrier.stderr, /carrier header disagrees with switch/);

  const badFirstLevel = await runNoteReplayProcess(["multipliers"], {
    mockModules: () => {
      vi.doMock(distFeeLevelPath, async (origMod) => {
        const mod = await origMod<typeof import("../src/fee-level.js")>();
        return {
          ...mod,
          feeLevel: (dir: string) => {
            const rep = cachedFeeLevel(dir, mod.feeLevel) as ReturnType<typeof mod.feeLevel>;
            return dir.endsWith("fixed-1024893") ? { ...rep, height: 1 } : rep;
          },
        };
      });
    },
    unmockModules: () => vi.doUnmock(distFeeLevelPath),
  });
  assert.equal(badFirstLevel.exitCode, 1);
  assert.match(badFirstLevel.stderr, /unexpected block height or executing runtime/);

  const badFirstParent = await runNoteReplayProcess(["multipliers"], {
    mockModules: () => {
      vi.doMock(distFeeLevelPath, async (origMod) => {
        const mod = await origMod<typeof import("../src/fee-level.js")>();
        return {
          ...mod,
          feeLevel: (dir: string) => {
            const rep = cachedFeeLevel(dir, mod.feeLevel) as ReturnType<typeof mod.feeLevel>;
            return dir.endsWith("fixed-1024893") ? { ...rep, block: "0x" + "11".repeat(32) } : rep;
          },
        };
      });
    },
    unmockModules: () => vi.doUnmock(distFeeLevelPath),
  });
  assert.equal(badFirstParent.exitCode, 1);
  assert.match(badFirstParent.stderr, /first new block does not extend the recorded carrier/);

  const badLifecycle = await runNoteReplayProcess(["multipliers"], {
    mockModules: () => {
      vi.doMock(distFeeLevelPath, async (origMod) => {
        const mod = await origMod<typeof import("../src/fee-level.js")>();
        return {
          ...mod,
          feeLevel: (dir: string) => {
            const rep = cachedFeeLevel(dir, mod.feeLevel) as ReturnType<typeof mod.feeLevel>;
            return dir.endsWith("timeout-1064137") ? { ...rep, multiplier: "0 (changed)" } : rep;
          },
        };
      });
    },
    unmockModules: () => vi.doUnmock(distFeeLevelPath),
  });
  assert.equal(badLifecycle.exitCode, 1);
  assert.match(badLifecycle.stderr, /lifecycle bundles disagree on the recorded chain or multiplier/);
}, 60000);

test("enforces genesis agreement native token units and head runtime in note replay", async () => {
  const badGenesis = await runNoteReplayProcess(["switch"], {
    run: (b, s, d, orig) => {
      const calls = orig(b, s, d);
      if (d.endsWith("fees/runs/anchor") || d.endsWith("fees/anchor")) {
        const g = calls.find((c) => c.method === "chain_getBlockHash" && c.params[0] === 0);
        if (g) g.value = "0x" + "99".repeat(32);
      }
      return calls;
    },
  });
  assert.equal(badGenesis.exitCode, 1);
  assert.match(badGenesis.stderr, /anchor genesis mismatch/);

  const badUnits = await runNoteReplayProcess(["switch"], {
    run: (b, s, d, orig) => {
      const calls = orig(b, s, d);
      if (b.endsWith("testnet-1014039-run1") && s === "anchor") {
        const prop = calls.find((c) => c.method === "system_properties")!;
        (prop.value as { tokenDecimals: number; tokenSymbol: string }).tokenDecimals = 12;
      }
      return calls;
    },
  });
  assert.equal(badUnits.exitCode, 1);
  assert.match(badUnits.stderr, /unexpected native unit/);

  const wrongHeadSpec = await runNoteReplayProcess(["switch"], {
    run: (b, s, d, orig) => {
      const calls = orig(b, s, d);
      if (b.endsWith("fees") && s === "head") {
        const oldBlock = orig("fixtures/payment-755675-with-channel", "block", "fixtures/payment-755675-with-channel/runs/block");
        const headLru = calls.find((c) => c.method === "state_getStorage")!;
        const oldLru = oldBlock.find((c) => c.method === "state_getStorage" && c.params[0] === headLru.params[0])!;
        headLru.value = oldLru.value;
        const headMd = calls.find((c) => c.method === "state_getMetadata")!;
        headMd.value = "0x" + readEvidence(obsRoot).bytes("fixtures/testnet-1014047-candidate/metadata.scale").toString("hex");
      }
      return calls;
    },
  });
  assert.equal(wrongHeadSpec.exitCode, 1);
  assert.match(wrongHeadSpec.stderr, /head metadata does not match the switch/);
}, 60000);

test("verifies before-block headers executing runtimes and extrinsic counts in note replay", async () => {
  const badBeforeHeader = await runNoteReplayProcess(["sample"], {
    run: (b, s, d, orig) => {
      const calls = orig(b, s, d);
      if (b.endsWith("payment-755675-with-channel") && s === "block") {
        const hdr = calls.find((c) => c.method === "chain_getHeader")!;
        (hdr.value as { number: string }).number = "0x1";
      }
      return calls;
    },
  });
  assert.equal(badBeforeHeader.exitCode, 1);
  assert.match(badBeforeHeader.stderr, /before block height or header mismatch/);

  const badBeforeRtv = await runNoteReplayProcess(["sample"], {
    run: (b, s, d, orig) => {
      const calls = orig(b, s, d);
      if (b.endsWith("payment-755675-with-channel") && s === "block") {
        const rtv = calls.find((c) => c.method === "state_getRuntimeVersion")!;
        (rtv.value as { specVersion: number }).specVersion = 1;
      }
      return calls;
    },
  });
  assert.equal(badBeforeRtv.exitCode, 1);
  assert.match(badBeforeRtv.stderr, /before runtime mismatch/);

  const emptyExtrinsics = await runNoteReplayProcess(["sample"], {
    run: (b, s, d, orig) => {
      const calls = orig(b, s, d);
      if (b.endsWith("payment-755675-with-channel") && s === "block") {
        const blk = calls.find((c) => c.method === "chain_getBlock")!;
        (blk.value as { block: { extrinsics: unknown[] } }).block.extrinsics = [];
      }
      return calls;
    },
  });
  assert.equal(emptyExtrinsics.exitCode, 1);
  assert.match(emptyExtrinsics.stderr, /invalid ApplyExtrinsic index/);
}, 60000);

test("enforces after-window batch completeness hash anchoring code-update absence and switch order", async () => {
  const incompleteBatch = await runNoteReplayProcess(["sample"], {
    run: (b, s, d, orig) => {
      const calls = orig(b, s, d);
      return s === "batch-001-hashes" ? calls.slice(0, 15) : calls;
    },
  });
  assert.equal(incompleteBatch.exitCode, 1);
  assert.match(incompleteBatch.stderr, /incomplete batch/);

  const mismatchHash = await runNoteReplayProcess(["sample"], {
    run: (b, s, d, orig) => {
      const calls = orig(b, s, d);
      if (s === "batch-001-hashes") calls[0]!.value = "0x" + "11".repeat(32);
      return calls;
    },
  });
  assert.equal(mismatchHash.exitCode, 1);
  assert.match(mismatchHash.stderr, /duplicate or mismatched hash/);

  const codeUpdated = await runNoteReplayProcess(["sample"], {
    mockModules: () => {
      vi.doMock(distScaleBlockPath, async (origMod) => {
        const mod = await origMod<typeof import("../src/scale/block.js")>();
        let injected = false;
        return {
          ...mod,
          decodeBlockEvents: (input: Parameters<typeof mod.decodeBlockEvents>[0]) => {
            const res = mod.decodeBlockEvents(input);
            if (!res.decoded || injected) return res;
            if (input.specVersion === 1014049 && res.events.length > 0) {
              injected = true;
              return { ...res, events: [...res.events, { ...res.events[0]!, pallet: "System", event: "CodeUpdated" }] };
            }
            return res;
          },
        };
      });
    },
    unmockModules: () => vi.doUnmock(distScaleBlockPath),
  });
  assert.equal(codeUpdated.exitCode, 1);
  assert.match(codeUpdated.stderr, /cannot use the head runtime across a code update/);

  let topHeight = 0;
  const shiftDelta = 1044269 - 1024893;
  const earlySample = await runNoteReplayProcess(["sample"], {
    run: (b, s, d, orig) => {
      const calls = orig(b, s, d);
      if (b.endsWith("fees") && s === "head") {
        const hdr = calls.find((c) => c.method === "chain_getHeader")!;
        topHeight = Number((hdr.value as { number: string }).number);
        (hdr.value as { number: string }).number = "0x" + (topHeight - shiftDelta).toString(16);
      }
      if (/^batch-\d+-hashes$/.test(s)) {
        for (const c of calls) c.params = [Number(c.params[0]) - shiftDelta];
      }
      return calls;
    },
  });
  assert.equal(earlySample.exitCode, 1);
  assert.match(earlySample.stderr, /later sample precedes the switch/);
}, 60000);

const obsPkg = resolve(new URL("..", import.meta.url).pathname);
const driftAllMatchDir = new URL("../fixtures/drift-all-match", import.meta.url).pathname;
const statusHealthyDir = new URL("../fixtures/status-healthy", import.meta.url).pathname;
const paramsExcerptFile = new URL("../fixtures/params/flop-protocol-params.excerpt.yaml", import.meta.url).pathname;

test("drift forwards --spec to driftFor as spec_source", async () => {
  const dir = mkdtempSync(join(tmpdir(), "obs-drift-spec-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const spec = join(dir, "spec.yaml");
  copyFileSync(paramsExcerptFile, spec);
  const r = await cli("drift", "--fixtures", driftAllMatchDir, "--spec", spec);
  assert.deepEqual(r.exits, []);
  assert.equal(r.err, "");
  assert.equal(JSON.parse(r.out).spec_source, relative(obsPkg, resolve(spec)));
});

test("snapshot records --source-sha in pin.source_sha", async () => {
  const dir = mkdtempSync(join(tmpdir(), "obs-snap-sha-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const r = await cli("snapshot", "--status", statusHealthyDir, "--out", dir, "--source-sha", "abc123");
  assert.deepEqual(r.exits, []);
  assert.equal(r.err, "");
  assert.equal(JSON.parse(r.out).pin.source_sha, "abc123");
});

test("status refuses --now without a time zone", async () => {
  const r = await cli("status", "--fixtures", statusHealthyDir, "--now", "2026-11-09T23:47:53");
  assert.equal(r.exits[0], 2);
  assert.match(r.err.split("\n")[0]!, /--now must be an ISO 8601 time with a zone/);
});

test("status refuses meta.json now without a time zone", async () => {
  const copy = mkdtempSync(join(tmpdir(), "obs-meta-now-"));
  onTestFinished(() => rmSync(copy, { recursive: true, force: true }));
  cpSync(statusHealthyDir, copy, { recursive: true });
  const metaFile = join(copy, "meta.json");
  const meta = JSON.parse(readFileSync(metaFile, "utf8")) as Record<string, unknown>;
  meta.now = "2026-11-09T23:47:53";
  writeFileSync(metaFile, JSON.stringify(meta, null, 2) + "\n");
  const r = await cli("status", "--fixtures", copy);
  assert.equal(r.exits[0], 2);
  assert.match(r.err.split("\n")[0]!, /meta.json now must be an ISO 8601 time with a zone/);
});

function endpointFixture(name: string) {
  return fileURLToPath(new URL("./fixtures/endpoint-ad/" + name + ".json", import.meta.url));
}

async function endpointChecks(endpoint: string, ad?: string, proof?: string, genesis = "genesis") {
  const args = ["verify-endpoint-ad", "--offer", endpointFixture("offer"), "--endpoint", endpoint,
    "--genesis", endpointFixture(genesis)];
  if (ad) args.push("--ad", endpointFixture(ad));
  if (proof) args.push("--proof", endpointFixture(proof));
  const result = await cli(...args);
  assert.deepEqual(result.exits, [], result.err);
  assert.equal(result.err, "");
  const checks: { name: string; result: string; why: string }[] = JSON.parse(result.out).checks;
  assert.deepEqual(checks.map(row => row.name), [
    "ad_signature", "ad_account", "target_genesis", "freshness", "https_origin_match", "authenticated_origin",
    "enclave_key_offer", "model_hash_offer", "enclave_key_registry", "model_hash_registry", "recorded_proof_parse",
    "proof_signature", "endpoint_challenge", "offer_signature", "current_calibration", "current_capacity",
  ]);
  function check(name: string) {
    const matches = checks.filter(row => row.name === name);
    assert.equal(matches.length, 1, name);
    return matches[0]!;
  }
  return check;
}

test("matching origins and zero signatures prove spelling only", async () => {
  const check = await endpointChecks("https://example.invalid", "ad", "proof");
  assert.equal(check("https_origin_match").result, "pass");
  assert.equal(check("https_origin_match").why, "string equality only");
  for (const name of ["ad_account", "target_genesis", "enclave_key_offer"]) assert.equal(check(name).result, "pass", name);
  assert.equal(check("recorded_proof_parse").result, "pass");
  assert.equal(check("recorded_proof_parse").why, "parsed the published fields");
  for (const name of ["authenticated_origin", "ad_signature", "proof_signature",
    "offer_signature", "endpoint_challenge", "current_calibration", "current_capacity", "model_hash_offer", "model_hash_registry", "enclave_key_registry", "freshness"] as const) {
    assert.equal(check(name).result, "UNKNOWN", name);
  }
});

for (const [endpoint, ad, proof, parsed] of [
  ["https://other.example", "ad", "proof", "pass"],
  ["https://example.invalid", undefined, "proof", "pass"],
  ["https://example.invalid", "ad", undefined, "UNKNOWN"],
  ["https://example.invalid", "ad", "short-challenge", "UNKNOWN"],
  ["https://example.invalid", "ad", "missing-signature", "UNKNOWN"],
  ["https://example.invalid", "ad", "backend-proof", "pass"],
  ["https://example.invalid", "ad", "malformed-backend", "UNKNOWN"],
] as const) {
  test(`fresh challenge stays unknown with ${endpoint}, ${ad}, ${proof}`, async () => {
    const check = await endpointChecks(endpoint, ad, proof);
    assert.equal(check("recorded_proof_parse").result, parsed);
    assert.equal(check("endpoint_challenge").result, "UNKNOWN");
  });
}

for (const [file, changed] of [["other-account", "ad_account"], ["other-genesis", "target_genesis"],
  ["other-enclave", "enclave_key_offer"]] as const) {
  test(`isolates the ${changed} mismatch`, async () => {
    const check = await endpointChecks("https://example.invalid", file, "proof");
    for (const name of ["ad_account", "target_genesis", "enclave_key_offer", "https_origin_match"] as const) {
      assert.equal(check(name).result, name === changed ? "fail" : "pass", name);
    }
  });
}
for (const endpoint of ["https://different.invalid", "http://127.0.0.1:8645", "https://example.invalid/"] as const) {
  test(`keeps origin authentication unknown for ${endpoint}`, async () => {
    const check = await endpointChecks(endpoint, "ad");
    assert.equal(check("https_origin_match").result, "fail");
    assert.equal(check("authenticated_origin").result, "UNKNOWN");
    assert.equal((await endpointChecks(endpoint))("https_origin_match").result, "UNKNOWN");
  });
}

test("keeps the existing runtime dependency set", () => {
  const manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  assert.deepEqual(Object.keys(manifest.dependencies), ["yaml"]);
  const source = readFileSync(new URL("../src/endpoint-ad.ts", import.meta.url), "utf8");
  assert.doesNotMatch(source, /@flop-labs|miner-admission|signMinerEndpointAd|signSessionInfo|signSessionOffer|channelSessionAuth|fetchSessionInfo/);
});

test("requires an offer and a candidate endpoint", async () => {
  for (const [missing, args] of [
    ["--endpoint", ["--offer", endpointFixture("offer")]],
    ["--offer", ["--endpoint", "https://example.invalid"]],
  ] as const) {
    const exits: ExitSnapshot[] = [];
    await runCli(["verify-endpoint-ad", ...args], snapshot => exits.push(snapshot));
    assert.deepEqual(exits[0], {
      code: 2, stdout: "", stderr: `flop-observatory: missing ${missing}\n`,
    });
  }
});

test("buyer guidance distinguishes saved comparisons from a funded session", () => {
  const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");
  const heading = "## Before funding a first Testnet inference";
  const section = readme.split(heading + "\n")[1]?.split(/^## /m)[0];
  assert.ok(section, "missing buyer preflight guide");
  assert.match(section, /demonstrated comparison of the complete signed terms before signing/);
  assert.match(section, /paid command is unavailable even if read-only inspection passes/);
  assert.match(section, /node dist\/cli\.js verify-endpoint-ad --help/);
  assert.match(section, /"name": "ad_signature",\s*"result": "UNKNOWN",\s*"why": "signature verification is unavailable"/);
  assert.match(section, /Field equality is not authentication/);
  assert.match(section, /No verified live worked example or demonstrated pre-sign offer-binding procedure is available/);
  assert.match(section, /unverified outside reports/);
  assert.doesNotMatch(section, /^flop .*session run/m);
});

test("saved endpoint read preserves both offers and their ordered evidence", async () => {
  const dir = fileURLToPath(new URL("./fixtures/endpoint-ad/saved-read/", import.meta.url));
  const read = (name: string) => readFileSync(join(dir, name), "utf8");
  type Row = { offer: Record<string, unknown>; venue: unknown; venueVerified: unknown };
  type Page = { data: Row[]; pagination: { total: number; limit: number; offset: number; hasMore: boolean } };
  type Check = { name: string; result: string; why: string };
  const page = JSON.parse(read("mailbox.raw")) as Page;
  const ids = ["001", "002"];
  const nonces = ["11627902052762995414", "11399555686629765144"];
  const expiries = ["1255053", "1254932"];
  const terms = ["feeProfile", "miner", "modelHash", "precision", "enclaveKey", "minEscrow",
    "maxTurns", "maxDuration", "reattestEvery", "capacityHint"];
  assert.equal(page.data.length, 2, "mailbox row loss");
  assert.deepEqual(page.pagination, { total: 2, limit: 3, offset: 0, hasMore: false }, "whole mailbox page");
  assert.deepEqual(readdirSync(dir).filter(n => /^offer(?:-\d+)?\.json$/.test(n)).sort(),
    ids.map(n => "offer-" + n + ".json"), "numbered offer row loss or default offer");
  for (let i = 0; i < ids.length; i++) {
    const row = page.data[i]!;
    assert.equal(row.offer.nonce, nonces[i], "exact nonce decimal string");
    assert.equal(row.offer.expiry, expiries[i], "exact expiry decimal string");
    assert.equal(row.venue, null);
    assert.equal(row.venueVerified, false);
    assert.equal(Object.hasOwn(row.offer, "endpoint"), false);
    assert.equal(Object.hasOwn(row.offer, "price"), false);
    assert.deepEqual(JSON.parse(read("offer-" + ids[i] + ".json")), row, "complete numbered row differs");
  }
  const sameTerms = (rows: Row[]) => rows.length === 2 &&
    terms.every(field => JSON.stringify(rows[0]!.offer[field]) === JSON.stringify(rows[1]!.offer[field]));
  const summary = JSON.parse(read("offers-summary.json"));
  assert.equal(summary.returned_rows, page.data.length, "summary row loss");
  assert.deepEqual(summary.pagination, page.pagination);
  assert.deepEqual(summary.compared_fields, terms);
  assert.equal(summary.buyer_terms_on_returned_rows, sameTerms(page.data) ? "equal" : "different", "buyer terms comparison disagrees");
  assert.equal(summary.buyer_terms_on_returned_rows, "equal", "saved terms are not equal");
  for (const field of terms) {
    const copy = structuredClone(page.data);
    copy[1]!.offer[field] = { changed: true };
    assert.equal(sameTerms(copy), false, "changed buyer term must flip equality: " + field);
  }
  for (const name of ["mailbox", "ad", "proof", "genesis"]) {
    assert.equal(read(name + ".status").trim(), "200", name + " status");
  }
  assert.equal(Buffer.byteLength(read("proof.request")), 81);
  const genesisRequest = JSON.parse(read("genesis.request"));
  assert.equal(genesisRequest.id, 1);
  assert.equal(genesisRequest.method, "chain_getBlockHash");
  assert.deepEqual(genesisRequest.params, [0]);
  const genesis = JSON.parse(read("genesis.raw"));
  assert.equal(Object.hasOwn(genesis, "error"), false);
  assert.match(genesis.result, /^0x[0-9a-f]{64}$/);
  assert.deepEqual(JSON.parse(read("genesis.json")), { genesis_hash: genesis.result.slice(2) }, "genesis is not derived from its own raw response");
  assert.equal(read("ad.json"), read("ad.raw"), "ad copy differs");
  const ad = JSON.parse(read("ad.raw"));
  assert.equal(ad.genesis_hash, genesis.result.slice(2), "independent genesis comparison");
  assert.deepEqual(JSON.parse(read("proof.json")), {
    challenge: JSON.parse(read("proof.request")).challenge,
    proof: JSON.parse(read("proof.raw")),
  }, "proof envelope not derived from request and body");
  const record = JSON.parse(read("record.json"));
  assert.deepEqual(record, { candidate: ad.endpoint, read_at_utc: read("genesis.end").replace(/\n$/, "") });
  assert.equal(record.read_at_utc, "2026-12-11T01:17:15Z");
  assert.equal(read("shown.txt"), "candidate: " + record.candidate + "\nread_at_utc: " + record.read_at_utc + "\n");

  const evidence = JSON.parse(read("signature-evidence.json"));
  assert.equal(evidence.sdk, "0.15.0");
  assert.equal(evidence.genesis, genesis.result);
  assert.deepEqual(evidence.offers, ids.map((_id, i) => ({
    row: i + 1, nonce: nonces[i], expiry: expiries[i], signature: true, changedNonce: false,
    accountMatchesAd: true, enclaveMatchesAd: true, modelMatchesProof: true,
  })), "signature evidence row order and results");
  assert.deepEqual([evidence.ad, evidence.proof, evidence.changedAdTime, evidence.changedChallenge], [true, true, false, false]);
  const sourceDigests: Record<string, string> = {
      "mailbox.status": "c11e3f4837efde2441e23a7b9da02131f53bf59fddeb7147c4ab81afe400460f",
      "ad.status": "c11e3f4837efde2441e23a7b9da02131f53bf59fddeb7147c4ab81afe400460f",
      "proof.status": "c11e3f4837efde2441e23a7b9da02131f53bf59fddeb7147c4ab81afe400460f",
      "genesis.status": "c11e3f4837efde2441e23a7b9da02131f53bf59fddeb7147c4ab81afe400460f",
      "genesis.request": "1297fe4274ba1853e926e7ec9b71fd9f4eee87c1fa2c9e50011e26b18eb0fa9d",
      "genesis.raw": "f2d3db696019cdcaf6ef7fe77e693898460a565d2640a034f2e490dc58cc9d84",
      "mailbox.raw": "88266674be6396e14e0eda8c01e0fd61c66cc7b3352e37b7d63638979fadaca6",
      "ad.raw": "bd8242c765b74aec948cdafb66ef8c7d628867f2377faed4a63bc01888777d8f",
      "proof.raw": "54c03a88a4703204f4ef5bb66529b690094e905c89443c4cd8ecc39ed58b28c1",
      "proof.request": "a0a5d285d76858e705d859ed4fa931d402b89d59d7cbc2ec2023b5743017412e"
  };
  assert.deepEqual(evidence.inputs, sourceDigests, "signature evidence source digests or input names differ");
  for (const [name, digest] of Object.entries(sourceDigests)) {
    assert.equal(createHash("sha256").update(readFileSync(join(dir, name))).digest("hex"), digest,
      "raw capture digest differs: " + name);
  }
  const names = [
    "ad_signature", "ad_account", "target_genesis", "freshness", "https_origin_match", "authenticated_origin",
    "enclave_key_offer", "model_hash_offer", "enclave_key_registry", "model_hash_registry", "recorded_proof_parse",
    "proof_signature", "endpoint_challenge", "offer_signature", "current_calibration", "current_capacity",
  ];
  const unknownReasons: Record<string, string> = {
    ad_signature: "signature verification is unavailable",
    freshness: "issued_at_ms " + ad.issued_at_ms + ", acceptance window unknown",
    authenticated_origin: "authentication is unavailable",
    model_hash_offer: "verified model identity unavailable",
    enclave_key_registry: "registry binding unavailable",
    model_hash_registry: "registry binding unavailable",
    proof_signature: "signature verification is unavailable",
    endpoint_challenge: "a fresh challenge requires separate live contact",
    offer_signature: "offer signature is not checked",
    current_calibration: "this command does not read current calibration",
    current_capacity: "this command does not read current capacity",
  };
  assert.deepEqual(readdirSync(dir).filter(n => /^command-output-\d+\.json$/.test(n)).sort(),
    ids.map(n => "command-output-" + n + ".json"), "command output row loss");
  for (const id of ids) {
    const published = (JSON.parse(read("command-output-" + id + ".json")) as { checks: Check[] }).checks;
    assert.deepEqual(published.map(c => c.name), names, "published verifier order for " + id);
    const run = await runCli(["verify-endpoint-ad", "--offer", join(dir, "offer-" + id + ".json"),
      "--endpoint", record.candidate, "--ad", join(dir, "ad.json"), "--genesis", join(dir, "genesis.json"),
      "--proof", join(dir, "proof.json")]);
    assert.deepEqual(run.exits, [], run.err);
    assert.equal(run.err, "");
    const fresh = (JSON.parse(run.out) as { checks: Check[] }).checks;
    assert.deepEqual(fresh.map(c => c.name), names, "fresh verifier order for " + id);
    assert.deepEqual(published, fresh, "published verifier triples differ for " + id);
    for (const [name, why] of Object.entries(unknownReasons)) {
      assert.deepEqual(fresh.find(c => c.name === name), { name, result: "UNKNOWN", why }, id + " " + name);
    }
    assert.equal(fresh.filter(c => c.result === "UNKNOWN").length, 11);
  }
  const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");
  const section: string | undefined = readme.split("## Saved endpoint read from two offers\n")[1]?.split(/^## /m)[0];
  const note: string | undefined = readme.split("## Saved endpoint evidence (Release 19)\n")[1]?.split(/^## /m)[0];
  assert.ok(section, "missing saved two-offer README section");
  assert.ok(note, "missing saved two-offer release note");
  const displayTexts: string[] = [section, note];
  for (let i = 0; i < nonces.length; i++) {
    for (const text of displayTexts) {
      assert.ok(text.split("\n").some(line => line.includes(nonces[i]!) && line.includes(expiries[i]!)), "displayed nonce/expiry row missing");
    }
  }
  assert.ok(section.includes(record.candidate) && section.includes(record.read_at_utc), "displayed candidate or capture time missing");
  for (const id of ids) {
    const table: string | undefined = section.split("### Offer " + id + " verifier results\n")[1]?.split(/^### /m)[0];
    assert.ok(table, "missing verifier results table for " + id);
    const rows: Check[] = (JSON.parse(read("command-output-" + id + ".json")) as { checks: Check[] }).checks;
    const actualRows: string[] = table.split("\n").filter((line: string) => /^\| [^|]+ \| (?:pass|fail|UNKNOWN) \|/.test(line));
    assert.deepEqual(actualRows, rows.map(row => "| " + row.name + " | " + row.result + " | " + row.why + " |"), "displayed verifier triples differ for " + id);
  }
  assert.match(section, /No public miner directory/i);
  assert.match(section, /no endpoint.*no price/i);
  assert.match(section, /chat.*measurement hash.*UNKNOWN/i);
  assert.match(section, /signature evidence/i);
  assert.match(section, /equal buyer terms do not establish which nonce/i);
  assert.match(section, /string equality only/i);
  assert.match(section, /does not establish current readiness/i);
  assert.match(note, /equal buyer terms do not establish which nonce/i);
  for (const text of displayTexts) {
    assert.doesNotMatch(text, /^flop .*session run/m);
    assert.doesNotMatch(text, /\b(?:fund this|pay this miner|verified live endpoint)\b/i);
  }
});

// Copy the sealed recording into a synthetic two-height case; preserve all hashes and
// decoded event bytes, with matching new child/parent anchor requests in the list and tape.
function twoHeightBundle(headerNumber: string) {
  const dir = copyBundle(openBundle);
  const calls = fixtureCalls(dir, "block");
  const child = 1064137, parent = child - 1;
  fixtureRun(dir, "anchor", fixtureCalls(dir, "anchor").map(c =>
    c.method === "chain_getBlockHash" && (c.params.at(0) === child || c.params.at(0) === parent)
      ? { ...c, params: [c.params.at(0) === child ? 2 : 1] } : c));
  fixtureRun(dir, "block", calls.map(c => {
    if (c.method === "chain_getHeader") return { ...c, result: { ...c.result as object, number: headerNumber } };
    if (c.method === "chain_getBlock") {
      const result = c.result as { block: { header: object } };
      return { ...c, result: { ...result, block: { ...result.block, header: { ...result.block.header, number: headerNumber } } } };
    }
    return c;
  }));
  return dir;
}
const paddedHeightTwo = "0x" + "0".repeat(100) + "2";
test("height reader refuses a padded header despite consistent height anchors", () => {
  assert.equal(readBlocks(twoHeightBundle("0x2"))[0]?.height, 2);
  assert.throws(() => readBlocks(twoHeightBundle(paddedHeightTwo)), /invalid recorded header height/);
});
test("fee target refuses a padded header despite consistent height anchors", () => {
  assert.equal(readFeeTarget(twoHeightBundle("0x2")).height, 2);
  assert.throws(() => readFeeTarget(twoHeightBundle(paddedHeightTwo)), /child or parent anchor mismatch/);
});
test("joined recordings refuse a padded header despite consistent height anchors", () => {
  assert.equal(readJoinedWalletBlocks(settleBundle, twoHeightBundle("0x2"))[0]?.height, 2);
  assert.throws(() => readJoinedWalletBlocks(settleBundle, twoHeightBundle(paddedHeightTwo)), /invalid recorded header height/);
});
