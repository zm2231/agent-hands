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
  await tabs.drawn(tab, (async () => {
    for (const end = Date.now() + 2000; Date.now() < end;) {
      const { data } = await tab.session.send('Page.captureScreenshot', { format: 'png' });
      widths.add(Buffer.from(data, 'base64').readUInt32BE(16));
    }
  })());
  assert.deepEqual([...widths], [1280]);
});

test('a film is refused when it is too long or has too many pictures', async () => {
  const tabs = new Tabs({ browser: {}, output: {} });
  tabs.tab = () => ({ dialog: null });
  await assert.rejects(tabs.film({ ms: 60_000 }), /100 to 10000 ms/);
  await assert.rejects(tabs.film({ frames: 40 }), /2 to 12 frames/);
});
