import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { chromium } from 'playwright-core';

// Installed Chrome keeps running after its owner dies while a page is open in a
// context of its own. This shell sees the owner's end of the pipe close, however
// the owner died. It finds Chrome by the switch only that Chrome was given and
// checks it again just before the signal, so another process that has taken over
// the id is left alone. It repeats because Chrome may still be starting or
// writing its last files. A killed Chrome also leaves the folder of its socket,
// which it puts in the system's temporary folder whatever TMPDIR says.
const OWNED = '--browser-tabs-files';
const CLOSE_MS = 10_000;
const ADDRESS_MS = 10_000;
const GUARD = `keep=
sockets=
while IFS= read -r line; do
  case $line in
    (keep) keep=1 ;;
    (*) sockets=$line ;;
  esac
done
for _ in 1 2 3 4 5 6 7 8 9 10; do
  ps -axww -o pid=,args= | while read -r pid args; do
    case $args in (*"${OWNED}=$FILES"*)
      case $(ps -ww -o args= -p "$pid") in (*"${OWNED}=$FILES"*)
        kill -KILL -- "-$pid" 2>/dev/null || kill -KILL "$pid" 2>/dev/null ;;
      esac
    esac
  done
  link=$(readlink "$TEMP/profile/SingletonSocket") && sockets=$link
  rm -rf -- "$FILES" "$TEMP"
  case $sockets in (*/com.google.Chrome.*/*|*/org.chromium.Chromium.*/*) rm -rf -- "\${sockets%/*}" ;; esac
  [ -z "$keep" ] && rm -rf -- "$DIR"
  sleep 0.2
done`;

async function guard(dir, files, temp) {
  const shell = spawn('/bin/sh', ['-c', GUARD], { detached: true, stdio: ['pipe', 'ignore', 'ignore'], env: { PATH: '/usr/bin:/bin:/usr/sbin:/sbin', DIR: dir, FILES: files, TEMP: temp } });
  shell.stdin.on('error', () => {});
  await new Promise((resolve, reject) => { shell.once('spawn', resolve).once('error', reject); });
  shell.unref();
  shell.stdin.unref();
  return {
    sockets: link => shell.stdin.write(`${link}\n`),
    release: () => shell.stdin.end('keep\n'),
  };
}

// Chrome can answer over its pipe before it has written this file.
async function addressOf(file, running) {
  const deadline = Date.now() + ADDRESS_MS;
  while (running() && Date.now() < deadline) {
    const [, port, route] = /^(\d+)\n(\/devtools\/browser\/[\w-]{36})/.exec(await fs.promises.readFile(file, 'utf8').catch(() => '')) ?? [];
    if (port) return `ws://127.0.0.1:${port}${route}`;
    await pause(20);
  }
  if (running()) throw new Error(`Chrome did not give the address scripts need within ${ADDRESS_MS / 1000} seconds; try again`);
}

export class Chrome {
  constructor({ dir, executablePath, headless = true, args = [], scripts = false, disconnected }) {
    this.dir = dir;
    this.scripts = scripts;
    this.address = null;
    this.downloads = null;
    this.headless = headless;
    this.args = args;
    this.executablePath = executablePath;
    this.disconnected = disconnected;
    this.browser = null;
    this.starting = null;
    this.release = null;
  }

  async launch() {
    if (this.browser?.isConnected()) return;
    if (!this.starting) {
      const starting = { closed: false };
      starting.done = this.start(starting).finally(() => {
        if (this.starting === starting) this.starting = null;
      });
      this.starting = starting;
    }
    await this.starting.done;
  }

  async start(starting) {
    const files = path.join(this.dir, `chrome-${randomUUID()}`);
    // Holds the profile, and on Linux the temporary files a killed Chrome leaves.
    // This path is short because a socket goes in it, and those allow 107 characters.
    // Only the shell removes it, since Chrome still writes here as it closes.
    const temp = path.join(os.tmpdir(), `bt-${randomUUID().slice(0, 13)}`);
    const guarded = await guard(this.dir, files, temp);
    starting.release = guarded.release;
    let browser;
    let address;
    try {
      fs.mkdirSync(files, { recursive: true, mode: 0o700 });
      fs.mkdirSync(temp, { mode: 0o700 });
      const own = await chromium.launchPersistentContext(path.join(temp, 'profile'), {
        headless: this.headless,
        artifactsDir: files,
        args: [`${OWNED}=${files}`, ...(this.scripts ? ['--remote-debugging-port=0'] : []), ...this.args],
        ...(process.platform === 'linux' ? { env: { ...process.env, TMPDIR: temp } } : {}),
        handleSIGINT: false,
        handleSIGTERM: false,
        handleSIGHUP: false,
        ...(this.executablePath ? { executablePath: this.executablePath } : { channel: 'chrome' }),
      });
      browser = own.browser();
      guarded.sockets(await fs.promises.readlink(path.join(temp, 'profile', 'SingletonSocket')).catch(() => ''));
      // Closing its only window can end a visible Chrome.
      if (this.headless) await own.pages()[0]?.close();
      if (this.scripts) address = await addressOf(path.join(temp, 'profile', 'DevToolsActivePort'), () => !starting.closed && browser.isConnected());
      if (starting.closed) throw new Error('Chrome was closed while it was starting');
      if (!browser.isConnected()) throw new Error('Chrome stopped while it was starting');
    } catch (error) {
      await browser?.close().catch(() => {});
      fs.rmSync(files, { recursive: true, force: true });
      guarded.release();
      if (/distribution '\w+' is not found/.test(error.message)) throw Object.assign(new Error('Google Chrome is not installed; headless browsers run on it'), { code: 'no_browser' });
      throw error;
    }
    this.browser = browser;
    if (address) this.address = address;
    this.downloads = files;
    this.release = guarded.release;
    browser.on('disconnected', () => {
      fs.rmSync(files, { recursive: true, force: true });
      guarded.release();
      if (this.browser !== browser) return;
      this.browser = null;
      this.disconnected?.();
    });
  }

  // Also ends a Chrome that is still starting. A launch after this starts a new
  // Chrome without waiting for the old one to end. One that does not answer is killed.
  async close() {
    const { browser, starting, release } = this;
    this.browser = null;
    this.starting = null;
    if (starting) starting.closed = true;
    const ended = Promise.all([browser?.close().catch(() => {}), starting?.done.catch(() => {})]).then(() => true);
    if (await Promise.race([ended, pause(CLOSE_MS, false, { ref: false })])) return;
    if (browser) release();
    starting?.release?.();
    await Promise.race([ended, pause(CLOSE_MS, false, { ref: false })]);
  }
}
