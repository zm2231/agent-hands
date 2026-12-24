import { EventEmitter } from 'node:events';
import { Downloads } from '../src/downloads.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { open, ref } from './support.mjs';

const BIG = 100 << 20;

test('an action returns the files it downloads', { timeout: 90_000 }, async t => {
  const send = (name, body) => (_, response) => { response.writeHead(200, { 'content-type': 'application/octet-stream', 'content-disposition': `attachment; filename="${name}"` }); response.end(body); };
  let finish;
  const { run, url } = await open(t, {
    '/': '<a id=small href=/small>small</a><a id=blank target=_blank href=/small>blank</a><a id=big href=/big>big</a><a id=slow href=/slow>slow</a><a id=cut href=/cut>cut</a><button id=none>none</button>',
    '/small': send('report.csv', 'a,b\n1,2\n'),
    '/big': send('big.bin', Buffer.alloc(BIG, 7)),
    '/slow': (_, response) => { response.writeHead(200, { 'content-type': 'application/octet-stream', 'content-disposition': 'attachment; filename="slow.txt"' }); response.write('first '.padEnd(4096)); finish = () => response.end('last'); },
    '/cut': (_, response) => { response.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': '9000', 'content-disposition': 'attachment; filename="cut.txt"' }); response.write('part'.padEnd(4096)); setTimeout(() => response.destroy(), 200); },
  });
  const { snapshot } = await run('snapshot');
  const click = name => run('act', { kind: 'click', ref: ref(snapshot, `"${name}"`) });
  const only = async (work) => { const { downloads } = await work; assert.equal(downloads?.length, 1); return downloads[0]; };

  const small = await only(click('small'));
  assert.deepEqual([small.name, small.state, small.bytes, small.url], ['report.csv', 'done', 8, `${url}/small`]);
  assert.equal(path.basename(small.file), 'report.csv');
  assert.equal(fs.readFileSync(small.file, 'utf8'), 'a,b\n1,2\n');
  assert.equal((await click('none')).downloads, undefined);
  assert.equal((await only(click('blank'))).state, 'done');
  assert.equal((await only(run('navigate', { url: `${url}/small` }))).state, 'done');

  let big = await only(click('big'));
  if (big.state === 'running') [big] = (await run('downloads', { id: big.id })).downloads;
  assert.deepEqual([big.state, fs.statSync(big.file).size], ['done', BIG]);

  const slow = await only(click('slow'));
  assert.deepEqual([slow.state, slow.file], ['running', undefined]);
  finish();
  const [done] = (await run('downloads', { id: slow.id })).downloads;
  assert.equal(fs.readFileSync(done.file, 'utf8'), 'first '.padEnd(4096) + 'last');

  const cut = await only(click('cut'));
  assert.deepEqual([cut.state, cut.file], ['failed', undefined]);
  assert.ok(cut.error);
  assert.equal((await run('downloads')).downloads.length, 6);
});

test('closing the owner during a download leaves no file behind', async t => {
  let finish;
  const { run, host } = await open(t, {
    '/': '<a href=/slow>slow</a>',
    '/slow': (_, response) => { response.writeHead(200, { 'content-type': 'application/octet-stream', 'content-disposition': 'attachment; filename="slow.txt"' }); response.write('x'.repeat(4096)); finish = () => response.end(); },
  });
  const { snapshot } = await run('snapshot');
  const { downloads: [slow] } = await run('act', { kind: 'click', ref: ref(snapshot, '"slow"') });
  assert.equal(slow.state, 'running');
  await host.tabs.closeOwner({ owner: 'session-a' });
  finish();
  await new Promise(resolve => setTimeout(resolve, 500));
  assert.deepEqual(fs.existsSync(path.join(host.dir, 'out')) ? fs.readdirSync(path.join(host.dir, 'out')) : [], []);
});

test('a download that starts once its tab is being closed is not kept', () => {
  const page = new EventEmitter();
  let folder = '/nowhere';
  const downloads = new Downloads(page, () => folder);
  folder = undefined;
  page.emit('download', { suggestedFilename: () => 'a.txt', url: () => 'http://x/a.txt' });
  assert.equal(downloads.count, 0);
});
