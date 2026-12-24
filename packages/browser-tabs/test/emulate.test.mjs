import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { Chrome, Output, Tabs } from '../src/index.mjs';
import { atWidth } from '../src/tabs.mjs';

const PAGE = `<!doctype html><meta name=viewport content="width=device-width"><title>Phone</title><button id=go style="width: 200px; height: 80px">Go</button><button id=pop onclick="window.open('/pop')">Pop</button>
<script>window.seen = []; for (const type of ['touchstart', 'touchend', 'mousedown', 'click']) go.addEventListener(type, () => seen.push(type));</script>`;
const FACTS = `({ width: innerWidth, height: innerHeight, screen: screen.height, ratio: devicePixelRatio, touch: navigator.maxTouchPoints, coarse: matchMedia('(pointer: coarse)').matches, agent: navigator.userAgent, platform: navigator.platform, mobile: navigator.userAgentData?.mobile ?? null })`;

test('a tab acts as a phone, on a slow network and processor, and as itself again', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tabs-emulate-'));
  const agents = [];
  const server = http.createServer((request, response) => {
    agents.push(request.headers['user-agent']);
    if (request.url === '/big') return void response.end('x'.repeat(50_000));
    response.writeHead(200, { 'content-type': 'text/html' }).end(PAGE);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const chrome = new Chrome({ dir: path.join(root, 'chrome'), executablePath: process.env.BROWSER_TABS_CHROME });
  const tabs = new Tabs({ browser: chrome, output: new Output(path.join(root, 'out')) });
  t.after(async () => {
    await chrome.close();
    server.closeAllConnections();
    server.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const url = `http://127.0.0.1:${server.address().port}/`;
  const { tab } = await tabs.open({ owner: 'a', url });
  const at = { owner: 'a', tab };
  const run = async expression => JSON.parse((await tabs.evaluate({ ...at, expression, json: true, limit: 9999 })).result);
  const before = await run(FACTS);

  assert.deepEqual((({ device, viewport }) => ({ device, viewport }))(await tabs.emulate({ ...at, device: 'iphone 15' })), { device: 'iPhone 15', viewport: { width: 393, height: 659 } });
  await tabs.navigate({ ...at, url });
  assert.match(agents.at(-1), /iPhone/);
  const phone = await run(FACTS);
  assert.deepEqual({ ...phone, agent: undefined }, { width: 393, height: 659, screen: 852, ratio: 3, touch: 5, coarse: true, agent: undefined, platform: 'iPhone', mobile: true });
  await tabs.act({ ...at, kind: 'click', selector: '#go' });
  assert.deepEqual(await run('seen'), ['touchstart', 'touchend', 'mousedown', 'click']);
  assert.deepEqual((({ width, height }) => [width, height])(await tabs.screenshot({ ...at, scale: 'css' })), [393, 659]);

  await run(`document.body.insertAdjacentHTML('beforeend', '<div style="width: 100px; height: 60px; overflow: hidden"><button id=wide style="width: 900px; height: 50px" onclick="seen.push(this.id)">Wide</button></div>') ?? 0`);
  await tabs.act({ ...at, kind: 'click', selector: '#wide' });
  assert.equal(await run('seen.at(-1)'), 'wide');
  await run(`document.body.insertAdjacentHTML('beforeend', '<div style="position: relative; width: 300px; height: 200px"><button id=thin style="width: 300px; height: 200px" onclick="seen.push(this.id)">Thin</button><i style="position: absolute; inset: 0 0 103px 0; background: red"></i><i style="position: absolute; inset: 103px 0 0 0; background: red"></i></div>') ?? 0`);
  await tabs.act({ ...at, kind: 'click', selector: '#thin' });
  assert.equal(await run('seen.at(-1)'), 'thin');
  const big = await tabs.screenshot(at);
  assert.deepEqual([big.width, big.height, (await run(FACTS)).ratio], [1179, 1977, 3]);
  const { opened } = await tabs.act({ ...at, kind: 'click', selector: '#pop' });
  const popup = { owner: 'a', tab: opened[0].tab };
  assert.equal((await tabs.evaluate({ ...popup, expression: 'navigator.maxTouchPoints', limit: 9999 })).result, '5');
  await tabs.close(popup);
  await tabs.resize({ ...at, width: 500, height: 700 });
  assert.deepEqual((({ width, height, ratio }) => [width, height, ratio])(await run(FACTS)), [500, 700, 3]);

  await tabs.emulate({ ...at, device: 'Pixel 8 landscape' });
  await tabs.navigate({ ...at, url });
  const turned = await run(FACTS);
  assert.ok(turned.width > turned.height && turned.mobile === true && turned.agent.includes('Android'), JSON.stringify(turned));

  await tabs.emulate({ ...at, network: 'Slow 4G' });
  const slow = await run(`(async () => { const from = performance.now(); await (await fetch('/big')).text(); return performance.now() - from; })()`);
  assert.ok(slow > 500, `took ${slow} ms`);
  await tabs.emulate({ ...at, network: 'offline' });
  assert.equal(await run(`fetch('/big').then(() => 'loaded', () => 'failed')`), 'failed');

  const spin = `(() => { const from = performance.now(); let x = 0; for (let i = 0; i < 2e7; i++) x += i % 7; return performance.now() - from; })()`;
  await tabs.emulate({ ...at, device: 'none', network: 'none' });
  await run(spin);
  const usual = await run(spin);
  assert.equal((await tabs.emulate({ ...at, cpu: 6 })).cpu, 6);
  assert.ok(await run(spin) > usual * 2.5);
  await tabs.emulate({ ...at, cpu: 1 });
  await tabs.navigate({ ...at, url });
  assert.deepEqual(await run(FACTS), before);

  await assert.rejects(tabs.emulate({ ...at, device: 'iPhone 99' }), /no device called "iPhone 99".*iPhone 17/s);
  await assert.rejects(tabs.emulate({ ...at, network: '5g' }), /slow 4g/);
  await assert.rejects(tabs.emulate(at), /give a device/);
});

test('a reset that fails in part still ends the rest, and can be tried again', async () => {
  const sent = [];
  let broken = true;
  const session = { send: async (method, params) => {
    sent.push([method, params]);
    if (broken && method === 'Emulation.setTouchEmulationEnabled') throw new Error('not now');
  } };
  const tabs = new Tabs({ chrome: {}, output: {} });
  const tab = { session, page: { viewportSize: () => null }, emulated: { device: { name: 'iPhone 15' }, altered: true, size: null } };
  const none = { device: null, network: null, cpu: 1 };
  await assert.rejects(tabs.pretend(tab, none), /not now/);
  const names = () => sent.map(([method]) => method);
  for (const method of ['Emulation.clearDeviceMetricsOverride', 'Network.emulateNetworkConditions', 'Emulation.setCPUThrottlingRate']) assert.ok(names().includes(method), method);
  sent.length = 0;
  broken = false;
  await tabs.pretend(tab, none);
  assert.ok(names().includes('Emulation.setTouchEmulationEnabled'));
  assert.equal(tab.emulated.altered, false);
});

test('a pop-up that did not take the settings gets them again before its first action', async () => {
  const tabs = new Tabs({ chrome: {}, output: {} });
  const sent = [];
  const tab = { session: { send: async method => { sent.push(method); } }, page: { viewportSize: () => null }, emulated: { cpu: 4 }, following: Promise.reject(new Error('too early')) };
  await tabs.followed(tab);
  assert.deepEqual(sent, ['Emulation.setCPUThrottlingRate']);
  assert.equal(tab.following, null);
  Object.assign(tab, { session: { send: async () => { throw new Error('still broken'); } }, following: Promise.reject(new Error('too early')) });
  await assert.rejects(tabs.followed(tab), /still broken/);
  await assert.rejects(tabs.followed(tab), /still broken/);
});

test('a picture drawn at the wrong size once is taken again, and one that stays wrong is scaled', async () => {
  const camera = (...ratios) => async scale => {
    const image = Buffer.alloc(24);
    image.writeUInt32BE(Math.round(980 * 3 * scale * (ratios.length > 1 ? ratios.shift() : ratios[0])), 16);
    return image;
  };
  for (const ratios of [[1], [2.512, 1], [2], [0.4, 2]]) assert.equal((await atWidth(980, 1 / 3, camera(...ratios))).readUInt32BE(16), 980);
});

test('clicks land in the right place after slow screenshots of a zoomed-out phone page', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tabs-emulate-'));
  const chrome = new Chrome({ dir: path.join(root, 'chrome'), executablePath: process.env.BROWSER_TABS_CHROME });
  const tabs = new Tabs({ browser: chrome, output: new Output(path.join(root, 'out')) });
  t.after(async () => {
    await chrome.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const file = path.join(root, 'page.html');
  fs.writeFileSync(file, '<title>Old</title><h1>Old page</h1><button id=go style="margin: 60px 200px" onclick="window.went = true">Go</button>');
  const { tab } = await tabs.open({ owner: 'a', url: `file://${file}` });
  const at = { owner: 'a', tab };
  await tabs.emulate({ ...at, device: 'iPhone 15' });
  const { session } = tabs.tab(at);
  await tabs.drawn(tabs.tab(at), async () => {
    await new Promise(resolve => setTimeout(resolve, 310));
    await session.send('Page.captureScreenshot', { format: 'png', clip: { x: 0, y: 0, width: 980, height: 1600, scale: 1 } });
  });
  await tabs.act({ ...at, kind: 'click', selector: '#go' });
  assert.equal(await tabs.page(at).evaluate(() => window.went), true);
});
