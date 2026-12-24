import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright-core';
import { Output, Tabs } from '../src/index.mjs';

class TestBrowser {
  browser = null;
  held = null;

  async launch() {
    await this.held;
    if (this.browser?.isConnected()) return;
    const executablePath = process.env.BROWSER_TABS_CHROME;
    this.browser = await chromium.launch({ headless: true, ...(executablePath ? { executablePath } : { channel: 'chrome' }) });
    this.browser.on('disconnected', () => this.disconnected?.());
  }
}

export function startHost(t, options) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'browser-tabs-'));
  const browser = new TestBrowser();
  const tabs = new Tabs({ browser, output: new Output(path.join(dir, 'out')), ...options });
  browser.disconnected = () => tabs.forget();
  t.after(async () => {
    await browser.browser?.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return {
    tabs,
    dir,
    hold(until) { browser.held = until; },
    chrome: () => browser.browser,
    async crashPage(index) {
      const page = browser.browser.contexts()[0].pages()[index];
      const session = await page.context().newCDPSession(page);
      session.send('Page.crash').catch(() => {});
    },
    async crash() {
      const session = await browser.browser.newBrowserCDPSession();
      await session.send('Browser.crash').catch(() => {});
    },
  };
}

export async function call(host, method, params = {}) {
  try {
    return { result: await host.tabs[method.replace('tabs.', '')](params) };
  } catch (error) {
    return { error: { code: error.code ?? 'failed', message: error.message } };
  }
}

const LIMIT = 16 << 10;
const owner = 'session-a';

async function serve(t, pages) {
  const server = http.createServer(async (request, response) => {
    const page = pages[new URL(request.url, 'http://x').pathname];
    if (typeof page === 'function') return page(request, response);
    response.writeHead(page === undefined ? 404 : 200, { 'content-type': 'text/html; charset=utf-8' });
    response.end(page ?? 'missing');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  return `http://127.0.0.1:${server.address().port}`;
}

export async function open(t, pages, options) {
  const url = await serve(t, pages);
  const host = startHost(t, options);
  const { tab } = await host.tabs.open({ owner, url: `${url}/` });
  return {
    url,
    host,
    another: async (path, owner = 'session-a') => {
      const { tab: id } = await host.tabs.open({ owner, url: path === null ? undefined : url + path });
      return (method, params) => host.tabs[method]({ owner, tab: id, limit: LIMIT, ...params });
    },
    run: (method, params) => host.tabs[method]({ owner, tab, limit: LIMIT, ...params }),
    fail: async (method, params) => (await call(host, method, { owner, tab, limit: LIMIT, ...params })).error,
  };
}

export function ref(snapshot, line) {
  const found = snapshot.split('\n').find(text => text.includes(line));
  assert.ok(found, `no ${line} in\n${snapshot}`);
  return found.match(/\[ref=(\w+)\]/)[1];
}
