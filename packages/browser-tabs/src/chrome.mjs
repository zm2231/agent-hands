import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright-core';

// Installed Chrome keeps running after its owner dies while a page is open in a
// context of its own. This shell sees the owner's end of the pipe close, however
// the owner died, then ends Chrome's process group and removes its folders.
const GUARD = `while read -r _; do :; done
kill -KILL -- "-$1" 2>/dev/null
shift
for _ in 1 2 3 4 5 6 7 8 9 10; do rm -rf -- "$@" && exit; sleep 0.2; done`;

async function guard(browser, dir) {
  const session = await browser.newBrowserCDPSession();
  const { commandLine } = await session.send('SystemInfo.getInfo');
  const { processInfo } = await session.send('SystemInfo.getProcessInfo');
  await session.detach();
  const profile = commandLine.match(/--user-data-dir=(.*?)(?= --|$)/)?.[1];
  const pid = processInfo.find(({ type }) => type === 'browser')?.id;
  if (!profile || !pid) throw new Error('Chrome did not report its process and profile folder');
  const shell = spawn('/bin/sh', ['-c', GUARD, 'sh', String(pid), profile, dir], { detached: true, stdio: ['pipe', 'ignore', 'ignore'] });
  shell.stdin.on('error', () => {});
  await new Promise((resolve, reject) => { shell.once('spawn', resolve).once('error', reject); });
  shell.unref();
  shell.stdin.unref();
  return () => {
    shell.kill('SIGKILL');
    shell.stdin.destroy();
  };
}

export class Chrome {
  constructor({ dir, executablePath, disconnected }) {
    this.dir = dir;
    this.executablePath = executablePath;
    this.disconnected = disconnected;
    this.browser = null;
  }

  async launch() {
    if (this.browser?.isConnected()) return;
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const artifactsDir = fs.mkdtempSync(path.join(this.dir, 'chrome-'));
    let browser;
    let release;
    const ended = () => {
      release?.();
      fs.rmSync(artifactsDir, { recursive: true, force: true });
      if (!browser || this.browser !== browser) return;
      this.browser = null;
      this.disconnected?.();
    };
    try {
      browser = await chromium.launch({
        headless: true,
        artifactsDir,
        handleSIGINT: false,
        handleSIGTERM: false,
        handleSIGHUP: false,
        ...(this.executablePath ? { executablePath: this.executablePath } : { channel: 'chrome' }),
      });
      release = await guard(browser, this.dir);
      if (!browser.isConnected()) throw new Error('Chrome stopped while it was starting');
    } catch (error) {
      await browser?.close().catch(() => {});
      ended();
      if (/distribution '\w+' is not found/.test(error.message)) throw Object.assign(new Error('Google Chrome is not installed; headless browsers run on it'), { code: 'no_browser' });
      throw error;
    }
    this.browser = browser;
    browser.on('disconnected', ended);
  }

  // A launch after this starts a new Chrome without waiting for the old one to end.
  async close() {
    const { browser } = this;
    this.browser = null;
    await browser?.close().catch(() => {});
  }
}
