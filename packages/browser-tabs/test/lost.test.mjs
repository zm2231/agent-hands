import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { call, open, ref, startHost } from './support.mjs';

const owner = 'session-a';
const SMALLEST = 2048;

test('tabs opened at once share one context, and closing the owner mid-open leaves nothing behind', async t => {
  const host = startHost(t);
  const opened = await Promise.all(Array.from({ length: 8 }, () => host.tabs.open({ owner })));
  assert.equal(host.chrome().contexts().length, 1);
  assert.equal(host.chrome().contexts()[0].pages().length, 8);
  const { closed } = await host.tabs.closeOwner({ owner });
  assert.deepEqual(closed.sort(), opened.map(entry => entry.tab).sort());
  assert.equal(host.chrome().contexts().length, 0);

  const opening = Array.from({ length: 4 }, () => call(host, 'open', { owner }));
  await new Promise(resolve => setImmediate(resolve));
  await host.tabs.closeOwner({ owner });
  for (const { error } of await Promise.all(opening)) assert.equal(error.code, 'not_found');
  assert.equal(host.chrome().contexts().length, 0);
  assert.deepEqual((await host.tabs.list({ owner })).tabs, []);
  assert.equal(fs.existsSync(host.tabs.output.dir(owner)), false);
  assert.ok((await host.tabs.open({ owner })).tab);
});

test('an action that closes its own tab says so, and the tab is gone', async t => {
  const { fail, another, url } = await open(t, { '/': '<p>start</p>', '/child': '<button onclick="window.close()">Bye</button><button onclick="confirm(1); window.close()">Ask</button>' });
  for (const [name, finish] of [['Bye', false], ['Ask', true]]) {
    const child = await another(null);
    await child('evaluate', { expression: `location.replace('${url}/child'); 1` });
    await child('wait', { url: '/child' });
    await child('wait', { text: 'Bye' });
    const { snapshot } = await child('snapshot');
    let out = await child('act', { kind: 'click', ref: ref(snapshot, `button "${name}"`) });
    if (finish) out = await child('dialog', { accept: true });
    assert.equal(out.closed, true, `${name} at ${url}: ${JSON.stringify(out)}`);
    await assert.rejects(child('snapshot'), { code: 'not_found' });
  }
  assert.equal((await fail('act', { kind: 'click', ref: 'f9e9' })).code, 'stale_ref');
});

test('a crash or a stopped browser during an action is reported as a lost tab, not as a stale ref or a success', async t => {
  const { run, fail, another, host } = await open(t, { '/': '<button onclick="setInterval(() => { document.title = Math.random() }, 20)">Busy</button>' });
  const doomed = await another('/');
  const { snapshot } = await doomed('snapshot');
  const acting = doomed('act', { kind: 'click', ref: ref(snapshot, 'button "Busy"') });
  setTimeout(() => host.crashPage(1), 400);
  await assert.rejects(acting, error => error.code === 'not_found' && /crashed/.test(error.message));
  await assert.rejects(doomed('snapshot'), { code: 'not_found' });

  const mine = (await run('snapshot')).snapshot;
  const last = fail('act', { kind: 'click', ref: ref(mine, 'button "Busy"') });
  setTimeout(() => host.crash(), 400);
  const error = await last;
  assert.equal(error?.code, 'not_found', JSON.stringify(error));
  assert.match(error.message, /browser stopped/);
});

test('a script stuck in a loop is ended at its timeout and the tab still works', async t => {
  const { run, fail } = await open(t, { '/': '<title>Loop</title>' });
  for (const expression of ['while (true) {}', '(() => { while (true) {} })()']) {
    assert.equal((await fail('evaluate', { expression, timeoutMs: 300 })).code, 'timeout');
    assert.equal((await run('evaluate', { expression: 'document.title' })).result, 'Loop');
  }
  const late = await fail('evaluate', { expression: 'new Promise(done => setTimeout(() => { window.late = 1; done() }, 600))', timeoutMs: 200 });
  assert.match(late.message, /may still be running/);
  await run('wait', { expression: 'window.late === 1', timeoutMs: 3000 });
});

test('actions on a page that never goes still leave no observers or listeners behind', async t => {
  const { run, host } = await open(t, {
    '/': `<script>window.live = 0; const Real = MutationObserver;
      window.MutationObserver = class extends Real { observe(...a) { live++; super.observe(...a) } disconnect() { live--; super.disconnect() } };
      setInterval(() => { document.title = Math.random() }, 20)</script><button>Go</button>`,
  });
  const page = host.chrome().contexts()[0].pages()[0];
  const count = () => ['request', 'requestfailed', 'response', 'load', 'dialog'].map(event => page.listenerCount(event));
  const before = count();
  const { snapshot } = await run('snapshot');
  for (let i = 0; i < 3; i++) assert.equal((await run('act', { kind: 'click', ref: ref(snapshot, 'button "Go"') })).settled, false);
  await new Promise(resolve => setTimeout(resolve, 300));
  assert.equal((await run('evaluate', { expression: 'window.live' })).result, '0');
  assert.deepEqual(count(), before);
});

test('every paged result fits the smallest limit, even with a long title and URL', async t => {
  const { run, fail, url } = await open(t, { '/': `<title>${'<&>'.repeat(3000)}</title><a href="/x">${'word '.repeat(2000)}</a><script>console.log('c'.repeat(3000))</script>` });
  await run('navigate', { url: `${url}/?${'q'.repeat(5000)}` });
  for (const [method, params] of [['snapshot', {}], ['text', {}], ['links', {}], ['console', {}], ['evaluate', { expression: '"z".repeat(9000)' }]]) {
    const out = JSON.stringify(await run(method, { limit: SMALLEST, ...params }));
    const bytes = Buffer.byteLength(out) + 5 * (out.match(/[<>&\u2028\u2029]/g)?.length ?? 0);
    assert.ok(bytes <= SMALLEST, `${method} encodes to ${bytes} bytes`);
  }
  assert.equal((await fail('text', { limit: SMALLEST - 1 })).code, 'invalid');
});
