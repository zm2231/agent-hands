# @zmerchant/browser-tabs

Headless browser tabs for agents, on Playwright. Each owner gets its own cookies and tabs.

```js
import { chromium } from 'playwright-core';
import { Output, Tabs } from '@zmerchant/browser-tabs';

const source = {
  browser: null,
  async launch() {
    if (!this.browser?.isConnected()) this.browser = await chromium.launch({ channel: 'chrome' });
  },
};
const tabs = new Tabs({ browser: source, output: new Output('/tmp/my-agent-output') });

const { tab } = await tabs.open({ owner: 'agent-1', url: 'https://example.com' });
const { snapshot } = await tabs.snapshot({ owner: 'agent-1', tab, limit: 16_384 });
await tabs.act({ owner: 'agent-1', tab, kind: 'click', ref: 'e6' });
```

- `snapshot` lists the page with element refs such as `e6`. Refs also work inside iframes and open shadow DOM.
- `act` returns once the page has loaded or gone 100 ms without changes, at most two seconds after the action lands. If it is still busy, the result has `settled: false`. For something that shows up later, use `wait`. An action that closes its own tab returns `closed: true`.
- A ref that no longer matches fails at once with `stale_ref`.
- `evaluate` takes an expression, a function, or a script, which may use `await` and `return`. A script's result is its last value. With a `ref`, give a function such as `element => element.value`. After `timeoutMs` the call fails with `timeout`, but the script can still finish in the page. One that is still blocking the page three seconds later is stopped partway, and the error says so.
- `console` returns the last 500 console messages and uncaught errors. Chrome logs most failed requests there too.
- Results over `limit` bytes are cut, and `file` holds the whole result.
- A dialog is never answered for you. Results carry `dialog` until you call `dialog`.

Your code launches the browser, closes it, and calls `tabs.forget()` when it disconnects.
