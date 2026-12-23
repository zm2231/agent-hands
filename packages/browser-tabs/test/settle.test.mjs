import assert from 'node:assert/strict';
import test from 'node:test';
import { open, ref } from './support.mjs';

test('data a page requests has arrived when an action returns', { timeout: 30_000 }, async t => {
  const list = "<p id=out>Loading</p><script>const load = () => fetch('/data').then(r => r.text()).then(text => { out.textContent = text; });";
  const { run, url } = await open(t, {
    '/': `${list}</script><button onclick="load()">Refresh</button>`,
    '/list': `${list} load();</script>`,
    '/data': (request, response) => setTimeout(() => response.end('three items'), 500),
    '/poll': "<p>ready</p><script>fetch('/never')</script><button onclick=\"document.title = 'hit'\">Hit</button>",
    '/never': () => {},
  });
  const { snapshot } = await run('snapshot');
  await run('act', { kind: 'click', ref: ref(snapshot, '"Refresh"') });
  assert.match((await run('text')).text, /three items/);
  assert.equal((await run('navigate', { url: `${url}/list` })).settled, undefined);
  assert.match((await run('text')).text, /three items/);
  const began = Date.now();
  assert.equal((await run('navigate', { url: `${url}/poll` })).settled, false);
  assert.ok(Date.now() - began < 4000);
});

test('a click that navigates can be read straight away, 100 times out of 100', { timeout: 60_000 }, async t => {
  const page = (n, how) => `<title>Page ${n}</title><p>on page ${n}</p>${how}`;
  let hits = 0;
  const { another } = await open(t, {
    '/': page(0, '<a href="/n?1">Next</a>'),
    '/n': (request, response) => setTimeout(() => {
      hits++;
      const n = Number(new URL(request.url, 'http://x').search.slice(1));
      const next = `/n?${n + 1}`;
      const how = n % 2 ? `<a href="${next}">Next</a>` : `<button onclick="setTimeout(() => location.href = '${next}', 30)">Next</button>`;
      response.writeHead(200, { 'content-type': 'text/html' });
      response.end(page(n, how));
    }, (hits % 5) * 40),
  });
  await Promise.all([0, 100, 200, 300].map(async start => {
    const run = await another(`/n?${start}`);
    for (let n = start + 1; n <= start + 25; n++) {
      const { snapshot } = await run('snapshot');
      const acted = await run('act', { kind: 'click', ref: ref(snapshot, '"Next"') });
      assert.equal(acted.settled, undefined);
      assert.match((await run('text')).text, new RegExp(`on page ${n}\\b`));
    }
  }));
});
