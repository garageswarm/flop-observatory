import {test,onTestFinished,vi} from 'vitest';
import assert from 'node:assert/strict';
import {cpSync,mkdirSync,mkdtempSync,readdirSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {createHash} from 'node:crypto';
import {readBlocks,view,render} from '../src/channel-cost/index.js';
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
async function cli(...args:string[]){
 const saved=process.argv,out:string[]=[],err:string[]=[],exits:number[]=[];
 process.argv=[saved[0]!,'cli.js',...args];
 const exit=vi.spyOn(process,'exit').mockImplementation(((c?:number)=>{exits.push(c??0);})as never);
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
  assert.equal(commandRows.length, 11);
  for (const alias of ['--help', '-h']) {
    const result = await cli(alias, '--extra');
    assert.deepEqual(result.exits, []);
    assert.equal(result.err, '');
    const sections = result.out.trimEnd().split('\n\n');
    assert.equal(sections.length, 4);
    assert.equal(sections[0], 'Usage: node dist/cli.js <command> [options]');
    assert.equal(sections[3], 'Run node dist/cli.js check-payment --help to see its options.');
    assert.match(result.out, /^[\x20-\x7e\n]+$/);
    const groups = [
      ['Testnet', ['self-check', 'channel-cost', 'check-payment', 'fee-level', 'record-payment', 'miner-board']],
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

test('both help aliases show only the selected command options and mark repeatable values', async () => {
  for (const [, name, one, many] of commandRows) {
    assert.ok(name && one !== undefined && many !== undefined);
    for (const alias of ['--help', '-h']) {
      const result = await cli(name, alias, '--extra');
      assert.deepEqual(result.exits, [], name);
      assert.equal(result.err, '', name);
      const suffix: string = one.length + many.length > 0 ? ' [options]' : '';
      assert.equal(result.out.split('\n')[0], 'Usage: node dist/cli.js ' + name + suffix);
      const options = [...result.out.matchAll(/^  (--[\w-]+) <value>(.*)$/gm)];
      assert.deepEqual(options.map(row => row[1]), [...optionNames(one), ...optionNames(many)], name);
      assert.deepEqual(options.filter(row => row[2]!.includes('repeatable')).map(row => row[1]), optionNames(many), name);
    }
  }
});

test('help outside its leading positions preserves normal flag parsing and refusals', async () => {
  const cases: [string[], string][] = [
    [['unknown-command', '--help'], 'usage: flop-observatory'],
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
    'self-check': [], 'channel-cost': ['--recordings', '--channel'], 'check-payment': ['--recording', '--channel'],
    'fee-level': ['--recording'], 'record-payment': ['--height', '--out'], 'miner-board': ['--recordings', '--ours'],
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
      out: 'Usage: node dist/cli.js self-check\n\nOptions: none.\n',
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
