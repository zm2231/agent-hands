import { runScript } from './script.mjs';
import { headerLines, MAX_BODY, readBody, requestLine, Requests } from './requests.mjs';
import { DownloadLimits } from './download-limits.mjs';
import { Downloads, facts } from './downloads.mjs';
import { actAs, actAsItself, deviceNamed, networkNamed, sizeAs, slowCpu, slowNetwork, tap } from './emulate.mjs';
import { randomBytes } from 'node:crypto';
import { inspect, stripVTControlCharacters } from 'node:util';
import { clipText, encodedBytes, excerpt } from './output.mjs';

const MIN_LIMIT = 2 << 10;
const OPENED_NAMED = 10;
const OPENED_URL_BYTES = 300;
const URL_BYTES = 2 << 10;
const TITLE_BYTES = 512;
const MESSAGE_BYTES = 1 << 10;
const ACTION_TIMEOUT_MS = 10_000;
const FILM_CLICK_MS = 2_000;
const REDRAW_MS = 300;
const NAVIGATE_TIMEOUT_MS = 30_000;
const MAX_WAIT_MS = 30_000;
const IDLE_MS = 5_000;
const LOAD_ALL_MS = 20_000;
const LOAD_STEP_MS = 500;
const QUIET_MS = 100;
const SETTLE_MS = 2_000;
const DOWNLOAD_SOON_MS = 3_000;
const DOWNLOAD_WAIT_MS = 30_000;
const SETTLE_POLL_MS = 10;
const RESPOND_MS = 12_000;
const WAIT_POLL_MS = 50;
const TITLE_MS = 2_000;
const BLOCKED_MS = 3_000;
const CLOSING_MS = 300;
const CONSOLE_ENTRIES = 500;
const SEVERAL_NAMED = 5;
const CONSOLE_ENTRY_BYTES = 2 << 10;
const REF = /^(f\d+)?e\d+$/;
const KINDS = new Set(['click', 'type', 'select', 'hover', 'drag', 'press', 'upload']);
const INTERACTIVE = new Set(['button', 'link', 'textbox', 'searchbox', 'checkbox', 'radio', 'combobox', 'listbox', 'option', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'tab', 'switch', 'slider', 'spinbutton', 'treeitem']);
const CLOSE_NAME = /^(close|dismiss|×|✕|✖|x)$/i;

// Runs in the page. Without self it picks the page when it scrolls, or else
// the scrollable element covering most of the view, since many apps scroll a
// container rather than the document. Instant behavior keeps a CSS
// scroll-behavior: smooth from reporting the old position.
function scrollIn(node, { to, by, self }) {
  const page = document.scrollingElement || document.documentElement;
  const scrollable = el => el.scrollHeight > el.clientHeight + 1 && /(auto|scroll|overlay)/.test(getComputedStyle(el).overflowY);
  let el = node;
  if (!self) {
    el = page;
    if (page.scrollHeight <= innerHeight + 1) {
      let area = 0;
      for (const candidate of document.querySelectorAll('*')) {
        if (!scrollable(candidate)) continue;
        const r = candidate.getBoundingClientRect();
        const seen = Math.max(0, Math.min(r.right, innerWidth) - Math.max(r.left, 0)) * Math.max(0, Math.min(r.bottom, innerHeight) - Math.max(r.top, 0));
        if (seen > area) [el, area] = [candidate, seen];
      }
    }
  }
  const before = el.scrollTop;
  const top = to === 'top' ? 0 : to === 'bottom' ? el.scrollHeight : before + (by ?? 0);
  el.scrollTo({ top, behavior: 'instant' });
  const clientHeight = el === page ? innerHeight : el.clientHeight;
  return { scroller: el === page ? 'page' : 'element', moved: el.scrollTop !== before, scrollTop: Math.round(el.scrollTop), scrollHeight: el.scrollHeight, clientHeight, atEnd: el.scrollTop + clientHeight >= el.scrollHeight - 1 };
}

function linksIn(node) {
  const seen = new Set();
  const lines = [];
  const anchors = node.matches('a[href]') ? [node] : [];
  for (const a of [...anchors, ...node.querySelectorAll('a[href]')]) {
    if (!/^https?:|^mailto:|^tel:/.test(a.href)) continue;
    const text = (a.innerText || a.getAttribute('aria-label') || a.title || '').replace(/\s+/g, ' ').trim();
    const line = `[${text}](${a.href})`;
    if (seen.has(line)) continue;
    seen.add(line);
    lines.push(line);
  }
  return lines.join('\n');
}

export function interactiveLines(tree) {
  return tree.split('\n').flatMap(line => {
    const match = /^\s*- ([a-z]+)\b.*\[ref=(?:f\d+)?e\d+\]/.exec(line);
    return match && INTERACTIVE.has(match[1]) ? [line.trim().replace(/:$/, '')] : [];
  }).join('\n');
}

function quietIn({ quietMs, maxMs }) {
  return new Promise(resolve => {
    const done = quiet => {
      observer.disconnect();
      clearTimeout(timer);
      clearTimeout(limit);
      resolve(quiet);
    };
    const observer = new MutationObserver(() => {
      clearTimeout(timer);
      timer = setTimeout(done, quietMs, true);
    });
    let timer = setTimeout(done, quietMs, true);
    const limit = setTimeout(done, maxMs, false);
    observer.observe(document, { subtree: true, childList: true, attributes: true, characterData: true });
  });
}

function jsonOf() {
  const parents = [];
  return JSON.stringify(this, function (_, value) {
    while (parents.length && parents.at(-1) !== this) parents.pop();
    if (typeof value === 'bigint') return `${value}n`;
    if (value === null || typeof value !== 'object') return value;
    if (parents.includes(value)) return '[Circular]';
    parents.push(value);
    return value;
  }) ?? 'null';
}

class TabError extends Error {
  constructor(code, message) {
    super(clipText(message, 4 * MESSAGE_BYTES));
    this.code = code;
  }
}

function failure(code, message) {
  return new TabError(code, message);
}

const closedWhileOpening = () => failure('not_found', 'your tabs were closed while this one was opening');

const BLOCKED = /intercepts pointer events|element is not (?:visible|enabled|stable|editable)|element is outside of the viewport/;

const plainLines = error => stripVTControlCharacters(error.message).replace(/^\w+\.\w+: (?:Error: )?/, '').split('\n');

function inside(box, page) {
  const x = Math.max(0, box.x);
  const y = Math.max(0, box.y);
  return { x, y, width: Math.min(page.width, box.x + box.width) - x, height: Math.min(page.height, box.y + box.height) - y };
}

function actionFailure(error) {
  if (error instanceof TabError) return error;
  const [first, ...log] = plainLines(error);
  if (error.name === 'TimeoutError' && !log.some(line => line.includes('locator resolved to'))) {
    const sought = log.map(line => /^\s*- waiting for ((?:locator|getBy\w+|frameLocator)\(.+)$/.exec(line)?.[1]).find(Boolean);
    if (sought) return failure('action_failed', `nothing on the page matches ${clipText(sought, MESSAGE_BYTES)}`);
  }
  if (first.includes('strict mode violation')) {
    const several = log.filter(line => /^\s+\d+\) /.test(line)).slice(0, SEVERAL_NAMED).map(line => clipText(line.trim(), MESSAGE_BYTES));
    return failure('action_failed', [clipText(first.replace('strict mode violation: ', ''), MESSAGE_BYTES), ...several].join('\n'));
  }
  const reason = log.filter(line => BLOCKED.test(line)).pop();
  if (!reason) return failure('action_failed', clipText(first, MESSAGE_BYTES));
  const why = reason.replace(/^[\s-]+/, '');
  const cover = /^(.+?)(?: from .+ subtree)? intercepts pointer events/.exec(why)?.[1];
  return failure('action_failed', `${clipText(first, MESSAGE_BYTES)} ${cover ? `${clipText(cover, MESSAGE_BYTES)} covers it: close that, or act on it first` : clipText(why, MESSAGE_BYTES)}`);
}

function within(work, ms, message) {
  let timer;
  const late = new Promise((_, reject) => { timer = setTimeout(() => reject(failure('timeout', message)), ms); });
  timer.unref();
  return Promise.race([work, late]).finally(() => clearTimeout(timer));
}

// Closes a page or context that arrives after its caller has given up on it.
async function arrives(creating, ready, message) {
  try {
    return await within(ready, RESPOND_MS, message);
  } catch (error) {
    ready.catch(() => {});
    creating.then(late => late.close()).catch(() => {});
    throw error;
  }
}

const AsyncFunction = (async () => {}).constructor;
const FUNCTION_TEXT = /^(?:async\b\s*)?(?:function\b|\([^]*?\)\s*=>|[\w$]+\s*=>)/;
const LEADING_SPACE = /^(?:\s|\/\*[^]*?\*\/|\/\/[^\n]*\n)+/;

function parses(make) {
  try {
    make();
    return true;
  } catch {
    return false;
  }
}

const isExpression = source => parses(() => new AsyncFunction('element', `return (${source}\n)`));

function isFunctionText(source) {
  let text = source;
  for (;;) {
    text = text.replace(LEADING_SPACE, '').trimEnd();
    if (!(text.startsWith('(') && text.endsWith(')') && isExpression(text.slice(1, -1)))) return FUNCTION_TEXT.test(text);
    text = text.slice(1, -1);
  }
}

// An expression as a function Playwright can run, calling it when it is itself
// a function. Null when the source is a script of several statements.
function reachable(element) {
  const box = element.getBoundingClientRect();
  const shown = ({ left, top, right, bottom }) => ({ left: Math.max(left, 0), top: Math.max(top, 0), right: Math.min(right, innerWidth), bottom: Math.min(bottom, innerHeight) });
  const areas = [...element.getClientRects()].map(shown).filter(({ left, top, right, bottom }) => right > left && bottom > top);
  const hits = (x, y) => {
    let hit = document.elementFromPoint(x, y);
    while (hit?.shadowRoot?.elementFromPoint(x, y) && hit.shadowRoot.elementFromPoint(x, y) !== hit) hit = hit.shadowRoot.elementFromPoint(x, y);
    while (hit && hit !== element) hit = hit.assignedSlot ?? hit.parentNode ?? hit.host;
    return hit === element;
  };
  for (const steps of [2, 4, 16, 64]) {
    for (const { left, top, right, bottom } of areas) {
      for (let down = 1; down < steps; down++) {
        for (let across = 1; across < steps; across++) {
          const [x, y] = [left + (right - left) * across / steps, top + (bottom - top) * down / steps];
          if (hits(x, y)) return { x: (x - box.left) / box.width, y: (y - box.top) / box.height };
        }
      }
    }
  }
  return null;
}

// Chrome can draw at another ratio than the page reports: for good when a raw command and Playwright each set one,
// or for one picture while a phone's zoom is still being applied.
export async function atWidth(width, scale, capture) {
  let image;
  let last;
  for (let tries = 0; tries < 5; tries++) {
    image = await capture(scale);
    const drawn = image.readUInt32BE(16);
    if (Math.abs(drawn - width) <= 2) break;
    if (drawn === last) scale *= width / drawn;
    last = drawn;
  }
  return image;
}

const FRAME = { width: 384, height: 480 };

const plainNone = value => value === null || String(value).toLowerCase() === 'none';

function asFunction(source) {
  const text = source.replace(/[\s;]+$/, '');
  if (!isExpression(text)) return null;
  const result = isFunctionText(text) ? "typeof value === 'function' ? value(element) : value" : 'value';
  return new AsyncFunction('element', `const value = (${text}\n);\nreturn ${result};`);
}

function shown(value) {
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value, null, 2) ?? String(value);
  } catch {
    return inspect(value, { depth: 10 });
  }
}

function json(value) {
  try {
    return JSON.stringify(value, null, 2) ?? 'undefined';
  } catch {
    return JSON.stringify(shown(value));
  }
}

export class Tabs {
  constructor({ browser, output, context, prepare, answer, downloads }) {
    this.downloadLimits = downloads;
    this.answer = answer;
    this.contextOptions = context;
    this.prepare = prepare;
    this.browser = browser;
    this.output = output;
    this.launching = null;
    this.contexts = new Map();
    this.ending = new Map();
    this.tabs = new Map();
    this.scripted = new Set();
    this.limits = new WeakMap();
  }

  async open({ owner, url }) {
    if (!owner) throw failure('invalid', 'owner is required');
    const pending = this.context(owner);
    const [page, session] = await pending.then(async context => {
      // Playwright leaves newPage pending for good when its context closes first.
      let closed;
      const ended = new Promise((_, reject) => { closed = () => reject(new Error('the context closed')); });
      context.once('close', closed);
      const creating = context.newPage();
      const attached = creating.then(async opened => [opened, await context.newCDPSession(opened)]);
      try {
        return await arrives(creating, Promise.race([attached, ended]), 'the browser did not open a tab in time; try again');
      } finally {
        attached.catch(() => {});
        context.off('close', closed);
      }
    }).catch(error => {
      throw pending.closed ? closedWhileOpening() : error;
    });
    if (pending.closed) {
      await within(page.close(), RESPOND_MS, 'still closing').catch(() => {});
      throw closedWhileOpening();
    }
    const tab = this.adopt(owner, page, Promise.resolve(session));
    await tab.attached;
    if (this.downloadLimits) await this.limited(tab);
    return url ? this.reached(tab, await this.goto(tab, url)) : this.describe(tab);
  }

  async claim({ owner, page }) {
    const known = [...this.tabs.values()].find(tab => tab.owner === owner && tab.page === page);
    const tab = known ?? this.adopt(owner, page, page.context().newCDPSession(page));
    await tab.attached;
    return this.describe(tab);
  }

  page(params) {
    return this.tab(params).page;
  }

  async release(params) {
    const tab = this.tab(params);
    this.drop(tab);
    tab.requests.stop();
    tab.downloads.stop();
    if (tab.emulated) await within(this.pretend(tab, { device: null, network: null, cpu: 1 }), BLOCKED_MS, 'the page did not answer');
  }

  adopt(owner, page, attaching) {
    const known = [...this.tabs.values()].find(tab => tab.page === page);
    if (known) return known;
    const tab = { id: `t${randomBytes(6).toString('hex')}`, owner, page, session: null, dialog: null, dialogs: 0, console: [], dropped: 0, requests: new Requests(page), downloads: new Downloads(page, () => tab.gone === 'closed' ? undefined : this.output.downloads(owner), () => this.downloadLimits && this.limits.get(page.context())), downloaded: 0, opened: [] };
    page.on('dialog', dialog => {
      const reply = this.scripted.has(owner) ? undefined : this.answer?.(owner, { type: dialog.type(), message: dialog.message() });
      if (reply) (reply.accept ? dialog.accept(reply.text) : dialog.dismiss()).catch(() => {});
      else {
        tab.dialog = dialog;
        tab.dialogs++;
      }
    });
    page.on('close', () => {
      tab.gone ??= 'closed itself';
      this.tabs.delete(tab.id);
    });
    page.on('crash', () => {
      tab.gone = 'crashed';
      this.tabs.delete(tab.id);
      page.close().catch(() => {});
    });
    page.on('console', message => {
      const { url, lineNumber } = message.location();
      this.record(tab, message.type(), message.text(), url ? `${url}:${lineNumber + 1}` : '');
    });
    page.on('pageerror', error => this.record(tab, 'exception', error?.stack || String(error?.message ?? error), ''));
    page.on('popup', popup => {
      if (popup.isClosed()) return;
      const opened = this.adopt(owner, popup, page.context().newCDPSession(popup));
      tab.opened.push(opened);
      if (!tab.emulated) return;
      opened.following = opened.attached.then(() => this.pretend(opened, tab.emulated)).then(() => { opened.following = null; });
      opened.following.catch(() => {});
    });
    this.tabs.set(tab.id, tab);
    tab.attached = attaching.then(session => {
      tab.session = session;
      session.on('Page.javascriptDialogClosed', () => { tab.dialog = null; });
      session.send('Page.enable').catch(() => {});
    }).catch(() => {});
    return tab;
  }

  async launch() {
    this.launching ??= this.browser.launch().finally(() => { this.launching = null; });
    await this.launching;
  }

  context(owner) {
    const known = this.contexts.get(owner);
    if (known) return known;
    const forgetIt = () => {
      if (this.contexts.get(owner) === pending) this.contexts.delete(owner);
    };
    const pending = this.launch().then(() => {
      if (pending.closed) throw closedWhileOpening();
      pending.creating = this.browser.browser.newContext({ viewport: { width: 1280, height: 720 }, ...this.contextOptions?.(owner), ...(this.downloadLimits === false ? { acceptDownloads: false } : {}) });
      return within(pending.creating, RESPOND_MS, 'the browser did not start a session in time; try again').catch(error => {
        this.end(owner, pending.creating);
        throw error;
      });
    }).then(async context => {
      const closed = () => {
        pending.closed = true;
        forgetIt();
      };
      context.on('close', closed);
      pending.context = context;
      try {
        await within(Promise.resolve(this.prepare?.(owner, context)), RESPOND_MS, 'the browser did not get the session ready in time; try again');
        if (pending.closed) throw closedWhileOpening();
      } catch (error) {
        context.off('close', closed);
        await within(this.end(owner, pending.creating), RESPOND_MS, 'still closing').catch(() => {});
        throw error;
      }
      return context;
    });
    pending.catch(forgetIt);
    this.contexts.set(owner, pending);
    return pending;
  }

  // Closes the context being created, now or once it arrives. It stays in ending
  // until it has closed, so closeOwner never takes an unconfirmed close for done.
  end(owner, creating) {
    const ending = this.ending.get(owner) ?? new Map();
    this.ending.set(owner, ending);
    if (ending.has(creating)) return ending.get(creating);
    const ended = () => {
      ending.delete(creating);
      if (ending.size === 0 && this.ending.get(owner) === ending) this.ending.delete(owner);
    };
    const end = creating.then(async context => {
      context.once('close', ended);
      try {
        await context.close();
      } catch (error) {
        const browser = context.browser();
        if (await this.remains(() => browser.isConnected() && browser.contexts().includes(context))) throw actionFailure(error);
      }
    }, () => {}).then(ended);
    end.catch(() => {});
    ending.set(creating, end);
    return end;
  }

  tab({ owner, tab: id }) {
    const tab = this.tabs.get(id);
    if (!tab || tab.owner !== owner) throw failure('not_found', `no tab ${id}: it was closed or the browser restarted; list your tabs or open a new one`);
    return tab;
  }

  stopped(tab) {
    return !tab.page.context().browser()?.isConnected();
  }

  lost(tab) {
    const why = tab.gone === 'crashed' ? 'crashed' : tab.gone === 'closed itself' && this.stopped(tab) ? 'was lost when the browser stopped' : 'was closed';
    return failure('not_found', `tab ${tab.id} ${why}; open a new one`);
  }

  async diagnose(tab, error) {
    if (error.name === 'TimeoutError' && !tab.gone && !tab.dialog && await within(tab.page.evaluate('1'), BLOCKED_MS, 'busy').then(() => false, ({ code }) => code === 'timeout')) {
      return tab.gone ? this.lost(tab) : failure('timeout', 'the page is not answering, so this may or may not have happened. A script is holding it, or the computer is overloaded. Wait and try again, or navigate to leave the page');
    }
    return this.explain(tab, error);
  }

  explain(tab, error) {
    if (error instanceof TabError) return error;
    return tab.gone ? this.lost(tab) : actionFailure(error);
  }

  // Playwright also rejects a close when what it closes has just gone with the browser.
  async remains(open) {
    const deadline = Date.now() + CLOSING_MS;
    while (open() && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, SETTLE_POLL_MS));
    return open();
  }

  // Playwright rejects calls on a closing page a moment before it says the page closed.
  async closing(tab) {
    const deadline = Date.now() + CLOSING_MS;
    while (!tab.gone && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, SETTLE_POLL_MS));
  }

  async describe(tab, limit = Infinity) {
    const title = await within(tab.page.title(), TITLE_MS, 'the page is busy').catch(async error => {
      if (error.code !== 'timeout') await this.closing(tab);
      return '';
    });
    if (tab.gone) throw this.lost(tab);
    const out = { tab: tab.id, url: clipText(tab.page.url(), Math.min(URL_BYTES, limit / 4)), title: clipText(title, Math.min(TITLE_BYTES, limit / 8)) };
    if (tab.dialog) out.dialog = { type: tab.dialog.type(), message: clipText(tab.dialog.message(), Math.min(MESSAGE_BYTES, limit / 4)) };
    return out;
  }

  // Files the last action started, given a moment to finish.
  async received(tab) {
    if (tab.stopped || tab.opened.some(({ gone }) => gone)) await this.remains(() => tab.downloads.count === tab.downloaded);
    const files = tab.downloads.since(tab.downloaded).slice(-OPENED_NAMED);
    if (files.length > 0) await within(Promise.all(files.map(({ finished }) => finished)), DOWNLOAD_SOON_MS, 'still downloading').catch(() => {});
    return files;
  }

  report(params) {
    this.tab(params).downloads.report(params.download);
  }

  async downloads(params) {
    const tab = this.tab(params);
    if (params.id === undefined) return { tab: tab.id, downloads: tab.downloads.entries.map(facts) };
    const entry = tab.downloads.entries.find(({ id }) => id === params.id);
    if (!entry) throw failure('not_found', `no download ${clipText(String(params.id), 40)} in this tab; list its downloads for their ids`);
    await within(entry.finished, DOWNLOAD_WAIT_MS, 'still downloading').catch(() => {});
    return { tab: tab.id, downloads: [facts(entry)] };
  }

  async state(tab, settled) {
    const files = await this.received(tab);
    const opened = tab.opened.filter(({ gone }) => !gone);
    const named = opened.slice(0, OPENED_NAMED).map(({ id, page }) => ({ tab: id, url: clipText(page.url(), OPENED_URL_BYTES) }));
    return {
      ...await this.describe(tab),
      ...(settled === false ? { settled } : {}),
      ...(named.length > 0 ? { opened: named } : {}),
      ...(opened.length > named.length ? { openedMore: opened.length - named.length } : {}),
      ...(files.length > 0 ? { downloads: files.map(facts) } : {}),
    };
  }

  // An action may close its own tab, which is an outcome rather than a failure.
  async outcome(tab, settled) {
    if (tab.gone === 'closed itself') {
      // A stopping browser closes its pages just before it disconnects.
      await new Promise(resolve => setTimeout(resolve, SETTLE_POLL_MS));
      if (this.stopped(tab)) throw this.lost(tab);
      return { tab: tab.id, closed: true };
    }
    return this.state(tab, settled);
  }

  record(tab, level, text, at) {
    tab.console.push({ level, text: clipText(text, CONSOLE_ENTRY_BYTES), at: clipText(at, MESSAGE_BYTES), page: clipText(tab.page.url(), MESSAGE_BYTES) });
    if (tab.console.length > CONSOLE_ENTRIES) {
      tab.console.shift();
      tab.dropped++;
    }
  }

  stillOpen(tab) {
    if (this.tabs.get(tab.id) !== tab) throw failure('not_found', `tab ${tab.id} was closed while this ran`);
  }

  keep(tab, extension, data) {
    this.stillOpen(tab);
    return this.output.write(tab.owner, tab.id, extension, data);
  }

  async guarded(tab, run, ms = RESPOND_MS) {
    if (tab.dialog) return;
    let opened;
    const dialog = new Promise(resolve => { opened = () => { if (tab.dialog) resolve(); }; });
    tab.page.on('dialog', opened);
    const work = tab.following ? this.followed(tab).then(run) : run();
    try {
      await Promise.race([within(work, ms, 'the page did not respond in time; it may still be loading. Wait, or navigate somewhere else'), dialog]);
    } finally {
      tab.page.off('dialog', opened);
      work.catch(() => {});
    }
  }

  // Runs an action, then waits until the page it leads to has loaded, the data
  // it asked for has arrived, a tab it opens is listed and the DOM has been still
  // for QUIET_MS. Reports whether that came within SETTLE_MS.
  async settled(tab, run) {
    const { page } = tab;
    let loading = null;
    let opening = 0;
    tab.opened = [];
    tab.downloaded = tab.downloads.count;
    tab.stopped = false;
    const fetching = new Set();
    const own = request => {
      try {
        return request.isNavigationRequest() && request.frame() === page.mainFrame();
      } catch {
        return false;
      }
    };
    const started = request => {
      if (own(request)) {
        loading = request;
        fetching.clear();
      } else if (['fetch', 'xhr'].includes(request.resourceType())) fetching.add(request);
    };
    const ended = request => {
      fetching.delete(request);
      if (request === loading) loading = null;
    };
    const answered = response => { if ([204, 205].includes(response.status())) ended(response.request()); };
    const loaded = () => { loading = null; };
    const windowOpened = () => { opening++; };
    const busy = () => loading || fetching.size > 0 || opening > 0;
    const { session } = tab;
    session?.on('Page.windowOpen', windowOpened);
    const listeners = { request: started, requestfailed: request => {
      if (request === loading) tab.stopped = true;
      ended(request);
    }, requestfinished: request => fetching.delete(request), response: answered, load: loaded, popup: () => { opening = Math.max(opening - 1, 0); } };
    for (const [event, listener] of Object.entries(listeners)) page.on(event, listener);
    try {
      await run();
      const deadline = Date.now() + SETTLE_MS;
      while (Date.now() < deadline && !page.isClosed()) {
        if (busy()) {
          await new Promise(resolve => setTimeout(resolve, SETTLE_POLL_MS));
          continue;
        }
        const maxMs = Math.max(deadline - Date.now(), 1);
        const quiet = await within(page.evaluate(quietIn, { quietMs: QUIET_MS, maxMs }), maxMs, 'still changing').catch(() => false);
        if (quiet && !busy()) return true;
      }
      return false;
    } finally {
      session?.off('Page.windowOpen', windowOpened);
      for (const [event, listener] of Object.entries(listeners)) page.off(event, listener);
    }
  }

  async goto(tab, url) {
    let settled;
    let status;
    await this.unblock(tab);
    try {
      await this.guarded(tab, async () => {
        settled = await this.settled(tab, async () => {
          status = (await tab.page.goto(url, { timeout: NAVIGATE_TIMEOUT_MS }))?.status();
        });
      }, NAVIGATE_TIMEOUT_MS + RESPOND_MS + SETTLE_MS);
      return { settled, status };
    } catch (error) {
      if (tab.gone) throw this.lost(tab);
      // The navigation is rejected just before the download is reported.
      if (/Download is starting|net::ERR_ABORTED/.test(error.message) && !await this.remains(() => tab.downloads.count === tab.downloaded)) return { settled: true };
      throw failure('navigation_failed', plainLines(error)[0]);
    }
  }

  async navigate(params) {
    const tab = this.tab(params);
    if (tab.dialog) throw failure('dialog_open', 'a dialog is open; answer it with the dialog action first');
    return this.reached(tab, await this.goto(tab, params.url));
  }

  async reached(tab, { settled, status }) {
    return { ...await this.state(tab, settled), ...(status >= 400 ? { status } : {}) };
  }

  limit(params) {
    const limit = Number(params.limit);
    if (!(limit >= MIN_LIMIT)) throw failure('invalid', `limit must be at least ${MIN_LIMIT} bytes`);
    return limit;
  }

  // paged returns a page-text result whole when it fits under limit, and
  // otherwise its head with the file that keeps all of it.
  paged(tab, out, { extension, field, noun, note = '' }, body, limit) {
    this.stillOpen(tab);
    const bytes = Buffer.byteLength(body);
    const lines = body === '' ? 0 : body.split('\n').length;
    const whole = { ...out, bytes, lines, truncated: false, [field]: '' };
    if (encodedBytes(JSON.stringify(whole)) + encodedBytes(body) <= limit) return { ...whole, [field]: body };
    const file = this.keep(tab, extension, body);
    const full = `The whole ${noun} is in ${file} (${bytes} bytes, ${lines} lines); read it there.${note}`;
    const rest = { ...out, file, bytes, lines, truncated: true, full, [field]: '' };
    if (encodedBytes(JSON.stringify(rest)) > limit) throw failure('invalid', `limit is too small for this result: ${limit} bytes`);
    return { ...rest, [field]: excerpt(body, limit - encodedBytes(JSON.stringify(rest))).text };
  }

  root(tab, { ref, selector }) {
    if (ref && selector) throw failure('invalid', 'give ref or selector, not both');
    if (ref) return this.locate(tab, ref);
    if (selector) return tab.page.locator(selector);
    return null;
  }

  async snapshot(params) {
    const tab = this.tab(params);
    const limit = this.limit(params);
    const depth = params.depth ?? undefined;
    if (depth !== undefined && !(Number.isInteger(depth) && depth >= 1)) throw failure('invalid', 'depth must be a whole number of levels, at least 1');
    const root = this.root(tab, params);
    let tree;
    try {
      await this.guarded(tab, async () => {
        const options = { mode: 'ai', depth, timeout: ACTION_TIMEOUT_MS };
        await this.present(tab, params.ref);
        tree = await (root ?? tab.page).ariaSnapshot(options);
      });
    } catch (error) {
      throw this.explain(tab, error);
    }
    const out = await this.describe(tab, limit);
    if (tab.dialog || tree === undefined) return out;
    if (params.interactive) tree = interactiveLines(tree);
    const note = root ? ' Its refs are valid until your next snapshot; refs outside this part of the page stop working now.' : ' Its refs are valid until your next snapshot.';
    return this.paged(tab, out, { extension: 'snapshot.yml', field: 'snapshot', noun: 'snapshot', note }, tree, limit);
  }

  async idle(tab) {
    try {
      await tab.page.waitForLoadState('networkidle', { timeout: IDLE_MS });
      return true;
    } catch {
      return false;
    }
  }

  async loadAll(tab) {
    const html = tab.page.locator('html');
    const deadline = Date.now() + LOAD_ALL_MS;
    let height = -1;
    let still = 0;
    let last;
    while (Date.now() < deadline && still < 2) {
      last = await html.evaluate(scrollIn, { to: 'bottom' });
      still = last.scrollHeight === height ? still + 1 : 0;
      height = last.scrollHeight;
      await tab.page.waitForTimeout(LOAD_STEP_MS);
    }
    return { complete: still >= 2, idle: await this.idle(tab), scrollHeight: height };
  }

  async text(params) {
    const tab = this.tab(params);
    const limit = this.limit(params);
    let body;
    let loaded;
    try {
      await this.guarded(tab, async () => {
        await this.present(tab, params.ref);
        if (params.scroll) loaded = await this.loadAll(tab);
        body = await (this.root(tab, params) ?? tab.page.locator('body')).innerText({ timeout: ACTION_TIMEOUT_MS });
      }, params.scroll ? LOAD_ALL_MS + IDLE_MS + 2 * RESPOND_MS : RESPOND_MS);
    } catch (error) {
      throw this.explain(tab, error);
    }
    const out = await this.describe(tab, limit);
    if (tab.dialog || body === undefined) return out;
    if (loaded) out.loaded = loaded;
    return this.paged(tab, out, { extension: 'txt', field: 'text', noun: 'text' }, body, limit);
  }

  async links(params) {
    const tab = this.tab(params);
    const limit = this.limit(params);
    let body;
    try {
      await this.guarded(tab, async () => {
        await this.present(tab, params.ref);
        body = await (this.root(tab, params) ?? tab.page.locator('body')).evaluate(linksIn);
      });
    } catch (error) {
      throw this.explain(tab, error);
    }
    const out = await this.describe(tab, limit);
    if (tab.dialog || body === undefined) return out;
    return this.paged(tab, out, { extension: 'links.md', field: 'links', noun: 'link list' }, body, limit);
  }

  // Runs statements the way the DevTools console does: await works at the top
  // and the last value is the result. One with a return becomes a function body.
  async script(tab, source, asBoolean) {
    const { value, exceptionDetails } = await (async () => {
      await tab.attached;
      const { result, exceptionDetails } = await tab.session.send('Runtime.evaluate', { expression: source, replMode: true, awaitPromise: true, userGesture: true });
      if (asBoolean && !exceptionDetails) return { value: Boolean(result.objectId || (result.unserializableValue ? !/^(?:-0|0n|NaN)$/.test(result.unserializableValue) : result.value)) };
      if (exceptionDetails || !result.objectId) return { value: result.unserializableValue ?? result.value, exceptionDetails };
      if (result.type === 'function' || ![undefined, 'array'].includes(result.subtype)) return { value: result.description };
      const copy = await tab.session.send('Runtime.callFunctionOn', { objectId: result.objectId, functionDeclaration: String(jsonOf), returnByValue: true });
      return copy.exceptionDetails ? { value: result.description } : { value: JSON.parse(copy.result.value) };
    })();
    if (!exceptionDetails) return value;
    const message = exceptionDetails.exception?.description ?? String(exceptionDetails.exception?.value ?? exceptionDetails.text);
    if (/^SyntaxError: Illegal return/.test(message)) return tab.page.evaluate(new AsyncFunction(source));
    throw new Error(message);
  }

  async stoppable(tab) {
    await within(tab.attached, BLOCKED_MS, 'not attached').catch(() => {});
    if (!tab.session) throw failure('action_failed', 'Chrome did not attach to this tab, so a script stuck in it could not be stopped; open its URL in a new tab to run one');
  }

  // A script stuck in a loop would hang every later call on its tab, so one
  // still holding the page BLOCKED_MS past its time limit is ended. Chrome only
  // does that through a session opened before the loop began, and from version 159
  // never for an extension, which is how agents reach the user's own Chrome.
  async unblock(tab) {
    if (tab.gone || tab.dialog || !tab.session) return false;
    const { dialogs } = tab;
    const send = (method, params) => within(tab.session.send(method, params), BLOCKED_MS, 'busy');
    const blocked = await send('Runtime.evaluate', { expression: '1' }).then(() => false, error => error.code === 'timeout');
    if (!blocked || tab.gone || tab.dialogs !== dialogs) return false;
    return send('Runtime.terminateExecution').then(() => true, error => {
      if (/not allowed/.test(error.message)) throw failure('timeout', "a script is holding the page, and Chrome does not let agents stop a script in the user's own browser. Close this tab and open a new one");
      return false;
    });
  }

  // A call returns when its script opens a dialog. The script runs on once that is
  // answered, so it gets its time limit from then.
  async watch(tab, work, timeout) {
    let done = false;
    const finished = () => { done = true; };
    work.then(finished, finished);
    while (!done && !tab.gone) {
      if (tab.dialog) {
        await within(work, WAIT_POLL_MS, 'running').catch(() => {});
        continue;
      }
      const { dialogs } = tab;
      await within(work, timeout, 'running').catch(() => {});
      if (!done && !tab.dialog && tab.dialogs === dialogs && (await this.unblock(tab).catch(() => false) || tab.dialogs === dialogs)) return;
    }
  }

  // Runs work on the Playwright page under the same rules as act.
  async use(params, work) {
    const tab = this.tab(params);
    if (tab.dialog) throw failure('dialog_open', 'a dialog is open; answer it with the dialog action first');
    let settled;
    let value;
    if (params.leaves) await this.unblock(tab);
    try {
      await this.guarded(tab, async () => {
        await this.present(tab, ...(params.refs ?? []));
        await this.pictured(tab);
        const run = async () => { value = await work(tab.page, ref => this.locate(tab, ref)); };
        if (params.settle) settled = await this.settled(tab, run);
        else await run();
      }, (params.timeoutMs ?? 2 * RESPOND_MS) + SETTLE_MS);
    } catch (error) {
      if (tab.gone === 'closed itself') return this.outcome(tab);
      throw await this.diagnose(tab, error);
    }
    return { ...await this.outcome(tab, settled), value };
  }

  // The script may answer dialogs and open tabs itself, so both are left to it until it ends.
  async runFile(params) {
    const { owner, tab: _, ...options } = params;
    const tab = this.tab(params);
    if (tab.dialog) throw failure('dialog_open', 'a dialog is open; answer it with the dialog action first');
    if (this.scripted.has(owner)) throw failure('invalid', 'another script is running in this browser; wait for it to end');
    await this.pictured(tab);
    const context = tab.page.context();
    const before = new Set(context.pages());
    this.scripted.add(owner);
    try {
      const ran = await runScript({ ...options, page: tab.page, address: this.browser.address });
      for (const page of context.pages()) {
        if (before.has(page) || page.isClosed() || [...this.tabs.values()].some(known => known.page === page)) continue;
        tab.opened.push(this.adopt(owner, page, context.newCDPSession(page)));
      }
      if (this.downloadLimits) await this.limits.get(context)?.apply();
      else if (this.browser.downloads && this.downloadLimits !== false) await this.keepDownloads(tab);
      return { ...await this.outcome(tab), ran };
    } finally {
      this.scripted.delete(owner);
    }
  }

  // Chrome goes back to its usual download folder when a script's connection ends.
  async keepDownloads(tab) {
    if (tab.gone) return;
    const { targetInfo } = await tab.session.send('Target.getTargetInfo');
    const { browser } = this.browser;
    if (this.downloading?.browser !== browser) this.downloading = { browser, session: browser.newBrowserCDPSession() };
    await (await this.downloading.session).send('Browser.setDownloadBehavior', { behavior: 'allowAndName', browserContextId: targetInfo.browserContextId, downloadPath: this.browser.downloads, eventsEnabled: true });
  }

  async limited(tab) {
    const context = tab.page.context();
    let limits = this.limits.get(context);
    if (!limits) {
      limits = new DownloadLimits(this.downloadLimits, this.output.downloads(tab.owner));
      this.limits.set(context, limits);
      limits.ready = (async () => limits.watch(context.browser(), (await tab.session.send('Target.getTargetInfo')).targetInfo.browserContextId))();
      context.once('close', () => limits.session?.detach().catch(() => {}));
    }
    try {
      await within(limits.ready, RESPOND_MS, 'the browser did not set the download limits in time; try again');
    } catch (error) {
      await this.close({ owner: tab.owner, tab: tab.id }).catch(() => {});
      this.limits.delete(context);
      throw error;
    }
  }

  async evaluate(params) {
    const tab = this.tab(params);
    const limit = this.limit(params);
    const { expression, ref, selector } = params;
    if (typeof expression !== 'string' || !expression.trim()) throw failure('invalid', 'expression is required: JavaScript to run in the page');
    if (tab.dialog) throw failure('dialog_open', 'a dialog is open; answer it with the dialog action first');
    const timeout = Math.min(Math.max(Number(params.timeoutMs) || MAX_WAIT_MS, 1), MAX_WAIT_MS);
    const call = asFunction(expression);
    if ((ref || selector) && !call) throw failure('invalid', 'with an element, give one function or expression, such as element => element.value');
    let body;
    let work;
    try {
      await this.guarded(tab, async () => {
        await this.present(tab, ref);
        await this.stoppable(tab);
        const element = this.root(tab, params);
        await element?.waitFor({ state: 'attached', timeout });
        work = element ? element.evaluate(call) : call ? tab.page.evaluate(call) : this.script(tab, expression);
        body = (params.json ? json : shown)(await within(work, timeout, `the expression did not finish within ${timeout} ms; what it started may still be running in the page`));
      }, timeout + RESPOND_MS);
    } catch (error) {
      if (error.code === 'timeout' && await this.unblock(tab)) throw failure('timeout', `the expression held the page for ${BLOCKED_MS} ms past its ${timeout} ms limit, so it was stopped partway`);
      if (error instanceof TabError || tab.gone) throw this.explain(tab, error);
      throw failure('evaluate_failed', clipText(error.message.replace(/^\w+\.evaluate: /, ''), MESSAGE_BYTES));
    }
    if (body === undefined && work) this.watch(tab, work, timeout);
    const out = await this.describe(tab, limit);
    if (tab.dialog || body === undefined) return out;
    return this.paged(tab, out, { extension: 'result.txt', field: 'result', noun: 'result' }, body, limit);
  }

  async console(params) {
    const tab = this.tab(params);
    const limit = this.limit(params);
    const described = await this.describe(tab, limit);
    const entries = params.errors ? tab.console.filter(({ level }) => level === 'error' || level === 'exception') : tab.console;
    const several = new Set(entries.map(({ page }) => page)).size > 1;
    const body = entries.map(({ level, text, at, page }, index) => `${several && page !== entries[index - 1]?.page ? `On ${page}:\n` : ''}[${level}] ${text}${at ? ` (${at})` : ''}`).join('\n');
    const { dropped } = tab;
    const out = { ...described, entries: entries.length, ...(dropped ? { dropped } : {}) };
    if (params.clear) {
      tab.console = [];
      tab.dropped = 0;
    }
    return this.paged(tab, out, { extension: 'console.txt', field: 'console', noun: 'console output' }, body, limit);
  }

  async requests(params) {
    const tab = this.tab(params);
    const limit = this.limit(params);
    const described = await this.describe(tab, limit);
    const { entries, dropped } = tab.requests;
    const found = entries.filter(({ url, failed, status }) => (!params.filter || url.includes(params.filter)) && (!params.failed || failed || status >= 400));
    if (params.clear) tab.requests.clear();
    return this.paged(tab, { ...described, entries: found.length, ...(dropped ? { dropped } : {}) }, { extension: 'requests.txt', field: 'requests', noun: 'request list' }, found.map(requestLine).join('\n'), limit);
  }

  // Works while a dialog is open, since nothing here asks the page itself.
  async request(params) {
    const tab = this.tab(params);
    const limit = this.limit(params);
    const entry = tab.requests.find(params.id);
    if (!entry) throw failure('not_found', `no request ${clipText(String(params.id), 40)} in this tab; list its requests for the ids it still keeps`);
    const { request, response } = entry;
    const read = (work, what) => within(work, RESPOND_MS, `the browser did not return ${what} in time; try again`);
    let lines;
    let type;
    try {
      const sent = await read(request.headersArray(), 'the request');
      const posted = request.postDataBuffer();
      const received = response ? await read(response.headersArray(), 'the response') : [];
      type = received.find(({ name }) => name.toLowerCase() === 'content-type')?.value;
      const body = posted && readBody(posted);
      lines = [requestLine(entry), '', 'Request headers:', ...headerLines(sent, params.secrets),
        ...(posted ? ['', 'Request body:', body.text ?? `(${posted.length} bytes, not text)`] : []),
        ...(response ? ['', 'Response headers:', ...headerLines(received, params.secrets)] : [])].join('\n');
    } catch (error) {
      throw this.explain(tab, error);
    }
    const kept = excerpt(lines, limit / 2);
    const out = { ...await this.describe(tab, limit / 2), request: kept.text, ...(kept.truncated ? { requestFile: this.keep(tab, 'request.txt', lines) } : {}) };
    const { body, missing } = await this.responseBody(tab, entry);
    if (missing) return { ...out, missing };
    const { text, extension } = readBody(body, type);
    if (text === null) return { ...out, file: this.keep(tab, `body.${extension}`, body), bytes: body.length };
    return this.paged(tab, out, { extension: `body.${extension}`, field: 'body', noun: 'response body' }, text, limit);
  }

  async responseBody(tab, entry) {
    if (entry.failed) return { missing: `It failed (${entry.failed}), so it has no complete body.` };
    if (entry.finishing) await within(entry.finishing, RESPOND_MS, 'still reading').catch(() => {});
    if (entry.body) return { body: entry.body };
    if (!entry.done) return { missing: 'It is still running. Ask again when it has finished.' };
    if (entry.status >= 300 && entry.status < 400) return { missing: `A ${entry.status} answer has no body to read.` };
    if (entry.bytes > MAX_BODY) return { missing: `The body is ${entry.bytes} bytes, over the ${MAX_BODY} this can read.` };
    const body = await within(entry.response.body(), RESPOND_MS, 'the browser did not return the body in time').catch(() => null);
    this.stillOpen(tab);
    if (!body || (body.length === 0 && entry.bytes > 0)) return { missing: 'Chrome no longer has this body. Load the page again and ask before leaving it.' };
    if (body.length > MAX_BODY) return { missing: `The body is ${body.length} bytes once decompressed, over the ${MAX_BODY} this can read.` };
    return { body };
  }

  async scroll(params) {
    const tab = this.tab(params);
    const { to, ref, selector } = params;
    const by = params.by ?? undefined;
    if (to !== undefined && to !== null && to !== '' && to !== 'top' && to !== 'bottom') throw failure('invalid', 'to must be top or bottom');
    const target = to || by !== undefined;
    if (to && by !== undefined) throw failure('invalid', 'give to or by, not both');
    if (by !== undefined && !(Number.isFinite(by) && by !== 0)) throw failure('invalid', 'by must be a non-zero number of CSS pixels, negative for up');
    if (!target && !ref && !selector) throw failure('invalid', 'scroll needs to (top or bottom), by (pixels, negative for up) or an element to bring into view');
    if (tab.dialog) throw failure('dialog_open', 'a dialog is open; answer it with the dialog action first');
    let result;
    try {
      await this.guarded(tab, async () => {
        await this.present(tab, ref);
        const element = this.root(tab, params);
        if (target) {
          result = await (element ?? tab.page.locator('html')).evaluate(scrollIn, { to: to || undefined, by, self: Boolean(element) }, { timeout: ACTION_TIMEOUT_MS });
          return;
        }
        const before = await element.boundingBox({ timeout: ACTION_TIMEOUT_MS });
        await element.scrollIntoViewIfNeeded({ timeout: ACTION_TIMEOUT_MS });
        const after = await element.boundingBox({ timeout: ACTION_TIMEOUT_MS });
        const view = tab.page.viewportSize() ?? await tab.page.evaluate(() => ({ height: innerHeight }));
        result = { moved: before?.y !== after?.y, inView: Boolean(after && view && after.y < view.height && after.y + after.height > 0) };
      });
    } catch (error) {
      throw this.explain(tab, error);
    }
    const out = await this.describe(tab);
    if (tab.dialog || !result) return out;
    if (params.idle) result.idle = await this.idle(tab);
    return { ...out, ...result };
  }

  async dismiss(params) {
    const tab = this.tab(params);
    if (tab.dialog) throw failure('dialog_open', 'a browser dialog is open; answer it with the dialog action');
    const modals = tab.page.locator('[role=dialog]:visible, [role=alertdialog]:visible, [aria-modal=true]:visible, dialog[open]:visible');
    let result;
    try {
      await this.guarded(tab, async () => {
        const before = await modals.count();
        await tab.page.keyboard.press('Escape');
        await tab.page.waitForTimeout(200);
        const after = await modals.count();
        if (after < before) {
          result = { dismissed: true, by: 'Escape', open: after };
          return;
        }
        if (after === 0) {
          result = { dismissed: false, detail: 'No dialog or modal was open; Escape was pressed.' };
          return;
        }
        const close = modals.first().getByRole('button', { name: CLOSE_NAME }).first();
        if (!await close.count()) {
          result = { dismissed: false, detail: 'A dialog is still open and has no Close or Dismiss button; take a snapshot and choose its button yourself.' };
          return;
        }
        const name = (await close.getAttribute('aria-label')) || (await close.innerText()).trim();
        await close.click({ timeout: ACTION_TIMEOUT_MS });
        await tab.page.waitForTimeout(200);
        const open = await modals.count();
        result = { dismissed: open < after, by: `button "${name}"`, open };
      });
    } catch (error) {
      throw this.explain(tab, error);
    }
    const out = await this.describe(tab);
    return result ? { ...out, ...result } : out;
  }

  async screenshot(params) {
    const tab = this.tab(params);
    if (params.fullPage && (params.ref || params.selector)) throw failure('invalid', 'fullPage captures the page; leave out ref and selector');
    let image;
    try {
      await this.guarded(tab, async () => {
        await this.present(tab, params.ref);
        const part = this.root(tab, params);
        const options = { timeout: ACTION_TIMEOUT_MS, type: params.type ?? 'png' };
        const shot = params.scale === 'css' || tab.emulated?.device ? () => this.captured(tab, part, params.fullPage, params.scale, params.type)
          : () => part ? part.screenshot(options) : tab.page.screenshot({ ...options, fullPage: Boolean(params.fullPage) });
        image = await this.drawn(tab, shot);
      });
    } catch (error) {
      throw this.explain(tab, error);
    }
    const out = await this.describe(tab);
    if (tab.dialog || image === undefined) return out;
    if (params.type === 'jpeg') return { ...out, file: this.keep(tab, 'jpg', image), bytes: image.length };
    const file = this.keep(tab, 'png', image);
    return { ...out, file, bytes: image.length, width: image.readUInt32BE(16), height: image.readUInt32BE(20) };
  }

  // Playwright does not see a size or scale it did not set, so its own screenshots would then show another area
  // at another scale. Chrome drops a device set on one session when another session takes a screenshot.
  async captured(tab, part, fullPage, size, type = 'png') {
    await part?.scrollIntoViewIfNeeded({ timeout: ACTION_TIMEOUT_MS });
    const box = await part?.boundingBox({ timeout: ACTION_TIMEOUT_MS });
    if (part && !box) throw failure('action_failed', 'the element is not visible, so there is nothing to capture');
    const shared = Boolean(tab.emulated?.device);
    const session = shared ? tab.session : await tab.page.context().newCDPSession(tab.page);
    try {
      const { result } = await session.send('Runtime.evaluate', { expression: '({ x: scrollX, y: scrollY, width: innerWidth, height: innerHeight, ratio: devicePixelRatio })', returnByValue: true });
      const { ratio, ...view } = result.value;
      const { cssContentSize } = await session.send('Page.getLayoutMetrics');
      const area = box ? inside({ ...box, x: box.x + view.x, y: box.y + view.y }, cssContentSize) : fullPage ? { x: 0, y: 0, width: cssContentSize.width, height: cssContentSize.height } : view;
      if (area.width <= 0 || area.height <= 0) throw failure('action_failed', 'the element is outside the page, so there is nothing to capture');
      const capture = async (scale, format = 'png') => Buffer.from((await session.send('Page.captureScreenshot', { format, clip: { ...area, scale }, captureBeyondViewport: Boolean(box || fullPage) })).data, 'base64');
      if (type === 'jpeg') return await capture(1, type);
      return await atWidth(area.width * (size === 'css' ? 1 : ratio), size === 'css' ? 1 / ratio : 1, capture);
    } finally {
      if (!shared) await session.detach().catch(() => {});
    }
  }

  async film(params) {
    const tab = this.tab(params);
    const { ms = 2000, frames: count = 8 } = params;
    if (!(ms >= 100 && ms <= 10_000) || !(Number.isInteger(count) && count >= 2 && count <= 12)) throw failure('invalid', 'a film lasts 100 to 10000 ms and has 2 to 12 frames');
    if (tab.dialog) throw failure('dialog_open', 'a dialog is open; answer it with the dialog action first');
    const film = { ms, count, frames: [], over: false };
    tab.opened = [];
    tab.downloaded = tab.downloads.count;
    try {
      await this.guarded(tab, async () => {
        await this.present(tab, params.ref);
        await this.root(tab, params)?.click({ timeout: ACTION_TIMEOUT_MS, trial: true });
        const shared = Boolean(tab.emulated?.device);
        const session = shared ? tab.session : await tab.page.context().newCDPSession(tab.page);
        try {
          await this.filmed(tab, session, params, film);
        } finally {
          if (!shared) Promise.resolve(tab.picturing).then(() => session.detach()).catch(() => {});
        }
      }, ms + 3 * ACTION_TIMEOUT_MS);
    } catch (error) {
      if (tab.gone !== 'closed itself') throw await this.diagnose(tab, error);
    } finally {
      film.over = true;
    }
    return { ...await this.outcome(tab), frames: [...film.frames] };
  }

  // A picture is labelled when it arrives, since a slow one shows the page as it is by then.
  async filmed(tab, session, params, film) {
    const { ms, count, frames } = film;
    const { result } = await session.send('Runtime.evaluate', { expression: '({ width: innerWidth, height: innerHeight, ratio: devicePixelRatio })', returnByValue: true });
    const { width, height, ratio } = result.value;
    const scale = Math.min(FRAME.width / width, FRAME.height / height, 1) / ratio;
    const capture = async () => {
      if (film.over) throw failure('timeout', 'the film is over');
      const { result: scroll } = await session.send('Runtime.evaluate', { expression: '({ x: scrollX, y: scrollY })', returnByValue: true });
      return Buffer.from((await session.send('Page.captureScreenshot', { format: 'png', clip: { ...scroll.value, width, height, scale } })).data, 'base64');
    };
    const picture = () => this.drawn(tab, capture);
    const first = await picture();
    if (film.over) return;
    frames.push({ at: 0, image: first });
    const begun = Date.now();
    let refused;
    const clicked = this.root(tab, params) ? this.perform(tab, { ...params, kind: 'click' }, FILM_CLICK_MS).catch(error => { refused = error; }) : undefined;
    for (let index = 1; index < count && !refused && !film.over; index++) {
      await new Promise(resolve => setTimeout(resolve, begun + ms * index / (count - 1) - Date.now()));
      if (film.over || refused) break;
      const image = await picture().catch(error => { if (error.code === 'timeout') throw error; });
      if (image && !film.over) frames.push({ at: Date.now() - begun, image });
    }
    await clicked;
    if (refused) throw refused;
  }

  // A picture that ran out of time can still be on its way, and would move the next one, so that waits for it.
  async pictured(tab) {
    const earlier = tab.picturing;
    if (!earlier) return;
    await within(earlier, BLOCKED_MS, 'Chrome is still taking an earlier picture. Try again').catch(error => {
      if (tab.picturing === earlier) tab.picturing = null;
      throw error;
    });
  }

  // On Linux, Chrome can leave a screenshot of a tab that is not in front waiting for a frame it never draws.
  // A tiny screencast makes it draw. Another screenshot would too, but it moves the picture being taken, and
  // where later clicks land on a phone page.
  async drawn(tab, shoot) {
    const shared = Boolean(tab.emulated?.device);
    let session = shared ? Promise.resolve(tab.session) : undefined;
    const seen = ({ sessionId }) => session.then(open => open.send('Page.screencastFrameAck', { sessionId })).catch(() => {});
    const nudge = setTimeout(async () => {
      try {
        session ??= tab.page.context().newCDPSession(tab.page);
        const open = await session;
        open.on('Page.screencastFrame', seen);
        await open.send('Page.startScreencast', { format: 'jpeg', quality: 1, maxWidth: 16, maxHeight: 16 });
      } catch {}
    }, REDRAW_MS);
    try {
      await this.pictured(tab);
      const shot = shoot();
      const done = shot.then(() => {}, () => {}).then(() => { if (tab.picturing === done) tab.picturing = null; });
      tab.picturing = done;
      return await within(shot, ACTION_TIMEOUT_MS + REDRAW_MS, 'Chrome did not finish the picture in time. Try again');
    } finally {
      clearTimeout(nudge);
      if (session) session.then(async open => { open.off('Page.screencastFrame', seen); await open.send('Page.stopScreencast'); }).catch(() => {});
      if (!shared) session?.then(open => open.detach()).catch(() => {});
    }
  }

  async act(params) {
    const tab = this.tab(params);
    let settled;
    if (!KINDS.has(params.kind)) throw failure('invalid', `kind must be one of ${[...KINDS].join(', ')}`);
    if (tab.dialog) throw failure('dialog_open', 'a dialog is open; answer it with the dialog action first');
    try {
      await this.guarded(tab, async () => {
        await this.present(tab, params.ref, REF.test(params.target) && params.target);
        settled = await this.settled(tab, () => this.perform(tab, params));
      }, 2 * RESPOND_MS + SETTLE_MS);
    } catch (error) {
      if (tab.gone === 'closed itself') return this.outcome(tab);
      throw await this.diagnose(tab, error);
    }
    return this.outcome(tab, settled);
  }

  locate(tab, ref) {
    if (!ref) throw failure('invalid', 'an element is required: take a snapshot and pass its ref, such as e5');
    return tab.page.getByRef(ref);
  }

  // An old ref never matches again, so waiting for it would only time out.
  async present(tab, ...refs) {
    for (const ref of refs) {
      if (!ref) continue;
      const found = await within(this.locate(tab, ref).count(), ACTION_TIMEOUT_MS, 'the page did not respond within 10 s; it may still be loading. Wait, or navigate somewhere else').catch(error => {
        if (/invalid frame in aria-ref|frame was detached|execution context was destroyed/i.test(error.message)) return 0;
        throw error;
      });
      if (found === 0) throw failure('stale_ref', `no element ${ref}: the page changed or a newer snapshot replaced it; take a new snapshot and use its refs`);
    }
  }

  async perform(tab, params, timeout = ACTION_TIMEOUT_MS) {
    const { kind, target, text, key, values, files, x, y } = params;
    const named = this.root(tab, params);
    const element = () => named ?? this.locate(tab);
    const at = Number.isFinite(x) && Number.isFinite(y);
    if (at && named) throw failure('invalid', 'give an element or x and y, not both');
    switch (kind) {
      case 'click':
        if (tab.emulated?.device?.hasTouch) return this.tapped(tab, at ? { x, y } : element(), timeout);
        return at ? tab.page.mouse.click(x, y) : element().click({ timeout, noWaitAfter: true });
      case 'hover': return at ? tab.page.mouse.move(x, y) : element().hover({ timeout });
      case 'type': return named ? named.fill(text ?? '', { timeout }) : tab.page.keyboard.insertText(text ?? '');
      case 'select': return element().selectOption(values ?? [], { timeout, noWaitAfter: true });
      case 'upload': return element().setInputFiles(files ?? [], { timeout });
      case 'drag': return element().dragTo(target && !REF.test(target) ? tab.page.locator(target) : this.locate(tab, target), { timeout });
      case 'press':
        if (!key) throw failure('invalid', 'key is required, for example Enter');
        return named ? named.press(key, { timeout, noWaitAfter: true }) : tab.page.keyboard.press(key);
    }
  }

  // Playwright taps only in a context made for touch, so it checks the element here and the tap is sent apart.
  async tapped(tab, where, timeout) {
    if (where.x !== undefined) return tap(tab.session, where);
    const deadline = Date.now() + timeout;
    const left = () => ({ timeout: Math.max(deadline - Date.now(), 1) });
    await where.click({ ...left(), trial: true });
    const part = await where.evaluate(reachable, undefined, left());
    const box = await where.boundingBox(left());
    if (!box || !part) throw failure('action_failed', 'no part of the element can be tapped: it is hidden, or something covers it');
    await tap(tab.session, { x: box.x + box.width * part.x, y: box.y + box.height * part.y });
  }

  // Playwright's waitForFunction takes a promise for true, and calls no function given as text.
  async becomesTrue(tab, expression, timeout, polling) {
    await this.stoppable(tab);
    const call = asFunction(expression);
    const holds = call && new AsyncFunction(`return Boolean(await (${call})());`);
    const deadline = Date.now() + timeout;
    while (!polling.ended) {
      try {
        polling.work = holds ? tab.page.evaluate(holds) : this.script(tab, expression, true);
        if (await within(polling.work, Math.max(deadline - Date.now(), 1), 'not true yet')) return;
      } catch (error) {
        if (tab.gone || !/context was destroyed|cannot find context|navigated or closed/i.test(error.message)) throw error;
      }
      if (Date.now() >= deadline) throw failure('timeout', 'not true yet');
      await new Promise(resolve => setTimeout(resolve, WAIT_POLL_MS));
    }
  }

  async wait(params) {
    const tab = this.tab(params);
    const timeout = Math.min(Math.max(Number(params.timeoutMs) || MAX_WAIT_MS, 1), MAX_WAIT_MS);
    if (tab.dialog) throw failure('dialog_open', 'a dialog is open; answer it with the dialog action first');
    const polling = { ended: false, work: null };
    try {
      await this.guarded(tab, async () => {
        await this.present(tab, params.ref);
        if (params.ms) await tab.page.waitForTimeout(Math.min(Number(params.ms), MAX_WAIT_MS));
        else if (params.text) await tab.page.getByText(params.text).filter({ visible: true }).first().waitFor({ timeout });
        else if (params.ref) await this.locate(tab, params.ref).waitFor({ timeout });
        else if (params.selector) await tab.page.locator(params.selector).filter({ visible: true }).first().waitFor({ timeout });
        else if (params.expression) await this.becomesTrue(tab, params.expression, timeout, polling);
        else if (params.url) await tab.page.waitForURL(url => url.href.includes(params.url), { timeout });
        else if (params.idle) await tab.page.waitForLoadState('networkidle', { timeout });
        else throw failure('invalid', 'wait needs text, ref, selector, expression, url, idle or ms');
      }, timeout + RESPOND_MS);
    } catch (error) {
      const late = params.expression && error.code === 'timeout';
      if (late && await this.unblock(tab)) throw failure('timeout', `the expression held the page for ${BLOCKED_MS} ms past the ${timeout} ms limit, so it was stopped partway`);
      if (late || error.name === 'TimeoutError') {
        const [sought, value] = ['text', 'ref', 'selector', 'expression', 'url'].map(name => [name, params[name]]).find(([, given]) => given) ?? ['network', 'idle'];
        const same = { text: () => tab.page.getByText(value), selector: () => tab.page.locator(value), ref: () => this.locate(tab, value) }[sought];
        const hidden = same && !tab.gone && !tab.dialog && await within(same().count(), RESPOND_MS, 'busy').then(count => count > 0, () => false);
        const what = sought === 'selector' && value.startsWith('internal:') ? String(same()) : `${sought} ${JSON.stringify(value)}`;
        throw failure('timeout', `waited ${timeout} ms for ${clipText(what, MESSAGE_BYTES)}, ${hidden ? 'which is on the page but hidden' : 'which did not come'}`);
      }
      throw this.explain(tab, error);
    } finally {
      polling.ended = true;
    }
    if (tab.dialog && polling.work) this.watch(tab, polling.work, timeout);
    return this.describe(tab);
  }

  async dialog(params) {
    const tab = this.tab(params);
    const dialog = tab.dialog;
    if (!dialog) throw failure('no_dialog', 'no dialog is open on this tab');
    tab.dialog = null;
    let settled;
    try {
      await this.guarded(tab, async () => {
        settled = await this.settled(tab, () => params.accept ? dialog.accept(params.text) : dialog.dismiss());
      });
    } catch (error) {
      if (tab.gone === 'closed itself') return this.outcome(tab);
      throw this.explain(tab, error);
    }
    return this.outcome(tab, settled);
  }

  async resize(params) {
    const tab = this.tab(params);
    const width = Number(params.width);
    const height = Number(params.height);
    if (!(width >= 200 && width <= 3840 && height >= 200 && height <= 2160)) throw failure('invalid', 'width must be 200 to 3840 and height 200 to 2160');
    if (tab.dialog) throw failure('dialog_open', 'a dialog is open; answer it with the dialog action first');
    await this.guarded(tab, async () => {
      if (!tab.emulated?.device || tab.emulated.size) await tab.page.setViewportSize({ width, height });
      if (tab.emulated?.device) await sizeAs(tab.session, tab.emulated.device, { width, height });
    });
    return this.describe(tab);
  }

  async emulate(params) {
    const tab = this.tab(params);
    const asked = {};
    try {
      if (params.device !== undefined) asked.device = plainNone(params.device) ? null : deviceNamed(String(params.device));
      if (params.network !== undefined) asked.network = plainNone(params.network) ? null : { name: String(params.network), ...networkNamed(String(params.network)) };
    } catch (error) {
      throw failure('invalid', error.message);
    }
    if (params.cpu !== undefined) {
      if (!(params.cpu >= 1 && params.cpu <= 20)) throw failure('invalid', 'cpu must be 1 (full speed) to 20 times slower');
      asked.cpu = params.cpu;
    }
    if (Object.keys(asked).length === 0) throw failure('invalid', 'give a device, a network or cpu');
    if (tab.dialog) throw failure('dialog_open', 'a dialog is open; answer it with the dialog action first');
    await tab.attached;
    await this.guarded(tab, () => this.pretend(tab, asked));
    const { device, network, cpu = 1 } = tab.emulated;
    return { ...await this.describe(tab), ...(device ? { device: device.name, viewport: device.viewport } : {}), ...(network ? { network: network.name } : {}), ...(cpu > 1 ? { cpu } : {}) };
  }

  async followed(tab) {
    await tab.following.catch(() => this.pretend(tab, tab.emulated));
    tab.following = null;
  }

  async pretend(tab, { device, network, cpu }) {
    const had = tab.emulated ?? { size: tab.page.viewportSize() };
    tab.emulated = { ...had, ...(device === undefined ? {} : { device }), ...(network === undefined ? {} : { network }), ...(cpu === undefined ? {} : { cpu }) };
    if (device) {
      tab.emulated.altered = true;
      if (had.size) await tab.page.setViewportSize(device.viewport);
      await actAs(tab.session, device);
    }
    const others = await Promise.allSettled([
      device === null && had.altered && this.asItself(tab, had.size),
      network !== undefined && slowNetwork(tab.session, network),
      cpu !== undefined && slowCpu(tab.session, cpu),
    ]);
    const failed = others.find(({ status }) => status === 'rejected');
    if (failed) throw failed.reason;
  }

  async asItself(tab, size) {
    await actAsItself(tab.session);
    if (size) await tab.page.setViewportSize(size);
    tab.emulated.altered = false;
  }

  async list({ owner }) {
    const own = [...this.tabs.values()].filter(tab => tab.owner === owner);
    const entries = await Promise.all(own.map(tab => this.describe(tab).catch(error => { if (!tab.gone) throw error; })));
    return { tabs: entries.filter(Boolean) };
  }

  async close(params) {
    const tab = this.tab(params);
    this.drop(tab);
    try {
      await within(tab.page.close(), RESPOND_MS, `the browser has not confirmed that tab ${tab.id} closed; try again`);
    } catch (error) {
      if (await this.remains(() => !tab.page.isClosed() && !this.stopped(tab))) {
        if (tab.gone === 'closed' && this.contexts.get(tab.owner)?.context === tab.page.context()) {
          tab.gone = undefined;
          this.tabs.set(tab.id, tab);
        }
        throw this.explain(tab, error);
      }
    }
    return { closed: [tab.id] };
  }

  async closeOwner({ owner }) {
    const closed = [...this.tabs.values()].filter(tab => tab.owner === owner).map(tab => tab.id);
    for (const id of closed) this.drop(this.tabs.get(id));
    const pending = this.contexts.get(owner);
    this.contexts.delete(owner);
    if (pending) pending.closed = true;
    // Before the browser has launched there is no context, and none will be made.
    const ending = this.ending.get(owner) ?? new Set();
    if (pending?.creating) this.end(owner, pending.creating);
    this.output.removeOwner(owner);
    await within(Promise.all(this.ending.get(owner)?.values() ?? []), RESPOND_MS, 'the browser has not confirmed that the session closed; try again');
    return { closed };
  }

  drop(tab) {
    tab.gone ??= 'closed';
    this.tabs.delete(tab.id);
  }

  forget() {
    this.tabs.clear();
    this.ending.clear();
    for (const [owner, pending] of this.contexts) {
      // One still launching belongs to the next browser.
      if (!pending.creating) continue;
      pending.closed = true;
      this.contexts.delete(owner);
    }
    this.output.clear();
  }
}
