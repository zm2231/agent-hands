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
  return { tabs, chrome, at: { owner: 'a', tab }, ref, snapshot };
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

test('a failed action says whether nothing matches, several do, or the page is stuck', { timeout: 60_000 }, async t => {
  const { tabs, at } = await open(t);
  const click = selector => tabs.use(at, page => page.locator(selector).click({ timeout: 700 }));
  await assert.rejects(click('#zz'), { message: /nothing on the page matches locator\('#zz'\)/ });
  await assert.rejects(tabs.use(at, page => page.waitForURL('**/never', { timeout: 300 })), { message: /Timeout 300ms exceeded/ });
  await assert.rejects(click('button'), error => /1\) <button/.test(error.message) && /2\) <button/.test(error.message) && !error.message.includes('\u001b'));
  await tabs.use(at, page => page.evaluate(() => { document.body.innerHTML = '<button id="loop">Loop</button>'; document.getElementById('loop').onclick = () => { for (;;) {} }; }));
  await assert.rejects(click('#loop'), { code: 'timeout', message: /page is not answering/ });
  assert.equal((await tabs.navigate({ ...at, url: 'about:blank' })).url, 'about:blank');
});

test('an error never repeats a long selector, address or name in full', { timeout: 60_000 }, async t => {
  const { tabs, at } = await open(t);
  const long = 'q'.repeat(20_000);
  for (const run of [
    () => tabs.act({ ...at, kind: 'click', selector: `:is(button, ${long})` }),
    () => tabs.act({ ...at, kind: 'click', selector: `button[${long}` }),
    () => tabs.act({ ...at, kind: 'click', ref: `e${'9'.repeat(20_000)}` }),
    () => tabs.navigate({ ...at, url: `http://127.0.0.1:1/${long}` }),
    () => tabs.emulate({ ...at, device: long }),
  ]) await assert.rejects(run(), error => Buffer.byteLength(error.message) <= 4 << 10);
});

test('a page that Chrome will not free says to close the tab, at once and every time', { timeout: 60_000 }, async t => {
  const { tabs, at } = await open(t);
  const { session } = tabs.tabs.get(at.tab);
  const send = session.send.bind(session);
  session.send = (method, params) => method === 'Runtime.terminateExecution'
    ? Promise.reject(new Error('Runtime.terminateExecution is not allowed for untrusted clients'))
    : send(method, params);
  const started = Date.now();
  await assert.rejects(tabs.evaluate({ ...at, limit: 9999, expression: 'for (;;) {}', timeoutMs: 300 }), { code: 'timeout', message: /Close this tab/ });
  await assert.rejects(tabs.navigate({ ...at, url: 'about:blank' }), { code: 'timeout', message: /Close this tab/ });
  assert.ok(Date.now() - started < 15_000);
  assert.deepEqual(await tabs.close(at), { closed: [at.tab] });
});

test('wait finds a visible match behind a hidden one', async t => {
  const { tabs, at } = await open(t);
  await tabs.use(at, page => page.evaluate(() => { document.body.innerHTML = '<p hidden>Ready</p><p>Ready</p>'; }));
  await tabs.wait({ ...at, text: 'Ready', timeoutMs: 2000 });
  await tabs.wait({ ...at, selector: 'p', timeoutMs: 2000 });
  await tabs.use(at, page => page.evaluate(() => { document.body.innerHTML = '<p hidden>Ready</p>'; }));
  await assert.rejects(tabs.wait({ ...at, text: 'Ready', timeoutMs: 300 }), /on the page but hidden/);
  await assert.rejects(tabs.wait({ ...at, selector: '#nope', timeoutMs: 300 }), /did not come/);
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
  assert.deepEqual(listed.sort(), [at.tab, ...opened.map(({ tab }) => tab)].sort());
  await Promise.all(stuck);
});

test('a script that a dialog interrupts is still stopped once its time is up', { timeout: 40_000 }, async t => {
  const { tabs, at } = await open(t);
  const stuck = "confirm('Go?'); for (;;) {}";
  for (const start of [
    () => tabs.wait({ ...at, expression: `() => { ${stuck} }`, timeoutMs: 1000 }),
    () => tabs.wait({ ...at, expression: `const n = 1; ${stuck}`, timeoutMs: 1000 }),
    () => tabs.evaluate({ ...at, limit: 9999, expression: stuck, timeoutMs: 1000 }),
  ]) {
    assert.equal((await start()).dialog.type, 'confirm');
    await new Promise(resolve => setTimeout(resolve, 1200));
    await tabs.dialog({ ...at, accept: true });
    await tabs.wait({ ...at, selector: '#out', timeoutMs: 8000 });
    assert.equal((await tabs.evaluate({ ...at, limit: 9999, expression: 'document.title' })).result, 'Use');
  }
});

test('a wait that a dialog ended does not go on checking', async t => {
  const { tabs, at } = await open(t);
  await tabs.wait({ ...at, expression: "() => { window.checks = (window.checks ?? 0) + 1; if (checks === 1) alert('Hi'); return false }", timeoutMs: 5000 });
  await tabs.dialog({ ...at, accept: true });
  await new Promise(resolve => setTimeout(resolve, 400));
  assert.equal((await tabs.evaluate({ ...at, limit: 9999, expression: 'checks' })).result, '1');
});

test('a wait treats every false value as not yet, and text that spells one as true', async t => {
  const { tabs, at } = await open(t);
  for (const value of ['NaN', '-0', '0n', '0', "''", 'null', 'undefined', 'false']) {
    for (const expression of [value, `const x = 1; ${value}`]) await assert.rejects(tabs.wait({ ...at, expression, timeoutMs: 120 }), { code: 'timeout' }, expression);
  }
  for (const value of ["'NaN'", "'0n'", '1n', 'Infinity', '[]', '({ toJSON: () => 0 })']) {
    for (const expression of [value, `const x = 1; ${value}`]) await tabs.wait({ ...at, expression, timeoutMs: 1000 });
  }
});

test('a check that a navigation cuts short is made again on the next page', async t => {
  const { tabs, at } = await open(t);
  for (const [i, expression] of ["() => location.search === '?1' || new Promise(() => {})", "const here = location.search; here === '?2' || new Promise(() => {})"].entries()) {
    const waiting = tabs.wait({ ...at, expression, timeoutMs: 8000 });
    await new Promise(resolve => setTimeout(resolve, 200));
    await tabs.tabs.get(at.tab).page.evaluate(n => { location.search = n; }, i + 1);
    await waiting;
  }
});

// Chrome keeps its connection while stopped, so nothing it is asked comes back.
async function stopped(t) {
  const opened = await open(t);
  const session = await opened.chrome.browser.newBrowserCDPSession();
  const { processInfo } = await session.send('SystemInfo.getProcessInfo');
  const { id } = processInfo.find(({ type }) => type === 'browser');
  const resume = () => { try { process.kill(id, 'SIGCONT'); } catch {} };
  t.after(resume);
  return { ...opened, id, resume, stop: () => process.kill(id, 'SIGSTOP') };
}

async function until(done) {
  const deadline = Date.now() + 10_000;
  while (!done()) {
    assert.ok(Date.now() < deadline, String(done));
    await new Promise(resolve => setTimeout(resolve, 50));
  }
}

test('while the browser does not answer, open and close say so in time, and nothing is left once it does', { timeout: 60_000 }, async t => {
  const { tabs, chrome, at, stop, resume } = await stopped(t);
  const before = chrome.browser.contexts().length;
  stop();
  const started = Date.now();
  await Promise.all([
    assert.rejects(tabs.open({ owner: at.owner }), { code: 'timeout', message: /did not open a tab/ }),
    assert.rejects(tabs.open({ owner: 'new' }), { code: 'timeout', message: /did not start a session/ }),
    assert.rejects(tabs.close(at), { code: 'timeout', message: /not confirmed/ }),
  ]);
  assert.ok(Date.now() - started < 15_000, `took ${Date.now() - started} ms`);
  resume();
  await until(() => chrome.browser.contexts().flatMap(context => context.pages()).length === 0 && chrome.browser.contexts().length === before);
  assert.deepEqual((await tabs.list({ owner: at.owner })).tabs, []);
  const { tab } = await tabs.open({ owner: at.owner });
  stop();
  await assert.rejects(tabs.closeOwner({ owner: at.owner }), { code: 'timeout', message: /not confirmed/ });
  resume();
  await tabs.closeOwner({ owner: at.owner });
  assert.ok(!chrome.browser.contexts().some(context => context.pages().length > 0), tab);
});

test('a tab whose close is not confirmed does not come back once its session is closed', { timeout: 40_000 }, async t => {
  const { tabs, chrome, at, stop, resume } = await stopped(t);
  const before = chrome.browser.contexts().length;
  stop();
  await Promise.all([assert.rejects(tabs.close(at)), assert.rejects(tabs.closeOwner({ owner: at.owner }), { code: 'timeout' })]);
  assert.deepEqual((await tabs.list({ owner: at.owner })).tabs, []);
  resume();
  await tabs.closeOwner({ owner: at.owner });
  assert.equal(chrome.browser.contexts().length, before - 1);
});

test('a close the browser refuses is reported, and one refused because the browser stopped is not', { timeout: 30_000 }, async t => {
  const { tabs, chrome, at } = await open(t);
  const { page } = tabs.tabs.get(at.tab);
  const context = page.context();
  const [closePage, closeContext] = [page.close, context.close];
  const refuse = async () => { throw new Error('refused'); };
  page.close = refuse;
  context.close = refuse;
  await assert.rejects(tabs.close(at), { code: 'action_failed', message: /refused/ });
  assert.deepEqual((await tabs.list({ owner: 'a' })).tabs.map(({ tab }) => tab), [at.tab]);
  for (let i = 0; i < 2; i++) await assert.rejects(tabs.closeOwner({ owner: 'a' }), { code: 'action_failed', message: /refused/ });
  await closeContext.call(context);
  await tabs.closeOwner({ owner: 'a' });
  const { tab } = await tabs.open({ owner: 'b' });
  tabs.tabs.get(tab).page.close = async () => { await chrome.close(); throw new Error('Target closed'); };
  assert.deepEqual(await tabs.close({ owner: 'b', tab }), { closed: [tab] });
  page.close = closePage;
});

test('a pop-up Chrome did not attach to runs no scripts, and everything else on it works', { timeout: 30_000 }, async t => {
  const { tabs, at, ref } = await open(t);
  const context = tabs.tabs.get(at.tab).page.context();
  for (const attach of [async () => { throw new Error('no session'); }, () => new Promise(() => {})]) {
    context.newCDPSession = attach;
    const { opened: [{ tab }] } = await tabs.act({ ...at, kind: 'click', ref: ref('Open') });
    const popup = { owner: at.owner, tab };
    for (const expression of ['() => { for (;;) {} }', 'const n = 1; n']) {
      await assert.rejects(tabs.wait({ ...popup, expression, timeoutMs: 1000 }), { code: 'action_failed', message: /did not attach/ });
      await assert.rejects(tabs.evaluate({ ...popup, limit: 9999, expression }), { code: 'action_failed', message: /did not attach/ });
    }
    await tabs.wait({ ...popup, selector: '#out', timeoutMs: 3000 });
    assert.match((await tabs.text({ ...popup, limit: 9999 })).text, /idle/);
  }
});

test('a ref that is never found on a tab Chrome did not attach to is a timeout', { timeout: 30_000 }, async t => {
  const { tabs, at, ref } = await open(t);
  tabs.tabs.get(at.tab).session = null;
  tabs.present = () => new Promise(() => {});
  await assert.rejects(tabs.evaluate({ ...at, limit: 9999, ref: ref('Ask'), expression: 'element => 1', timeoutMs: 1 }), { code: 'timeout' });
});

test('each dialog a script opens gives it its time limit again', { timeout: 40_000 }, async t => {
  for (const first of [900, 3000]) await twoDialogs(t, first);
});

// With the 2 s limit and the 3 s probe after it, the second dialog comes during
// the limit when first is 900 and during the probe when it is 3000.
async function twoDialogs(t, first) {
  const { tabs, at } = await open(t);
  const spin = ms => `{ const end = Date.now() + ${ms}; while (Date.now() < end); }`;
  await tabs.evaluate({ ...at, limit: 9999, expression: `() => { confirm('One'); ${spin(first)} confirm('Two'); ${spin(4600)} window.finished = true; }`, timeoutMs: 2000 });
  await tabs.dialog({ ...at, accept: true });
  await until(() => tabs.tabs.get(at.tab).dialog);
  await tabs.dialog({ ...at, accept: true });
  await tabs.wait({ ...at, expression: 'window.finished', timeoutMs: 8000 });
}

test('closing an owner is not confirmed while a session it failed to open has not closed', { timeout: 60_000 }, async t => {
  const { tabs, chrome, stop, resume } = await stopped(t);
  const before = chrome.browser.contexts().length;
  const unconfirmed = owner => assert.rejects(tabs.closeOwner({ owner }), { code: 'timeout', message: /not confirmed/ });
  tabs.prepare = async owner => {
    if (owner !== 'setup') return;
    stop();
    throw new Error('setup failed');
  };
  const opening = assert.rejects(tabs.open({ owner: 'setup' }), /closed while this one was opening/);
  await until(() => tabs.ending.has('setup'));
  await Promise.all([opening, unconfirmed('setup'), assert.rejects(tabs.open({ owner: 'late' }), { code: 'timeout' })]);
  await Promise.all([unconfirmed('setup'), unconfirmed('late')]);
  resume();
  await Promise.all([tabs.closeOwner({ owner: 'setup' }), tabs.closeOwner({ owner: 'late' })]);
  assert.equal(chrome.browser.contexts().length, before);
  assert.equal(tabs.ending.size, 0);
});

test('a session whose setup never ends fails to open and is closed', { timeout: 30_000 }, async t => {
  const { tabs, chrome } = await open(t);
  const before = chrome.browser.contexts().length;
  tabs.prepare = () => new Promise(() => {});
  await assert.rejects(tabs.open({ owner: 'new' }), { code: 'timeout', message: /ready in time/ });
  await until(() => chrome.browser.contexts().length === before);
});

test('closing a Chrome that does not answer kills it', { timeout: 40_000 }, async t => {
  const { chrome, id, stop } = await stopped(t);
  stop();
  await chrome.close();
  assert.throws(() => process.kill(id, 0), { code: 'ESRCH' });
});
