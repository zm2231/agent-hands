import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { open, ref } from './support.mjs';

test('evaluate returns values, waits for promises, reads one element and reports what the page threw', async t => {
  const { run, fail } = await open(t, { '/': '<title>T</title><input aria-label="Name" value="Ada"><button onclick="alert(1)">A</button>' });
  assert.equal((await run('evaluate', { expression: 'document.title' })).result, 'T');
  assert.deepEqual(JSON.parse((await run('evaluate', { expression: '({ a: [1, 2], b: null })' })).result), { a: [1, 2], b: null });
  assert.equal((await run('evaluate', { expression: 'const n = 2; n + 1' })).result, '3');
  assert.equal((await run('evaluate', { expression: 'const n = 2; n + 1' })).result, '3');
  assert.equal((await run('evaluate', { expression: 'Promise.resolve("later")' })).result, 'later');
  assert.equal((await run('evaluate', { expression: 'async () => "called"' })).result, 'called');
  assert.equal((await run('evaluate', { expression: 'await Promise.resolve(4)' })).result, '4');
  assert.equal((await run('evaluate', { expression: 'const r = await Promise.resolve(5); return r' })).result, '5');
  for (const [expression, result] of [
    ['(function () { return 42 })', '42'], ['((() => 43))', '43'], ['() => 44;', '44'], ['/* why */ () => 45', '45'], ['x => typeof x', 'undefined'],
    ['const n = await Promise.resolve(5); n + 1', '6'], ['if (true) { 7 }', '7'], ['const f = () => 8; f', '() => 8'], ['let e = document.querySelector("input"); e', 'input'],
    ['const list = [1, { a: 2 }]; list', JSON.stringify([1, { a: 2 }], null, 2)],
  ]) assert.equal((await run('evaluate', { expression })).result, result, expression);
  assert.equal((await run('evaluate', { expression: '(() => 6)()' })).result, '6');
  assert.equal((await run('evaluate', { expression: 'window.clicks = 0; window.bump = () => ++clicks; 1' })).result, '1');
  await run('evaluate', { expression: 'window.bump' });
  assert.equal((await run('evaluate', { expression: 'clicks // still zero' })).result, '0');
  assert.match((await fail('evaluate', { expression: 'let = = 3' })).message, /SyntaxError/);
  assert.equal((await run('evaluate', { expression: 'undefined' })).result, 'undefined');
  assert.match((await run('evaluate', { expression: 'const o = { n: 1n }; o.self = o; o' })).result, /1n/);
  const { snapshot } = await run('snapshot');
  assert.equal((await run('evaluate', { ref: ref(snapshot, 'textbox "Name"'), expression: 'el => el.value' })).result, 'Ada');
  assert.equal((await run('evaluate', { ref: ref(snapshot, 'textbox "Name"'), expression: '(async function (el) { return el.value })' })).result, 'Ada');
  assert.equal((await fail('evaluate', { ref: ref(snapshot, 'textbox "Name"'), expression: 'const v = element.value; v' })).code, 'invalid');

  const thrown = await fail('evaluate', { expression: 'null.missing' });
  assert.equal(thrown.code, 'evaluate_failed');
  assert.match(thrown.message, /^TypeError: .*null/);
  assert.equal((await fail('evaluate', { expression: 'new Promise(() => {})', timeoutMs: 200 })).code, 'timeout');
  assert.equal((await fail('evaluate', { expression: ' ' })).code, 'invalid');
  assert.deepEqual((await run('evaluate', { expression: 'alert("hi")' })).dialog, { type: 'alert', message: 'hi' });
  assert.equal((await fail('evaluate', { expression: '1' })).code, 'dialog_open');
});

test('evaluate and settling work on a page whose policy forbids eval', async t => {
  const { run } = await open(t, {
    '/': (_, response) => {
      response.writeHead(200, { 'content-type': 'text/html', 'content-security-policy': "default-src 'self'; script-src 'self'" });
      response.end('<title>Strict</title><button>Go</button>');
    },
  });
  assert.equal((await run('evaluate', { expression: 'document.title' })).result, 'Strict');
  assert.equal((await run('evaluate', { expression: 'const n = 2; n + 1' })).result, '3');
  await run('wait', { expression: 'document.title === "Strict"', timeoutMs: 2000 });
  const { snapshot } = await run('snapshot');
  assert.equal((await run('act', { kind: 'click', ref: ref(snapshot, 'button "Go"') })).settled, undefined);
});

test('a wait on a script that never ends says how long that took and leaves the tab usable', async t => {
  const { run } = await open(t, { '/': '<title>Busy</title>' });
  await assert.rejects(run('wait', { expression: '(() => { for (;;); })()', timeoutMs: 500 }), /held the page for 3000 ms past the 500 ms limit, so it was stopped partway/);
  assert.equal((await run('evaluate', { expression: 'document.title' })).result, 'Busy');
});

test('a long evaluate result keeps the whole value in a file, and a short one writes none', async t => {
  const { run } = await open(t, { '/': '<p>x</p>' });
  for (const [text, size] of [['y', 1], ['"', 7_000]]) {
    const short = await run('evaluate', { expression: `${JSON.stringify(text)}.repeat(${size})` });
    assert.deepEqual([short.result, short.truncated, short.file], [text.repeat(size), false, undefined]);
  }
  const out = await run('evaluate', { expression: '"y".repeat(50_000)' });
  assert.equal(out.truncated, true);
  assert.equal(fs.readFileSync(out.file, 'utf8'), 'y'.repeat(50_000));
});

test('console keeps messages, uncaught errors and failed requests across navigations, and can be narrowed and cleared', async t => {
  const { run, url } = await open(t, {
    '/': '<script>console.log("hello", 7); console.error("bad"); setTimeout(() => { throw new Error("uncaught") })</script><img src="/gone.png">',
    '/next': '<script>console.warn("second page")</script>',
    '/favicon.ico': '',
  });
  await run('navigate', { url: `${url}/next` });
  const all = await run('console');
  assert.match(all.console, /\[log\] hello 7 \(http.*:1\)/);
  assert.match(all.console, /\[exception\] Error: uncaught/);
  assert.match(all.console, /\[error\] Failed to load resource.*404/);
  assert.match(all.console, /On http.*\/next:\n\[warning\] second page/);
  const errors = await run('console', { errors: true, clear: true });
  assert.doesNotMatch(errors.console, /hello|second page/);
  assert.match(errors.console, /\[error\] bad/);
  assert.equal((await run('console')).entries, 0);

  await run('evaluate', { expression: 'for (let i = 0; i < 700; i++) console.log("n" + i)' });
  await run('wait', { expression: 'true' });
  const many = await run('console');
  assert.deepEqual([many.entries, many.dropped], [500, 200]);
  assert.match(many.console, /n699/);
});

test('a message that arrives while the console is read and cleared is not lost', async t => {
  const { run } = await open(t, { '/': '<p>x</p>', '/favicon.ico': '' });
  await run('evaluate', { expression: 'setTimeout(() => { const end = Date.now() + 500; while (Date.now() < end); console.log("late") }, 50); 1' });
  await new Promise(resolve => setTimeout(resolve, 150));
  const first = await run('console', { clear: true });
  await run('wait', { expression: 'true' });
  const second = await run('console');
  assert.match(`${first.console}\n${second.console}`, /\[log\] late/);
});

test('wait accepts a selector or an expression, and tells a timeout from a mistake', async t => {
  const { run, fail } = await open(t, { '/': '<script>setTimeout(() => { document.body.innerHTML = "<i class=ready>r</i>"; window.done = 1 }, 300)</script><body>' });
  await run('wait', { selector: '.ready', timeoutMs: 5000 });
  await run('wait', { expression: 'window.done === 1', timeoutMs: 5000 });
  assert.equal((await fail('wait', { selector: '.never', timeoutMs: 200 })).code, 'timeout');
  assert.equal((await fail('wait', { expression: 'window.never', timeoutMs: 200 })).code, 'timeout');
  assert.equal((await fail('wait', { selector: 'p[', timeoutMs: 5000 })).code, 'action_failed');
  assert.equal((await fail('wait', { expression: 'nope.x', timeoutMs: 5000 })).code, 'action_failed');
});

test('an old ref fails at once and says to take a new snapshot', async t => {
  const { run, fail, url } = await open(t, { '/': '<button onclick="this.remove()">Go</button><input type=file aria-label="F">', '/b': '<p>b</p>' });
  const { snapshot } = await run('snapshot');
  const go = ref(snapshot, 'button "Go"');
  await run('act', { kind: 'click', ref: go });
  for (const [method, params] of [['act', { kind: 'click' }], ['act', { kind: 'drag', target: go }], ['wait', {}], ['text', {}], ['links', {}], ['scroll', {}], ['screenshot', {}], ['snapshot', {}], ['evaluate', { expression: 'el => el.id' }]]) {
    const started = Date.now();
    const error = await fail(method, { ref: go, ...params });
    assert.equal(error.code, 'stale_ref', `${method}: ${error.message}`);
    assert.match(error.message, /new snapshot/);
    assert.ok(Date.now() - started < 1000, `${method} took ${Date.now() - started} ms`);
  }
  assert.equal((await fail('act', { kind: 'upload', ref: ref(snapshot, 'button "F"'), files: ['/no/such/file'] })).code, 'action_failed');
  await run('navigate', { url: `${url}/b` });
  assert.equal((await fail('act', { kind: 'click', ref: ref(snapshot, 'button "F"') })).code, 'stale_ref');
});

test('refs work inside iframes and shadow DOM, and a covered or disabled button says why it cannot be clicked', async t => {
  const { run, fail } = await open(t, {
    '/': `<p id=out>none</p><iframe src="/frame"></iframe><div id=host></div>
      <script>host.attachShadow({ mode: 'open' }).innerHTML = '<button>Shadow</button>'; host.shadowRoot.querySelector('button').onclick = () => out.textContent = 'shadow clicked'</script>
      <div style="position:relative;width:200px;height:40px"><button>Covered</button><div id=cover style="position:absolute;inset:0"></div></div><button disabled>Off</button>`,
    '/frame': '<button onclick="parent.out.textContent = \'frame clicked\'">Inside</button>',
  });
  const { snapshot } = await run('snapshot');
  await run('act', { kind: 'click', ref: ref(snapshot, 'button "Inside"') });
  assert.match((await run('text')).text, /frame clicked/);
  await run('act', { kind: 'click', ref: ref(snapshot, 'button "Shadow"') });
  assert.match((await run('text')).text, /shadow clicked/);
  const [covered, off] = await Promise.all(['Covered', 'Off'].map(name => fail('act', { kind: 'click', ref: ref(snapshot, `button "${name}"`) })));
  assert.match(covered.message, /id="cover".*intercepts pointer events/);
  assert.match(off.message, /element is not enabled/);
  await run('evaluate', { expression: 'document.querySelector("iframe").remove()' });
  assert.equal((await fail('act', { kind: 'click', ref: ref(snapshot, 'button "Inside"') })).code, 'stale_ref');
});

test('an action waits for the page to go still, but no longer than two seconds', async t => {
  const { run, fail, url } = await open(t, {
    '/': `<p id=out>none</p><button onclick="let n = 0; const id = setInterval(() => { out.textContent = 'step ' + ++n; if (n === 5) clearInterval(id) }, 50)">Steps</button>
      <button onclick="setInterval(() => { out.textContent = Math.random() }, 20)">Forever</button><a href="/slow">Slow</a><a href="/empty">Empty</a>`,
    '/slow': () => {},
    '/empty': (_, response) => { response.writeHead(204); response.end(); },
  });
  const { snapshot } = await run('snapshot');
  const click = async name => {
    const started = Date.now();
    const out = await run('act', { kind: 'click', ref: ref(snapshot, name) });
    return { ms: Date.now() - started, settled: out.settled };
  };
  await click('button "Steps"');
  assert.match((await run('text')).text, /step 5/);
  const empty = await click('link "Empty"');
  assert.ok(empty.ms < 1500 && empty.settled === undefined, JSON.stringify(empty));
  const forever = await click('button "Forever"');
  assert.ok(forever.ms >= 1900 && forever.ms < 3500 && forever.settled === false, JSON.stringify(forever));
  const slow = await click('link "Slow"');
  assert.ok(slow.ms >= 1900 && slow.ms < 3500 && slow.settled === false, JSON.stringify(slow));
  assert.equal((await fail('act', { kind: 'click', ref: ref(snapshot, 'button "Steps"') })).code, 'timeout');
  assert.match((await run('navigate', { url: `${url}/` })).url, /\/$/);
});
