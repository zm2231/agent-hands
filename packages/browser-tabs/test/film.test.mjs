import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { Chrome, Output, Tabs } from '../src/index.mjs';

test('waking Chrome during a slow screenshot does not change the picture', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tabs-film-'));
  const chrome = new Chrome({ dir: path.join(root, 'chrome'), executablePath: process.env.BROWSER_TABS_CHROME });
  const tabs = new Tabs({ browser: chrome, output: new Output(path.join(root, 'out')) });
  t.after(async () => {
    await chrome.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const { tab: id } = await tabs.open({ owner: 'a', url: 'data:text/html,<title>Still</title><h1>Still</h1>' });
  const tab = tabs.tab({ owner: 'a', tab: id });
  const widths = new Set();
  await tabs.drawn(tab, async () => {
    for (const end = Date.now() + 2000; Date.now() < end;) {
      const { data } = await tab.session.send('Page.captureScreenshot', { format: 'png' });
      widths.add(Buffer.from(data, 'base64').readUInt32BE(16));
    }
  });
  assert.deepEqual([...widths], [1280]);
});

test('a film is refused when it is too long or has too many pictures', async () => {
  const tabs = new Tabs({ browser: {}, output: {} });
  tabs.tab = () => ({ dialog: null });
  await assert.rejects(tabs.film({ ms: 60_000 }), /100 to 10000 ms/);
  await assert.rejects(tabs.film({ frames: 40 }), /2 to 12 frames/);
});

test('a film waits until its element can be clicked, survives a page change, reports a new tab, and never clicks once it is over', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tabs-film-'));
  const chrome = new Chrome({ dir: path.join(root, 'chrome'), executablePath: process.env.BROWSER_TABS_CHROME });
  const tabs = new Tabs({ browser: chrome, output: new Output(path.join(root, 'out')) });
  t.after(async () => {
    await chrome.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const file = path.join(root, 'page.html');
  fs.writeFileSync(file, `<title>Film</title><button id=late disabled onclick="document.body.style.background = 'red'">Late</button><a id=pop href="about:blank#new" target=_blank>Pop</a><a id=go href="about:blank#there">Go</a><button id=ask onclick="window.clicks = (window.clicks ?? 0) + 1">Ask</button><script>setTimeout(() => { late.disabled = false; }, 1500)</script>`);
  const { tab } = await tabs.open({ owner: 'a', url: `file://${file}` });
  const at = { owner: 'a', tab };
  const late = await tabs.film({ ...at, selector: '#late', ms: 400, frames: 3 });
  assert.equal(late.frames.length, 3);
  assert.ok(!late.frames[0].image.equals(late.frames[2].image));
  assert.equal((await tabs.film({ ...at, selector: '#pop', ms: 400, frames: 3 })).opened.length, 1);

  const page = tabs.page(at);
  await page.evaluate(() => { setTimeout(() => confirm('Sure?'), 5); });
  const asked = await tabs.film({ ...at, selector: '#ask', ms: 5000, frames: 3 });
  assert.equal(asked.dialog.message, 'Sure?');
  assert.equal(asked.frames.length, 0);
  await tabs.dialog({ ...at, accept: false });
  await new Promise(resolve => setTimeout(resolve, 1000));
  assert.equal(await page.evaluate(() => window.clicks ?? 0), 0);

  let taken = 0;
  const session = { send: async method => { taken += method === 'Page.captureScreenshot'; return { result: { value: { width: 100, height: 100, ratio: 1 } } }; } };
  await assert.rejects(tabs.filmed(tabs.tab(at), session, {}, { ms: 100, count: 2, frames: [], over: true }), /film is over/);
  assert.equal(taken, 0);

  let ended = false;
  tabs.tab(at).picturing = new Promise(resolve => setTimeout(resolve, 400)).then(() => { ended = true; tabs.tab(at).picturing = null; });
  assert.equal((await tabs.use(at, async own => { await own.screenshot(); return ended; })).value, true);

  const gone = await tabs.film({ ...at, selector: '#go', ms: 600, frames: 3 });
  assert.match(gone.url, /#there$/);
  assert.ok(gone.frames.length >= 2);
});

test('a picture waits for an earlier one that ran out of time, and gives up on one that never ends', async t => {
  const awake = setInterval(() => {}, 1000);
  t.after(() => clearInterval(awake));
  const tabs = new Tabs({ browser: {}, output: {} });
  const tab = { page: { context: () => ({ newCDPSession: async () => ({ on() {}, off() {}, send: async () => {}, detach: async () => {} }) }) } };
  const events = [];
  let finish;
  const slow = tabs.drawn(tab, () => new Promise(resolve => { finish = resolve; }));
  await new Promise(resolve => setTimeout(resolve, 20));
  const next = tabs.drawn(tab, async () => { events.push('next started'); return 'next'; });
  await new Promise(resolve => setTimeout(resolve, 300));
  events.push('slow ended');
  finish('slow');
  assert.deepEqual([await slow, await next], ['slow', 'next']);
  assert.deepEqual(events, ['slow ended', 'next started']);
  assert.equal(tab.picturing, null);

  tab.picturing = new Promise(() => {});
  await assert.rejects(tabs.drawn(tab, async () => 'too early'), /earlier picture/);
  assert.equal(await tabs.drawn(tab, async () => 'fine'), 'fine');
});
