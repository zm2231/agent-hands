import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { Chrome, interactiveLines, Output, Tabs } from '../src/index.mjs';

const PAGE = `<title>Use</title><button onclick="out.textContent = String(confirm('Sure?'))">Ask</button><button onclick="window.open('/other')">Open</button>
<button onclick="setTimeout(() => { out.textContent = 'done' }, 60)">Later</button><p id="out">idle</p><iframe srcdoc="<button>Inside</button>"></iframe>`;

async function open(t, options = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tabs-use-'));
  const server = http.createServer((_, response) => response.writeHead(200, { 'content-type': 'text/html' }).end(PAGE));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const chrome = new Chrome({ dir: path.join(root, 'chrome'), executablePath: process.env.BROWSER_TABS_CHROME, args: options.args });
  const tabs = new Tabs({ browser: chrome, output: new Output(path.join(root, 'out')), ...options });
  t.after(async () => {
    await chrome.close();
    server.closeAllConnections();
    server.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const { tab } = await tabs.open({ owner: 'a', url: `http://127.0.0.1:${server.address().port}/` });
  const { snapshot } = await tabs.snapshot({ owner: 'a', tab, limit: 9999 });
  const ref = name => snapshot.match(new RegExp(`"${name}".*?\\[ref=((?:f\\d+)?e\\d+)\\]`))[1];
  return { tabs, at: { owner: 'a', tab }, ref, snapshot };
}

test('use runs Playwright code with the rules of act', async t => {
  const { tabs, at, ref, snapshot } = await open(t);
  assert.match(interactiveLines(snapshot), /- button "Inside" .*\[ref=f\d+e\d+\]/);
  assert.equal((await tabs.use({ ...at, refs: [ref('Inside')] }, (_, element) => element(ref('Inside')).textContent())).value, 'Inside');
  await tabs.use({ ...at, refs: [ref('Later')], settle: true }, (_, element) => element(ref('Later')).click());
  assert.equal((await tabs.use(at, page => page.textContent('#out'))).value, 'done');
  assert.equal((await tabs.use({ ...at, refs: [ref('Open')], settle: true }, (_, element) => element(ref('Open')).click())).opened.length, 1);
  await assert.rejects(tabs.use({ ...at, refs: ['e999'] }, () => assert.fail('ran')), { code: 'stale_ref' });
  await assert.rejects(tabs.use({ ...at, timeoutMs: 1 }, () => new Promise(() => {})), { code: 'timeout' });
  const asked = await tabs.use({ ...at, refs: [ref('Ask')] }, (_, element) => element(ref('Ask')).click());
  assert.equal(asked.dialog.message, 'Sure?');
  await assert.rejects(tabs.use(at, () => assert.fail('ran')), { code: 'dialog_open' });
});

test('a prepare that fails leaves no context, and the next open works', async t => {
  let fails = false;
  const { tabs } = await open(t, { prepare: async () => { if (fails) throw new Error('not ready'); } });
  const contexts = () => tabs.browser.browser.contexts().length;
  const before = contexts();
  fails = true;
  await assert.rejects(tabs.open({ owner: 'b' }), /not ready/);
  assert.equal(contexts(), before);
  fails = false;
  await tabs.open({ owner: 'b' });
  assert.equal(contexts(), before + 1);
});

test('context, prepare, answer, args and json do what they say', async t => {
  const prepared = [];
  const { tabs, at, ref } = await open(t, {
    args: ['--lang=de'],
    context: owner => ({ userAgent: `agent ${owner}` }),
    prepare: (owner, context) => { prepared.push([owner, context.pages().length]); },
    answer: (_, { type }) => type === 'confirm' ? { accept: true } : undefined,
  });
  assert.deepEqual(prepared, [['a', 0]]);
  const evaluate = async expression => (await tabs.evaluate({ ...at, limit: 9999, expression, json: true })).result;
  assert.equal(await evaluate('navigator.userAgent'), '"agent a"');
  assert.equal(await evaluate('undefined'), 'undefined');
  assert.equal((await tabs.act({ ...at, kind: 'click', ref: ref('Ask') })).dialog, undefined);
  assert.equal(await evaluate('out.textContent'), '"true"');
  assert.equal((await tabs.evaluate({ ...at, limit: 9999, expression: "setTimeout(() => alert('left open'), 200); 1", json: true })).result, '1');
  assert.equal((await tabs.wait({ ...at, ms: 500 })).dialog.message, 'left open');
});

test('wait finds a visible match behind a hidden one', async t => {
  const { tabs, at } = await open(t);
  await tabs.use(at, page => page.evaluate(() => { document.body.innerHTML = '<p hidden>Ready</p><p>Ready</p>'; }));
  await tabs.wait({ ...at, text: 'Ready', timeoutMs: 2000 });
  await tabs.wait({ ...at, selector: 'p', timeoutMs: 2000 });
  await tabs.use(at, page => page.evaluate(() => { document.body.innerHTML = '<p hidden>Ready</p>'; }));
  await assert.rejects(tabs.wait({ ...at, text: 'Ready', timeoutMs: 300 }), /did not come/);
});

test('a wait whose expression never returns is stopped, and the tab still works', { timeout: 30_000 }, async t => {
  const { tabs, at } = await open(t);
  for (const expression of ['() => { for (;;) {} }', '(() => { for (;;) {} })()']) {
    await assert.rejects(tabs.wait({ ...at, expression, timeoutMs: 500 }), { code: 'timeout', message: /stopped/ });
    assert.equal((await tabs.evaluate({ ...at, limit: 9999, expression: 'document.title' })).result, 'Use');
  }
});

test('a wait on a function runs it, and one that is not true yet keeps waiting', async t => {
  const { tabs, at } = await open(t);
  for (const expression of ['() => window.ready', 'async () => window.ready', 'function () { return window.ready }', 'window.ready', 'Promise.resolve(window.ready)', 'const now = window.ready; now']) {
    await tabs.evaluate({ ...at, limit: 9999, expression: 'window.ready = false' });
    await assert.rejects(tabs.wait({ ...at, expression, timeoutMs: 200 }), { code: 'timeout', message: /did not come/ }, expression);
    await tabs.evaluate({ ...at, limit: 9999, expression: 'setTimeout(() => { window.ready = true }, 100); 1' });
    await tabs.wait({ ...at, expression, timeoutMs: 3000 });
  }
});

test('a wait on an expression carries on across a navigation, and reports one that throws', async t => {
  const { tabs, at } = await open(t);
  await tabs.evaluate({ ...at, limit: 9999, expression: "setTimeout(() => { location.href = '/next' }, 150); 1" });
  await tabs.wait({ ...at, expression: "location.pathname === '/next'", timeoutMs: 5000 });
  await tabs.evaluate({ ...at, limit: 9999, expression: "setTimeout(() => { location.href = '/last' }, 150); 1" });
  await tabs.wait({ ...at, expression: "const where = location.pathname; where === '/last'", timeoutMs: 5000 });
  for (const expression of ['missing.thing', '() => missing.thing', 'const it = missing.thing; it']) {
    await assert.rejects(tabs.wait({ ...at, expression, timeoutMs: 5000 }), { code: 'action_failed', message: /missing is not defined/ }, expression);
  }
});

test('listing many busy tabs takes no longer than one', { timeout: 30_000 }, async t => {
  const { tabs, at } = await open(t);
  const opened = await Promise.all(Array.from({ length: 6 }, () => tabs.open({ owner: 'a', url: 'data:text/html,<title>Busy</title>' })));
  const stuck = opened.map(({ tab }) => tabs.evaluate({ owner: 'a', tab, limit: 9999, expression: 'for (;;) {}', timeoutMs: 6000 }).catch(() => {}));
  await new Promise(resolve => setTimeout(resolve, 200));
  const started = Date.now();
  const listed = (await tabs.list({ owner: 'a' })).tabs.map(({ tab }) => tab);
  assert.ok(Date.now() - started < 4000, `took ${Date.now() - started} ms`);
  assert.deepEqual(listed, [at.tab, ...opened.map(({ tab }) => tab)]);
  await Promise.all(stuck);
});

test('a browser that stops answering fails an open and does not hold up a close', { timeout: 60_000 }, async t => {
  const { tabs, at } = await open(t);
  const context = await tabs.context('a');
  const never = () => new Promise(() => {});
  const [newPage, close] = [context.newPage, context.close];
  context.newPage = never;
  context.close = never;
  tabs.tabs.get(at.tab).page.close = never;
  const started = Date.now();
  await Promise.all([
    assert.rejects(tabs.open({ owner: 'a' }), { code: 'timeout' }),
    tabs.close(at).then(({ closed }) => assert.deepEqual(closed, [at.tab])),
  ]);
  await tabs.closeOwner({ owner: 'a' });
  assert.ok(Date.now() - started < 40_000);
  Object.assign(context, { newPage, close });
});
