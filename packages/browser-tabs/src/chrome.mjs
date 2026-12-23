import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright-core';

// Installed Chrome keeps running after its owner dies while a page is open in a
// context of its own. This shell sees the owner's end of the pipe close, however
// the owner died. It finds Chrome by the switch only that Chrome was given and
// checks it again just before the signal, so another process that has taken over
// the id is left alone. It repeats because Chrome may still be starting or
// writing its last files.
const OWNED = '--browser-tabs-files';
const GUARD = `keep=
profile=
while IFS= read -r line; do
  case $line in
    (keep) keep=1 ;;
    (*) profile=$line ;;
  esac
done
for _ in 1 2 3 4 5 6 7 8 9 10; do
  found=$(ps -axww -o pid=,args= | while read -r pid args; do
    case $args in (*"${OWNED}=$FILES"*)
      case $(ps -ww -o args= -p "$pid") in (*"${OWNED}=$FILES"*)
        kill -KILL -- "-$pid" 2>/dev/null || kill -KILL "$pid" 2>/dev/null ;;
      esac
      case $args in (*--user-data-dir=*)
        args=\${args#*--user-data-dir=}
        printf '%s\n' "\${args%% --*}" ;;
      esac ;;
    esac
  done | head -n 1)
  [ -n "$found" ] && profile=$found
  rm -rf -- "$FILES" "$TEMP"
  [ -n "$profile" ] && rm -rf -- "$profile"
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
    profile: folder => shell.stdin.write(`${folder}\n`),
    release: () => shell.stdin.end('keep\n'),
  };
}

async function profileOf(browser) {
  const session = await browser.newBrowserCDPSession();
  const { commandLine } = await session.send('SystemInfo.getInfo');
  await session.detach();
  const profile = commandLine.match(/--user-data-dir=(.*?)(?= --|$)/)?.[1];
  if (!profile) throw new Error('Chrome did not report its profile folder');
  return profile;
}

export class Chrome {
  constructor({ dir, executablePath, disconnected }) {
    this.dir = dir;
    this.executablePath = executablePath;
    this.disconnected = disconnected;
    this.browser = null;
    this.starting = null;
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
    // Chrome on Linux leaves files in the temporary folder when it is killed. This
    // path is short because a socket goes in it, and those allow 107 characters.
    const temp = path.join(os.tmpdir(), `bt-${randomUUID().slice(0, 13)}`);
    const guarded = await guard(this.dir, files, temp);
    let browser;
    try {
      fs.mkdirSync(files, { recursive: true, mode: 0o700 });
      if (process.platform === 'linux') fs.mkdirSync(temp, { mode: 0o700 });
      browser = await chromium.launch({
        headless: true,
        artifactsDir: files,
        args: [`${OWNED}=${files}`],
        ...(process.platform === 'linux' ? { env: { ...process.env, TMPDIR: temp } } : {}),
        handleSIGINT: false,
        handleSIGTERM: false,
        handleSIGHUP: false,
        ...(this.executablePath ? { executablePath: this.executablePath } : { channel: 'chrome' }),
      });
      guarded.profile(await profileOf(browser));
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
    browser.on('disconnected', () => {
      fs.rmSync(files, { recursive: true, force: true });
      guarded.release();
      if (this.browser !== browser) return;
      this.browser = null;
      this.disconnected?.();
    });
  }

  // Also ends a Chrome that is still starting. A launch after this starts a new
  // Chrome without waiting for the old one to end.
  async close() {
    const { browser, starting } = this;
    this.browser = null;
    this.starting = null;
    if (starting) starting.closed = true;
    await Promise.all([browser?.close().catch(() => {}), starting?.done.catch(() => {})]);
  }
}
