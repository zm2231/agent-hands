import { chromium } from 'playwright-core';

// Playwright creates no contexts in a browser it joins, so every owner gets the
// one that is there. It is wrapped because closing it would close the user's tabs.
export async function connect(url) {
  const browser = await chromium.connectOverCDP(url, { isLocal: true, noDefaults: true });
  const [context] = browser.contexts();
  const shared = Object.create(context, Object.fromEntries(['newPage', 'newCDPSession', 'on', 'once', 'off'].map(name => [name, { value: context[name].bind(context) }])));
  return { context, source: { browser: { isConnected: () => browser.isConnected(), newContext: async () => shared }, launch: async () => {} }, browser };
}
