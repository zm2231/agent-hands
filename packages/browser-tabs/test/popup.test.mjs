import assert from 'node:assert/strict';
import test from 'node:test';
import { open, ref } from './support.mjs';

test('tabs a page opens are reported, listed and usable', { timeout: 30_000 }, async t => {
  const { run, host, url } = await open(t, {
    '/': `<a href="/slow" target="_blank">Plain</a><a href="/slow" target="_blank" rel="noopener">Apart</a>
<button onclick="window.open('/slow'); window.open('/quick')">Two</button><button onclick="document.title = 'none'">None</button>`,
    '/slow': (request, response) => setTimeout(() => {
      response.writeHead(200, { 'content-type': 'text/html' });
      response.end('<title>Slow</title><button onclick="alert(1)">Alert</button>');
    }, 400),
    '/quick': '<title>Quick</title>',
  });
  const { snapshot } = await run('snapshot');
  const click = name => run('act', { kind: 'click', ref: ref(snapshot, `"${name}"`) });
  for (const [name, paths] of [['Plain', ['/slow']], ['Apart', ['/slow']], ['Two', ['/quick', '/slow']]]) {
    const { opened } = await click(name);
    assert.deepEqual(opened.map(tab => tab.url).sort(), paths.map(path => url + path), name);
  }
  assert.equal((await click('None')).opened, undefined);
  const { tabs } = await host.tabs.list({ owner: 'session-a' });
  assert.equal(tabs.length, 5);
  const { tab } = tabs.find(({ title }) => title === 'Slow');
  const page = await host.tabs.snapshot({ owner: 'session-a', tab, limit: 4096 });
  assert.equal((await host.tabs.act({ owner: 'session-a', tab, kind: 'click', ref: ref(page.snapshot, '"Alert"') })).dialog.type, 'alert');
  await host.tabs.closeOwner({ owner: 'session-a' });
  assert.deepEqual((await host.tabs.list({ owner: 'session-a' })).tabs, []);
});
