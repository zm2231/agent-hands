import { EventEmitter } from 'node:events';
import { Downloads } from '../src/downloads.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { DownloadLimits } from '../src/download-limits.mjs';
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

const files = dir => fs.existsSync(dir) ? fs.readdirSync(dir, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile()).map(({ name }) => name) : [];
const attachment = (bytes, headers) => (_, response) => { response.writeHead(200, { 'content-disposition': 'attachment; filename="data.bin"', 'content-type': 'application/octet-stream', ...headers }); response.end(Buffer.alloc(bytes, 7)); };

test('a host limits what downloads may take, per file and per owner', { timeout: 60_000 }, async t => {
  const MB = 1 << 20;
  const closed = [];
  const { run, another, host, url } = await open(t, {
    '/': '<a href=/two>two</a><a href=/two target=_blank>blank</a><a href=/five>five</a><a href=/endless>endless</a>',
    '/two': attachment(2 * MB, { 'content-length': 2 * MB }),
    '/five': attachment(5 * MB, { 'content-length': 5 * MB }),
    '/quick': attachment(5 * MB),
    '/endless': (_, response) => {
      response.writeHead(200, { 'content-disposition': 'attachment; filename="endless.bin"', 'content-type': 'application/octet-stream' });
      const more = setInterval(() => response.write(Buffer.alloc(200 << 10)), 40);
      response.on('close', () => { clearInterval(more); closed.push('endless'); });
    },
  }, { downloads: { fileBytes: 4 * MB, ownerBytes: 5 * MB } });
  const kept = () => files(path.join(host.dir, 'out'));
  const { snapshot } = await run('snapshot');
  const click = async name => {
    const { downloads } = await run('act', { kind: 'click', ref: ref(snapshot, `"${name}"`) });
    assert.equal(downloads?.length, 1);
    return downloads[0].state === 'running' ? (await run('downloads', { id: downloads[0].id })).downloads[0] : downloads[0];
  };

  for (const over of [await click('five'), await click('endless'), (await run('navigate', { url: `${url}/quick` })).downloads[0]]) {
    assert.deepEqual([over.state, over.limit, over.file], ['failed', 'file', undefined]);
    assert.match(over.error, /at most 4 MB each/);
  }
  assert.deepEqual(closed, ['endless']);
  assert.deepEqual(kept(), []);

  const first = await click('two');
  assert.deepEqual([first.state, first.bytes, fs.statSync(first.file).size], ['done', 2 * MB, 2 * MB]);
  assert.deepEqual(await click('blank').then(({ state, error }) => [state, error]), ['done', undefined]);
  const third = await click('two');
  assert.deepEqual([third.state, third.limit], ['failed', 'owner']);
  assert.deepEqual(kept(), ['data.bin', 'data.bin']);

  const other = await another('/', 'session-b');
  assert.equal((await other('navigate', { url: `${url}/two` })).downloads[0].state, 'done');

  fs.rmSync(first.file);
  assert.deepEqual(await click('two').then(({ state, error }) => [state, error]), ['done', undefined]);
  await host.tabs.closeOwner({ owner: 'session-a' });
  assert.deepEqual(kept(), ['data.bin']);
});

test('two downloads at once stay under the owner limit together', { timeout: 30_000 }, async t => {
  const slowly = (_, response) => {
    response.writeHead(200, { 'content-disposition': 'attachment; filename="part.bin"', 'content-type': 'application/octet-stream' });
    let sent = 0;
    const more = setInterval(() => { response.write(Buffer.alloc(100 << 10)); if (++sent === 60) { clearInterval(more); response.end(); } }, 100);
    response.on('close', () => clearInterval(more));
  };
  const { run, host } = await open(t, { '/': '<a href=/a>a</a><a href=/b>b</a>', '/a': slowly, '/b': slowly }, { downloads: { ownerBytes: 8 << 20 } });
  for (const name of ['a', 'b']) await run('act', { kind: 'click', selector: `[href="/${name}"]` });
  const { downloads } = await run('downloads');
  const ended = [];
  for (const { id } of downloads) ended.push((await run('downloads', { id })).downloads[0]);
  assert.deepEqual(ended.map(({ state }) => state).sort(), ['done', 'failed']);
  assert.equal(ended.find(({ state }) => state === 'failed').limit, 'owner');
  assert.deepEqual(files(path.join(host.dir, 'out')), ['part.bin']);
});

test('two tabs that download the same address at once each get their own answer', { timeout: 30_000 }, async t => {
  const names = ['first', 'second'];
  const waiting = [];
  const { run, another } = await open(t, { '/': '<a href=/file>file</a>', '/file': (_, response) => {
    response.writeHead(200, { 'content-disposition': 'attachment; filename="same.txt"' });
    response.write(names[waiting.length].padEnd(4096));
    waiting.push(response);
  } }, { downloads: { fileBytes: 1 << 20 } });
  const other = await another('/');
  const tabs = [run, other];
  const ids = [];
  for (const tab of tabs) ids.push((await tab('act', { kind: 'click', selector: 'a' })).downloads[0].id);
  for (const response of waiting) response.end();
  for (const [index, tab] of tabs.entries()) {
    const { downloads: [done] } = await tab('downloads', { id: ids[index] });
    assert.equal(fs.readFileSync(done.file, 'utf8').trim(), names[index]);
  }
});

test('two owners who download the same address at once each get their own file', { timeout: 30_000 }, async t => {
  const { run, another, host } = await open(t, { '/': '<a href=/file>file</a>', '/file': (_, response) => { response.writeHead(200, { 'content-disposition': 'attachment; filename="same.bin"' }); response.write(Buffer.alloc(9000)); setTimeout(() => response.end(), 700); } }, { downloads: { fileBytes: 1 << 20, ownerBytes: 20_000 } });
  const other = await another('/', 'session-b');
  const both = await Promise.all([run, other].map(tab => tab('act', { kind: 'click', selector: 'a' })));
  for (const [index, owner] of ['session-a', 'session-b'].entries()) {
    const [{ state, file, bytes }] = both[index].downloads;
    assert.deepEqual([state, bytes, file?.startsWith(host.tabs.output.downloads(owner))], ['done', 9000, true]);
  }
});

test('a host can turn downloads off', async t => {
  const { run, host, url } = await open(t, { '/': '<a href=/file>file</a>', '/file': attachment(9) }, { downloads: false });
  const { snapshot } = await run('snapshot');
  for (const { downloads: [refused] } of [await run('act', { kind: 'click', ref: ref(snapshot, '"file"') }), await run('navigate', { url: `${url}/file` })]) {
    assert.deepEqual([refused.state, refused.limit], ['failed', 'off']);
  }
  assert.deepEqual(files(host.dir), []);
});

test('a browser that dies takes unfinished and finished downloads with it', async t => {
  const { run, host } = await open(t, {
    '/': '<a href=/file>file</a><a href=/slow>slow</a>',
    '/file': attachment(9),
    '/slow': (_, response) => { response.writeHead(200, { 'content-disposition': 'attachment; filename="slow.bin"' }); response.write(Buffer.alloc(100_000)); },
  }, { downloads: { fileBytes: 1 << 20 } });
  const { snapshot } = await run('snapshot');
  await run('act', { kind: 'click', ref: ref(snapshot, '"file"') });
  await run('act', { kind: 'click', ref: ref(snapshot, '"slow"') });
  assert.equal(files(path.join(host.dir, 'out')).length, 2);
  await host.crash();
  await new Promise(resolve => setTimeout(resolve, 1000));
  assert.deepEqual(files(path.join(host.dir, 'out')), []);
});

test('limits end with their context, and a cancel that Chrome never answers does not decide the outcome', { timeout: 10_000 }, async t => {
  const awake = setInterval(() => {}, 1000);
  t.after(() => clearInterval(awake));
  const folder = fs.mkdtempSync(path.join(process.env.TMPDIR ?? '/tmp', 'limits-'));
  t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
  const calls = [];
  let confirm;
  const session = Object.assign(new EventEmitter(), { send: method => { calls.push(method); return method === 'Browser.cancelDownload' ? new Promise(resolve => { confirm = resolve; }) : Promise.resolve(); }, detach: async () => { calls.push('detach'); } });

  const late = new DownloadLimits({ fileBytes: 10 }, folder);
  const watching = late.watch({ newBrowserCDPSession: async () => session }, 'c');
  late.close();
  await watching;
  assert.deepEqual(calls, ['detach']);

  const limits = new DownloadLimits({ fileBytes: 10 }, folder);
  await limits.watch({ newBrowserCDPSession: async () => session }, 'c');
  session.emit('Browser.downloadWillBegin', { guid: 'g', url: 'u', suggestedFilename: 'n' });
  session.emit('Browser.downloadProgress', { guid: 'g', state: 'inProgress', receivedBytes: 11, totalBytes: 0 });
  const entry = { id: 'd', name: 'n', state: 'running' };
  await limits.save(entry, { url: () => 'u', suggestedFilename: () => 'n', failure: async () => 'canceled' });
  assert.deepEqual([entry.state, entry.error], ['failed', 'canceled']);
  confirm();
  const again = { id: 'e', name: 'n', state: 'running' };
  await limits.save(again, { url: () => 'u', suggestedFilename: () => 'n', failure: async () => 'net::ERR_FAILED' });
  assert.deepEqual([again.limit, again.error], [undefined, 'net::ERR_FAILED']);

  session.emit('Browser.downloadWillBegin', { guid: 'h', url: 'u', suggestedFilename: 'n' });
  session.emit('Browser.downloadProgress', { guid: 'h', state: 'inProgress', receivedBytes: 0, totalBytes: 11 });
  fs.writeFileSync(path.join(folder, 'h'), 'small');
  const kept = { id: 'k', name: 'n', state: 'running' };
  await limits.save(kept, { url: () => 'u', suggestedFilename: () => 'n', failure: async () => null, path: async () => '/elsewhere/h' });
  assert.deepEqual([kept.state, kept.bytes, fs.existsSync(path.join(folder, 'h'))], ['done', 5, false]);

  session.send = async () => { throw new Error('No download item found'); };
  session.emit('Browser.downloadWillBegin', { guid: 'i', url: 'u', suggestedFilename: 'n' });
  fs.writeFileSync(path.join(folder, 'i'), 'far too large');
  session.emit('Browser.downloadProgress', { guid: 'i', state: 'inProgress', receivedBytes: 13, totalBytes: 13 });
  session.emit('Browser.downloadProgress', { guid: 'i', state: 'completed', receivedBytes: 13, totalBytes: 13 });
  await new Promise(resolve => setTimeout(resolve, 20));
  const over = { id: 'o', name: 'n', state: 'running' };
  await limits.save(over, { url: () => 'u', suggestedFilename: () => 'n', failure: async () => null, path: async () => '/elsewhere/i' });
  assert.deepEqual([over.state, over.limit, fs.existsSync(path.join(folder, 'i'))], ['failed', 'file', false]);
});
