import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { Chrome, Output, Tabs } from '../src/index.mjs';
import { runScript } from '../src/script.mjs';

const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'scripts-')));
const project = path.join(dir, 'project');
const chrome = new Chrome({ dir: path.join(dir, 'chrome'), scripts: true, executablePath: process.env.BROWSER_TABS_CHROME });
const FORM = `<title>Shop</title><label>Name <input id="name"></label><button onclick="out.textContent='hi '+document.querySelector('#name').value">Greet</button><button onclick="out.textContent=confirm('Sure?')">Ask</button><p id="out"></p>`;
let server;
let base;
let page;
let other;

const write = (name, text) => {
  const file = path.join(name.includes('/') ? dir : project, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  return file;
};
const run = (file, options = {}) => runScript({ page, address: options.bound ? undefined : chrome.address, file, timeoutMs: 30_000, cwd: dir, ...options });
const out = () => page.locator('#out').innerText();

before(async () => {
  server = http.createServer((request, response) => {
    if (request.url === '/cookie') return response.end(String(request.headers.cookie));
    response.writeHead(200, { 'content-type': 'text/html' }).end(FORM);
  }).listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
  await chrome.launch();
  const [mine, theirs] = await Promise.all([chrome.browser.newContext(), chrome.browser.newContext()]);
  await mine.addCookies([{ name: 'sid', value: 'mine', url: base }]);
  await theirs.addCookies([{ name: 'sid', value: 'theirs', url: base }]);
  [page, other] = await Promise.all([mine.newPage(), theirs.newPage()]);
  page.on('dialog', () => {});
  await Promise.all([page.goto(base), other.goto(base)]);
  fs.mkdirSync(path.join(project, 'node_modules'), { recursive: true });
  const installed = process.env.BROWSER_TABS_PLAYWRIGHT ?? path.resolve(path.dirname(createRequire(import.meta.url).resolve('@playwright/test/package.json')), '../..');
  for (const name of ['@playwright', 'playwright', 'playwright-core']) fs.symlinkSync(path.join(installed, name), path.join(project, 'node_modules', name));
});
after(async () => {
  await chrome.close();
  server.closeAllConnections();
  server.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('a script works in the open tab, with its login and arguments', async () => {
  const file = write('plain/check.mjs', `
    await page.getByLabel('Name').fill(process.argv[2]);
    await page.getByRole('button', { name: 'Greet' }).click();
    console.log(context.pages().length, await (await request.get('${base}/cookie')).text());`);
  const { output, code } = await run(file, { args: ['Ann'] });
  assert.equal(output, '1 sid=mine');
  assert.equal(code, 0);
  assert.equal(await out(), 'hi Ann');
});

test('an exported function gets the page, and what it returns is shown', async () => {
  const file = write('plain/fn.mjs', 'export default async ({ page, args }) => ({ title: await page.title(), args });');
  assert.equal((await run(file, { args: ['x'] })).output, '{"title":"Shop","args":["x"]}');
});

test('work that nothing awaits still finishes', async () => {
  const file = write('plain/loose.cjs', `(async () => { await page.waitForTimeout(300); await new Promise(r => setTimeout(r, 200)); await page.waitForFunction(() => (window.n = (window.n ?? 0) + 1) > 20); console.log('end', await page.title()); })();`);
  assert.equal((await run(file)).output, 'end Shop');
});

test('a whole Playwright script runs unchanged and leaves the tab open', async () => {
  const text = `
    import { chromium } from 'playwright';
    const browser = await chromium.launch({ headless: true });
    const context = await browser.newContext({ viewport: { width: 500, height: 400 }, locale: 'fr-FR' });
    const page = await context.newPage();
    await page.goto('${base}');
    page.on('dialog', d => d.accept());
    await page.getByRole('button', { name: 'Ask' }).click();
    console.log(await page.locator('#out').innerText(), await page.evaluate('innerWidth'));
    const second = await browser.newContext();
    const fresh = await second.newPage();
    await fresh.goto('${base}/cookie');
    console.log(await fresh.locator('body').innerText());
    await browser.close();`;
  for (const name of ['plain/whole.mjs', 'whole.mjs']) {
    const { output, code } = await run(write(name, text));
    assert.match(output, /^Not applied, because the tab was already open: locale\.\ntrue 500\nundefined$/m, name);
    assert.equal(code, 0);
    assert.equal(await page.title(), 'Shop');
  }
});

test('a failing script says why, and a slow or stopped one ends', async () => {
  const failed = await run(write('plain/bad.mjs', `await page.locator('#nope').click({ timeout: 200 });`));
  assert.equal(failed.code, 1);
  assert.match(failed.output, /#nope/);
  const slow = write('plain/slow.mjs', `console.log('on'); await page.waitForTimeout(60000);`);
  assert.deepEqual({ ...await run(slow, { timeoutMs: 1500 }), code: 0 }, { output: 'on', code: 0, ended: 'timeout' });
  assert.equal((await run(slow, { signal: AbortSignal.timeout(1000) })).ended, 'aborted');
  assert.equal(await page.title(), 'Shop');
});

test('a script stops before a chosen line', async () => {
  const file = write('plain/stop.mjs', `import path from 'node:path';\nawait page.fill('#name', 'one');\nawait page.fill('#name', 'two');\n`);
  assert.equal((await run(file, { untilLine: 3 })).ended, 'stopped');
  assert.equal(await page.inputValue('#name'), 'one');
});

for (const kind of ['commonjs', 'module']) {
  test(`a project's own test runs in the tab and stops at a line (${kind})`, async () => {
    write('package.json', JSON.stringify({ type: kind }));
    write('playwright.config.ts', `import { defineConfig, devices } from '@playwright/test';\nexport default defineConfig({ use: { baseURL: '${base}', ...devices['Desktop Chrome'], trace: 'on', screenshot: 'on' } });`);
    const file = write('greet.spec.ts', `import { test, expect } from '@playwright/test';
test('greets', async ({ page }) => {
  const name: string = 'Bo';
  await page.goto('/');
  await page.getByLabel('Name').fill(name);
  await page.getByRole('button', { name: 'Greet' }).click();
  await expect(page.locator('#out')).toHaveText('hi Bo');
  await expect(page).toHaveURL('/');
});`);
    const stopped = await run(file, { untilLine: 6 });
    assert.equal(stopped.ended, 'stopped', stopped.output);
    assert.equal(await page.inputValue('#name'), 'Bo');
    assert.equal(await out(), '');
    const { output, code } = await run(file);
    assert.match(output, /1 passed/);
    assert.equal(code, 0);
    assert.equal(await out(), 'hi Bo');
  });
}

const python = process.env.BROWSER_TABS_PYTHON ?? 'python3';
const hasPython = (() => {
  try {
    execFileSync(python, ['-c', 'import playwright'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();

test('a Python script runs in the tab, whole or without its launch lines', { skip: !hasPython }, async () => {
  const steps = `page.get_by_label("Name").fill("Py")\npage.get_by_role("button", name="Greet").click()\nprint(page.locator("#out").inner_text(), page.request.get("${base}/cookie").text())\n`;
  const bare = write('py/bare.py', steps);
  assert.equal((await run(bare)).output, 'hi Py sid=mine');
  const whole = write('py/whole.py', `import sys\nfrom playwright.sync_api import sync_playwright\nwith sync_playwright() as p:\n    b = p.chromium.launch()\n    page = b.new_page(viewport={"width": 600, "height": 400})\n    page.goto("${base}")\n${steps.replace(/^(?=.)/gm, '    ')}    print(page.evaluate("innerWidth"), sys.argv[1])\n    b.close()\n`);
  assert.equal((await run(whole, { args: ['a'] })).output, 'hi Py sid=mine\n600 a');
  const loop = write('py/loop.py', `import asyncio\nfrom playwright.async_api import async_playwright\nasync def main():\n    async with async_playwright() as p:\n        b = await p.chromium.launch()\n        page = await b.new_page()\n        await page.goto("${base}")\n        await page.fill("#name", "one")\n        await page.fill("#name", "two")\n        await b.close()\nasyncio.run(main())\n`);
  assert.equal((await run(loop, { untilLine: 9 })).ended, 'stopped');
  assert.equal(await page.inputValue('#name'), 'one');
  assert.equal((await run(loop)).code, 0);
  assert.equal(await page.inputValue('#name'), 'two');
});

test('without an address a script shares the page and cannot start another browser', async () => {
  const file = write('plain/shared.mjs', `await page.fill('#name', 'shared'); console.log(await (await request.get('${base}/cookie')).text());`);
  const both = await Promise.all([run(file, { bound: true }), run(file, { bound: true })]);
  assert.deepEqual(both.map(({ output }) => output), ['sid=mine', 'sid=mine']);
  assert.match((await run(write('plain/own.mjs', `import { chromium } from 'playwright'; await chromium.launch();`), { bound: true })).output, /use page, and leave out launch/);
  await assert.rejects(run(write('py/no.py', ''), { bound: true }), /JavaScript/);
});

test('a tab keeps its dialogs, downloads and new pages in order around a script', async t => {
  const asked = [];
  const tabs = new Tabs({ browser: chrome, output: new Output(path.join(dir, 'out')), answer: (_, dialog) => { asked.push(dialog.message); return { accept: false }; } });
  t.after(() => tabs.closeOwner({ owner: 'a' }));
  const { tab } = await tabs.open({ owner: 'a', url: base });
  const at = { owner: 'a', tab, timeoutMs: 20_000, cwd: dir };
  const mine = tabs.page(at);
  const file = write('plain/all.mjs', `
    page.on('dialog', d => d.accept());
    await page.getByRole('button', { name: 'Ask' }).click();
    const extra = await context.newPage(), another = await context.newPage();
    await another.goto('${base}/cookie');
    console.log(await page.locator('#out').innerText());`);
  const { opened, dialog, ran } = await tabs.runFile({ ...at, file });
  assert.deepEqual([ran.output, dialog, asked], ['true', undefined, []]);
  assert.deepEqual(opened.map(({ url }) => url), ['about:blank', `${base}/cookie`]);
  await tabs.act({ owner: 'a', tab, kind: 'click', selector: 'text=Ask' });
  assert.deepEqual(asked, ['Sure?']);
  const [download] = await Promise.all([mine.waitForEvent('download'), mine.evaluate(`Object.assign(document.createElement('a'), { href: 'data:text/plain,hello', download: 'h.txt' }).click()`)]);
  assert.equal(fs.readFileSync(await download.path(), 'utf8'), 'hello');
  await assert.rejects(tabs.runFile({ ...at, file: '/nope.mjs' }), /no script at/);
});

test('a script that imports Playwright from elsewhere still gets the open tab, and ends when done', async () => {
  const elsewhere = createRequire(import.meta.url).resolve('playwright-core').replace(/index\.js$/, 'index.mjs');
  const file = write('project/elsewhere.mjs', `import { chromium } from '${elsewhere}';
const browser = await chromium.launch();
const mine = await browser.newPage();
await mine.goto('${base}');
mine.on('dialog', dialog => dialog.accept());
await mine.getByRole('button', { name: 'Ask' }).click();
console.log(await mine.locator('#out').innerText(), await (await mine.context().request.get('${base}/cookie')).text());
await browser.close();
`);
  const { output, code, ended } = await run(file);
  assert.deepEqual([output, code, ended], ['true sid=mine', 0, undefined]);
  assert.equal(await out(), 'true');
});

test('work that nobody awaits is finished before the script ends', async () => {
  const file = write('plain/loose.mjs', `import { setTimeout as pause } from 'node:timers/promises';
(async () => { await pause(300); await page.fill('#name', 'late'); setTimeout(() => console.log('timer'), 300); })();`);
  assert.equal((await run(file)).output, 'timer');
  assert.equal(await page.inputValue('#name'), 'late');
});

test('un-awaited work through another copy of Playwright is finished too', async () => {
  const elsewhere = createRequire(import.meta.url).resolve('playwright-core').replace(/index\.js$/, 'index.mjs');
  const file = write('project/loose.mjs', `import { chromium } from '${elsewhere}';
(async () => { const mine = await (await chromium.launch()).newPage(); await mine.waitForTimeout(500); console.log('late', await mine.title()); })();`);
  assert.equal((await run(file)).output, 'late Shop');
});

test('a line that cannot be stopped at is refused before anything runs', async () => {
  const file = write('plain/lines.mjs', "console.log('ran');\nconst text = `a\nb`;\nif (text)\n  console.log(\n    'more');\nfunction plain() {\n  return 1;\n}\nplain();\n");
  for (const line of [3, 5, 6, 8, 99]) await assert.rejects(run(file, { untilLine: line }), /cannot stop at line/, String(line));
  const { output, ended } = await run(file, { untilLine: 10 });
  assert.deepEqual([output, ended], ['ran\nmore', 'stopped']);
});

test('stopping in a later test runs only that test, in the open page', async () => {
  const file = write('project/cjs/two.spec.cjs', `const { test } = require('@playwright/test');
const check = test;
check('one', async ({ page }) => { await page.goto('${base}'); await page.getByLabel('Name').fill('first'); });
check('two', async ({ page }) => {
  await page.goto('${base}');
  await page.getByLabel('Name').fill('second');
  await page.getByRole('button', { name: 'Greet' }).click();
});`);
  const ran = await run(file, { untilLine: 7 });
  assert.doesNotMatch(ran.output, /one/);
  assert.equal(ran.ended, 'stopped', ran.output);
  assert.equal(await page.getByLabel('Name').inputValue(), 'second');
  assert.equal(await out(), '');
});

test('a script with an enum is still checked before it runs', async () => {
  const file = write('enum.spec.ts', "import { test } from '@playwright/test';\nenum Size { S }\n/*\n nothing\n*/\ntest('a', async () => { console.log(Size.S); });\n");
  await assert.rejects(run(file, { untilLine: 4 }), /inside a comment/);
});

test('code after an enum can be stopped at', async () => {
  write('package.json', JSON.stringify({ type: 'commonjs' }));
  const file = write('enum2.spec.ts', "import { test } from '@playwright/test';\nenum Size { S }\ntest('a', async () => {\n  console.log('ran');\n});\n");
  const ran = await run(file, { untilLine: 4 });
  assert.equal(ran.ended, 'stopped');
  assert.doesNotMatch(ran.output, /^ran$/m);
});

test('nothing after the line runs, even code outside the tests', async () => {
  const mark = path.join(path.dirname(write('mark.txt', '')), 'sent.txt');
  const file = write('top.spec.mjs', `import { test } from '@playwright/test';
import { appendFileSync } from 'node:fs';
const target = '${mark}';
appendFileSync(target, 'sent');
test('a', async () => {});
`);
  assert.equal((await run(file, { untilLine: 4 })).ended, 'stopped');
  assert.equal(fs.existsSync(mark), false);
});

test('a test that runs out of time cannot act on the page any more', async () => {
  write('package.json', JSON.stringify({ type: 'commonjs' }));
  const file = write('late.spec.ts', "import { test } from '@playwright/test';\nprocess.on('SIGINT', () => {});\ntest('a', async ({ page }) => {\n  for (let i = 0; ; i++) { await page.getByLabel('Name').fill('n' + i); await new Promise(go => setTimeout(go, 20)); }\n});\n");
  const running = run(file, { timeoutMs: 4000 });
  await new Promise(resolve => setTimeout(resolve, 4300));
  const then = await page.inputValue('#name');
  assert.match(then, /^n\d+$/);
  await new Promise(resolve => setTimeout(resolve, 400));
  assert.equal(await page.inputValue('#name'), then);
  assert.equal((await running).ended, 'timeout');
});

test('a test file that hangs while it loads ends on time', async () => {
  write('package.json', JSON.stringify({ type: 'commonjs' }));
  const file = write('hang.spec.ts', "import { test } from '@playwright/test';\nrequire('node:child_process').spawn('sleep', ['987'], { stdio: 'inherit' });\nwhile (Date.now()) {}\ntest('a', async () => {\n  console.log('ran');\n});\n");
  const started = Date.now();
  assert.equal((await run(file, { untilLine: 5, timeoutMs: 2000 })).ended, 'timeout');
  assert.equal((await run(file, { untilLine: 5, signal: AbortSignal.timeout(1000) })).ended, 'aborted');
  assert.ok(Date.now() - started < 10_000);
  assert.throws(() => execFileSync('pgrep', ['-f', '^sleep 987']));
});

test('output over the limit says that some was dropped', async () => {
  const { output } = await run(write('plain/long.mjs', "console.log('first'); console.log('x'.repeat(1 << 20)); console.log('last');"));
  assert.match(output, /^\[the first \d+ characters were dropped[^]*last$/);
});

test("in the user's Chrome a script sees only its own tabs", async () => {
  const second = await page.context().newPage();
  try {
    const { output } = await run(write('plain/mine.mjs', "const before = context.pages().length; const extra = await context.newPage(); console.log(before, context.pages().length, extra !== page); await extra.close();"), { bound: true });
    assert.equal(output, '1 2 true');
  } finally {
    await second.close();
  }
});

test('Python options reach the open session', { skip: !hasPython }, async () => {
  const file = write('plain/options.py', `from playwright.sync_api import sync_playwright
with sync_playwright() as p:
    browser = p.chromium.launch()
    context = browser.new_context(base_url="${base}", viewport={"width": 500, "height": 400}, storage_state={"cookies": [{"name": "extra", "value": "1", "url": "${base}"}], "origins": []})
    page = context.new_page()
    page.goto("/cookie")
    print(page.inner_text("body"), page.evaluate("innerWidth"))
`);
  const { output } = await run(file);
  assert.match(output, /extra=1.* 500$/);
});

test('the other session was never touched', async () => {
  assert.equal(await other.inputValue('#name'), '');
  assert.equal(other.context().pages().length, 1);
});
