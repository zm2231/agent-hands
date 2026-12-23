# @zmerchant/browser-tabs

Headless browser tabs for agents, on Playwright. Each owner gets its own cookies and tabs.

```js
import { chromium } from 'playwright-core';
import { Output, Tabs } from '@zmerchant/browser-tabs';

const source = {
  browser: null,
  async launch() {
    this.browser ??= await chromium.launch({ channel: 'chrome' });
  },
};
const tabs = new Tabs({ browser: source, output: new Output('/tmp/my-agent-output') });

const { tab } = await tabs.open({ owner: 'agent-1', url: 'https://example.com' });
const { snapshot } = await tabs.snapshot({ owner: 'agent-1', tab, limit: 16_384 });
await tabs.act({ owner: 'agent-1', tab, kind: 'click', ref: 'e6' });
```

- `snapshot` lists the page with element refs such as `e6`. Refs also work inside iframes and open shadow DOM.
- `act` waits for the page to load, or for 100 ms without changes, for at most two seconds. If it is still busy, the result has `settled: false`.
- A ref that no longer matches fails at once with `stale_ref`.
- `evaluate` takes an expression, a function, or a script that uses `await` or `return`.
- `console` returns messages, uncaught errors and failed requests since the tab opened.
- Results over `limit` bytes are cut, and `file` holds the whole result.
- A dialog is never answered for you. Results carry `dialog` until you call `dialog`.

Your code launches the browser, closes it, and calls `tabs.forget()` when it disconnects.
