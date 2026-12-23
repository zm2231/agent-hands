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

test('closing an owner while the browser is still starting fails the waiting open and returns at once', async t => {
  const host = startHost(t);
  let release;
  host.hold(new Promise(resolve => { release = resolve; }));
  const opening = call(host, 'open', { owner });
  await new Promise(resolve => setImmediate(resolve));
  await host.tabs.closeOwner({ owner });
  const again = call(host, 'open', { owner });
  release();
  assert.equal((await opening).error?.code, 'not_found');
  const { result } = await again;
  assert.deepEqual((await host.tabs.list({ owner })).tabs.map(entry => entry.tab), [result.tab]);
  assert.equal(host.chrome().contexts().length, 1);
  assert.equal(host.chrome().contexts()[0].pages().length, 1);
});

test('closing one owner closes its tabs even while another owner waits for a launch', async t => {
  const host = startHost(t);
  await host.tabs.open({ owner: 'a' });
  let release;
  host.hold(new Promise(resolve => { release = resolve; }));
  const other = call(host, 'open', { owner: 'b' });
  const second = call(host, 'open', { owner: 'c' });
  await new Promise(resolve => setImmediate(resolve));
  await host.tabs.closeOwner({ owner: 'a' });
  assert.equal(host.chrome().contexts().length, 0);
  release();
  assert.equal((await other).error, undefined);
  assert.equal((await second).error, undefined);
  assert.equal(host.chrome().contexts().length, 2);
});

test('a failed launch reaches every waiting owner as itself, and the next open works', async t => {
  const host = startHost(t);
  host.hold(new Promise((_, reject) => setTimeout(reject, 50, new Error('no Chrome found'))));
  for (const { error } of await Promise.all(['a', 'a', 'b'].map(name => call(host, 'open', { owner: name })))) assert.match(error.message, /no Chrome found/);
  host.hold(null);
  assert.ok((await host.tabs.open({ owner: 'a' })).tab);
});

test('losing the old browser does not fail an open waiting for the new one', async t => {
  const host = startHost(t);
  await host.tabs.open({ owner: 'a' });
  let release;
  host.hold(new Promise(resolve => { release = resolve; }));
  const waiting = call(host, 'open', { owner: 'b' });
  await new Promise(resolve => setImmediate(resolve));
  await host.crash();
  await new Promise(resolve => setTimeout(resolve, 300));
  assert.deepEqual((await host.tabs.list({ owner: 'a' })).tabs, []);
  release();
  assert.equal((await waiting).error, undefined);
});

test('an action whose tab something else closes reports a lost tab, not its own doing', async t => {
  const { another, host } = await open(t, { '/': '<p>x</p>', '/busy': '<button onclick="setInterval(() => { document.title = Math.random() }, 20)">Busy</button><button onclick="confirm(1); setInterval(() => { document.title = Math.random() }, 20)">Ask</button>' });
  for (const close of ['close', 'closeOwner']) {
    for (const name of ['Busy', 'Ask']) {
      const mine = await another('/busy', `${close}-${name}`);
      const { snapshot, tab } = await mine('snapshot');
      let acting = mine('act', { kind: 'click', ref: ref(snapshot, `button "${name}"`) });
      if (name === 'Ask') {
        await acting;
        acting = mine('dialog', { accept: true });
      }
      setTimeout(() => host.tabs[close]({ owner: `${close}-${name}`, tab }), 300);
      await assert.rejects(acting, error => error.code === 'not_found' && /was closed/.test(error.message), `${close} during ${name}`);
    }
  }
});

test('scripts still run, and stuck ones still end, after a navigation to another site', async t => {
  const { run, fail, url } = await open(t, { '/': '<title>Site</title>' });
  await run('navigate', { url: url.replace('127.0.0.1', 'localhost') });
  assert.equal((await run('evaluate', { expression: 'const h = await Promise.resolve(location.hostname); h' })).result, 'localhost');
  assert.equal((await fail('evaluate', { expression: 'while (true) {}', timeoutMs: 300 })).code, 'timeout');
  assert.equal((await run('evaluate', { expression: 'document.title' })).result, 'Site');
});

test('every call returns while a navigation hangs', { timeout: 60_000 }, async t => {
  const { run, host, url } = await open(t, { '/': '<a href="/slow">Slow</a>', '/slow': () => {} });
  const { snapshot } = await run('snapshot');
  assert.equal((await run('act', { kind: 'click', ref: ref(snapshot, 'link "Slow"') })).settled, false);
  const calls = [['snapshot'], ['text'], ['links'], ['console'], ['evaluate', { expression: 'document.title', timeoutMs: 1000 }], ['evaluate', { expression: 'const t = 1; t', timeoutMs: 1000 }], ['screenshot'], ['scroll', { by: 10 }], ['dismiss'], ['resize', { width: 800, height: 600 }], ['wait', { selector: 'i', timeoutMs: 1000 }], ['list']];
  await Promise.all(calls.map(async ([method, params]) => {
    const started = Date.now();
    await run(method, params).catch(error => assert.equal(error.code === 'timeout' || error.code === 'action_failed', true, `${method}: ${error.code} ${error.message}`));
    assert.ok(Date.now() - started < 20_000, `${method} took ${Date.now() - started} ms`);
  }));
  await run('navigate', { url: `${url}/` });
  assert.match((await run('text')).text, /Slow/);
  assert.equal(host.chrome().contexts()[0].pages().length, 1);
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

// Chrome can announce a crash after the action has stopped waiting for the silent page.
async function reportsLoss(action, next, reason) {
  const out = await action.catch(error => error);
  if (out instanceof Error) {
    assert.equal(out.code, 'not_found', out.message);
    assert.match(out.message, reason);
  } else assert.equal(out.settled, false, JSON.stringify(out));
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    const error = await next().then(() => null, error => error);
    if (error?.code === 'not_found') return;
  }
  assert.fail('the lost tab was never reported');
}

test('a crash or a stopped browser during an action is reported as a lost tab, not as a stale ref or a success', async t => {
  const { run, another, host } = await open(t, { '/': '<button onclick="setInterval(() => { document.title = Math.random() }, 20)">Busy</button>' });
  const doomed = await another('/');
  for (const [tab, lose, reason] of [[doomed, () => host.crashPage(1), /crashed/], [run, () => host.crash(), /browser stopped/]]) {
    const { snapshot } = await tab('snapshot');
    const acting = tab('act', { kind: 'click', ref: ref(snapshot, 'button "Busy"') });
    setTimeout(lose, 400);
    await reportsLoss(acting, () => tab('snapshot'), reason);
  }
});

test('a slow script finishes after its timeout, and one stuck in a loop is stopped without breaking the page', async t => {
  const { run, fail } = await open(t, { '/': '<title>Loop</title><script>window.ticks = 0; setInterval(() => ticks++, 20)</script>' });
  const slow = await fail('evaluate', { expression: 'const end = Date.now() + 1500; while (Date.now() < end); window.finished = 1', timeoutMs: 100 });
  assert.match(slow.message, /may still be running/);
  assert.equal((await run('evaluate', { expression: 'window.finished' })).result, '1');
  for (const expression of ['while (true) {}', '(() => { while (true) {} })()']) {
    const stuck = await fail('evaluate', { expression, timeoutMs: 300 });
    assert.equal(stuck.code, 'timeout');
    assert.match(stuck.message, /stopped partway/);
    assert.equal((await run('evaluate', { expression: 'document.title' })).result, 'Loop');
    const ticks = Number((await run('evaluate', { expression: 'ticks' })).result);
    await run('wait', { expression: `ticks > ${ticks}`, timeoutMs: 2000 });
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

test('a script is reported as stopped only when Chrome confirms it', async t => {
  const { host, fail } = await open(t, { '/': '<title>Slow</title>' });
  const [{ session }] = host.tabs.tabs.values();
  const send = session.send.bind(session);
  const slow = { expression: 'new Promise(() => {})', timeoutMs: 50 };
  const sent = [];
  const answer = replies => {
    session.send = (method, params) => {
      sent.push(method);
      return replies[method]?.() ?? send(method, params);
    };
  };
  const detached = () => Promise.reject(new Error('session detached'));
  const silent = () => new Promise(() => {});

  answer({ 'Runtime.evaluate': detached });
  assert.match((await fail('evaluate', slow)).message, /may still be running/);
  assert.ok(!sent.includes('Runtime.terminateExecution'));

  answer({ 'Runtime.evaluate': silent, 'Runtime.terminateExecution': detached });
  assert.match((await fail('evaluate', slow)).message, /may still be running/);

  answer({ 'Runtime.evaluate': silent, 'Runtime.terminateExecution': silent });
  assert.match((await fail('evaluate', slow)).message, /may still be running/);

  answer({ 'Runtime.evaluate': silent, 'Runtime.terminateExecution': () => Promise.resolve({}) });
  assert.match((await fail('evaluate', slow)).message, /stopped partway/);
});
