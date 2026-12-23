import assert from 'node:assert/strict';
import test from 'node:test';
import { open, ref } from './support.mjs';

test('tabs a page opens are reported, listed and usable', { timeout: 30_000 }, async t => {
  const { run, host, url } = await open(t, {
    '/': `<a href="/slow" target="_blank">Plain</a><a href="/slow" target="_blank" rel="noopener">Apart</a>
<button onclick="window.open('/slow'); window.open('/quick')">Two</button><button onclick="document.title = 'none'">None</button>
<button onclick="setTimeout(() => window.open('/quick'), 400)">Later</button><button onclick="window.open('/quick').close()">Brief</button>`,
    '/nest': `<script>window.open('/inner')</script>`,
    '/inner': `<title>Inner</title><button onclick="window.open('/quick')">Deeper</button>`,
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
  await click('Later');
  await new Promise(resolve => setTimeout(resolve, 900));
  assert.equal((await click('None')).opened, undefined, 'an earlier action opened it');
  assert.equal((await host.tabs.list({ owner: 'session-a' })).tabs.length, 6);
  const began = Date.now();
  await click('Brief');
  assert.ok(Date.now() - began < 3500);
  const nest = await host.tabs.open({ owner: 'session-b', url: `${url}/nest` });
  assert.equal(nest.opened.length, 1);
  const inner = await host.tabs.snapshot({ owner: 'session-b', tab: nest.opened[0].tab, limit: 4096 });
  const deeper = await host.tabs.act({ owner: 'session-b', tab: nest.opened[0].tab, kind: 'click', ref: ref(inner.snapshot, '"Deeper"') });
  assert.equal(deeper.opened[0].url, `${url}/quick`);
  assert.equal((await host.tabs.list({ owner: 'session-b' })).tabs.length, 3);
  const { tab } = tabs.find(({ title }) => title === 'Slow');
  const page = await host.tabs.snapshot({ owner: 'session-a', tab, limit: 4096 });
  assert.equal((await host.tabs.act({ owner: 'session-a', tab, kind: 'click', ref: ref(page.snapshot, '"Alert"') })).dialog.type, 'alert');
  await host.tabs.closeOwner({ owner: 'session-a' });
  assert.deepEqual((await host.tabs.list({ owner: 'session-a' })).tabs, []);
});

test('tabs opening while their owner is closed or Chrome is lost are not kept', { timeout: 30_000 }, async t => {
  const { run, host, another } = await open(t, { '/': `<button onclick="for (let n = 0; n < 5; n++) window.open('/')">Many</button>` });
  const { snapshot } = await run('snapshot');
  const acting = run('act', { kind: 'click', ref: ref(snapshot, '"Many"') }).catch(() => {});
  await new Promise(resolve => setTimeout(resolve, 60));
  await host.tabs.closeOwner({ owner: 'session-a' });
  await acting;
  await new Promise(resolve => setTimeout(resolve, 300));
  assert.equal(host.tabs.tabs.size, 0);
  const again = await another('/');
  const page = await again('snapshot');
  const lost = again('act', { kind: 'click', ref: ref(page.snapshot, '"Many"') }).catch(() => {});
  await new Promise(resolve => setTimeout(resolve, 60));
  await host.crash();
  await lost;
  await new Promise(resolve => setTimeout(resolve, 300));
  assert.equal(host.tabs.tabs.size, 0);
});
