import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { gzipSync } from 'node:zlib';
import { Requests } from '../src/requests.mjs';
import { open } from './support.mjs';

const answer = (type, body, headers = {}) => (_, response) => {
  response.writeHead(200, { 'content-type': type, ...headers });
  response.end(body);
};
const ask = path => ({ expression: `fetch(${JSON.stringify(path)}, { headers: { authorization: 'Bearer hush-1' } }).then(r => r.arrayBuffer()).then(b => b.byteLength, String)` });
const idOf = (list, path) => list.split('\n').find(line => line.endsWith(path)).split(' ')[0];

test('requests are listed with an id, and one is read with its headers and body', async t => {
  const binary = Buffer.from([0x89, 0x50, 0, 0xff, 1, 2]);
  const { run, fail, url } = await open(t, {
    '/': '<title>Home</title>',
    '/next': '<title>Next</title>',
    '/favicon.ico': '',
    '/data': answer('application/json', '{"ok":true}', { 'set-cookie': 'sid=hush-2', 'x-api-key': 'hush-3' }),
    '/zipped': answer('application/json', gzipSync(JSON.stringify('z'.repeat(9000))), { 'content-encoding': 'gzip' }),
    '/bomb': answer('application/json', gzipSync(Buffer.alloc(11 << 20, 'z')), { 'content-encoding': 'gzip' }),
    '/image': answer('image/png', binary),
    '/from': (_, response) => { response.writeHead(302, { location: '/data' }); response.end(); },
    '/big': answer('text/plain', 'b'.repeat(2 << 20)),
    '/huge': answer('text/plain', 'h'.repeat(11 << 20)),
    '/cut': (_, response) => { response.writeHead(200, { 'content-length': '50' }); response.write('part'); setTimeout(() => response.destroy(), 50); },
    '/slow': (_, response) => { response.writeHead(200, { 'content-type': 'text/plain' }); response.write('start'); },
  });
  for (const path of ['/data', '/zipped', '/image', '/from', '/missing', '/big', '/huge', '/bomb', '/cut']) await run('evaluate', ask(path));
  await run('evaluate', { expression: 'fetch("/slow"); fetch("/data", { method: "POST", body: "name=Ada" }).then(r => r.text())' });
  const { requests, entries } = await run('requests');
  assert.equal(requests.split('\n').length, entries);
  const read = path => run('request', { id: idOf(requests, path) });

  const data = await read('/data');
  assert.equal(data.body, '{"ok":true}');
  assert.match(data.request, /authorization: \(hidden, 13 characters\)/);
  assert.match(data.request, /set-cookie: \(hidden, \d+ characters\)/i);
  assert.doesNotMatch(JSON.stringify(data), /hush/);
  const shown = await run('request', { id: data.request.split(' ')[0], secrets: true });
  for (const secret of ['hush-1', 'hush-2', 'hush-3']) assert.ok(shown.request.includes(secret), secret);

  assert.equal(JSON.parse((await read('/zipped')).body).length, 9000);
  const image = await read('/image');
  assert.equal(image.body, undefined);
  assert.deepEqual(fs.readFileSync(image.file), binary);
  assert.match(image.file, /\.png$/);
  assert.match((await read('/from')).missing, /302 answer has no body/);
  assert.equal((await read('/missing')).body, 'missing');
  const big = await read('/big');
  assert.equal(big.truncated, true);
  assert.equal(fs.statSync(big.file).size, 2 << 20);
  assert.match((await read('/huge')).missing, /over the 10485760/);
  assert.match((await read('/bomb')).missing, /11534336 bytes once decompressed/);
  assert.match((await read('/cut')).missing, /It failed \(net::/);
  assert.match((await read('/slow')).missing, /still running/);
  const posted = requests.split('\n').find(line => line.includes('  POST  ')).split(' ')[0];
  assert.match((await run('request', { id: posted })).request, /Request body:\nname=Ada/);

  const failed = (await run('requests', { failed: true })).requests;
  assert.match(failed, /404 .*\/missing/);
  assert.match(failed, /failed \(net::\w+\) .*\/cut/);
  assert.equal(failed.split('\n').length, 2);
  assert.equal((await run('requests', { filter: '/zipped' })).entries, 1);

  await run('navigate', { url: `${url}/next` });
  assert.equal((await read('/data')).body, '{"ok":true}');
  await run('requests', { clear: true });
  assert.equal((await run('requests')).entries, 0);
  assert.equal((await fail('request', { id: 'r1' })).code, 'not_found');
});

test('only the latest 500 requests are kept, and the rest are counted', async t => {
  const { run } = await open(t, { '/': '<title>Many</title>', '/favicon.ico': '', '/n': 'n' });
  await run('evaluate', { expression: '(async () => { for (let i = 0; i < 520; i++) await fetch("/n"); })()', timeoutMs: 30_000 });
  const { entries, dropped } = await run('requests');
  assert.equal(entries, 500);
  assert.ok(dropped >= 21);
});

function fakePage(earlier) {
  const page = new EventEmitter();
  page.requests = () => earlier;
  return page;
}
const fakeRequest = (url, over = {}) => ({ method: () => 'GET', url: () => url, resourceType: () => 'fetch', existingResponse: () => null, failure: () => null, timing: () => ({ responseEnd: 1 }), ...over });
const urls = recorder => recorder.entries.map(({ url }) => url);

test('earlier requests come first, and do not return after a clear', async () => {
  const earlier = Promise.resolve([fakeRequest('early')]);
  const page = fakePage(earlier);
  const recorder = new Requests(page);
  page.emit('request', fakeRequest('late'));
  await earlier;
  await setImmediate();
  assert.deepEqual(urls(recorder), ['early', 'late']);

  const cleared = new Requests(fakePage(earlier));
  cleared.clear();
  await setImmediate();
  assert.deepEqual(urls(cleared), []);
});

test('a stopped recorder listens to nothing and keeps nothing', async () => {
  const page = fakePage(Promise.resolve([]));
  const recorder = new Requests(page);
  page.emit('request', fakeRequest('one'));
  recorder.stop();
  page.emit('request', fakeRequest('two'));
  assert.deepEqual(urls(recorder), []);
  assert.equal(page.eventNames().length, 0);
});

test('a capture ends in time, and a late answer reads no body', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const page = fakePage(Promise.resolve([]));
  const recorder = new Requests(page);
  let answer;
  let reads = 0;
  const request = fakeRequest('stuck', { sizes: () => new Promise(resolve => { answer = resolve; }) });
  page.emit('response', { request: () => request, status: () => 200, headers: () => ({}), body: async () => { reads++; return Buffer.from('x'); } });
  page.emit('requestfinished', request);
  t.mock.timers.tick(10_000);
  await recorder.entries[0].finishing;
  assert.equal(recorder.entries[0].done, true);
  answer({ responseBodySize: 1 });
  await setImmediate();
  assert.equal(reads, 0);
});
