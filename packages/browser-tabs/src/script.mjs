import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { relay } from './relay.mjs';
import { whyNot } from './script-line.mjs';

const NODE = fileURLToPath(new URL('script-node.mjs', import.meta.url));
const PYTHON = fileURLToPath(new URL('script-python.py', import.meta.url));
const TEST = /\.(spec|test)\.[cm]?[jt]sx?$/;
const KEPT_CHARS = 1 << 20;
const END_MS = 3000;
const bound = new WeakMap();

const refused = message => Object.assign(new Error(message), { code: 'invalid' });

function upFrom(file, names) {
  for (let at = path.dirname(file); ; at = path.dirname(at)) {
    const name = names.find(one => fs.existsSync(path.join(at, one)));
    if (name) return path.join(at, name);
    if (path.dirname(at) === at) return undefined;
  }
}

const loading = (env, given) => ({ ...env, BROWSER_TABS_SCRIPT: JSON.stringify(given), NODE_OPTIONS: `${env.NODE_OPTIONS ?? ''} --disable-warning=DEP0205 --import=${pathToFileURL(NODE)}`.trim() });

// Listing the tests loads the file, so the line stops that too. Then no test is reached
// before the line, and the run itself stops there while it loads.
async function testAt({ cli, named, file, line, args, cwd, env, signal }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'script-tests-'));
  const list = path.join(dir, 'tests.json');
  const reached = path.join(dir, 'reached');
  try {
    const said = await new Promise(resolve => {
      execFile(process.execPath, [cli, 'test', named, '--list', '--reporter=json', ...args], { cwd, env: { ...loading(env, { file, line, test: true, reached }), PLAYWRIGHT_JSON_OUTPUT_NAME: list }, signal, killSignal: 'SIGKILL', maxBuffer: KEPT_CHARS * 16 }, (_, out, err) => resolve(out + err));
    });
    if (signal.aborted || fs.existsSync(reached)) return undefined;
    if (!fs.existsSync(list)) throw refused(`Playwright could not list the tests in ${path.basename(file)}: ${said.trim().slice(-2000)}`);
    const { suites = [], errors = [], config } = JSON.parse(fs.readFileSync(list, 'utf8'));
    const lines = [];
    const collect = suite => {
      for (const one of suite.specs ?? []) if (path.resolve(config.rootDir, one.file) === file) lines.push(one.line);
      for (const one of suite.suites ?? []) collect(one);
    };
    suites.forEach(collect);
    if (lines.length === 0) throw refused(`Playwright found no test in ${path.basename(file)}: ${errors.map(({ message }) => message).join(' ').slice(0, 2000)}`);
    const above = lines.filter(one => one <= line);
    return above.length > 0 ? Math.max(...above) : Math.min(...lines);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function commandFor({ file, args, cwd, env, line, joinable, signal }) {
  if (file.endsWith('.py')) {
    if (!joinable) throw refused("in the user's Chrome a script is JavaScript; Python scripts run in a private browser");
    const python = upFrom(file, ['.venv/bin/python', 'venv/bin/python']) ?? (env.VIRTUAL_ENV ? path.join(env.VIRTUAL_ENV, 'bin/python') : 'python3');
    return { command: python, argv: ['-u', PYTHON], cwd };
  }
  if (!/\.[cm]?[jt]s$/.test(file)) throw refused('a script is a .mjs, .js, .cjs, .ts or .py file');
  if (!TEST.test(file)) return { command: process.execPath, argv: [NODE], cwd };
  if (!joinable) throw refused("in the user's Chrome a script works on page; Playwright tests run in a private browser");
  let cli;
  try {
    cli = createRequire(file).resolve('@playwright/test/cli');
  } catch {
    throw refused(`@playwright/test is not installed for ${file}`);
  }
  const config = upFrom(file, ['ts', 'js', 'mjs', 'cjs', 'mts', 'cts'].map(kind => `playwright.config.${kind}`));
  const named = file.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const folder = config ? path.dirname(config) : path.dirname(file);
  const at = line && await testAt({ cli, named: `${named}$`, file, line, args, cwd: folder, env, signal });
  return {
    command: process.execPath, test: true, cwd: folder,
    argv: [cli, 'test', `${named}$${at ? `:${at}` : ''}`, '--workers=1', '--retries=0', '--reporter=line', '--timeout=0', ...args],
  };
}

// Playwright serves a browser once, so scripts running side by side share it.
async function shared(browser) {
  const entry = bound.get(browser) ?? { users: 0, served: browser.bind('agent-hands', { host: '127.0.0.1', port: 0 }) };
  bound.set(browser, entry);
  entry.users++;
  const leave = async () => {
    if (--entry.users > 0) return;
    bound.delete(browser);
    await browser.unbind().catch(() => {});
  };
  try {
    return { endpoint: (await entry.served).endpoint, leave };
  } catch (error) {
    await leave();
    throw error;
  }
}

export async function runScript({ page, address, file: named, args = [], untilLine, timeoutMs, signal, cwd = process.cwd(), env: base = process.env }) {
  if (!fs.existsSync(named)) throw refused(`there is no script at ${named}`);
  const file = fs.realpathSync(named);
  const problem = untilLine && !file.endsWith('.py') && whyNot(untilLine, fs.readFileSync(file, 'utf8'));
  if (problem) throw refused(`${path.basename(file)} cannot stop at line ${untilLine}: ${problem}. Nothing was run`);
  const startedAt = Date.now();
  const late = AbortSignal.timeout(timeoutMs);
  const ready = signal ? AbortSignal.any([signal, late]) : late;
  const { command, argv, test = false, cwd: folder } = await commandFor({ file, args, cwd, env: base, line: untilLine, joinable: Boolean(address), signal: ready });
  if (ready.aborted) return { output: '', code: null, ended: signal?.aborted ? 'aborted' : 'timeout' };
  const cdp = await page.context().newCDPSession(page);
  const { targetInfo } = await cdp.send('Target.getTargetInfo');
  await cdp.detach();
  const ending = { reason: undefined, end: () => {} };
  const end = reason => {
    ending.reason ??= reason;
    ending.end();
  };
  const door = await relay({ address, contextId: targetInfo.browserContextId, stopped: () => end('stopped') });
  const served = address ? undefined : await shared(page.context().browser()).catch(error => {
    door.close();
    throw error;
  });
  const given = {
    file, args, line: untilLine, test, targetId: targetInfo.targetId, control: `http://127.0.0.1:${door.port}`,
    ...(served ? { endpoint: served.endpoint } : { relay: `ws://127.0.0.1:${door.port}` }),
  };
  const env = test ? loading(base, given) : { ...base, BROWSER_TABS_SCRIPT: JSON.stringify(given) };
  let output = '';
  let dropped = 0;
  const timer = setTimeout(() => end('timeout'), timeoutMs - (Date.now() - startedAt));
  const aborted = () => end('aborted');
  signal?.addEventListener('abort', aborted, { once: true });
  try {
    const code = await new Promise((resolve, reject) => {
      const child = spawn(command, argv, { cwd: folder, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
      const tell = name => {
        try {
          process.kill(-child.pid, name);
        } catch {}
      };
      let killing;
      ending.end = () => {
        door.close();
        tell('SIGINT');
        killing ??= setTimeout(() => tell('SIGKILL'), test ? END_MS : 100);
      };
      for (const stream of [child.stdout, child.stderr]) {
        const decoder = new StringDecoder('utf8');
        stream.on('data', chunk => {
          output += decoder.write(chunk);
          dropped += Math.max(0, output.length - KEPT_CHARS);
          output = output.slice(-KEPT_CHARS);
        });
      }
      child.once('error', reject);
      child.once('exit', () => tell('SIGKILL'));
      child.once('close', exit => {
        clearTimeout(killing);
        resolve(exit);
      });
      if (ending.reason || signal?.aborted) end('aborted');
    });
    const shown = output.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '').trim();
    return { output: dropped ? `[the first ${dropped} characters were dropped; write long output to a file]\n${shown}` : shown, code, ended: ending.reason };
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', aborted);
    door.close();
    await served?.leave();
  }
}
