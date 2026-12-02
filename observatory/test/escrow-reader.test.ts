import { expect,test } from 'vitest';
import { readBlocks } from '../src/channel-cost/recordings.js';
test('reader supplies the runtime-specific sovereign account for every issue block',()=>{
 const blocks=readBlocks(new URL('../fixtures/issue-1987-first',import.meta.url).pathname);
 for(const block of blocks) {
  expect(block).toMatchObject({escrowAccount:'0x6d6f646c666c6f702f63686e'+'00'.repeat(20),specVersion:1014040});
 }
});
