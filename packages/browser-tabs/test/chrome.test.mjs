import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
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

async function until(done, every = 50) {
  const deadline = Date.now() + 8000;
  while (!done() && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, every));
  return done();
}

function folder(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'chrome-owner-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return path.join(root, 'browsers');
}

for (const end of ['SIGKILL', 'both', 'abort', 'exit', 'close']) {
  test(`Chrome and its folders go when the owner ends by ${end}`, async t => {
    const dir = folder(t);
    const owner = spawn(process.execPath, [new URL('owner.mjs', import.meta.url).pathname, dir, end], { stdio: ['ignore', 'pipe', 'inherit'] });
    t.after(() => owner.kill('SIGKILL'));
    let out = '';
    owner.stdout.on('data', chunk => { out += chunk; });
    await new Promise(resolve => owner.once('close', resolve));
    const { pids, profile, socket } = JSON.parse(out);
    assert.ok(pids.length > 1);
    assert.ok(await until(() => !pids.some(alive)), 'Chrome processes are left');
    assert.ok(await until(() => !fs.existsSync(profile)), 'the profile folder is left');
    if (end !== 'close') assert.ok(await until(() => !fs.existsSync(dir)), 'the browser folder is left');
    assert.ok(socket);
    assert.ok(await until(() => !fs.existsSync(path.dirname(socket))), `the socket folder is left: ${socket}`);
    assert.deepEqual(fs.existsSync(dir) ? fs.readdirSync(dir).filter(name => name.startsWith('chrome-')) : [], []);
  });
}

const running = dir => execFileSync('ps', ['-axww', '-o', 'args='], { encoding: 'utf8' }).split('\n').filter(args => args.includes(`--browser-tabs-files=${dir}`));

test('an owner killed at any moment of a launch leaves nothing behind', async t => {
  await Promise.all([0, 20, 40, 80, 120, 180, 260, 400].map(async delay => {
    const dir = folder(t);
    const temp = path.dirname(dir);
    const owner = spawn(process.execPath, [new URL('owner.mjs', import.meta.url).pathname, dir, 'launching'], { stdio: ['ignore', 'pipe', 'ignore'], env: { ...process.env, TMPDIR: temp } });
    t.after(() => owner.kill('SIGKILL'));
    await new Promise(resolve => owner.stdout.once('data', resolve));
    await new Promise(resolve => setTimeout(resolve, delay));
    owner.kill('SIGKILL');
    await new Promise(resolve => setTimeout(resolve, 3000));
    assert.ok(await until(() => running(dir).length === 0, 500), `Chrome is left after ${delay} ms`);
    const left = () => fs.readdirSync(temp).filter(name => !name.startsWith('.') && fs.existsSync(path.join(temp, name)) && fs.readdirSync(path.join(temp, name)).length > 0);
    assert.ok(await until(() => left().length === 0), `files are left after ${delay} ms: ${left()}`);
    assert.ok(await until(() => !fs.existsSync(dir)), `the browser folder is left after ${delay} ms`);
  }));
});

test('a Chrome that dies with its owner during a launch leaves nothing behind', async t => {
  await Promise.all([1, 2, 3, 4].map(async () => {
    const dir = folder(t);
    const temp = path.dirname(dir);
    const owner = spawn(process.execPath, [new URL('owner.mjs', import.meta.url).pathname, dir, 'launching'], { stdio: ['ignore', 'pipe', 'ignore'], env: { ...process.env, TMPDIR: temp } });
    t.after(() => owner.kill('SIGKILL'));
    let started;
    assert.ok(await until(() => {
      started = execFileSync('ps', ['-axww', '-o', 'pid=,args='], { encoding: 'utf8' }).split('\n').find(line => line.includes(`--browser-tabs-files=${dir}`));
      const kept = fs.readdirSync(temp).find(name => name.startsWith('bt-'));
      return started && fs.existsSync(path.join(temp, kept, 'profile')) && fs.readdirSync(path.join(temp, kept, 'profile')).length > 0;
    }, 5), 'Chrome did not start');
    process.kill(-Number(started.trim().split(' ')[0]), 'SIGKILL');
    owner.kill('SIGKILL');
    await new Promise(resolve => setTimeout(resolve, 3000));
    assert.deepEqual(running(dir), []);
    assert.deepEqual(fs.readdirSync(temp).filter(name => /^(bt-|playwright_)/.test(name)), []);
  }));
});

test('closing during a launch ends that Chrome, and the next launch works', async t => {
  const dir = folder(t);
  const chrome = new Chrome({ dir, executablePath });
  t.after(() => chrome.close());
  for (const delay of [0, 50, 150]) {
    const launch = chrome.launch();
    const ended = delay === 0 ? assert.rejects(launch, /closed while it was starting/) : launch.catch(() => {});
    await new Promise(resolve => setTimeout(resolve, delay));
    await chrome.close();
    await ended;
    assert.deepEqual(running(dir), []);
    assert.equal(chrome.browser, null);
  }
  await Promise.all([chrome.launch(), chrome.launch()]);
  assert.equal(running(dir).length, 1);
});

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

test('a Chrome that is slow to write its address still starts, ready for scripts', async t => {
  const chrome = new Chrome({ dir: folder(t), scripts: true, executablePath });
  t.after(() => chrome.close());
  const { readFile } = fs.promises;
  const early = [Object.assign(new Error('not there yet'), { code: 'ENOENT' }), '', '92'];
  t.mock.method(fs.promises, 'readFile', async (file, ...rest) => {
    if (!String(file).endsWith('DevToolsActivePort') || !early.length) return readFile(file, ...rest);
    const answer = early.shift();
    if (answer instanceof Error) throw answer;
    return answer;
  });
  await chrome.launch();
  assert.equal(early.length, 0);
  assert.match(chrome.address, /^ws:\/\/127\.0\.0\.1:\d+\/devtools\/browser\/[\w-]{36}$/);
});
