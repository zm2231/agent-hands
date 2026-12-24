# @zmerchant/browser-tabs

Headless browser tabs for agents, on Playwright. Each owner gets its own cookies and tabs.

```js
import { Chrome, Output, Tabs } from '@zmerchant/browser-tabs';

const chrome = new Chrome({ dir: '/tmp/my-agent', disconnected: () => tabs.forget() });
const tabs = new Tabs({ browser: chrome, output: new Output('/tmp/my-agent/out') });

const { tab } = await tabs.open({ owner: 'agent-1', url: 'https://example.com' });
const { snapshot } = await tabs.snapshot({ owner: 'agent-1', tab, limit: 16_384 });
await tabs.act({ owner: 'agent-1', tab, kind: 'click', ref: 'e6' });
```

- `snapshot` lists the page with element refs such as `e6`. Refs also work inside iframes and open shadow DOM.
- `open`, `navigate` and `act` return once the page has loaded, the data it requested has arrived and it has gone 100 ms without changes, at most two seconds after the action lands or the page loads. If it is still busy, the result has `settled: false`. For something that shows up later, use `wait`. An action that closes its own tab returns `closed: true`.
- `navigate` first stops a script that has held the page for three seconds, because Chrome would otherwise wait for it to end. Chrome refuses to stop a script for an extension, so over such a connection `navigate` and `evaluate` fail and say to close the tab.
- Files a page downloads are kept until their owner is closed, with no limit on size. `new Tabs({ downloads: { fileBytes, ownerBytes } })` sets one per file and one for all of an owner's files. A download that goes over is cancelled and its file deleted. Chrome reports progress about twice a second, so a fast one can pass the limit for a moment. `downloads: false` turns them off.
- A ref that no longer matches fails at once with `stale_ref`.
- `evaluate` takes an expression, a function, or a script, which may use `await` and `return`. A script's result is its last value. With a `ref`, give a function such as `element => element.value`. After `timeoutMs` the call fails with `timeout`, but the script can still finish in the page. One that is still blocking the page three seconds later is stopped partway, and the error says so. When a script opens a dialog the call returns, and the script gets its time limit again once the dialog is answered.
- Tabs that a page opens belong to the same owner, and `opened` in the result of the action names them.
- `console` returns the last 500 console messages and uncaught errors. Chrome logs most failed requests there too.
- `requests` lists the last 500 requests of a tab since it was opened or claimed, and `request` returns one by `id` with its headers and response body. Cookie, authorization and token headers show only their length unless you pass `secrets: true`. Page, `fetch` and XHR bodies up to 1 MB are kept in memory, 10 MB per tab, so they can still be read after the page has moved on. Others are read from Chrome when asked, up to 10 MB.
- Results over `limit` bytes are cut, and `file` holds the whole result. A result that fits has no `file`.
- A dialog is not answered for you. Results carry `dialog` until you call `dialog`. To answer some at once, give `Tabs` an `answer(owner, { type, message })` that returns `{ accept, text }` for those.
- `use({ owner, tab, refs }, async (page, element) => …)` runs your own Playwright code on a tab, with the same handling of refs, dialogs and new tabs as `act`.
- `context(owner)` gives the Playwright options of an owner's context, and `prepare(owner, context)` runs before its first tab opens.

`Chrome` runs the installed Google Chrome and ends with your process, even when that crashes. It is headless unless you pass `headless: false`, and `args` adds Chrome flags. It needs macOS or Linux. To use another browser, pass any object with `browser` and `launch()`, and call `tabs.forget()` when it disconnects.
