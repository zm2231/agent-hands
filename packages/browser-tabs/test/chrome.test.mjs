import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { Chrome, Output, Tabs } from '../src/index.mjs';

const executablePath = process.env.BROWSER_TABS_CHROME;

const alive = pid => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

async function until(done) {
  const deadline = Date.now() + 8000;
  while (!done() && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 50));
  return done();
}

function folder(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'chrome-owner-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return path.join(root, 'browsers');
}

for (const end of ['SIGKILL', 'abort', 'exit', 'close']) {
  test(`Chrome and its folders go when the owner ends by ${end}`, async t => {
    const dir = folder(t);
    const owner = spawn(process.execPath, [new URL('owner.mjs', import.meta.url).pathname, dir, end], { stdio: ['ignore', 'pipe', 'inherit'] });
    let out = '';
    owner.stdout.on('data', chunk => { out += chunk; });
    await new Promise(resolve => owner.once('close', resolve));
    const { pids, profile } = JSON.parse(out);
    assert.ok(pids.length > 1);
    assert.ok(await until(() => !pids.some(alive)), 'Chrome processes are left');
    assert.ok(await until(() => !fs.existsSync(profile)), 'the profile folder is left');
    if (end !== 'close') assert.ok(await until(() => !fs.existsSync(dir)), 'the browser folder is left');
    assert.deepEqual(fs.existsSync(dir) ? fs.readdirSync(dir).filter(name => name.startsWith('chrome-')) : [], []);
  });
}

test('closing one Chrome leaves the next one and its tabs alone', async t => {
  const dir = folder(t);
  let lost = 0;
  const chrome = new Chrome({ dir, executablePath, disconnected: () => { lost++; } });
  const tabs = new Tabs({ browser: chrome, output: new Output(path.join(dir, 'out')) });
  t.after(() => chrome.close());
  await tabs.open({ owner: 'a' });
  const first = chrome.browser;
  await tabs.closeOwner({ owner: 'a' });
  const closing = chrome.close();
  await tabs.open({ owner: 'b' });
  await closing;
  assert.notEqual(chrome.browser, first);
  assert.equal((await tabs.list({ owner: 'b' })).tabs.length, 1);
  assert.equal(lost, 0);
});

test('a Chrome that cannot start leaves nothing behind', async t => {
  const dir = folder(t);
  const chrome = new Chrome({ dir, executablePath: '/nowhere/chrome' });
  await assert.rejects(chrome.launch());
  assert.deepEqual(fs.readdirSync(dir), []);
});
